// Claude（Anthropic）の呼び出しはこのファイルだけに書く。モデル ID もここだけ。
// 公式の手引き（claude-api の skill）と EESchedule の anthropic-provider.ts に合わせる:
// - 呼び先は beta の Messages（client.beta.messages.create）。拒否されたときの再試行は server-side-fallback（fallbacks: "default"）。
// - Claude Sonnet 5.5 は thinking を送らない（適応のまま。disabled は 400）。effort は用途ごとに必ず指定する（既定 high、段階は Sonnet 5 から変わった）。
// - forced の tool_choice（any・tool）は 400 になるので使わない。
// - 構造化出力は output_config.format（json_schema）。最小・最大などの制約は送らず、受け取ったあとにサーバーで検証する。
// - Web 検索（サーバー側のツール）の答えには引用が付くが、引用は構造化出力と一緒に使えない。検索と取り出しは2回に分ける。
// - Web 検索の結果は抜粋だけで、仕様書（多くは PDF）の表までは読めない。Web fetch（web_fetch_20260318）を一緒に付け、
//   検索で見つけた URL を開いて読ませる（fetch は会話に出た URL しか開けない）。PDF には max_content_tokens が効かない。
// - 人が添付した仕様書の PDF は document ブロック（base64）で渡す。スキャンした PDF もページの画像として読める（OCR は別に要らない）。
//   document の引用（citations）は構造化出力と一緒に使えないので付けない。
// - stop_reason は必ず確かめる（refusal・max_tokens は使えない応答）。pause_turn は応答をそのまま送り返して続ける（回数に上限）。
// キーの値・入力した型式・AI の答えの文は、ログにも記録にも出さない。
import Anthropic from "@anthropic-ai/sdk";

// 既定は Claude Sonnet 5.5（2026-12-16 ユーザー指示。ポータルと配下のアプリにそろえる）。
export const AI_MODELS = {
  /** 型式から仕様を調べる（Web 検索＋取り出し）。値は人が仕様書と照らすまで「未照合」のまま。 */
  specLookup: "claude-sonnet-5-5",
  /** 添付された仕様書の PDF から値を読み取る。値は人が仕様書と照らすまで「未照合」のまま。 */
  specPdf: "claude-sonnet-5-5",
  /** 確定した割付の考察文。 */
  designCommentary: "claude-sonnet-5-5",
} as const;

export const AI_EFFORT = {
  specSearch: "high",
  specExtract: "medium",
  specPdf: "high",
  designCommentary: "low",
} as const;

/** Secrets Store の secret の名前（ポータルの管理画面「API キー」で入れる）。 */
export const KEY_STORE_SECRET_NAME = "SOLARCIRCUIT_ANTHROPIC_API_KEY";
const API_BASE = "https://api.anthropic.com";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MAX_CONTINUATIONS = 3;

export interface AiEnv {
  /** Secrets Store のバインディング（wrangler.jsonc の secrets_store_secrets）。先に読む。 */
  ANTHROPIC_KEY_STORE?: SecretsStoreSecret;
  /** Worker の secret。Secrets Store が無い・読めないときに使う。 */
  ANTHROPIC_API_KEY?: string;
  /** 試験で Anthropic への通信を差し替えるためだけに使う（wrangler には書かない）。 */
  AI_FETCH?: typeof fetch;
}

export interface ResolvedKey {
  key: string;
  /** Secrets Store から読めたときだけ secret の名前。Worker の secret なら null。 */
  secretName: string | null;
}

/**
 * Anthropic のキーの形か（sk-ant- で始まり、20文字以上）。形の違う値（Worker を先に出すために Secrets Store に置いた仮の値など）は
 * 「キーが無い」として扱い、Anthropic へ送らない。
 */
export const isAnthropicKeyShape = (value: string): boolean => value.startsWith("sk-ant-") && value.length >= 20;

/** 使えるキーを返す。無ければ null。Secrets Store の get() は secret が無いと例外を投げるので握って次へ進む。 */
export async function resolveAnthropicKey(env: AiEnv): Promise<ResolvedKey | null> {
  const binding = env.ANTHROPIC_KEY_STORE;
  if (binding && typeof binding.get === "function") {
    try {
      const value = (await binding.get())?.trim() ?? "";
      if (isAnthropicKeyShape(value)) return { key: value, secretName: KEY_STORE_SECRET_NAME };
      if (value) console.warn(`[ai-key:not-key-shape] secret=${KEY_STORE_SECRET_NAME}`);
    } catch {
      console.error(`[ai-key:store-read-failed] secret=${KEY_STORE_SECRET_NAME}`);
    }
  }
  const legacy = env.ANTHROPIC_API_KEY?.trim() ?? "";
  return isAnthropicKeyShape(legacy) ? { key: legacy, secretName: null } : null;
}

export type AiErrorKind = "no_key" | "auth" | "unavailable" | "refused" | "truncated" | "unreadable";

