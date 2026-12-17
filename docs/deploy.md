# 本番に載せる手順（Cloudflare Worker ＋ EESchedule のポータル）

https://energio-hub.work/solar-circuit/ で動かすまでの手順です。Mac から `wrangler` で直接デプロイします（GitHub Actions は使わない）。
秘密の値（キー・合言葉）は、このファイルにもリポジトリにも書きません。コマンドを打つ人が自分で入れます。

## 0. 前もって確かめること

1. `npx wrangler whoami` のアカウントが、EESchedule と同じ Cloudflare アカウントであること。
   `npx wrangler d1 list` に `eeschedule-prod` が出れば同じアカウント（2026-12-16 に確認済み）。
2. **パネルの初期データを直し終えていること。** 初期データ（`migrations/0002_seed_builtin.sql`）は、本番の D1 に一度入れたら書き換えられません。
   - 仕様書で確かめた値を `data/builtin-presets.json` に入れ、`corrections` に「何を・なぜ・出典 URL」を書く。
   - `npm run seed:build` で `0002` を作り直す。値が検証を通らない行は入らない（理由が表示される）。
   - `tests/specs-api.test.ts` の「危ない値の行は入っていない」の試験を、直した内容に合わせる。
   - 本番に入れたあとで直すときは、`0004_...sql` のような新しいマイグレーションを足すか、画面の「値を直す」で直す。

## 1. D1（パネル・PCS の一覧と AI の利用記録）

```bash
npx wrangler d1 create solar-circuit-designer --location apac
```

出た `database_id` を `wrangler.jsonc` の `d1_databases[0].database_id` に入れて、コミットする（2026-12-16 に作成済み。ID は `wrangler.jsonc`）。

本番の D1 を変える前（`migrations apply --remote` と 3. のデプロイの前）には、毎回バックアップを取る。
この Mac のデータ保護フックは、3時間以内のバックアップが無いと本番の D1 を使うコマンドを止める（作ったばかりの空の D1 でも同じ）。
`var/` は `.gitignore` に入れてあり、コミットされない。
- **最初の1回だけ（空の D1 への `migrations apply`）は、フックが通らない。** 空の D1 の書き出しには表が無く、フックがバックアップと認めないため。
  人が自分の端末で `migrations apply` を流す（2026-12-16 はこの形）。2回目からは書き出しに表が入るので、普通にフックを通る。

```bash
npx wrangler d1 export solar-circuit-designer --remote --output var/solar-circuit-designer-$(date +%Y%m%d-%H%M).sql
```

```bash
npx wrangler d1 migrations apply solar-circuit-designer --remote
```

`0001`（表）・`0002`（初期データ。すべて「仕様書と未照合」）・`0003`（AI の利用記録）が入る。

## 2. 秘密の値

1. **Anthropic の API キー**（Secrets Store の `SOLARCIRCUIT_ANTHROPIC_API_KEY`）
   - **デプロイより前に作る。** 無いまま `npm run deploy` すると、Cloudflare の API が「Secrets Store binding … which were not found」（code 10182）で断り、Worker は出ない（2026-12-16 に確かめた）。
     作った直後の一覧で状態が `pending` でも、そのままデプロイは通った。
   - ポータルの管理画面「API キー」は、一覧（EESchedule の `app/shared/ai-keys.ts` の `KEY_SLOTS`）に載ったアプリの secret しか作れない（EESchedule 1.69.0 で載せた）。
     ポータルより先に Worker を出すときは、次のコマンドで先に作る。値は本物のキーでも仮の値（`sk-ant-` で始まらない文字）でもよい。
     仮の値なら、アプリは「キーが設定されていない」として扱う（`worker/ai.ts` の `isAnthropicKeyShape`）。
     本物のキーは聞かれたところで貼る（`--value` は履歴に残るので使わない）。

     ```bash
     npx wrangler secrets-store secret create cc1a09b3d0e14240a0c84098071cfb64 --name SOLARCIRCUIT_ANTHROPIC_API_KEY --scopes workers --remote
     ```

     ポータル側に足したあとは、ポータルの管理画面で入れる。画面は同じ名前の secret を探して上書きする。
   - Secrets Store が使えないときだけ、Worker の secret に入れる: `npx wrangler secret put ANTHROPIC_API_KEY`
2. **中継の合言葉**: `npx wrangler secret put PORTAL_GATEWAY_TOKEN`
   - EESchedule 側でこのアプリへ中継するときに付ける値と同じにする。空や短い値にしない。

## 3. デプロイ

1. の手順でバックアップを取ってから（3時間以内のものが無ければ取り直す）:

