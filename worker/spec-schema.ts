// パネル・PCS の仕様値の定義と検証（サーバーの正）。DB の CHECK（migrations/0001_specs.sql）より厳しめに見る。
// 値は直列数・電流の安全計算に直結する。とくにパネルの Voc 温度係数は必ず負。

export type SpecKind = "panel" | "pcs";

interface FieldDef {
  key: string;
  column: string;
  label: string;
  kind: "text" | "number" | "integer";
  required: boolean;
  /** 単独の範囲（両端を含むかは inclusive で決める）。 */
  min?: number;
  max?: number;
  minExclusive?: boolean;
  maxExclusive?: boolean;
}

const text = (key: string, column: string, label: string): FieldDef => ({ key, column, label, kind: "text", required: true });

export const PANEL_FIELDS: FieldDef[] = [
  text("manufacturer", "manufacturer", "メーカー"),
  text("model", "model", "型式"),
  { key: "pmax", column: "pmax", label: "Pmax", kind: "number", required: true, min: 0, minExclusive: true, max: 2000 },
  { key: "voc", column: "voc", label: "Voc", kind: "number", required: true, min: 0, minExclusive: true, max: 200 },
  { key: "vmp", column: "vmp", label: "Vmp", kind: "number", required: true, min: 0, minExclusive: true, max: 200 },
  { key: "isc", column: "isc", label: "Isc", kind: "number", required: true, min: 0, minExclusive: true, max: 50 },
  { key: "imp", column: "imp", label: "Imp", kind: "number", required: true, min: 0, minExclusive: true, max: 50 },
  { key: "tempCoeffVoc", column: "temp_coeff_voc", label: "温度係数(Voc)", kind: "number", required: true, min: -1, minExclusive: true, max: 0, maxExclusive: true },
  { key: "tempCoeffIsc", column: "temp_coeff_isc", label: "温度係数(Isc)", kind: "number", required: false, min: 0, max: 0.2 },
  { key: "tempCoeffPmax", column: "temp_coeff_pmax", label: "温度係数(Pmax)", kind: "number", required: false, min: -1, minExclusive: true, max: 0, maxExclusive: true },
];

export const PCS_FIELDS: FieldDef[] = [
  text("manufacturer", "manufacturer", "メーカー"),
  text("model", "model", "型式"),
  { key: "ratedPower", column: "rated_power", label: "定格出力(W)", kind: "number", required: true, min: 0, minExclusive: true, max: 10_000_000 },
  { key: "efficiency", column: "efficiency", label: "変換効率", kind: "number", required: false, min: 0, minExclusive: true, max: 100 },
  { key: "totalCircuits", column: "total_circuits", label: "回路数", kind: "integer", required: true, min: 1, max: 64 },
  { key: "mpptCount", column: "mppt_count", label: "MPPT数", kind: "integer", required: true, min: 1, max: 64 },
  { key: "ratedInputVoltage", column: "rated_input_voltage", label: "定格入力電圧", kind: "number", required: false, min: 0, minExclusive: true, max: 2000 },
  { key: "startupVoltage", column: "startup_voltage", label: "起動電圧", kind: "number", required: false, min: 0, minExclusive: true, max: 2000 },
  { key: "mpptMinVoltage", column: "mppt_min_voltage", label: "MPPT下限", kind: "number", required: true, min: 0, minExclusive: true, max: 2000 },
  { key: "mpptMaxVoltage", column: "mppt_max_voltage", label: "MPPT上限", kind: "number", required: true, min: 0, minExclusive: true, max: 2000 },
  { key: "maxInputVoltage", column: "max_input_voltage", label: "最大入力電圧", kind: "number", required: true, min: 0, minExclusive: true, max: 2000 },
  { key: "maxInputCurrentPerCircuit", column: "max_input_current_per_circuit", label: "最大入力電流/回路", kind: "number", required: true, min: 0, minExclusive: true, max: 100 },
  { key: "maxIscPerCircuit", column: "max_isc_per_circuit", label: "最大短絡電流/回路", kind: "number", required: true, min: 0, minExclusive: true, max: 100 },
  { key: "maxIscTotal", column: "max_isc_total", label: "最大短絡電流/PCS合計", kind: "number", required: true, min: 0, minExclusive: true, max: 10_000 },
];

export function fieldsOf(kind: SpecKind): FieldDef[] {
  return kind === "panel" ? PANEL_FIELDS : PCS_FIELDS;
}

export type SpecValues = Record<string, string | number | null>;

export interface SpecMeta {
  sourceUrls: string[];
  note: string | null;
}

/** 型式の重複を見る鍵。全角半角（NFKC）・大文字小文字・空白の違いを同じとみなす。 */
export function modelKey(model: string): string {
  return model.normalize("NFKC").toUpperCase().replace(/\s+/gu, "");
}

function parseNumber(raw: unknown): number | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    const trimmed = raw.normalize("NFKC").trim();
    if (trimmed === "") return null;
    const value = Number(trimmed);
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  return undefined;
}

function inRange(field: FieldDef, value: number): boolean {
  if (field.min !== undefined && (field.minExclusive ? value <= field.min : value < field.min)) return false;
  if (field.max !== undefined && (field.maxExclusive ? value >= field.max : value > field.max)) return false;
  return true;
}