export class AiCallError extends Error {
  constructor(
    readonly kind: AiErrorKind,
    readonly usage: AiUsage = ZERO_USAGE,
    /** 記録用の手がかり（http_400・timeout・connection など）。API の応答の中身は入れない。 */
    readonly detail: string | null = null,
  ) {
    super(`ai call failed: ${kind}`);
    this.name = "AiCallError";
  }
}

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  webSearches: number;
}
export const ZERO_USAGE: AiUsage = { inputTokens: 0, outputTokens: 0, webSearches: 0 };

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

function usageOf(message: Anthropic.Beta.BetaMessage): AiUsage {
  const usage = message.usage;
  return {
    // input_tokens はキャッシュの読み書きを含まないので足す。
    inputTokens: count(usage?.input_tokens) + count(usage?.cache_read_input_tokens) + count(usage?.cache_creation_input_tokens),
    outputTokens: count(usage?.output_tokens),
    webSearches: count(usage?.server_tool_use?.web_search_requests),
  };
}

const addUsage = (a: AiUsage, b: AiUsage): AiUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  webSearches: a.webSearches + b.webSearches,
});

function clientFor(env: AiEnv, apiKey: string, timeoutMs: number): Anthropic {
  return new Anthropic({
    apiKey,
    // 環境変数（ANTHROPIC_BASE_URL など）に左右されないよう、呼び先を決めて渡す。
    baseURL: API_BASE,
    timeout: timeoutMs,
    maxRetries: 1,
    ...(env.AI_FETCH ? { fetch: env.AI_FETCH } : {}),
  });
}

function failureOf(error: unknown, usage: AiUsage): AiCallError {
  if (error instanceof AiCallError) return error;
  if (!(error instanceof Anthropic.APIError)) throw error;
  const detail = error instanceof Anthropic.APIConnectionTimeoutError ? "timeout" : typeof error.status === "number" ? `http_${error.status}` : "connection";
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) return new AiCallError("auth", usage, detail);
  return new AiCallError("unavailable", usage, detail);
}

function finish(message: Anthropic.Beta.BetaMessage, usage: AiUsage): void {
  if (message.stop_reason === "refusal") throw new AiCallError("refused", usage);
  if (message.stop_reason === "max_tokens") throw new AiCallError("truncated", usage);
  if (message.stop_reason !== "end_turn" && message.stop_reason !== "stop_sequence") throw new AiCallError("unreadable", usage);
}

export interface StructuredRequest {
  model: string;
  effort: "low" | "medium" | "high";
  system: string;
  user: string;
  schema: Record<string, unknown>;
  maxTokens: number;
  timeoutMs: number;
  /** 一緒に読ませる PDF（base64。改行なし）。user の文より前に置く。 */
  pdfBase64?: string;
}

/** 構造化出力で1回呼ぶ。JSON を読んだ値（検証は呼び出し側）とトークン数を返す。 */
export async function callStructured(env: AiEnv, apiKey: string, request: StructuredRequest): Promise<{ value: unknown; usage: AiUsage }> {
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await clientFor(env, apiKey, request.timeoutMs).beta.messages.create({
      model: request.model,
      max_tokens: request.maxTokens,
      system: request.system,
      messages: [{
        role: "user",
        content: request.pdfBase64
          ? [
              { type: "document", source: { type: "base64", media_type: "application/pdf", data: request.pdfBase64 } },
              { type: "text", text: request.user },
            ]
          : request.user,
      }],
      output_config: { effort: request.effort, format: { type: "json_schema", schema: request.schema } },
      betas: [FALLBACK_BETA],
      fallbacks: "default",
    });
  } catch (error) {
    throw failureOf(error, ZERO_USAGE);
  }
  const usage = usageOf(message);
  finish(message, usage);
  const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  try {
    return { value: JSON.parse(text), usage };
  } catch {
    throw new AiCallError("unreadable", usage);
  }
}

export interface WebSearchRequest {
  model: string;
  effort: "low" | "medium" | "high";
  system: string;
  user: string;
  maxUses: number;
  /** Web fetch（検索で見つけたページ・PDF を開く）の回数の上限。0 なら付けない。 */
  fetchMaxUses: number;
  maxTokens: number;
  timeoutMs: number;
}

export interface WebSearchResult {
  text: string;
  /** 開いて読めたページ・PDF の URL と、答えの引用に使われた URL（https だけ。重複なし。開いたものが先）。 */
  sources: { url: string; title: string; opened: boolean }[];
  /** 開こうとしたが開けなかった回数（ページが無い・断られたなど）。 */
  fetchFailures: number;
  usage: AiUsage;
}

/**
 * Web 検索（web_search_20260318）と Web fetch（web_fetch_20260318）を付けて呼ぶ（どちらもコード実行の中では使わず直接呼ぶ）。
 * 答えは最後のツールの結果より後ろの文。
 */