```bash
npm run deploy
```

`npm run build`（型チェックと `dist/` の作成）のあとで `wrangler deploy` が走る。`workers_dev` と `preview_urls` は切ってあるので、
ポータルを通さずに外から開く URL はできない（出力の「No targets deployed」はそのため。失敗ではない）。

2026-12-16 の初回：人が `migrations apply` を流したあと、書き出し（表5つ・約48KB）でフックを通し、仮の値の secret を作ってから出した（版 ID `27a96d90-…`）。
合言葉はその後に両方へ入れ、ポータル 1.69.0 を同じ日に出した。

2026-12-16 の2回目（画面だけ。API と D1 は変えていない）：パネルの「一覧から探す」と「新規登録」のモーダル、AI で調べたあとの「登録しますか？」を出した（コミット `91e9916`、版 ID `f74b326b-…`）。
ポータル経由で、一覧の検索（「jkm」で 62件中 16件）、登録モーダルの重なりと Esc、「使う」で型式が選ばれることを確かめた。本番の一覧には何も書き込んでいない。

2026-12-16 の3回目（画面だけ）：登録済みの行を仕様書と照合する画面を出した（コミット `c19bb78`、版 ID `1a56d29f-…`）。
ポータル経由で、一覧の62行すべてに「未照合・照合する」が出ること、照合の画面が開いて8項目が並ぶこと、Esc で上から1枚ずつ閉じることを確かめた。
「AIで仕様書と比べる」・照合済みにする・AIの値に直すは、本番では押していない（料金と一覧への書き込みが起きるため）。

## 4. ポータル側（EESchedule のリポジトリ。1.69.0 で入れた。手順は EESchedule の `docs/runbooks/solarcircuit-portal.md`）

EESchedule の `docs/portal-apps-migration-plan.md` §11 のとおり、次を足した（pcs-pr-diagnosis と同じ形）。

- `app/shared/portal-apps.ts`: アプリの一覧に「Solar Circuit Designer」（パス `/solar-circuit`）
- `app/server/portal-upstreams.ts` と `env.ts`: 中継先と合言葉
- `wrangler.toml` の `services`: Worker `solar-circuit-designer-app` への Service Binding
- `functions/solar-circuit/[[path]].ts`: 中継の入口
- **`/solar-circuit`（末尾の / なし）は `/solar-circuit/` へ転送する。** 画面は相対パス（`assets/…`・`api/…`）で読むので、
  末尾の / が無いとポータル本体の `/assets`・`/api` に届く。画面の先頭にも / を付け直す処理を入れてあるが、ポータル側でも揃える。
- `app/shared/ai-keys.ts` の `KEY_SLOTS`: `store("solarcircuit", "Solar Circuit Designer", "SOLARCIRCUIT", "anthropic")`
  （secret の名前が `SOLARCIRCUIT_ANTHROPIC_API_KEY` になる）。管理画面「API キー」は、このアプリの `GET /api/ai/config`
  （合言葉と `X-Portal-Server-Call: schedule` が必須）でモデル・effort・キーの下3桁を読む。

## 5. デプロイ後の確認

1. https://energio-hub.work/solar-circuit/ を開く（ログインしていなければポータルのログインへ移る）。
2. パネルとPCSの一覧が出る。型式を選ぶと「仕様書と未照合（旧版の内蔵データ）」と出る。
3. 「設計シミュレーション実行」と Excel 出力が動く。
4. カスタムで試しの型式を1つ登録 → 一覧の「照合する」（または設計欄の「仕様書と照合する」）で照合の画面を開き、
   「仕様書と照合済みにする」→「値を直す」で未照合に戻る → 管理者が削除。
   照合の画面の「AIで仕様書と比べる」は料金がかかる（調べる回数の上限は「AIで仕様を調べる」と共通）。
