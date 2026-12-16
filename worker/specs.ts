// パネル・PCS の仕様を D1 で共有する API。
//   GET    /api/presets            一覧（パネル・PCS）
//   POST   /api/panels|pcs         登録（だれでも。状態は「仕様書と未照合」）
//   PUT    /api/panels|pcs/:id     変更（だれでも。仕様値が変われば「未照合」に戻す）
//   POST   /api/panels|pcs/:id/verify  仕様書と照合済みにする（だれでも。だれがいつ確認したかを残す）
//   DELETE /api/panels|pcs/:id     削除（管理者だけ）
//   POST   /api/import             旧版の書き出し JSON をまとめて登録（既にある型式は飛ばす）
// 変更はすべて spec_audit に前後の値を残す。同時編集は version で見分けて 409 にする。
import { json, type RequestContext } from "./http";
import { fieldsOf, modelKey, specChanged, validateSpec, type SpecKind, type SpecMeta, type SpecValues } from "./spec-schema";

export interface SpecEnv {
  DB: D1Database;
}

const TABLE: Record<SpecKind, string> = { panel: "panels", pcs: "pcs_models" };
const ID_PREFIX: Record<SpecKind, string> = { panel: "pnl", pcs: "pcs" };
const LABEL: Record<SpecKind, string> = { panel: "パネル", pcs: "PCS" };
const MAX_BODY_BYTES = 512 * 1024;
const MAX_IMPORT_ITEMS = 500;

type Row = Record<string, unknown>;

export interface SpecItem extends SpecMeta {
  id: string;
  [key: string]: unknown;
}

/** DB の行 → 画面で使う形（キーは画面の名前。空の値は ""）。 */
export function toItem(kind: SpecKind, row: Row): SpecItem {
  const item: SpecItem = {
    id: String(row.id),
    sourceUrls: safeUrls(row.source_urls),
    note: (row.note as string | null) ?? null,
  };
  for (const field of fieldsOf(kind)) {
    const value = row[field.column];
    item[field.key] = value === null || value === undefined ? "" : value;
  }
  Object.assign(item, {
    status: row.status,
    source: row.source,
    version: row.version,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
    verifiedBy: row.verified_by ?? null,
    verifiedAt: row.verified_at ?? null,
  });
  return item;
}

function safeUrls(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(parsed) ? parsed.filter((url): url is string => typeof url === "string") : [];
  } catch {
    return [];
  }
}

function rowValues(kind: SpecKind, row: Row): SpecValues {
  const values: SpecValues = {};
  for (const field of fieldsOf(kind)) values[field.key] = (row[field.column] as string | number | null) ?? null;
  return values;
}

function snapshot(kind: SpecKind, row: Row | null): string | null {
  return row ? JSON.stringify(toItem(kind, row)) : null;
}

async function readBody(request: Request): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) return { ok: false, response: json({ error: "送信データが大きすぎます。" }, { status: 413 }) };
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { ok: false, response: json({ error: "送信データが大きすぎます。" }, { status: 413 }) };
  try {
    const body = JSON.parse(text) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not object");
    return { ok: true, body: body as Record<string, unknown> };
  } catch {
    return { ok: false, response: json({ error: "送信データを読めませんでした。" }, { status: 400 }) };
  }
}

function newId(kind: SpecKind): string {
  return `${ID_PREFIX[kind]}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function insertStatement(db: D1Database, kind: SpecKind, id: string, values: SpecValues, meta: SpecMeta, source: string, userId: string, now: string): D1PreparedStatement {
  const fields = fieldsOf(kind);
  const columns = [
    "id", ...fields.map((field) => field.column), "model_key", "status", "source", "source_urls", "note",
    "version", "created_by", "created_at", "updated_by", "updated_at",
  ];
  const params = [
    id, ...fields.map((field) => values[field.key]), modelKey(String(values.model)), "unverified", source,
    JSON.stringify(meta.sourceUrls), meta.note, 1, userId, now, userId, now,
  ];
  return db.prepare(`INSERT INTO ${TABLE[kind]} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).bind(...params);
}

