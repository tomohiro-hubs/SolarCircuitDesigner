# AGENTS.md

## Knowledge Router
- このRepositoryのproject名: `Solar-Circuit-Designer`

## 構成と重要な制約
- 画面の正はルートの単一ファイル版 `index.html`（UIはこの見た目を保つ）。`src/` のReact版はデプロイしていない（`src/logic/` と `src/types.ts` だけ API が使う）。
- パネルの Voc 温度係数は必ず負の値。空・0・正の値で直列数を計算させない（低温時の電圧が過小になり、PCS の最大入力電圧を超える直列数が出る）。`index.html` の `validatePanelSafety` と API の検証を外さない。
- パネル・PCS の仕様値は安全計算に直結する。AI で取得した値は人が仕様書と照らして確認するまで「確認済み」にしない。
- APIキーは `VITE_` を付けてフロントに渡さない。Cloudflare の secret か Secrets Store に置く。
- AI は Anthropic（Claude）だけを使う。モデルIDは記憶で書かず、claude-api スキルで確かめる。

## 検証
- `npm run build`