5. 「AIで仕様を調べる」を1回だけ試す（モデルは `claude-sonnet-5-5`。`worker/ai.ts` の `AI_MODELS`）。実際に料金がかかる（額はまだ測っていない。検索の回数と読んだページの量で変わるので、
   1回目の `ai_usage` のトークン数と検索回数から確かめる）。
   - **AI の呼び出しは、ここが初めての本物の呼び出し。** 試験と手元の確認は、作り物の応答でしか確かめていない。
   - 2026-12-16 の1回目：JA Solar `JAM66D46-710/LB` を調べ、24秒で成功した（入力 約6.6万・出力 約2.7千トークン、Web 検索 4回、約0.2ドル）。
     8つの値がすべて、仕様書に合わせて直した内蔵の値と一致した。メーカー欄はAIが「JAソーラー・ジャパン株式会社」に書き換えた。
   - 失敗したら Workers Logs の `[spec-lookup:failed] kind=… detail=…` を見る。
     `detail=http_400` なら要求の形（Web 検索のツール・beta・構造化出力の指定）が API に合っていない。
     `detail=timeout` や、長く待ったあとの失敗なら時間の問題（1回目の検索は最長 240 秒で打ち切る）。
     `kind=auth` ならキーの問題。
   - 2026-12-16〜17 の2回目・3回目は、利用者によると仕様書が見つからなかった（記録では成功扱いで、どちらも Web 検索を上限の6回まで使い切っていた。入力 約10万・14万トークン）。
     原因は未確認。検索の抜粋には仕様書の表が入らないことが多く、仕様書の PDF を開く手段も無かったためと見ている。Web fetch（`web_fetch_20260318`。5回まで）を足し、
     検索の上限を8回にし、系列の仕様書（1つの PDF に出力違いの型式が並ぶ）を「一致」として扱う決まりを足した。
     画面に「調べた量: Web検索 N回・開いて読んだ資料 M件」と、報告文（見つからなかった理由）が出る。
   - 2026-12-17（コミット `c032812`、版 ID `5bad4377-…`）の4回目：fetch を足した版で AIKO `AIKO-A615-MAH72Mw` を調べ、48秒で成功した
     （入力 約17.9万・出力 約3.8千トークン、Web 検索 5回、メーカーの仕様書 PDF を3件開いた・1件は開けなかった、約0.45ドル）。
     系列の仕様書（605〜630W）の 615W の列を「一致」として読んだ。一覧の値とは5項目が違った（一覧は旧版の内蔵データ。AI は「同じ型式名で値の違う旧仕様（35mm 厚）がある」と書いた）。
     一覧の値は直していない（どの版を使うかは人が決める）。
5a. 「仕様書PDFから読み取る」（照合の画面では「仕様書PDFと比べる」）を、手元の仕様書 PDF で1回試す（`POST /api/spec-pdf`。モデルは `AI_MODELS.specPdf`）。
   PDF を `document` ブロックで渡す初めての本物の呼び出し。回数の上限は「AIで仕様を調べる」と共通で、`ai_usage` の action も `spec_lookup`（Web 検索 0回の行が PDF の読み取り）。
   失敗したら Workers Logs の `[spec-pdf:failed] kind=… detail=…` を見る（`detail=http_400` は PDF が読めないか、要求の形が API に合っていない）。
   PDF は保存しない。ポータルの中継が大きい要求（PDF 10MB → base64 で約13MB）を通すかは、まだ確かめていない。
   - 2026-12-17 の1回目：AIKO の公式仕様書（`Comet-1N_184-AIKO-A-MAH72Mw-605-630W-2278x1134x30mm_202603_V4_1_EN.pdf`、約1.9MB）を
     照合の画面の「仕様書PDFと比べる」で `AIKO-A615-MAH72Mw` と比べ、10秒で成功した（入力 約7.2千・出力 約0.8千トークン、約0.02ドル）。
     読んだ8項目は、PDF の 615W・STC の列とすべて一致した（`pdftotext` で表を取り出して照らした。NOCT の列や隣の出力の列は混ざっていない）。
     約2.6MB（base64）の要求はポータルの中継を通った。一覧には何も書き込んでいない。
6. Cloudflare のダッシュボードの Workers Logs に、エラーが出ていないこと。

## 6. 旧版からの切り替え

旧版（https://solarcircuitdesigner.energio-hub.work/ 、GitHub Pages ＋ Pages の API）は、確認が済むまで残す。

1. 旧版の画面に「カスタム項目の入出力 → 書き出し」で JSON を保存してもらう案内を出す（旧版の登録はブラウザの中にしか無い）。
2. 新しい版の「取り込み」で登録してもらう（既にある型式・危ない値は理由つきで飛ばす）。
3. みんなの移行が済んだら、旧版の URL を新しい版へ転送する。
4. そのあとで片付ける:
   - GitHub Pages の公開（`.github/workflows/deploy-pages.yml`）と `CNAME`
   - 旧版の Pages プロジェクト `solar-circuit-designer`（`npx wrangler pages project delete solar-circuit-designer`）
   - OpenAI の API キー（Pages の secret と、OpenAI の管理画面の両方）

## 戻すとき

- 画面や API の不具合: 前の版を `npx wrangler rollback` で戻す（D1 の中身はそのまま）。
- 旧版は 6. の片付けまで残っているので、急ぐときはそちらを案内する。