function rangeText(field: FieldDef): string {
  const low = field.min === undefined ? "" : `${field.min}${field.minExclusive ? "より大きく" : "以上"}`;
  const high = field.max === undefined ? "" : `${field.max}${field.maxExclusive ? "未満" : "以下"}`;
  return [low, high].filter(Boolean).join("・");
}

export type Validation =
  | { ok: true; values: SpecValues; meta: SpecMeta }
  | { ok: false; errors: string[] };

/** 入力（画面の文字列でも数値でもよい）を検証し、DB に入れる値にそろえる。 */
export function validateSpec(kind: SpecKind, input: unknown): Validation {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, errors: ["入力がありません。"] };
  const body = input as Record<string, unknown>;
  const errors: string[] = [];
  const values: SpecValues = {};

  for (const field of fieldsOf(kind)) {
    const raw = body[field.key];
    if (field.kind === "text") {
      const value = typeof raw === "string" ? raw.normalize("NFKC").trim().replace(/\s+/gu, " ") : "";
      if (!value) errors.push(`${field.label}を入力してください。`);
      else if (value.length > 100) errors.push(`${field.label}は100文字以内にしてください。`);
      values[field.key] = value;
      continue;
    }
    const value = parseNumber(raw);
    if (value === undefined) {
      errors.push(`${field.label}は数値で入力してください。`);
      continue;
    }
    if (value === null) {
      if (field.required) errors.push(`${field.label}を入力してください。`);
      values[field.key] = null;
      continue;
    }
    if (field.kind === "integer" && !Number.isInteger(value)) {
      errors.push(`${field.label}は整数で入力してください。`);
      continue;
    }
    if (!inRange(field, value)) {
      errors.push(`${field.label}は${rangeText(field)}の値にしてください（入力: ${value}）。`);
      continue;
    }
    values[field.key] = value;
  }

  if (errors.length === 0) errors.push(...(kind === "panel" ? crossCheckPanel(values) : crossCheckPcs(values)));

  const meta = parseMeta(body, errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, values, meta };
}

function crossCheckPanel(v: SpecValues): string[] {
  const errors: string[] = [];
  const [pmax, voc, vmp, isc, imp] = [v.pmax, v.voc, v.vmp, v.isc, v.imp] as number[];
  if (vmp >= voc) errors.push(`Vmp(${vmp}V)は Voc(${voc}V)より小さいはずです。仕様書を確認してください。`);
  if (imp >= isc) errors.push(`Imp(${imp}A)は Isc(${isc}A)より小さいはずです。仕様書を確認してください。`);
  // Vmp × Imp は Pmax とほぼ同じになる（仕様書の丸めで 1% 前後）。3% を超えて違えば、どれかの値の取り違え。
  const product = vmp * imp;
  if (Math.abs(product / pmax - 1) > 0.03) {
    errors.push(`Vmp × Imp（${product.toFixed(1)}W）が Pmax（${pmax}W）と3%以上違います。値の取り違えがないか仕様書を確認してください。`);
  }
  return errors;
}

function crossCheckPcs(v: SpecValues): string[] {
  const errors: string[] = [];
  const n = (key: string) => v[key] as number;
  if (n("mpptCount") > n("totalCircuits")) errors.push("MPPT数は回路数以下にしてください。");
  if (n("mpptMaxVoltage") <= n("mpptMinVoltage")) errors.push("MPPT上限はMPPT下限より大きくしてください。");
  if (n("maxInputVoltage") < n("mpptMaxVoltage")) errors.push("最大入力電圧はMPPT上限以上のはずです。仕様書を確認してください。");
  if (v.startupVoltage !== null && n("startupVoltage") > n("maxInputVoltage")) errors.push("起動電圧が最大入力電圧を超えています。");
  if (v.ratedInputVoltage !== null && n("ratedInputVoltage") > n("maxInputVoltage")) errors.push("定格入力電圧が最大入力電圧を超えています。");
  return errors;
}

function parseMeta(body: Record<string, unknown>, errors: string[]): SpecMeta {
  const urls: string[] = [];
  const rawUrls = body.sourceUrls;
  if (rawUrls !== undefined && rawUrls !== null) {
    if (!Array.isArray(rawUrls) || rawUrls.length > 10) {
      errors.push("出典URLは10件までの一覧にしてください。");
    } else {
      for (const raw of rawUrls) {
        if (typeof raw !== "string" || raw.length > 500) {
          errors.push("出典URLの形が不正です。");
          continue;
        }
        try {
          const url = new URL(raw);
          if (url.protocol !== "https:") throw new Error("not https");
          if (!urls.includes(url.href)) urls.push(url.href);
        } catch {
          errors.push(`出典URLは https の URL にしてください（${raw.slice(0, 80)}）。`);
        }
      }
    }
  }
  let note: string | null = null;
  if (body.note !== undefined && body.note !== null && body.note !== "") {
    if (typeof body.note !== "string" || body.note.length > 2000) errors.push("メモは2000文字以内にしてください。");
    else note = body.note.trim() || null;
  }
  return { sourceUrls: urls, note };
}

/** 仕様値（メタ情報を除く）が変わったか。変われば「仕様書と未照合」に戻す。 */
export function specChanged(kind: SpecKind, before: SpecValues, after: SpecValues): boolean {
  return fieldsOf(kind).some((field) => (before[field.key] ?? null) !== (after[field.key] ?? null));
}
