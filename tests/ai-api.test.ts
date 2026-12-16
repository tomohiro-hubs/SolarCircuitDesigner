// AI（Claude）を使う API。Anthropic への通信は AI_FETCH で差し替え、実際には呼ばない。
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { AI_MODELS } from "../worker/ai";
import worker, { type Env } from "../worker/index";

const TOKEN = "test-gateway-token";
const FAKE_KEY = "sk-ant-test-key-not-real-xyz";
const root = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>;
let db: D1Database;

async function runSqlFile(path: string): Promise<void> {
  const text = (await readFile(root(path), "utf8")).split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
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
  for (const table of ["ai_usage", "spec_audit", "panels", "pcs_models"]) await db.exec(`DROP TABLE IF EXISTS ${table}`);
  await runSqlFile("migrations/0001_specs.sql");
  await runSqlFile("migrations/0002_seed_builtin.sql");
  await runSqlFile("migrations/0003_ai_usage.sql");
});

type Reply = (body: Record<string, any>) => Record<string, unknown>;

/** Anthropic の Messages API のふり。送られた要求を残し、replies を順に返す。 */
function fakeAnthropic(replies: Reply[]) {
  const requests: Record<string, any>[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    expect(url).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/messages/);
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected call");
    return new Response(JSON.stringify(reply(body)), { status: 200, headers: { "content-type": "application/json", "request-id": "req_test" } });
  }) as typeof fetch;
  return { fetcher, requests };
}

const message = (content: unknown[], stop = "end_turn", usage: Record<string, unknown> = {}) => ({
  id: "msg_test", type: "message", role: "assistant", model: AI_MODELS.specLookup, content, stop_reason: stop, stop_sequence: null,
  usage: { input_tokens: 100, output_tokens: 50, ...usage },
});

const searchReply = (text: string, urls: string[]): Reply => () =>
  message(
    [
      { type: "text", text: "調べます。" },
      { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "CS6W-570TB-AG datasheet" } },
      { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] },
      { type: "text", text, citations: urls.map((url) => ({ type: "web_search_result_location", url, title: "Datasheet", cited_text: "…", encrypted_index: "x" })) },
    ],
    "end_turn",
    { server_tool_use: { web_search_requests: 2 } },
  );

const jsonReply = (value: unknown): Reply => () => message([{ type: "text", text: JSON.stringify(value) }]);

function env(overrides: Partial<Env> = {}): Env {
  return {
    PORTAL_AUTH: "true",
    PORTAL_GATEWAY_TOKEN: TOKEN,
    ADMIN_USER_IDS: "boss",
    ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
    DB: db,
    ANTHROPIC_API_KEY: FAKE_KEY,
    ...overrides,
  };
}

