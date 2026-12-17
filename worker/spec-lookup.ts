// POST /api/spec-lookup  { kind: "panel" | "pcs", model: string, manufacturer?: string }
// 型式から、メーカーの仕様書（データシート）の値を Claude に調べさせる。2段で呼ぶ:
//   1) Web 検索で仕様書を探し、Web fetch で仕様書（PDF など）を開いて読み、値と出典を文章で答えさせる（引用付き）
//   2) その文章から値だけを構造化出力で取り出す（ツールなし）
// 返すのは「下書き」だけで、DB には入れない。画面で人が値と出典を確かめてから「プリセット保存」で登録する
// （登録しても「仕様書と未照合」。照合済みにするのは人）。出典は 1) で実際に開けた URL と引用に出た URL だけを採る（AI が作った URL は捨てる）。
// 2026-12-17: 検索だけ（fetch なし・検索6回）では、見つからない例が続いた（本番の記録では2回とも検索を6回使い切っていた）。
// 原因は未確認だが、検索の抜粋には仕様書の表が入らないことが多く、PDF を開く手段も無かったためと見ている。
// fetch を足し、系列の仕様書の扱いをはっきりさせた。
import {
  AI_EFFORT, AI_MODELS, AiCallError, ZERO_USAGE, aiErrorMessage, callStructured, callWebSearch, dailyLimit,
  reserveAiUse, resolveAnthropicKey, settleAiUse, type AiEnv, type AiUsage,
} from "./ai";
import { json, type RequestContext } from "./http";
import { fieldsOf, validateSpec, type SpecKind } from "./spec-schema";
import type { SpecEnv } from "./specs";

export interface SpecLookupEnv extends AiEnv, SpecEnv {
  /** 1人あたり直近24時間に調べられる回数（既定 20）。 */
  AI_SPEC_LOOKUP_DAILY_LIMIT?: string;
}

export const LABEL: Record<SpecKind, string> = { panel: "太陽光パネル（PVモジュール）", pcs: "パワーコンディショナ（PCS・系統連系インバータ）" };

export const UNITS: Record<string, string> = {
  pmax: "W（STC）", voc: "V（STC）", vmp: "V（STC）", isc: "A（STC）", imp: "A（STC）",
  tempCoeffVoc: "%/℃（負の値）", tempCoeffIsc: "%/℃（正の値）", tempCoeffPmax: "%/℃（負の値）",
  ratedPower: "W（定格の交流出力。kW なら W に直す）", efficiency: "%（最大効率）", totalCircuits: "回路（直流入力の数）",
  mpptCount: "個", ratedInputVoltage: "V", startupVoltage: "V", mpptMinVoltage: "V（MPPT 電圧範囲の下限）",
  mpptMaxVoltage: "V（MPPT 電圧範囲の上限）", maxInputVoltage: "V（最大入力電圧）",
  maxInputCurrentPerCircuit: "A（1回路あたりの最大入力電流）", maxIscPerCircuit: "A（1回路あたりの最大短絡電流）",
  maxIscTotal: "A（PCS 全体の最大短絡電流）",
};

export function numericFields(kind: SpecKind) {
  return fieldsOf(kind).filter((field) => field.kind !== "text");
}

/** 読み方の決まり（Web で調べるときと、添付の PDF を読むときで共通）。 */
export function kindRules(kind: SpecKind): string[] {
  return kind === "panel"
    ? [
        "- 両面発電のパネルは、表面（正面）の STC の値を使う。BNPI・両面ゲイン・NOCT（NMOT）の行の値は使わない。",
        "- 温度係数は %/℃ で答える（mV/℃ などしか無ければ、その旨を書き、無理に換算しない）。Voc と Pmax は負、Isc は正のはず。",
      ]
    : [
        "- 回路数は直流入力の端子の数（ストリング数）。MPPT の数と取り違えない。",
        "- 定格出力は交流側の定格出力（W）。",
      ];
}

/** 1つの仕様書に出力違いの型式が並ぶ（系列の仕様書）ときの扱い。 */
export const SERIES_RULE = [
  "- 1つの仕様書に出力違いの型式の列が並ぶこと（系列の仕様書。例: 表の列が 560W・565W・570W…、型式の書き方が JKM560-580N-72HL4-BDV）はふつうにある。",
  "  調べる型式がその表の1列に当たる（出力と、出力以外の記号がすべて同じ）なら「完全に一致した」として扱い、その列の値だけを読む。隣の列の値を混ぜない。",
  "  出力以外の記号（末尾の -J・-BDV・/LB など）が違う系列は、別の型式として扱う。",
].join("\n");

