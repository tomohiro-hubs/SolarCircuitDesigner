// Worker `solar-circuit-designer-app` の入口。https://energio-hub.work/solar-circuit/ は EESchedule のポータルが
// Service Binding でこの Worker へ中継する（パスの前置き `/solar-circuit` は中継が外すので、ここでは
// `/`・`/assets/...`・`/api/...` が見える）。
//
// 画面のファイル（Workers Assets。`run_worker_first = true`）も必ずここを通し、合言葉を確かめてから返す。
import { json, type RequestContext } from "./http";
import { authenticate, authErrorResponse, type PortalEnv } from "./portal";
import { aiConfig } from "./ai-config";
import { aiDesign, type AiDesignEnv } from "./ai-design";
import { specLookup, type SpecLookupEnv } from "./spec-lookup";
import { specPdf } from "./spec-pdf";
import { createSpec, deleteSpec, importSpecs, listPresets, updateSpec, verifySpec, type SpecEnv } from "./specs";

export { json } from "./http";
export type { RequestContext } from "./http";

export interface Env extends PortalEnv, SpecEnv, SpecLookupEnv, AiDesignEnv {
  ASSETS: Fetcher;
  /** 削除などの管理操作をしてよい社員ID（カンマ区切り）。vars に書く。 */
  ADMIN_USER_IDS?: string;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";
type Handler = (context: RequestContext<Env>) => Response | Promise<Response>;
interface Route {
  pattern: RegExp;
  keys: string[];
  handlers: Partial<Record<Method, Handler>>;
}

/** "/api/panels/:id" のような書き方から、照合用の正規表現を作る。 */
function route(path: string, handlers: Partial<Record<Method, Handler>>): Route {
  const keys: string[] = [];
  const source = path.replace(/:([a-zA-Z]+)/g, (_, key: string) => {
    keys.push(key);
    return "([^/]+)";
  });
  return { pattern: new RegExp(`^${source}$`), keys, handlers };
}

export function isAdmin(env: Env, userId: string): boolean {
  return (env.ADMIN_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .includes(userId);
}

const ROUTES: Route[] = [
  route("/api/me", { GET: ({ userId, isAdmin: admin }) => json({ userId, isAdmin: admin }) }),
  route("/api/presets", { GET: listPresets }),
  route("/api/import", { POST: importSpecs }),
  route("/api/panels", { POST: createSpec("panel") }),
  route("/api/panels/:id", { PUT: updateSpec("panel"), DELETE: deleteSpec("panel") }),
  route("/api/panels/:id/verify", { POST: verifySpec("panel") }),
  route("/api/pcs", { POST: createSpec("pcs") }),
  route("/api/pcs/:id", { PUT: updateSpec("pcs"), DELETE: deleteSpec("pcs") }),
  route("/api/pcs/:id/verify", { POST: verifySpec("pcs") }),
  route("/api/spec-lookup", { POST: specLookup }),
  route("/api/spec-pdf", { POST: specPdf }),
  route("/api/ai-design", { POST: aiDesign }),
];

async function handleApi(request: Request, env: Env, pathname: string, userId: string): Promise<Response> {
  const path = pathname.replace(/\/+$/, "");
  for (const entry of ROUTES) {
    const match = entry.pattern.exec(path);
    if (!match) continue;
    const handler = entry.handlers[request.method as Method];
    if (!handler) {
      return json({ error: "method not allowed" }, { status: 405, headers: { allow: Object.keys(entry.handlers).join(", ") } });
    }
    const params = Object.fromEntries(entry.keys.map((key, index) => [key, decodeURIComponent(match[index + 1])]));
    return handler({ request, env, userId, isAdmin: isAdmin(env, userId), params });
  }
  return json({ error: "not found" }, { status: 404 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // ポータルの管理画面が「今の AI の使い方」を読む入口。合言葉だけで答える（社員IDは問わない）ので、
    // 社員IDを見る確認より先に扱う。合言葉が正しくなければ中で 401。
    if (new URL(request.url).pathname.replace(/\/+$/, "") === "/api/ai/config") return aiConfig(request, env);

    // 合言葉の確認は、画面のファイルも API も、いちばん先に行う。
    const auth = await authenticate(request, env);
    if (!auth.ok) return authErrorResponse(auth);

    const { pathname } = new URL(request.url);
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, pathname, auth.userId);
      } catch (error) {
        // 中身（入力・キー）はログに出さない。種類だけ。
        console.error(`[api:unhandled] ${request.method} ${pathname} ${error instanceof Error ? error.name : typeof error}`);
        return json({ error: "サーバーで問題が起きました。時間をおいてやり直してください。" }, { status: 500 });
      }
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