function auditStatement(db: D1Database, kind: SpecKind, entityId: string, action: string, before: string | null, after: string | null, userId: string, now: string): D1PreparedStatement {
  return db
    .prepare("INSERT INTO spec_audit (entity, entity_id, action, before_json, after_json, user_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(kind, entityId, action, before, after, userId, now);
}

async function findById(db: D1Database, kind: SpecKind, id: string): Promise<Row | null> {
  return db.prepare(`SELECT * FROM ${TABLE[kind]} WHERE id = ?`).bind(id).first<Row>();
}

async function findByKey(db: D1Database, kind: SpecKind, key: string): Promise<Row | null> {
  return db.prepare(`SELECT * FROM ${TABLE[kind]} WHERE model_key = ?`).bind(key).first<Row>();
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

function requireVersion(body: Record<string, unknown>): number | null {
  const version = body.version;
  return typeof version === "number" && Number.isInteger(version) && version >= 1 ? version : null;
}

function conflict(kind: SpecKind, row: Row | null): Response {
  return json(
    { error: "ほかの人が先に変更しました。最新の内容を読み込み直してから、もう一度操作してください。", current: row ? toItem(kind, row) : null },
    { status: 409 },
  );
}

// ---- handlers ----

export async function listPresets(context: RequestContext<SpecEnv>): Promise<Response> {
  const { DB } = context.env;
  const [panels, pcs] = await DB.batch<Row>([
    DB.prepare("SELECT * FROM panels ORDER BY manufacturer, model"),
    DB.prepare("SELECT * FROM pcs_models ORDER BY manufacturer, model"),
  ]);
  return json({
    panels: (panels.results ?? []).map((row) => toItem("panel", row)),
    pcs: (pcs.results ?? []).map((row) => toItem("pcs", row)),
  });
}

export function createSpec(kind: SpecKind) {
  return async (context: RequestContext<SpecEnv>): Promise<Response> => {
    const { DB } = context.env;
    const read = await readBody(context.request);
    if (!read.ok) return read.response;
    const result = validateSpec(kind, read.body);
    if (!result.ok) return json({ error: result.errors.join("\n"), errors: result.errors }, { status: 400 });
    const source = read.body.source === "ai" ? "ai" : "user";

    const existing = await findByKey(DB, kind, modelKey(String(result.values.model)));
    if (existing) {
      return json({ error: `型式「${existing.model}」は登録済みです。`, existing: toItem(kind, existing) }, { status: 409 });
    }
    const id = newId(kind);
    const now = new Date().toISOString();
    try {
      await DB.batch([
        insertStatement(DB, kind, id, result.values, result.meta, source, context.userId, now),
        auditStatement(DB, kind, id, "create", null, JSON.stringify({ ...result.values, ...result.meta, source }), context.userId, now),
      ]);
    } catch (error) {
      if (isUniqueViolation(error)) return json({ error: "同じ型式が登録済みです。" }, { status: 409 });
      throw error;
    }
    const row = await findById(DB, kind, id);
    return json({ item: row ? toItem(kind, row) : null }, { status: 201 });
  };
}

export function updateSpec(kind: SpecKind) {
  return async (context: RequestContext<SpecEnv>): Promise<Response> => {
    const { DB } = context.env;
    const read = await readBody(context.request);
    if (!read.ok) return read.response;
    const version = requireVersion(read.body);
    if (version === null) return json({ error: "version がありません。" }, { status: 400 });
    const before = await findById(DB, kind, context.params.id);
    if (!before) return json({ error: `${LABEL[kind]}が見つかりません。` }, { status: 404 });
    if (before.version !== version) return conflict(kind, before);

    const result = validateSpec(kind, read.body);
    if (!result.ok) return json({ error: result.errors.join("\n"), errors: result.errors }, { status: 400 });
    // 出典・メモを送らなかったときは、今の値を残す。
    const meta: SpecMeta = {
      sourceUrls: read.body.sourceUrls === undefined ? safeUrls(before.source_urls) : result.meta.sourceUrls,
      note: read.body.note === undefined ? ((before.note as string | null) ?? null) : result.meta.note,
    };
    const changed = specChanged(kind, rowValues(kind, before), result.values);
    const now = new Date().toISOString();
    const fields = fieldsOf(kind);
    const assignments = [
      ...fields.map((field) => `${field.column} = ?`),
      "model_key = ?", "source_urls = ?", "note = ?", "version = version + 1", "updated_by = ?", "updated_at = ?",
      // 仕様値が変わったら、仕様書と未照合に戻し、値の出どころを「利用者の入力」にする。
      ...(changed ? ["status = 'unverified'", "verified_by = NULL", "verified_at = NULL", "source = 'user'"] : []),
    ];
    const params = [
      ...fields.map((field) => result.values[field.key]),
      modelKey(String(result.values.model)), JSON.stringify(meta.sourceUrls), meta.note, context.userId, now,
      context.params.id, version,
    ];
    let outcome: D1Result;
    try {
      outcome = await DB.prepare(`UPDATE ${TABLE[kind]} SET ${assignments.join(", ")} WHERE id = ? AND version = ?`).bind(...params).run();
    } catch (error) {
      if (isUniqueViolation(error)) return json({ error: "同じ型式が別に登録済みです。" }, { status: 409 });
      throw error;
    }
    if (!outcome.meta.changes) return conflict(kind, await findById(DB, kind, context.params.id));
    const after = await findById(DB, kind, context.params.id);
    await auditStatement(DB, kind, context.params.id, "update", snapshot(kind, before), snapshot(kind, after), context.userId, now).run();
    return json({ item: after ? toItem(kind, after) : null, statusReset: changed && before.status === "verified" });
  };
}

export function verifySpec(kind: SpecKind) {
  return async (context: RequestContext<SpecEnv>): Promise<Response> => {
    const { DB } = context.env;
    const read = await readBody(context.request);
    if (!read.ok) return read.response;
    const version = requireVersion(read.body);
    if (version === null) return json({ error: "version がありません。" }, { status: 400 });
    const before = await findById(DB, kind, context.params.id);
    if (!before) return json({ error: `${LABEL[kind]}が見つかりません。` }, { status: 404 });
    if (before.version !== version) return conflict(kind, before);
    // 古い行でも、今の検証を通らない値は確認済みにさせない。
    const check = validateSpec(kind, { ...toItem(kind, before), sourceUrls: undefined, note: undefined });
    if (!check.ok) return json({ error: `値に問題があるため確認済みにできません。\n${check.errors.join("\n")}`, errors: check.errors }, { status: 400 });
    const now = new Date().toISOString();
    const outcome = await DB.prepare(
      `UPDATE ${TABLE[kind]} SET status = 'verified', verified_by = ?, verified_at = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ? AND version = ?`,
    ).bind(context.userId, now, context.userId, now, context.params.id, version).run();
    if (!outcome.meta.changes) return conflict(kind, await findById(DB, kind, context.params.id));
    const after = await findById(DB, kind, context.params.id);
    await auditStatement(DB, kind, context.params.id, "verify", snapshot(kind, before), snapshot(kind, after), context.userId, now).run();
    return json({ item: after ? toItem(kind, after) : null });
  };
}

export function deleteSpec(kind: SpecKind) {
  return async (context: RequestContext<SpecEnv>): Promise<Response> => {
    if (!context.isAdmin) return json({ error: "削除は管理者だけができます。" }, { status: 403 });
    const { DB } = context.env;
    const before = await findById(DB, kind, context.params.id);
    if (!before) return json({ error: `${LABEL[kind]}が見つかりません。` }, { status: 404 });
    const now = new Date().toISOString();
    await DB.batch([
      DB.prepare(`DELETE FROM ${TABLE[kind]} WHERE id = ?`).bind(context.params.id),
      auditStatement(DB, kind, context.params.id, "delete", snapshot(kind, before), null, context.userId, now),
    ]);
    return json({ deleted: context.params.id });
  };
}

/** 旧版（ブラウザ保存）の書き出し JSON を登録する。既にある型式・値が不正なものは飛ばして理由を返す。 */
export async function importSpecs(context: RequestContext<SpecEnv>): Promise<Response> {
  const { DB } = context.env;
  const read = await readBody(context.request);
  if (!read.ok) return read.response;
  const pick = (...keys: string[]): unknown[] => {
    for (const key of keys) if (Array.isArray(read.body[key])) return read.body[key] as unknown[];
    return [];
  };
  const groups: [SpecKind, unknown[]][] = [
    ["panel", pick("panelPresets", "panels")],
    ["pcs", pick("pcsPresets", "pcs")],
  ];
  if (groups.every(([, items]) => items.length === 0)) return json({ error: "取り込める項目がありません。" }, { status: 400 });
  if (groups.some(([, items]) => items.length > MAX_IMPORT_ITEMS)) {
    return json({ error: `一度に取り込めるのは種類ごとに${MAX_IMPORT_ITEMS}件までです。` }, { status: 400 });
  }

  const now = new Date().toISOString();
  const added: Record<SpecKind, number> = { panel: 0, pcs: 0 };
  const skipped: { kind: SpecKind; model: string; reason: string }[] = [];
  for (const [kind, items] of groups) {
    const existingKeys = new Set(
      ((await DB.prepare(`SELECT model_key FROM ${TABLE[kind]}`).all<{ model_key: string }>()).results ?? []).map((row) => row.model_key),
    );
    const statements: D1PreparedStatement[] = [];
    for (const raw of items) {
      const model = raw && typeof raw === "object" && typeof (raw as Row).model === "string" ? String((raw as Row).model) : "(型式なし)";
      // 旧版の書き出しには出典・メモは無い。取り込みでは仕様値だけを見る。
      const result = validateSpec(kind, { ...(raw as Row), sourceUrls: undefined, note: undefined });
      if (!result.ok) {
        skipped.push({ kind, model, reason: result.errors.join(" ") });
        continue;
      }
      const key = modelKey(String(result.values.model));
      if (existingKeys.has(key)) {
        skipped.push({ kind, model, reason: "登録済みの型式" });
        continue;
      }
      existingKeys.add(key);
      const id = newId(kind);
      statements.push(
        insertStatement(DB, kind, id, result.values, { sourceUrls: [], note: "旧版の書き出しJSONから取り込み" }, "user", context.userId, now),
        auditStatement(DB, kind, id, "import", null, JSON.stringify(result.values), context.userId, now),
      );
      added[kind] += 1;
    }
    if (statements.length > 0) await DB.batch(statements);
  }
  return json({ added, skipped });
}