async function call(path: string, body: unknown, e: Env, headers: Record<string, string> = {}) {
  const response = await worker.fetch(
    new Request(`https://app.internal${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Portal-Gateway-Token": TOKEN, "X-Portal-Employee-Id": "worker1", "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    e,
  );
  return { status: response.status, data: (await response.json()) as any };
}

const goodValues = {
  exactModelFound: true, manufacturer: "Canadian Solar", model: "CS6W-570TB-AG", datasheetVersion: "V2.0 2024-07", notes: "",
  pmax: 570, voc: 51.8, vmp: 42.7, isc: 13.81, imp: 13.35, tempCoeffVoc: -0.25, tempCoeffIsc: 0.05, tempCoeffPmax: -0.29,
};

describe("型式から仕様を調べる", () => {
  it("検索→取り出しの2回で呼び、出典は検索の引用の URL だけを返す", async () => {
    const { fetcher, requests } = fakeAnthropic([
      searchReply("CS6W-570TB-AG の仕様書（V2.0）では Voc 51.8V …", ["https://www.csisolar.com/ds.pdf", "http://insecure.example/ds.pdf"]),
      jsonReply(goodValues),
    ]);
    const { status, data } = await call("/api/spec-lookup", { kind: "panel", model: "CS6W-570TB-AG", manufacturer: "カナディアンソーラー" }, env({ AI_FETCH: fetcher }));
    expect(status).toBe(200);
    expect(data.draft.values).toMatchObject({ model: "CS6W-570TB-AG", voc: 51.8, tempCoeffVoc: -0.25 });
    expect(data.draft.errors).toEqual([]);
    expect(data.draft.sourceUrls).toEqual(["https://www.csisolar.com/ds.pdf"]);

    // 1回目: Web 検索（web_search_20260318・直接呼び出し）、構造化出力なし。2回目: 構造化出力、ツールなし。
    expect(requests[0].model).toBe("claude-sonnet-5-5");
    expect(requests[0].tools[0]).toMatchObject({ type: "web_search_20260318", allowed_callers: ["direct"] });
    expect(requests[0].output_config.format).toBeUndefined();
    expect(requests[0].fallbacks).toBe("default");
    expect(requests[0].thinking).toBeUndefined();
    expect(requests[1].tools).toBeUndefined();
    expect(requests[1].output_config.format.type).toBe("json_schema");
    expect(JSON.stringify(requests[1].output_config.format.schema)).not.toMatch(/minimum|maximum/);

    const usage = await db.prepare("SELECT ok, web_searches, input_tokens, output_tokens FROM ai_usage").first();
    expect(usage).toMatchObject({ ok: 1, web_searches: 2, input_tokens: 200, output_tokens: 100 });
  });

  it("取り出した値が危ない（Voc 係数が正）ときは、値と一緒に問題を返す", async () => {
    const { fetcher } = fakeAnthropic([searchReply("…", ["https://example.com/a.pdf"]), jsonReply({ ...goodValues, tempCoeffVoc: 0.25 })]);
    const { data } = await call("/api/spec-lookup", { kind: "panel", model: "CS6W-570TB-AG" }, env({ AI_FETCH: fetcher }));
    expect(data.draft.errors.join()).toContain("温度係数(Voc)");
  });

  it("型式が完全に一致しなければ数値を入れない", async () => {
    const { fetcher } = fakeAnthropic([searchReply("-J 版は見つからなかった", []), jsonReply({ ...goodValues, exactModelFound: false })]);
    const { data } = await call("/api/spec-lookup", { kind: "panel", model: "JKM590N-72HL4-BDV-J" }, env({ AI_FETCH: fetcher }));
    expect(data.draft.exactModelFound).toBe(false);
    expect(data.draft.values.voc).toBeUndefined();
    expect(data.draft.errors[0]).toContain("見つかりませんでした");
  });

  it("pause_turn は応答をそのまま送り返して続ける", async () => {
    const { fetcher, requests } = fakeAnthropic([
      () => message([{ type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" } }], "pause_turn"),
      searchReply("続きの答え", ["https://example.com/a.pdf"]),
      jsonReply(goodValues),
    ]);
    const { status } = await call("/api/spec-lookup", { kind: "panel", model: "CS6W-570TB-AG" }, env({ AI_FETCH: fetcher }));
    expect(status).toBe(200);
    expect(requests[1].messages.at(-1).role).toBe("assistant");
  });

  it("拒否（refusal）は 422 で、記録は失敗", async () => {
    const { fetcher } = fakeAnthropic([() => message([], "refusal")]);
    const { status } = await call("/api/spec-lookup", { kind: "panel", model: "X" }, env({ AI_FETCH: fetcher }));
    expect(status).toBe(422);
    expect(await db.prepare("SELECT ok, error_kind FROM ai_usage").first()).toMatchObject({ ok: 0, error_kind: "refused" });
  });

  it("キーが無ければ 503、回数の上限を超えたら 429", async () => {
    expect((await call("/api/spec-lookup", { kind: "panel", model: "X" }, env({ ANTHROPIC_API_KEY: undefined }))).status).toBe(503);
    const { fetcher } = fakeAnthropic([searchReply("…", []), jsonReply(goodValues)]);
    const limited = env({ AI_FETCH: fetcher, AI_SPEC_LOOKUP_DAILY_LIMIT: "1" });
    expect((await call("/api/spec-lookup", { kind: "panel", model: "A" }, limited)).status).toBe(200);
    expect((await call("/api/spec-lookup", { kind: "panel", model: "B" }, limited)).status).toBe(429);
  });

  it("Secrets Store のキーを先に使う", async () => {
    const { fetcher } = fakeAnthropic([searchReply("…", []), jsonReply(goodValues)]);
    const seen: string[] = [];
    const spy = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
      seen.push(headers.get("x-api-key") ?? headers.get("authorization") ?? "");
      return fetcher(input, init);
    }) as typeof fetch;
    const store = { get: async () => "sk-ant-from-store-abc" } as unknown as SecretsStoreSecret;
    await call("/api/spec-lookup", { kind: "panel", model: "A" }, env({ AI_FETCH: spy, ANTHROPIC_KEY_STORE: store }));
    // SDK 1.x は API キーを Authorization: Bearer で送る。
    expect(seen[0]).toBe("Bearer sk-ant-from-store-abc");
  });

  it("Secrets Store の値がキーの形でなければ（先に置いた仮の値など）使わず、Worker の secret も無ければ 503", async () => {
    const { fetcher, requests } = fakeAnthropic([searchReply("…", []), jsonReply(goodValues)]);
    const store = { get: async () => "placeholder-until-portal" } as unknown as SecretsStoreSecret;
    const response = await call("/api/spec-lookup", { kind: "panel", model: "A" }, env({ AI_FETCH: fetcher, ANTHROPIC_KEY_STORE: store, ANTHROPIC_API_KEY: undefined }));
    expect(response.status).toBe(503);
    expect(requests).toHaveLength(0);
  });
});

describe("AI自動設計の考察文", () => {
  const fixture = JSON.parse(readFileSync(root("tests/fixtures/presets-2026-12-16.json"), "utf8"));
  const panel = { ...fixture.panels.find((p: any) => p.model === "CS6W-570TB-AG"), moduleCount: 360 };
  const pcs = { ...fixture.pcs[0], id: "PCS1" };
  const body = { panel, pcsList: [pcs, { ...pcs, id: "PCS2" }], condition: { minTemperature: -10, targetOverloadRatio: 145 }, baselineResult: {} };

  it("割付はサーバーが決め、考察文だけ Claude が書く", async () => {
    const { fetcher, requests } = fakeAnthropic([jsonReply({ summary: "AIの結論", reasoning: ["理由"], warnings: [] })]);
    const { status, data } = await call("/api/ai-design", body, env({ AI_FETCH: fetcher }));
    expect(status).toBe(200);
    expect(data.suggestion.summary).toBe("AIの結論");
    expect(data.suggestion.assignments.length).toBeGreaterThan(0);
    expect(data.model).toBe(AI_MODELS.designCommentary);
    expect(requests[0].output_config.effort).toBe("low");
  });

  it("キーが無ければ決まった文章で答える（割付は同じ）", async () => {
    const { status, data } = await call("/api/ai-design", body, env({ ANTHROPIC_API_KEY: undefined }));
    expect(status).toBe(200);
    expect(data.model).toBeNull();
    expect(data.suggestion.summary).toContain("割り付けました");
  });

  it("Voc 係数が正のパネルは 400", async () => {
    const { status } = await call("/api/ai-design", { ...body, panel: { ...panel, tempCoeffVoc: 0.25 } }, env());
    expect(status).toBe(400);
  });
});

describe("GET /api/ai/config", () => {
  it("ポータルのサーバーからの呼び出しだけに答え、キーは下3桁だけ", async () => {
    const ok = await call("/api/ai/config", undefined, env(), { "X-Portal-Server-Call": "schedule" });
    expect(ok.status).toBe(200);
    expect(ok.data.uses[0]).toMatchObject({ provider: "anthropic", model: "claude-sonnet-5-5", last3: "xyz", configured: true, secretName: null });
    expect(JSON.stringify(ok.data)).not.toContain(FAKE_KEY);
    expect((await call("/api/ai/config", undefined, env())).status).toBe(401);
  });

  it("仮の値だけのときは「設定されていない」と答える（下3桁を出さない）", async () => {
    const store = { get: async () => "placeholder-until-portal" } as unknown as SecretsStoreSecret;
    const res = await call("/api/ai/config", undefined, env({ ANTHROPIC_KEY_STORE: store, ANTHROPIC_API_KEY: undefined }), { "X-Portal-Server-Call": "schedule" });
    expect(res.status).toBe(200);
    expect(res.data.uses[0]).toMatchObject({ configured: false, last3: null, secretName: null });
  });
});
