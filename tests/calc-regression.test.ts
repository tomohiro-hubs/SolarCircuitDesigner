// 計算の回帰テスト。2026-12-16 時点の内蔵パネル63件 × PCS9件 × 条件2通りで calculateDesign の結果を求め、
// 組み合わせごとの要約（SHA-256 の先頭16桁）が基準と同じかを確かめる。
// 画面の読み込み方（CDN → ビルド）や D1 化で、計算そのものが変わっていないことの証明に使う。
//
// 計算を意図して変えたときだけ、基準を作り直す:  UPDATE_CALC_BASELINE=1 npx vitest run tests/calc-regression.test.ts
// 作り直したら、差が出た組み合わせが意図どおりかを確かめてからコミットする。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadApp } from "./helpers/load-app";

const fixtures = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/presets-2026-12-16.json", import.meta.url)), "utf8")) as {
  panels: Record<string, unknown>[];
  pcs: Record<string, unknown>[];
};
const baselinePath = fileURLToPath(new URL("./fixtures/calc-baseline.json", import.meta.url));

const CONDITIONS = [
  { minTemperature: -10, targetOverloadRatio: 145, manualSeriesCount: 0 },
  { minTemperature: -20, targetOverloadRatio: 120, manualSeriesCount: 0 },
];

function digestAll(): Record<string, string> {
  const { calculateDesign } = loadApp();
  const out: Record<string, string> = {};
  for (const panel of fixtures.panels) {
    for (const pcs of fixtures.pcs) {
      CONDITIONS.forEach((condition, index) => {
        const result = calculateDesign(
          { ...panel, moduleCount: 360 },
          [{ ...pcs, id: "PCS1" }, { ...pcs, id: "PCS2" }],
          condition,
          null,
        );
        const text = JSON.stringify({ a: result.assignments, s: result.summaries, w: result.globalWarnings, o: result.totalOverloadRatio });
        out[`${panel.model}|${pcs.model}|${index}`] = createHash("sha256").update(text).digest("hex").slice(0, 16);
      });
    }
  }
  return out;
}

describe("計算の回帰（内蔵パネル × PCS）", () => {
  it("基準と同じ結果になる", () => {
    const current = digestAll();
    expect(Object.keys(current).length).toBe(fixtures.panels.length * fixtures.pcs.length * CONDITIONS.length);
    if (process.env.UPDATE_CALC_BASELINE === "1" || !existsSync(baselinePath)) {
      writeFileSync(baselinePath, `${JSON.stringify(current, null, 1)}\n`);
      return;
    }
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, string>;
    const changed = Object.keys(baseline).filter((key) => baseline[key] !== current[key]);
    expect(changed).toEqual([]);
  });
});

describe("危ないパネル値では直列数を出さない", () => {
  const pcs = { ...fixtures.pcs[0], id: "PCS1" };
  const base = fixtures.panels.find((panel) => panel.model === "CS6W-570TB-AG")!;
  const condition = { minTemperature: -10, targetOverloadRatio: 145, manualSeriesCount: 0 };
  const usedSeries = (result: { assignments: unknown[] }) =>
    (result.assignments as { stringDesign?: { seriesModules: number } | null }[]).filter((a) => (a.stringDesign?.seriesModules ?? 0) > 0).length;

  for (const [label, override] of [
    ["Voc 係数が正", { tempCoeffVoc: 0.25 }],
    ["Voc 係数が 0", { tempCoeffVoc: 0 }],
    ["Voc 係数が未入力", { tempCoeffVoc: "" }],
    ["Vmp が Voc 以上", { vmp: 60 }],
    ["Imp が Isc 以上", { imp: 20 }],
  ] as const) {
    it(`${label}: 自動・全体手動・PCSごとの手動のどれでも 0 回路`, () => {
      const { calculateDesign, validatePanelSafety } = loadApp();
      const panel = { ...base, ...override, moduleCount: 400 };
      expect(validatePanelSafety(panel).length).toBeGreaterThan(0);
      expect(usedSeries(calculateDesign(panel, [pcs], condition, null))).toBe(0);
      expect(usedSeries(calculateDesign(panel, [pcs], { ...condition, manualSeriesCount: 23 }, null))).toBe(0);
      const manualPcs = { ...pcs, manualCircuitEnabled: true, manualSeriesModules: 23, manualParallelCount: 10 };
      expect(usedSeries(calculateDesign(panel, [manualPcs], condition, null))).toBe(0);
    });
  }

  it("正常なパネルは計算できる", () => {
    const { calculateDesign, validatePanelSafety } = loadApp();
    const panel = { ...base, moduleCount: 400 };
    expect(validatePanelSafety(panel)).toEqual([]);
    expect(usedSeries(calculateDesign(panel, [pcs], condition, null))).toBeGreaterThan(0);
  });
});
