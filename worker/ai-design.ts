// POST /api/ai-design  AI自動設計。
// 割付はサーバーの決定アルゴリズム（src/logic/assignmentUtils）が確定させ、Claude は「考察・注意点・結論」の文章だけを書く。
// Claude が使えない（キーが無い・回数の上限・失敗）ときは、決まった文章で答える（割付そのものは同じ）。
// 旧版の Pages Functions（functions/api/ai-design.ts。OpenAI）から移した。入力の検証は旧版と同じ。
import {
  computeDeterministicAiAssignments,
  convertAiAssignmentsToCircuitAssignments,
  diagnoseUnusablePcs,
  summarizeAssignments,
  validateAiAssignments,
} from "../src/logic/assignmentUtils";
import type { AiDesignRequest, DesignResult } from "../src/types";
import {
  AI_EFFORT, AI_MODELS, AiCallError, ZERO_USAGE, callStructured, dailyLimit, reserveAiUse, resolveAnthropicKey, settleAiUse, type AiEnv,
} from "./ai";
import { json, type RequestContext } from "./http";
import type { SpecEnv } from "./specs";

export interface AiDesignEnv extends AiEnv, SpecEnv {
  /** 1人あたり直近24時間に考察文を AI に書かせる回数（既定 50。超えたら決まった文章）。 */
  AI_DESIGN_DAILY_LIMIT?: string;
}

const MAX_PCS_COUNT = 50;
const MAX_TOTAL_CIRCUITS = 1024;
const MAX_BODY_BYTES = 1024 * 1024;

const commentarySchema = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "reasoning", "warnings"],
  properties: {
    summary: { type: "string" },
    reasoning: { type: "array", items: { type: "string" } },
    warnings: { type: "array", items: { type: "string" } },
  },
} as const;

// 数値 or 数値文字列("200"など)を number に変換。空・非数は NaN。
function coerceNum(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
}

const PANEL_LABELS: Record<string, string> = {
  voc: "パネル Voc(開放電圧)",
  vmp: "パネル Vmp(動作電圧)",
  isc: "パネル Isc(短絡電流)",
  imp: "パネル Imp(動作電流)",
  pmax: "パネル Pmax(定格出力)",
  tempCoeffVoc: "パネル 温度係数(Voc)",
  moduleCount: "パネル総数",
};
const CONDITION_LABELS: Record<string, string> = {
  minTemperature: "想定最低気温",
  targetOverloadRatio: "目標過積載率",
};
const PCS_LABELS: Record<string, string> = {
  ratedPower: "定格出力",
  totalCircuits: "回路数",
  mpptCount: "MPPT数",
  startupVoltage: "起動電圧",
  mpptMinVoltage: "MPPT下限電圧",
  mpptMaxVoltage: "MPPT上限電圧",
  maxInputVoltage: "最大入力電圧",
  maxInputCurrentPerCircuit: "最大入力電流/回路",
  maxIscPerCircuit: "最大短絡電流/回路",
  maxIscTotal: "最大短絡電流/PCS合計",
};

