// パネル・PCS の仕様値の検証（サーバーの正）。
import { describe, expect, it } from "vitest";
import { modelKey, specChanged, validateSpec } from "../worker/spec-schema";

const goodPanel = {
  manufacturer: "カナディアンソーラージャパン", model: "CS6W-570TB-AG",
  pmax: 570, voc: 51.8, vmp: 42.7, isc: 13.81, imp: 13.35,
  tempCoeffVoc: -0.25, tempCoeffIsc: 0.05, tempCoeffPmax: -0.29,
};

const goodPcs = {
  manufacturer: "ファーウェイ", model: "SUN2000-111KTL-NHM0", ratedPower: 111100, efficiency: 98.8,
  totalCircuits: 20, mpptCount: 10, ratedInputVoltage: 670, startupVoltage: 200, maxInputVoltage: 1100,
  mpptMinVoltage: 200, mpptMaxVoltage: 1000, maxInputCurrentPerCircuit: 26, maxIscPerCircuit: 40, maxIscTotal: 800,
};

describe("パネルの検証", () => {
  it("正しい値は通り、画面の文字列も数値にそろえる", () => {
    const result = validateSpec("panel", { ...goodPanel, voc: "51.8", tempCoeffIsc: "" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.values.voc).toBe(51.8);
      expect(result.values.tempCoeffIsc).toBeNull();
    }
  });

  it.each([
    ["Voc 係数が正", { tempCoeffVoc: 0.25 }],
    ["Voc 係数が 0", { tempCoeffVoc: 0 }],
    ["Voc 係数が空", { tempCoeffVoc: "" }],
    ["Voc 係数が %ではなく小数で入っている", { tempCoeffVoc: -1.5 }],
    ["Vmp が Voc 以上", { vmp: 51.8 }],
    ["Imp が Isc 以上", { imp: 13.81 }],
    ["Vmp×Imp が Pmax と大きく違う", { pmax: 710 }],
    ["Isc 係数が桁違い", { tempCoeffIsc: 0.36 }],
    ["数値でない", { isc: "abc" }],
    ["型式が空", { model: "  " }],
  ])("%s は通さない", (_label, override) => {
    expect(validateSpec("panel", { ...goodPanel, ...override }).ok).toBe(false);
  });

  it("出典URLは https だけ", () => {
    expect(validateSpec("panel", { ...goodPanel, sourceUrls: ["http://example.com/a.pdf"] }).ok).toBe(false);
    const ok = validateSpec("panel", { ...goodPanel, sourceUrls: ["https://example.com/a.pdf"] });
    expect(ok.ok && ok.meta.sourceUrls).toEqual(["https://example.com/a.pdf"]);
  });

  it("仕様値が変わったかどうか", () => {
    const a = validateSpec("panel", goodPanel);
    const b = validateSpec("panel", { ...goodPanel, note: "メモだけ変更" });
    const c = validateSpec("panel", { ...goodPanel, tempCoeffVoc: -0.26 });
    if (!a.ok || !b.ok || !c.ok) throw new Error("前提が崩れた");
    expect(specChanged("panel", a.values, b.values)).toBe(false);
    expect(specChanged("panel", a.values, c.values)).toBe(true);
  });
});

describe("PCS の検証", () => {
  it("正しい値は通る", () => {
    expect(validateSpec("pcs", goodPcs).ok).toBe(true);
  });

  it.each([
    ["MPPT数が回路数より多い", { mpptCount: 21 }],
    ["最大入力電圧が MPPT 上限より小さい", { maxInputVoltage: 900 }],
    ["MPPT 上限が下限以下", { mpptMaxVoltage: 200 }],
    ["回路数が小数", { totalCircuits: 2.5 }],
    ["最大入力電圧が空", { maxInputVoltage: "" }],
  ])("%s は通さない", (_label, override) => {
    expect(validateSpec("pcs", { ...goodPcs, ...override }).ok).toBe(false);
  });
});

describe("型式の鍵", () => {
  it("全角半角・大文字小文字・空白の違いを同じとみなす", () => {
    expect(modelKey("AIKO-G640-MCH72Dｗ")).toBe(modelKey("aiko-g640-mch72dw"));
    expect(modelKey("CHSM72N(DG)/ FB-575")).toBe(modelKey("CHSM72N(DG)/FB-575"));
    expect(modelKey("CS6W-585T (AG)")).not.toBe(modelKey("CS6W-585T"));
  });
});
