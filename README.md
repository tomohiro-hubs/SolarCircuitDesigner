# Solar Circuit Designer (太陽光発電所 回路設計支援ツール)

Webブラウザ上で動作する、太陽光発電所のストリング構成・回路割付設計ツールです。
React + Tailwind CSS で構築されており、サーバサイド処理を必要とせず、単一のHTMLファイル (`index.html`) として動作します。

## 主な機能

### 1. パネル・PCS仕様の入力と管理
*   **プリセット機能**: 主要メーカーのソーラーパネル、PCSの仕様データをプリセットとして内蔵。
*   **カスタム登録**: ユーザー独自のパネル・PCS仕様を入力し、ブラウザ(LocalStorage)に保存可能。
*   **PCS構成管理**: 複数のPCSを追加・削除し、大規模な発電所構成にも対応。
*   **システム概要**: DC/AC総容量、過積載率をリアルタイムで概算表示。

### 2. 自動設計シミュレーション
*   **ストリング設計**: 最低気温時の開放電圧(Voc)上昇、MPPT電圧範囲を考慮した最適な直列数を自動計算。
*   **回路割付**: PCSの回路数に合わせてパネルを自動的に割り当て（ラウンドロビン方式）。
*   **制約チェック**:
    *   電圧制約 (Voc < MaxInputVoltage, Vmp within MPPT range)
    *   電流制約 (Imp < MaxInputCurrent, Isc < MaxIsc)
    *   過積載率チェック

### 3. インタラクティブな回路割付表 (Matrix)
*   **可視化**: PCSごとの回路割付状況を表形式で表示。MPPTごとの区切りを視覚的に強調。
*   **手動調整**: セルをクリックして直列数を微調整可能。
    *   **左クリック**: +1 (またはブラシ適用)
    *   **右クリック**: -1 (またはブラシ解除)
    *   **Shift + 左クリック**: 0枚（クリア）
    *   **Alt + 左クリック**: スポイト機能（クリックしたセルの枚数をブラシにコピー）
*   **ヘリオスモード**: 同一MPPT内で直列数が不揃いな箇所を赤色で警告表示（未入力回路は除外）。

### 4. 結果出力
*   **Excelエクスポート**: 設計サマリー、詳細な回路割付表を含むExcelファイル(.xlsx)を出力可能。
*   **設計ガイド**: 電圧・電流設計の妥当性を判定するガイドパネルを表示。

### 5. AI自動設計
*   **AI提案生成**: 現在の入力値と既存の計算結果をもとに、AIが割付案と考察を返します。
*   **確認後に適用**: AI案は即反映せず、提案内容を確認してから回路割付表へ反映できます。
*   **安全側の検証**: サーバー側で構造化JSONと制約チェックを行い、違反案は適用しません。

## 技術スタック
*   **Frontend**: React 18, Tailwind CSS (CDN)
*   **Logic**: JavaScript (ES6+)
*   **Utils**: SheetJS (xlsx), FontAwesome

## ファイル構成
*   `index.html`: アプリケーション本体（これ1つで動作します）
*   `index.old.html`: バックアップ

## 使用方法
1.  `index.html` をWebブラウザ（Chrome, Edge等）で開きます。
2.  左側のパネルで「パネル仕様」「PCS構成」「設置条件」を入力・選択します。
3.  「設計シミュレーション実行」ボタンを押します。
4.  右側に設計結果、回路割付表が表示されます。
5.  必要に応じて割付表をクリックして微調整を行い、Excel出力を実行してください。

## 最新の更新 (v1.4.0 - 2026.02.09)
*   **PCS一括追加機能**: 台数を指定してPCSをまとめて追加できる機能を追加。
*   **安全対策**: 誤操作防止のため、1台目のPCS（PCS1）は削除できないように仕様変更。
*   **UI改善**: 左右パネルへのスクロールボタン追加、システム概要カードの追加。
*   **UX向上**: 右クリックでのブラシ解除機能、Shift+Clickでのクリア機能の実装。
*   **不具合修正**: 画面が白くなる問題(Ref参照エラー)の修正、テーブル列順序の固定化。

## 開発者向け情報（Cloudflare Worker 版）
画面（ルートの単一ファイル `index.html`）と API を、1つの Cloudflare Worker（`solar-circuit-designer-app`）が返します。
EESchedule のポータル（https://energio-hub.work/solar-circuit/ ）が中継し、ログインと社員IDはポータルが受け持ちます。
本番に載せる手順は [docs/deploy.md](docs/deploy.md) を見てください。

### 作り
*   `index.html`: 画面の正。`scripts/build-app.mjs` が JSX を前もって変換し、CDN の読み込みを `dist/assets/` に置き換えて `dist/` に出す。
*   `worker/`: API。パネル・PCS の一覧（D1）、仕様書との照合、AI（Claude）で型式から仕様を調べる、AI自動設計の考察文。
*   `migrations/`: D1 の表と初期データ。初期データ（0002）は `data/builtin-presets.json` から `npm run seed:build` で作る。
*   `src/logic/`: 割付の計算（API が使う）。`src/` のほかの React 版はデプロイしていない。

### 安全上の決まり
*   パネルの Voc 温度係数は必ず負。画面（`validatePanelSafety`）・API・D1 の CHECK の3か所で止める。
*   AI が調べた値は「下書き」。人が仕様書と照らしてから登録し、「仕様書と照合済みにする」も人が押す。
*   API キーはフロントに渡さない。Cloudflare の Secrets Store（`SOLARCIRCUIT_ANTHROPIC_API_KEY`）か Worker の secret に置く。

### よく使うコマンド
*   `npm run build`: 型チェックと `dist/` の作成
*   `npm test`: 試験（計算の回帰・API・AI の呼び方。AI は実際には呼ばない）
*   `npm run dev:worker`: 手元で Worker を動かす（http://localhost:8787 。ポータルの確認は外し、社員IDは `local-dev`。手元の D1 に表を作ってから起動する）
*   AI を手元で試すときは `.dev.vars.example` を `.dev.vars` に写して `ANTHROPIC_API_KEY` を入れる（実際に料金がかかる）。