function searchPrompt(kind: SpecKind, model: string, manufacturer: string): { system: string; user: string } {
  const items = numericFields(kind).map((field) => `- ${field.label}（${field.key}）: ${UNITS[field.key] ?? ""}`).join("\n");
  const panelRules = kindRules(kind);
  return {
    system: [
      `あなたは太陽光発電所の設計者のために、${LABEL[kind]}の仕様をメーカーの仕様書（データシート）から調べる担当です。`,
      "値は回路設計の安全計算（直列数・電流の上限）にそのまま使われます。推測・記憶で値を書いてはいけません。",
      "決まり:",
      "調べ方:",
      "- web_search で仕様書（データシート。PDF のことが多い）の URL を探し、見つけたら web_fetch で開いて表から値を読む。",
      "  検索結果の抜粋だけで値を決めない（抜粋には表の一部しか入らず、別の列の値が混ざりやすい）。",
      "- メーカーの公式サイトにある仕様書を最優先で探す。見つからなければ、販売店などが載せたメーカー作成の仕様書を使ってよい（その旨を書く）。",
      "- 英語の型式名で検索すると見つかりやすい（例: 型式 datasheet、型式 pdf、メーカー名 型式 spec）。日本向けの型式は日本語のページも探す。",
      "決まり:",
      "- 型式は末尾の記号まで完全に一致するものだけを使う。別の型式（記号違い・出力違い・系列違い）の値で代用しない。",
      SERIES_RULE,
      "- 見つからなければ「完全に一致する型式の仕様書は見つからなかった」とはっきり書く。そのうえで、",
      "  何で検索したか・開いた資料（URL）・見つかった近い型式・見つからなかった理由（ページが開けない・型式が載っていない など）を短く書く。",
      "  近い型式の値は参考として分けて書く。",
      "- 仕様書の版（発行年月・版番号）を書く。版によって値が違うときは、版ごとに値を並べる。どちらかを勝手に選ばない。",
      ...panelRules,
      "- 値ごとに、どの仕様書のどの表から読んだかが分かるように書く。",
      "- 日本語で答える。",
    ].join("\n"),
    user: [
      `調べる型式: ${model}`,
      manufacturer ? `メーカー（入力された名前。表記ゆれがありうる）: ${manufacturer}` : "メーカー: 不明",
      "",
      "次の項目の値を、仕様書から読んで答えてください。",
      items,
    ].join("\n"),
  };
}

function extractionSchema(kind: SpecKind): Record<string, unknown> {
  const numbers = Object.fromEntries(numericFields(kind).map((field) => [field.key, { type: field.kind === "integer" ? "integer" : "number", description: `${field.label}（${UNITS[field.key] ?? ""}）` }]));
  return {
    type: "object",
    additionalProperties: false,
    // 数値は「書かなくてもよい」項目にする（仕様書に無い値は書かせない）。
    required: ["exactModelFound", "manufacturer", "model", "notes"],
    properties: {
      exactModelFound: { type: "boolean", description: "型式が末尾の記号まで完全に一致する仕様書が見つかったか" },
      manufacturer: { type: "string", description: "仕様書に書かれたメーカー名" },
      model: { type: "string", description: "完全に一致した型式。系列の仕様書の1列に当たるときは調べた型式をそのまま書く。見つからなければ調べた型式" },
      datasheetVersion: { type: "string", description: "値を採った仕様書の版・発行年月" },
      notes: { type: "string", description: "版による違い・代用した資料・確かめられなかった項目など、人が確かめるべきこと（日本語。無ければ空文字）" },
      ...numbers,
    },
  };
}

function extractionPrompt(kind: SpecKind, model: string, report: string): { system: string; user: string } {
  return {
    system: [
      "あなたは、調査の報告文から仕様値を取り出す担当です。報告文に書かれた値だけを使い、計算・推測・補完をしない。",
      "- 型式が完全に一致する仕様書が見つかっていないときは exactModelFound を false にし、数値の項目は書かない（参考の型式の値は入れない）。",
      "- 系列の仕様書で、調べた型式の列の値が読めている（報告文がそう書いている）ときは、完全に一致したものとして扱う。",
      "  そのとき model には、仕様書の見出しの書き方（例: JKM560-580N-…）ではなく、調べた型式をそのまま書く。",
      "- 版によって値が違い、報告文がどちらかに決めていないときは、数値の項目は書かず、notes に版ごとの値を書く。",
      "- 報告文に無い項目は書かない。単位は指定の単位にそろえる（kW → W は ×1000 してよい）。",
    ].join("\n"),
    user: [`型式: ${model}（${kind === "panel" ? "パネル" : "PCS"}）`, "", "【調査の報告文】", report].join("\n"),
  };
}

export interface LookupDraft {
  exactModelFound: boolean;
  values: Record<string, unknown>;
  sourceUrls: string[];
  notes: string;
  datasheetVersion: string | null;
  /** 取り出した値を今の検証にかけたときの問題（空なら問題なし）。 */
  errors: string[];
}