export async function callWebSearch(env: AiEnv, apiKey: string, request: WebSearchRequest): Promise<WebSearchResult> {
  const client = clientFor(env, apiKey, request.timeoutMs);
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: request.user }];
  let usage = ZERO_USAGE;
  const opened = new Map<string, string>();
  let fetchFailures = 0;
  const tools: Anthropic.Beta.BetaToolUnion[] = [{
    type: "web_search_20260318", name: "web_search", max_uses: request.maxUses, allowed_callers: ["direct"],
    user_location: { type: "approximate", country: "JP", timezone: "Asia/Tokyo" },
  }];
  if (request.fetchMaxUses > 0) {
    tools.push({ type: "web_fetch_20260318", name: "web_fetch", max_uses: request.fetchMaxUses, allowed_callers: ["direct"] });
  }
  for (let attempt = 0; ; attempt += 1) {
    let message: Anthropic.Beta.BetaMessage;
    try {
      message = await client.beta.messages.create({
        model: request.model,
        max_tokens: request.maxTokens,
        system: request.system,
        messages,
        tools,
        output_config: { effort: request.effort },
        betas: [FALLBACK_BETA],
        fallbacks: "default",
      });
    } catch (error) {
      throw failureOf(error, usage);
    }
    usage = addUsage(usage, usageOf(message));
    // 開いたページは途中で止まった応答にも入るので、毎回集める。
    for (const block of message.content) {
      if (block.type !== "web_fetch_tool_result") continue;
      const content = block.content;
      if (content.type !== "web_fetch_result") {
        fetchFailures += 1;
        continue;
      }
      if (/^https:\/\//u.test(content.url) && !opened.has(content.url)) opened.set(content.url, content.content?.title ?? "");
    }
    if (message.stop_reason === "pause_turn" && attempt < MAX_CONTINUATIONS) {
      // 止まった応答をそのまま送り返すと、サーバーが続きから再開する。
      messages.push({ role: "assistant", content: message.content as unknown as Anthropic.Beta.BetaContentBlockParam[] });
      continue;
    }
    finish(message, usage);
    const answer = answerOf(message.content);
    const sources = [...opened].map(([url, title]) => ({ url, title, opened: true }));
    for (const source of answer.sources) {
      if (!opened.has(source.url)) sources.push({ ...source, opened: false });
    }
    return { text: answer.text, sources, fetchFailures, usage };
  }
}

function answerOf(content: Anthropic.Beta.BetaContentBlock[]): { text: string; sources: { url: string; title: string }[] } {
  let start = 0;
  content.forEach((block, index) => {
    if (block.type !== "text") start = index + 1;
  });
  let text = "";
  const sources = new Map<string, string>();
  for (const block of content.slice(start)) {
    if (block.type !== "text") continue;
    text += block.text;
    for (const citation of block.citations ?? []) {
      if (citation.type !== "web_search_result_location") continue;
      if (!/^https:\/\//u.test(citation.url)) continue;
      if (!sources.has(citation.url)) sources.set(citation.url, citation.title ?? "");
    }
  }
  return { text, sources: [...sources].map(([url, title]) => ({ url, title })) };
}

// ---- 利用の記録と回数の上限 ----

export type AiAction = "spec_lookup" | "design_commentary";

/** 1人あたり、直近24時間に使える回数。vars で変えられる。 */
export function dailyLimit(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/** 上限を超えていなければ「実行中」の記録を入れて、その id を返す。超えていれば null。 */
export async function reserveAiUse(db: D1Database, userId: string, action: AiAction, model: string, limit: number): Promise<number | null> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const now = new Date().toISOString();
  // 数えるのと入れるのを1つの文にして、同時に押されても上限を超えないようにする。
  const row = await db
    .prepare(
      `INSERT INTO ai_usage (user_id, action, model, started_at)
       SELECT ?1, ?2, ?3, ?4
       WHERE (SELECT COUNT(*) FROM ai_usage WHERE user_id = ?1 AND action = ?2 AND started_at >= ?5 AND (ok IS NULL OR ok = 1)) < ?6
       RETURNING id`,
    )
    .bind(userId, action, model, now, since, limit)
    .first<{ id: number }>();
  return row?.id ?? null;
}

export async function settleAiUse(db: D1Database, id: number, ok: boolean, usage: AiUsage, errorKind: AiErrorKind | null): Promise<void> {
  try {
    await db
      .prepare("UPDATE ai_usage SET ok = ?, error_kind = ?, input_tokens = ?, output_tokens = ?, web_searches = ?, finished_at = ? WHERE id = ?")
      .bind(ok ? 1 : 0, errorKind, usage.inputTokens, usage.outputTokens, usage.webSearches, new Date().toISOString(), id)
      .run();
  } catch {
    console.error(`[ai-usage:settle-failed] id=${id}`);
  }
}

/** 利用者に見せる失敗の文。 */
export function aiErrorMessage(kind: AiErrorKind): string {
  switch (kind) {
    case "no_key":
      return "AI の API キーが設定されていません。管理者に連絡してください。";
    case "auth":
      return "AI の API キーが使えません（無効か権限がありません）。管理者に連絡してください。";
    case "refused":
      return "AI がこの依頼に答えませんでした。型式を確かめて、もう一度試してください。";
    case "truncated":
    case "unreadable":
      return "AI の答えを読み取れませんでした。もう一度試してください。";
    default:
      return "AI に接続できませんでした。時間をおいてもう一度試してください。";
  }
}
