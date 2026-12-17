// GET /api/ai/config: ポータルの管理画面「API キー」の「今の使い方」に答える（pcs-pr-diagnosis と同じ形）。
// 合言葉（X-Portal-Gateway-Token）に加えて X-Portal-Server-Call: schedule が必須。中継は利用者の普通の要求にも合言葉を付けるが、
// この見出しはポータルのサーバーからの呼び出しだけが付け、利用者は付けられない。利用者の社員IDは問わない。
// 返すのは会社・モデル・effort・secret の名前・下3桁・設定済みか。キーそのものは返さない。
import { AI_EFFORT, AI_MODELS, resolveAnthropicKey, type AiEnv } from "./ai";
import { json } from "./http";
import { portalAuthEnabled, verifyPortalToken, type PortalEnv } from "./portal";

export async function aiConfig(request: Request, env: AiEnv & PortalEnv): Promise<Response> {
  if (request.method !== "GET") return json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET" } });
  if (!portalAuthEnabled(env) || !(await verifyPortalToken(request, env)) || request.headers.get("X-Portal-Server-Call") !== "schedule") {
    return json({ error: "Authentication required" }, { status: 401 });
  }
  const resolved = await resolveAnthropicKey(env);
  const base = {
    provider: "anthropic",
    secretName: resolved?.secretName ?? null,
    last3: resolved ? resolved.key.slice(-3) : null,
    configured: Boolean(resolved),
  };
  return json({
    uses: [
      { ...base, model: AI_MODELS.specLookup, effort: AI_EFFORT.specSearch },
      { ...base, model: AI_MODELS.specPdf, effort: AI_EFFORT.specPdf },
      { ...base, model: AI_MODELS.designCommentary, effort: AI_EFFORT.designCommentary },
    ],
  });
}