// 入力を検証しつつ数値へ正規化する。問題があれば「どの項目が原因か」を示すメッセージを返す（正常なら null）。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function validateAndNormalize(body: any): string | null {
  if (!body || typeof body !== "object") return "入力データがありません。";
  if (!body.panel || !body.condition || !Array.isArray(body.pcsList) || !body.baselineResult) {
    return "パネル・設置条件・PCS・ベースライン結果のいずれかが不足しています。";
  }
  if (body.pcsList.length === 0 || body.pcsList.length > MAX_PCS_COUNT) {
    return `PCSの台数が不正です（1〜${MAX_PCS_COUNT}台）。`;
  }
  const panel = body.panel;
  const condition = body.condition;
  for (const key of Object.keys(PANEL_LABELS)) {
    const n = coerceNum(panel[key]);
    if (!Number.isFinite(n)) return `${PANEL_LABELS[key]} の値を入力してください。`;
    panel[key] = n;
  }
  // Voc の温度係数が 0 以上だと低温時の開放電圧が過小になり、最大入力電圧を超える直列数を出してしまう。
  if (panel.tempCoeffVoc >= 0) return "パネル 温度係数(Voc) は負の値で入力してください（仕様書で確認）。";
  if (panel.vmp >= panel.voc) return "パネル Vmp(動作電圧) が Voc(開放電圧) 以上です。仕様書の値を確認してください。";
  if (panel.imp >= panel.isc) return "パネル Imp(動作電流) が Isc(短絡電流) 以上です。仕様書の値を確認してください。";
  // tempCoeffIsc はサーバーの割付計算では未使用。未入力なら 0 とみなす。
  panel.tempCoeffIsc = Number.isFinite(coerceNum(panel.tempCoeffIsc)) ? coerceNum(panel.tempCoeffIsc) : 0;

  for (const key of Object.keys(CONDITION_LABELS)) {
    const n = coerceNum(condition[key]);
    if (!Number.isFinite(n)) return `${CONDITION_LABELS[key]} の値を入力してください。`;
    condition[key] = n;
  }

  let totalCircuits = 0;
  for (const pcs of body.pcsList) {
    if (!pcs || typeof pcs.id !== "string") return "PCSのIDが不正です。";
    for (const key of Object.keys(PCS_LABELS)) {
      const n = coerceNum(pcs[key]);
      if (!Number.isFinite(n)) return `${pcs.id} の「${PCS_LABELS[key]}」を入力してください。`;
      if ((key === "maxIscTotal" || key === "totalCircuits" || key === "ratedPower") && n <= 0) {
        return `${pcs.id} の「${PCS_LABELS[key]}」は0より大きい値を入力してください。`;
      }
      pcs[key] = n;
    }
    totalCircuits += pcs.totalCircuits;
  }
  if (totalCircuits <= 0 || totalCircuits > MAX_TOTAL_CIRCUITS) {
    return `回路数の合計が不正です（1〜${MAX_TOTAL_CIRCUITS}）。`;
  }
  return null;
}

type Commentary = { summary: string; reasoning: string[]; warnings: string[] };

// 決定アルゴリズムの割付結果から、AI に渡す事実の文を作る。
function buildDesignFacts(body: AiDesignRequest, result: DesignResult, remainingModules: number): string {
  const { panel, condition } = body;
  const lines = result.summaries.map(
    (s) => `- ${s.pcsId}: 使用回路${s.usedCircuits} / 割当${s.totalModulesAssigned}枚 / PV ${s.pvCapacityKw.toFixed(1)}kW / 過積載率 ${s.overloadRatio.toFixed(1)}%`,
  );
  return [
    `総パネル ${panel.moduleCount}枚 / 目標過積載率 ${condition.targetOverloadRatio}% / 最低温度 ${condition.minTemperature}℃`,
    `全体: PV ${result.totalPvCapacityKw.toFixed(1)}kW / PCS ${result.totalPcsCapacityKw.toFixed(1)}kW / 総過積載率 ${result.totalOverloadRatio.toFixed(1)}%`,
    `未配置(残)パネル: ${remainingModules}枚`,
    "PCSごと:",
    ...lines,
  ].join("\n");
}

// 決まった考察文（AI が使えない場合）。
function deterministicCommentary(body: AiDesignRequest, result: DesignResult, remainingModules: number): Commentary {
  const { condition } = body;
  const summary =
    `全${body.panel.moduleCount}枚中 ${body.panel.moduleCount - remainingModules}枚を割り付けました` +
    `（総過積載率 ${result.totalOverloadRatio.toFixed(1)}%、目標 ${condition.targetOverloadRatio}%）。` +
    (remainingModules > 0 ? ` 制約上どうしても入らない ${remainingModules}枚が残っています。` : " 全パネルを配置できました。");
  const reasoning = [
    "MPPTは2回路1組として、両回路を使う組は直列数を揃えています。",
    "各回路の直列数は電圧・電流制約の許容範囲内に収め、1〜2枚の極小構成は作っていません。",
    `過積載率が目標(${condition.targetOverloadRatio}%)に近づくよう、定格容量に応じてPCS間へ配分しています。`,
  ];
  const warnings = [...result.globalWarnings];
  result.summaries.forEach((s) => warnings.push(...s.warnings));
  return { summary, reasoning, warnings: Array.from(new Set(warnings)) };
}

const COMMENTARY_SYSTEM = [
  "あなたは太陽光発電所の回路設計をレビューするエンジニアです。",
  "渡されるのは「決定的アルゴリズムが確定させた回路割付の結果」です。割付は既に確定しており、変更しません。",
  "この結果に対する日本語の「考察(reasoning)」と「注意点(warnings)」、および一文の「結論(summary)」だけを述べてください。",
  "数値や割付そのものを作り直さず、与えられた事実に基づいて簡潔に説明・評価してください。",
].join("\n");

