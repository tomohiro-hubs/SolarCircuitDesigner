// 仕様の共有 API（D1）。wrangler の getPlatformProxy で手元の D1（メモリ上）を立て、Worker の fetch を直接呼ぶ。
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import worker, { type Env } from "../worker/index";

const TOKEN = "test-gateway-token";
const root = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>;
let db: D1Database;

async function runSqlFile(path: string): Promise<void> {
  const text = (await readFile(root(path), "utf8"))
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const statements = text.split(/;\s*\n/u).map((sql) => sql.trim()).filter(Boolean);
  await db.batch(statements.map((sql) => db.prepare(sql)));
}

beforeAll(async () => {
  proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: root("wrangler.jsonc"), persist: false });
  db = proxy.env.DB;
});

afterAll(async () => {
  await proxy?.dispose();
});

beforeEach(async () => {
  for (const table of ["spec_audit", "panels", "pcs_models", "d1_migrations"]) await db.exec(`DROP TABLE IF EXISTS ${table}`);
  await runSqlFile("migrations/0001_specs.sql");
  await runSqlFile("migrations/0002_seed_builtin.sql");
});

function env(): Env {
  return {
    PORTAL_AUTH: "true",
    PORTAL_GATEWAY_TOKEN: TOKEN,
    ADMIN_USER_IDS: "boss",
    ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
    DB: db,
  };
}

