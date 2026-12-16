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
npx wrangler d1 create solar-circuit-designer
```

出た `database_id` を `wrangler.jsonc` の `d1_databases[0].database_id`（今は 0 が並んだ仮の値）に入れて、コミットする。

```bash
npx wrangler d1 migrations apply solar-circuit-designer --remote
```

`0001`（表）・`0002`（初期データ。すべて「仕様書と未照合」）・`0003`（AI の利用記録）が入る。

## 2. 秘密の値

1. **Anthropic の API キー**（Secrets Store）
   - ポータルの管理画面「API キー」で、Secrets Store（`cc1a09b3d0e14240a0c84098071cfb64`）に `SOLARCIRCUIT_ANTHROPIC_API_KEY` を作って値を入れる。
   - **デプロイより前に作る。** 無いと `wrangler deploy` が失敗する。
   - Secrets Store が使えないときだけ、Worker の secret に入れる: `npx wrangler secret put ANTHROPIC_API_KEY`
2. **中継の合言葉**: `npx wrangler secret put PORTAL_GATEWAY_TOKEN`
   - EESchedule 側でこのアプリへ中継するときに付ける値と同じにする。空や短い値にしない。

## 3. デプロイ

```bash
npm run deploy
```

`npm run build`（型チェックと `dist/` の作成）のあとで `wrangler deploy` が走る。`workers_dev` と `preview_urls` は切ってあるので、
ポータルを通さずに外から開く URL はできない。

## 4. ポータル側（EESchedule のリポジトリ。別の作業）

EESchedule の `docs/portal-apps-migration-plan.md` §11 のとおり、次を足す（pcs-pr-diagnosis と同じ形）。

- `app/shared/portal-apps.ts`: アプリの一覧に「Solar Circuit Designer」（パス `/solar-circuit`）
- `app/server/portal-upstreams.ts` と `env.ts`: 中継先と合言葉
- `wrangler.toml` の `services`: Worker `solar-circuit-designer-app` への Service Binding
- `functions/solar-circuit/[[path]].ts`: 中継の入口
- **`/solar-circuit`（末尾の / なし）は `/solar-circuit/` へ転送する。** 画面は相対パス（`assets/…`・`api/…`）で読むので、
  末尾の / が無いとポータル本体の `/assets`・`/api` に届く。画面の先頭にも / を付け直す処理を入れてあるが、ポータル側でも揃える。
- 管理画面「API キー」の一覧: このアプリの `GET /api/ai/config`（合言葉と `X-Portal-Server-Call: schedule` が必須）を読む。

## 5. デプロイ後の確認

1. https://energio-hub.work/solar-circuit/ を開く（ログインしていなければポータルのログインへ移る）。
2. パネルとPCSの一覧が出る。型式を選ぶと「仕様書と未照合（旧版の内蔵データ）」と出る。
3. 「設計シミュレーション実行」と Excel 出力が動く。
4. カスタムで試しの型式を1つ登録 → 「仕様書と照合済みにする」→「値を直す」で未照合に戻る → 管理者が削除。
5. 「AIで仕様を調べる」を1回だけ試す（実際に料金がかかる。検索結果の量しだいで、1回およそ数十〜百数十円）。トークン数と検索回数は D1 の `ai_usage` 表に残る。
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
