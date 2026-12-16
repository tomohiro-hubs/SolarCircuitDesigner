// index.html の <script type="text/babel"> を、ブラウザ無しで動かすための読み込み。
// 計算の関数（calculateDesign・validatePanelSafety）をテストから呼ぶ。React などは空の代役。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

export interface AppFunctions {
  calculateDesign: (panel: unknown, pcsList: unknown[], condition: unknown, spotCondition: unknown) => {
    assignments: unknown[];
    summaries: unknown[];
    globalWarnings: string[];
    totalOverloadRatio: number;
  };
  validatePanelSafety: (panel: unknown) => string[];
}

let cached: AppFunctions | null = null;

export function loadApp(): AppFunctions {
  if (cached) return cached;
  const html = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8");
  const open = html.match(/<script type="text\/babel"[^>]*>/);
  if (!open || open.index === undefined) throw new Error("index.html に text/babel の script がありません");
  const start = open.index + open[0].length;
  const jsx = html.slice(start, html.indexOf("</script>", start));
  const { code } = transformSync(jsx, { loader: "jsx", jsx: "transform", target: "es2019" });
  const noop = () => undefined;
  const React = {
    useState: (value: unknown) => [value, noop],
    useCallback: (fn: unknown) => fn,
    useMemo: (fn: () => unknown) => fn(),
    useEffect: noop,
    useRef: () => ({ current: null }),
    createElement: () => null,
  };
  const context: Record<string, unknown> = {
    React,
    ReactDOM: { createRoot: () => ({ render: noop }) },
    document: { getElementById: () => ({}) },
    localStorage: { getItem: () => null, setItem: noop },
    window: {},
    console,
    alert: noop,
    fetch: noop,
    XLSX: {},
    setTimeout,
  };
  runInNewContext(`${code}\n;globalThis.__app = { calculateDesign, validatePanelSafety };`, context);
  cached = context.__app as AppFunctions;
  return cached;
}