function isCommentary(value: unknown): value is Commentary {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const strings = (items: unknown) => Array.isArray(items) && items.every((item) => typeof item === "string");
  return typeof v.summary === "string" && strings(v.reasoning) && strings(v.warnings);
}

/** Claude に考察文を書かせる。使えないときは null（呼び出し側で決まった文章にする）。 */
async function requestCommentary(context: RequestContext<AiDesignEnv>, facts: string): Promise<Commentary | null> {
  const { env, userId } = context;
  const key = await resolveAnthropicKey(env);
  if (!key) return null;
  const usageId = await reserveAiUse(env.DB, userId, "design_commentary", AI_MODELS.designCommentary, dailyLimit(env.AI_DESIGN_DAILY_LIMIT, 50));
  if (usageId === null) return null;
  try {
    const { value, usage } = await callStructured(env, key.key, {
      model: AI_MODELS.designCommentary, effort: AI_EFFORT.designCommentary, system: COMMENTARY_SYSTEM,
      user: `【確定した設計の事実】\n${facts}`, schema: commentarySchema, maxTokens: 8000, timeoutMs: 90_000,
    });
    if (!isCommentary(value)) {
      await settleAiUse(env.DB, usageId, false, usage, "unreadable");
      return null;
    }
    await settleAiUse(env.DB, usageId, true, usage, null);
    return { summary: value.summary.slice(0, 2000), reasoning: value.reasoning.slice(0, 20), warnings: value.warnings.slice(0, 30) };
  } catch (error) {
    const kind = error instanceof AiCallError ? error.kind : "unavailable";
    await settleAiUse(env.DB, usageId, false, error instanceof AiCallError ? error.usage : ZERO_USAGE, kind);
    console.warn(`[ai-design:commentary-failed] kind=${kind} detail=${error instanceof AiCallError ? error.detail ?? "-" : "-"}`);
    return null;
  }
}

export async function aiDesign(context: RequestContext<AiDesignEnv>): Promise<Response> {
  const text = await context.request.text();
  if (text.length > MAX_BODY_BYTES) return json({ error: "送信データが大きすぎます。" }, { status: 413 });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "JSON の読み取りに失敗しました。" }, { status: 400 });
  }
  const validationError = validateAndNormalize(body);
  if (validationError) return json({ error: validationError }, { status: 400 });

  // 電圧の狙い（再検討ボタン用）: 'high' | 'normal' | 'low'。既定は 'normal'。
  const voltagePreference: "high" | "normal" | "low" =
    body.voltagePreference === "high" || body.voltagePreference === "low" ? body.voltagePreference : "normal";

  // 1. 割付は決定アルゴリズムで確定（全パネル配置・制約遵守）
  const assignments = computeDeterministicAiAssignments(body.panel, body.pcsList, body.condition, voltagePreference);

  // 1b. 1枚も割り付けられない場合は、その理由を明示して返す
  if (assignments.length === 0) {
    const reasons = diagnoseUnusablePcs(body.panel, body.pcsList, body.condition);
    return json(
      {
        error: "この構成では有効な回路割付ができませんでした。パネルとPCSの仕様（電流・電圧の上限）をご確認ください。",
        details: reasons.length > 0 ? reasons : ["すべてのPCSで割付可能な回路がありませんでした。"],
      },
      { status: 422 },
    );
  }

  // 2. 念のため制約検証（アルゴリズムが正しければ空）
  const validationErrors = validateAiAssignments(body.panel, body.pcsList, body.condition, assignments);
  if (validationErrors.length > 0) {
    return json({ error: "割付結果が制約を満たしませんでした。", details: validationErrors }, { status: 422 });
  }

  // 3. 割付結果を集計し、残枚数を算出
  const circuitAssignments = convertAiAssignmentsToCircuitAssignments(body.panel, body.pcsList, body.condition, assignments);
  const result = summarizeAssignments(body.panel, body.pcsList, body.condition, circuitAssignments);
  const placed = assignments.reduce((sum, a) => sum + a.seriesModules, 0);
  const remainingModules = body.panel.moduleCount - placed;

  // 4. 考察文は Claude に依頼（使えないときは決まった文章）
  const aiCommentary = await requestCommentary(context, buildDesignFacts(body, result, remainingModules));
  const commentary = aiCommentary ?? deterministicCommentary(body, result, remainingModules);

  return json({
    suggestion: { ...commentary, assignments },
    model: aiCommentary ? AI_MODELS.designCommentary : null,
    voltagePreference,
  });
}