async function call(method: string, path: string, body?: unknown, user = "worker1"): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = { "X-Portal-Gateway-Token": TOKEN, "X-Portal-Employee-Id": user };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await worker.fetch(
    new Request(`https://app.internal${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env(),
  );
  return { status: response.status, data: await response.json() };
}

const newPanel = {
  manufacturer: "テストメーカー", model: "TEST-600W",
  pmax: 600, voc: 52.0, vmp: 43.6, isc: 14.6, imp: 13.77,
  tempCoeffVoc: -0.25, tempCoeffIsc: 0.045, tempCoeffPmax: -0.29,
  sourceUrls: ["https://example.com/test-600w.pdf"],
};

describe("一覧", () => {
  it("初期データは全部「未照合」で、危ない値の行は直した値で入るか、入っていない", async () => {
    const { status, data } = await call("GET", "/api/presets");
    expect(status).toBe(200);
    expect(data.panels.length).toBe(62);
    expect(data.pcs.length).toBe(9);
    expect(data.panels.every((p: any) => p.status === "unverified" && p.source === "builtin")).toBe(true);
    const byModel = new Map(data.panels.map((p: any) => [p.model, p]));
    // 2026-12-16 に仕様書と照らして直した行（data/builtin-presets.json の corrections）。
    expect(byModel.get("CS6W-565TB-AG")).toMatchObject({ tempCoeffVoc: -0.25, isc: 13.75 });
    expect(byModel.get("JAM66D46-710/LB")).toMatchObject({ vmp: 40.8, voc: 48.6, tempCoeffVoc: -0.25 });
    expect(byModel.has("JAM66D46710/LB")).toBe(false);
    expect(byModel.get("LR7-72HYD-660M")).toMatchObject({ tempCoeffIsc: 0.05 });
    // -J 版の仕様書が見つからず、Isc 温度係数 0.8 のままなので入れない。
    expect(byModel.has("JKM590N-72HL4-BDV-J")).toBe(false);
    expect(data.panels.every((p: any) => p.tempCoeffVoc < 0)).toBe(true);
  });
});

describe("登録・変更・照合・削除", () => {
  it("登録すると「未照合」で入り、登録者が残る", async () => {
    const { status, data } = await call("POST", "/api/panels", newPanel);
    expect(status).toBe(201);
    expect(data.item).toMatchObject({ model: "TEST-600W", status: "unverified", source: "user", createdBy: "worker1", version: 1 });
    expect(data.item.sourceUrls).toEqual(["https://example.com/test-600w.pdf"]);
  });

  it("Voc 係数が正の値は登録できない（DB にも入らない）", async () => {
    const { status, data } = await call("POST", "/api/panels", { ...newPanel, tempCoeffVoc: 0.25 });
    expect(status).toBe(400);
    expect(data.error).toContain("温度係数(Voc)");
    const count = await db.prepare("SELECT COUNT(*) AS n FROM panels WHERE model = 'TEST-600W'").first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it("DB の制約でも Voc 係数が正の値を止める", async () => {
    await expect(
      db.prepare(
        "INSERT INTO panels (id, manufacturer, model, model_key, pmax, voc, vmp, isc, imp, temp_coeff_voc, source, created_by, created_at, updated_by, updated_at) VALUES ('x','m','X','X',600,52,43.6,14.6,13.77,0.25,'user','u','t','u','t')",
      ).run(),
    ).rejects.toThrow(/CHECK/);
  });

  it("同じ型式（全角半角・空白違い）は 409", async () => {
    await call("POST", "/api/panels", newPanel);
    const { status } = await call("POST", "/api/panels", { ...newPanel, model: "ｔｅｓｔ-600W " });
    expect(status).toBe(409);
  });

  it("照合済みにした後に仕様値を変えると「未照合」に戻る。メモだけなら戻らない", async () => {
    const created = (await call("POST", "/api/panels", newPanel)).data.item;
    const verified = await call("POST", `/api/panels/${created.id}/verify`, { version: created.version }, "checker");
    expect(verified.status).toBe(200);
    expect(verified.data.item).toMatchObject({ status: "verified", verifiedBy: "checker" });

    const noteOnly = await call("PUT", `/api/panels/${created.id}`, { ...newPanel, note: "メモ", version: verified.data.item.version });
    expect(noteOnly.data.item.status).toBe("verified");

    const changed = await call("PUT", `/api/panels/${created.id}`, { ...newPanel, isc: 14.7, version: noteOnly.data.item.version });
    expect(changed.status).toBe(200);
    expect(changed.data.item).toMatchObject({ status: "unverified", verifiedBy: null, updatedBy: "worker1" });
    expect(changed.data.statusReset).toBe(true);
  });

  it("古い version での変更・照合は 409（上書きしない）", async () => {
    const created = (await call("POST", "/api/panels", newPanel)).data.item;
    await call("PUT", `/api/panels/${created.id}`, { ...newPanel, note: "先に変更", version: 1 });
    const stale = await call("PUT", `/api/panels/${created.id}`, { ...newPanel, isc: 15, version: 1 });
    expect(stale.status).toBe(409);
    expect(stale.data.current.note).toBe("先に変更");
    const staleVerify = await call("POST", `/api/panels/${created.id}/verify`, { version: 1 });
    expect(staleVerify.status).toBe(409);
  });

  it("削除は管理者だけ。記録は残る", async () => {
    const created = (await call("POST", "/api/panels", newPanel)).data.item;
    expect((await call("DELETE", `/api/panels/${created.id}`)).status).toBe(403);
    expect((await call("DELETE", `/api/panels/${created.id}`, undefined, "boss")).status).toBe(200);
    const audit = await db.prepare("SELECT action, user_id FROM spec_audit WHERE entity_id = ? ORDER BY id").bind(created.id).all();
    expect(audit.results.map((row: any) => `${row.action}:${row.user_id}`)).toEqual(["create:worker1", "delete:boss"]);
  });

  it("PCS も同じ流れで登録・照合できる", async () => {
    const pcs = {
      manufacturer: "テスト", model: "PCS-TEST-50", ratedPower: 49500, efficiency: 98.5, totalCircuits: 8, mpptCount: 4,
      ratedInputVoltage: 600, startupVoltage: 200, maxInputVoltage: 1100, mpptMinVoltage: 200, mpptMaxVoltage: 1000,
      maxInputCurrentPerCircuit: 20, maxIscPerCircuit: 30, maxIscTotal: 240,
    };
    const created = await call("POST", "/api/pcs", pcs);
    expect(created.status).toBe(201);
    const verified = await call("POST", `/api/pcs/${created.data.item.id}/verify`, { version: 1 });
    expect(verified.data.item.status).toBe("verified");
    expect((await call("POST", "/api/pcs", { ...pcs, model: "PCS-TEST-51", maxInputVoltage: 900 })).status).toBe(400);
  });
});

describe("初期データの変更", () => {
  it("内蔵データの仕様値を直すと、出どころが「利用者の入力」になる", async () => {
    const { data } = await call("GET", "/api/presets");
    const row = data.panels.find((p: any) => p.model === "CS6W-570TB-AG");
    const spec = Object.fromEntries(["manufacturer", "model", "pmax", "voc", "vmp", "isc", "imp", "tempCoeffVoc", "tempCoeffIsc", "tempCoeffPmax"].map((k) => [k, row[k]]));
    const updated = await call("PUT", `/api/panels/${row.id}`, { ...spec, isc: 13.85, version: row.version });
    expect(updated.data.item).toMatchObject({ source: "user", status: "unverified", isc: 13.85 });
  });
});

describe("旧版の書き出し JSON の取り込み", () => {
  it("新しい型式だけ入れ、既にある型式と危ない値は理由をつけて飛ばす", async () => {
    const legacy = {
      version: 1,
      panelPresets: [
        { ...newPanel, sourceUrls: undefined, tempCoeffIsc: "", tempCoeffPmax: "" },
        { ...newPanel, model: "AIKO-G640-MCH72Dｗ" },
        { ...newPanel, model: "BAD-1", tempCoeffVoc: 0.3 },
      ],
      pcsPresets: [],
    };
    const { status, data } = await call("POST", "/api/import", legacy);
    expect(status).toBe(200);
    expect(data.added).toEqual({ panel: 1, pcs: 0 });
    expect(data.skipped.map((item: any) => item.model)).toEqual(["AIKO-G640-MCH72Dｗ", "BAD-1"]);
    const row = await db.prepare("SELECT temp_coeff_isc, status, source FROM panels WHERE model = 'TEST-600W'").first();
    expect(row).toMatchObject({ temp_coeff_isc: null, status: "unverified", source: "user" });
  });
});
