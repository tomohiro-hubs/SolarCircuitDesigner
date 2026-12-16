// ポータルモードの入口の確認。画面のファイルも API も、合言葉が合わなければ返さない。
import { describe, expect, it } from "vitest";
import worker, { type Env } from "../worker/index";

const TOKEN = "test-gateway-token";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    PORTAL_AUTH: "true",
    PORTAL_GATEWAY_TOKEN: TOKEN,
    ADMIN_USER_IDS: "boss",
    ASSETS: { fetch: async () => new Response("<html>asset</html>", { status: 200 }) } as unknown as Fetcher,
    // この試験では D1 を使う API を呼ばない。
    DB: {} as D1Database,
    ...overrides,
  };
}

function request(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://app.internal${path}`, { headers });
}

describe("ポータルモードの入口", () => {
  it("合言葉が無ければ画面のファイルも 401", async () => {
    const response = await worker.fetch(request("/"), makeEnv());
    expect(response.status).toBe(401);
  });

  it("合言葉が違えば 401", async () => {
    const response = await worker.fetch(request("/", { "X-Portal-Gateway-Token": "wrong", "X-Portal-Employee-Id": "taro" }), makeEnv());
    expect(response.status).toBe(401);
  });

  it("secret が未設定なら、空の合言葉でも通さない", async () => {
    const response = await worker.fetch(request("/", { "X-Portal-Gateway-Token": "" }), makeEnv({ PORTAL_GATEWAY_TOKEN: "" }));
    expect(response.status).toBe(401);
  });

  it("合言葉が正しくても社員IDが無ければ 403", async () => {
    const response = await worker.fetch(request("/", { "X-Portal-Gateway-Token": TOKEN }), makeEnv());
    expect(response.status).toBe(403);
  });

  it("合言葉と社員IDがそろえば画面を返す", async () => {
    const response = await worker.fetch(request("/", { "X-Portal-Gateway-Token": TOKEN, "X-Portal-Employee-Id": "taro" }), makeEnv());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("asset");
  });

  it("/api/me は社員IDと管理者かどうかを返す", async () => {
    const env = makeEnv();
    const normal = await worker.fetch(request("/api/me", { "X-Portal-Gateway-Token": TOKEN, "X-Portal-Employee-Id": "taro" }), env);
    expect(await normal.json()).toEqual({ userId: "taro", isAdmin: false });
    const admin = await worker.fetch(request("/api/me", { "X-Portal-Gateway-Token": TOKEN, "X-Portal-Employee-Id": "boss" }), env);
    expect(await admin.json()).toEqual({ userId: "boss", isAdmin: true });
  });

  it("ポータルモードを切ったのに DEV_USER_ID が無ければ 500 で止める", async () => {
    const response = await worker.fetch(request("/"), makeEnv({ PORTAL_AUTH: "false" }));
    expect(response.status).toBe(500);
  });

  it("知らない API は 404", async () => {
    const response = await worker.fetch(request("/api/unknown", { "X-Portal-Gateway-Token": TOKEN, "X-Portal-Employee-Id": "taro" }), makeEnv());
    expect(response.status).toBe(404);
  });
});