export function toDraft(kind: SpecKind, raw: unknown, inputModel: string, sources: { url: string }[]): LookupDraft {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const exact = body.exactModelFound === true;
  const values: Record<string, unknown> = {
    manufacturer: typeof body.manufacturer === "string" ? body.manufacturer.slice(0, 100) : "",
    model: typeof body.model === "string" && body.model.trim() ? body.model.slice(0, 100) : inputModel,
  };
  if (exact) {
    for (const field of numericFields(kind)) {
      const value = body[field.key];
      values[field.key] = typeof value === "number" && Number.isFinite(value) ? value : "";
    }
  }
  const check = validateSpec(kind, values);
  return {
    exactModelFound: exact,
    values,
    sourceUrls: sources.map((source) => source.url).slice(0, 10),
    notes: typeof body.notes === "string" ? body.notes.slice(0, 2000) : "",
    datasheetVersion: typeof body.datasheetVersion === "string" && body.datasheetVersion.trim() ? body.datasheetVersion.slice(0, 200) : null,
    errors: exact ? (check.ok ? [] : check.errors) : ["型式が完全に一致する仕様書が見つかりませんでした。値は入れていません。"],
  };
}

export async function specLookup(context: RequestContext<SpecLookupEnv>): Promise<Response> {
  const { env, userId } = context;
  let body: Record<string, unknown>;
  try {
    body = (await context.request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "送信データを読めませんでした。" }, { status: 400 });
  }
  const kind = body.kind === "pcs" ? "pcs" : body.kind === "panel" ? "panel" : null;
  const model = typeof body.model === "string" ? body.model.normalize("NFKC").trim() : "";
  const manufacturer = typeof body.manufacturer === "string" ? body.manufacturer.normalize("NFKC").trim().slice(0, 100) : "";
  if (!kind) return json({ error: "調べる種類（パネルか PCS か）がありません。" }, { status: 400 });
  if (!model || model.length > 100) return json({ error: "型式を100文字以内で入力してください。" }, { status: 400 });

  const key = await resolveAnthropicKey(env);
  if (!key) return json({ error: aiErrorMessage("no_key") }, { status: 503 });

  const limit = dailyLimit(env.AI_SPEC_LOOKUP_DAILY_LIMIT, 20);
  const usageId = await reserveAiUse(env.DB, userId, "spec_lookup", AI_MODELS.specLookup, limit);
  if (usageId === null) {
    return json({ error: `AI で調べられるのは1人あたり24時間に${limit}回までです。時間をおいてください。` }, { status: 429 });
  }

  let usage: AiUsage = ZERO_USAGE;
  try {
    const search = searchPrompt(kind, model, manufacturer);
    const found = await callWebSearch(env, key.key, {
        model: AI_MODELS.specLookup, effort: AI_EFFORT.specSearch, system: search.system, user: search.user,
      maxUses: 8, fetchMaxUses: 5, maxTokens: 16000, timeoutMs: 240_000,
    });
    usage = found.usage;
    if (!found.text.trim()) throw new AiCallError("unreadable", usage);

    const extract = extractionPrompt(kind, model, found.text);
    const extracted = await callStructured(env, key.key, {
      model: AI_MODELS.specLookup, effort: AI_EFFORT.specExtract, system: extract.system, user: extract.user,
      schema: extractionSchema(kind), maxTokens: 8000, timeoutMs: 120_000,
    });
    usage = addUsage(usage, extracted.usage);

    const draft = toDraft(kind, extracted.value, model, found.sources);
    await settleAiUse(env.DB, usageId, true, usage, null);
    return json({
      kind,
      via: "web",
      draft,
      report: found.text.slice(0, 8000),
      sources: found.sources.slice(0, 10),
      // 見つからなかったときに、どこまで調べたかを人が見られるように返す（型式や答えの文はログには出さない）。
      effort: { webSearches: usage.webSearches, opened: found.sources.filter((source) => source.opened).length, fetchFailures: found.fetchFailures },
      model: AI_MODELS.specLookup,
      notice: "AI が調べた値です。必ずメーカーの仕様書と照らしてから保存してください（保存しても「仕様書と未照合」です）。",
    });
  } catch (error) {
    if (error instanceof AiCallError) {
      await settleAiUse(env.DB, usageId, false, addUsage(usage, error.usage), error.kind);
      console.warn(`[spec-lookup:failed] kind=${error.kind} detail=${error.detail ?? "-"}`);
      return json({ error: aiErrorMessage(error.kind) }, { status: error.kind === "refused" || error.kind === "truncated" || error.kind === "unreadable" ? 422 : 503 });
    }
    await settleAiUse(env.DB, usageId, false, usage, "unavailable");
    throw error;
  }
}

// 検索で失敗したときは usage が空、取り出しで失敗したときは usage が検索の分・error.usage が取り出しの分なので、足せばよい。
const addUsage = (a: AiUsage, b: AiUsage): AiUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  webSearches: a.webSearches + b.webSearches,
});
