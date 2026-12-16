// data/builtin-presets.json → migrations/0002_seed_builtin.sql。
// サーバーと同じ検証（worker/spec-schema.ts）に通し、通らない行は入れずに理由を SQL のコメントと画面に出す。
// すべて status = 'unverified'（仕様書と未照合）、source = 'builtin'、created_by = 'system' で入れる。
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { fieldsOf, modelKey, validateSpec } from "../worker/spec-schema.ts";

const root = new URL("..", import.meta.url);
const data = JSON.parse(await readFile(new URL("data/builtin-presets.json", root), "utf8"));
const NOW = "2026-12-16T00:00:00.000Z";
const TABLE = { panel: "panels", pcs: "pcs_models" };
const PREFIX = { panel: "pnl", pcs: "pcs" };

const sql = (value) => {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
};

const lines = [
  "-- 自動生成（scripts/make-seed.mjs）。手で直さない。元は data/builtin-presets.json。",
  "-- 旧版に内蔵していた値を「仕様書と未照合」で入れる。",
];
const excluded = [];
for (const [kind, items] of [["panel", data.panels], ["pcs", data.pcs]]) {
  const seen = new Set();
  for (const item of items) {
    const result = validateSpec(kind, item);
    if (!result.ok) {
      excluded.push(`${kind} ${item.model}: ${result.errors.join(" / ")}`);
      continue;
    }
    const key = modelKey(String(result.values.model));
    if (seen.has(key)) {
      excluded.push(`${kind} ${item.model}: 型式が重複`);
      continue;
    }
    seen.add(key);
    const fields = fieldsOf(kind);
    const id = `${PREFIX[kind]}_${createHash("sha256").update(key).digest("hex").slice(0, 20)}`;
    const columns = ["id", ...fields.map((f) => f.column), "model_key", "status", "source", "source_urls", "note", "version", "created_by", "created_at", "updated_by", "updated_at"];
    const values = [id, ...fields.map((f) => result.values[f.key]), key, "unverified", "builtin", "[]", "旧版の内蔵データ（仕様書と未照合）", 1, "system", NOW, "system", NOW];
    lines.push(`INSERT INTO ${TABLE[kind]} (${columns.join(", ")}) VALUES (${values.map(sql).join(", ")});`);
  }
}
if (excluded.length > 0) {
  lines.splice(2, 0, "-- 値が検証を通らないため入れなかった行（仕様書で確かめて data/builtin-presets.json を直すまで入れない）:", ...excluded.map((line) => `--   ${line}`));
}
await writeFile(fileURLToPath(new URL("migrations/0002_seed_builtin.sql", root)), `${lines.join("\n")}\n`);
console.log(`入れた行: ${lines.filter((l) => l.startsWith("INSERT")).length} / 入れなかった行: ${excluded.length}`);
for (const line of excluded) console.log(`  - ${line}`);
