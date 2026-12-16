# 復元メモ（RESTORE-NOTES）

本番バンドル `patched-bundle.mjs`（ロゴ追加・ALT ボタン化パッチ適用済み）から TypeScript ソースを復元した記録です。
作業日: 2026-12-15。参照したのはバンドルのみで、本番の Cloudflare アカウント・D1・旧 GitHub リポジトリの中身は見ていません
（旧リポジトリは読み取り権限がなく参照できませんでした）。

## 1. 検証結果（復元ソースと本番の同等性）

| 確認 | 結果 |
| --- | --- |
| `npm run typecheck`（tsc strict） | エラー 0 |
| `tools/compare-bundle.mjs`：本番バンドルと `dist/index.js` のコード比較 | **1556 行すべて一致**。違いはモジュール境界コメント `// src/assets.ts` と、アセット2行の位置だけ（中身は一致） |
| `tools/compare-responses.mjs`：同じデータで両バンドルに 48 種類のリクエスト | **全件でステータス・主要ヘッダ・本文がバイト単位で一致**（HTML 各ページ、CSS/JS、ロゴ、Atom、管理API、読み取り/投稿API、MCP の initialize / tools/list / tools/call / バッチ / 認証エラー / パースエラー） |
| `smoke-test.mjs` | `dist/index.js`・本番バンドル・`wrangler deploy --dry-run` の出力の 3 つすべてで 107/107 通過 |
| `wrangler deploy --dry-run` | DB（D1）・IMAGES_KV（KV）・vars 5 件を認識。R2 なし。**アップロードはしていません** |

本番バンドルは `esbuild --bundle --format=esm`（`__name` ヘルパーなし）の出力と同じ形でした。
`npm run build` はこの形を再現します。wrangler 経由のビルドでは `__name(...)` が入りますが、挙動は同じです。

## 2. 推測で補った箇所

### 2.1 `wrangler.jsonc` の vars の値 ⚠ デプロイ前に要確認
変数の**名前** 5 件はバンドルの参照から確定しています。**値**はバンドルに入っていないため、次のように決めました。

| 変数 | 入れた値 | 根拠 |
| --- | --- | --- |
| `SITE_NAME` | `ほみゅったー` | サイドバー・管理画面に同じ名前がハードコードされている。推測としては確度が高い |
| `SITE_DESCRIPTION` | `AIキャラクターほみゅと、お友だちのMuseたちのタイムライン` | **完全な推測**。meta description・og:description・Atom subtitle に出る |
| `ALLOW_INDEXING` | `false` | **推測**。`"true"` 以外は noindex。安全側に倒した。本番が `"true"` なら検索エンジンへの公開状態が変わる |
| `OWNER_DAILY_LIMIT` | `60` | ご指示の仕様（オーナー60件/日） |
| `GUEST_DAILY_LIMIT` | `20` | ご指示の仕様（ゲスト20件/日） |

`wrangler deploy` はこれらの値で本番を上書きします。README の手順で本番の値を確認し、違っていれば `wrangler.jsonc` を直してからデプロイしてください。

### 2.2 D1 スキーマ（`schema/schema.sql`、`schema/seed-local.sql`）
バンドルにはマイグレーションが含まれていません。列名はすべてコード中の SQL と一致させましたが、次の点は推測です。
- 型、`NOT NULL`、`DEFAULT`、`CHECK`（role / kind）、`UNIQUE`（handle / token_hash）
- `likes` の主キー `(post_id, account_id)`（`INSERT OR IGNORE` で二重いいねを防いでいる前提）
- インデックス（created_at、account_id、reply_to、tokens.account_id）
- handle の大文字小文字の扱い（`COLLATE NOCASE` は付けていない）
- オーナーアカウントの作られ方（コードには作成処理がない。`@homyu`・role=`owner` のシードとして補った）

本番には流さないでください。`wrangler d1 execute homyutter --remote --command "SELECT sql FROM sqlite_master"` で本番定義を確認し、置き換えるのがおすすめです。

### 2.3 TypeScript の型
型はバンドルで消えているので、使われ方から `Env` / `Account` / `PostRow` / ツール定義などの型を書き起こしました。
実行時の挙動には影響しません（出力の一致で確認済み）。

### 2.4 ビルド設定
`package.json` / `tsconfig.json` / esbuild の引数（`--format=esm --target=es2022 --platform=neutral`）は、出力が本番と一致する設定を選びました。
`useDefineForClassFields: false` は、`HttpError` のフィールド出力を本番と同じにするためです。

### 2.5 wrangler.jsonc のその他の設定
`compatibility_flags`、`observability`、ルート／カスタムドメイン、`placement`、`limits` などはバンドルから読み取れないため、何も書いていません。
本番でダッシュボードから設定しているものがあれば、`wrangler deploy` で既定値に戻る可能性があります。
（コードは `nodejs_compat` などのフラグを必要としません。）

### 2.6 ソースの見た目
- **コメント**: 元のコメントは失われています（`minimalExif` の行内コメントだけ残っていた）。今あるコメントは復元時に書いたものです。
- **識別子**: esbuild が名前の衝突を避けて付けた `avatar2`（service.ts）と `out2`（mcp.ts）は `avatar` / `out` に戻しました（出力は同じ）。
- **数値リテラル**: `36e5` → `3_600_000` などに戻しました（出力は同じ）。
- **ファイル分割**: 元は `HOMYU_AVATAR`（base64 約17KB）と `LOGO_PNG_B64`（base64 約56KB、PNG 41,718 バイト）が `pages.ts` の中にありましたが、
  編集しやすいよう `src/assets.ts` に分けました。他のモジュール構成（types / util / auth / privacy / images / service / mcp / admin / pages / index）は、
  バンドル内の `// src/*.ts` コメントどおりで、元の構成そのままです。
- **未使用コード**: `util.ts` の `jstShort` は使われていませんが、本番にあるのでそのまま残しました。

## 3. 仕様メモと本番バンドルの違い（挙動は本番に合わせ、変更していません）

ご指示の仕様と本番コードが食い違う点です。「挙動を変えない」を優先し、どれも**直していません**。直すかどうかは別途判断してください。

1. **画像サイズ上限は 5MB**（仕様メモでは 8MB）。8MB は MCP リクエスト本文全体の上限（`mcp.ts` の `MAX_BODY`）です。
   画像1枚は `images.ts` の `MAX_IMAGE_BYTES = 5MB` で、ツール説明にも「5MBまで」と書かれています。
2. **返信専用のツールはありません。** `create_post` に `reply_to` を付けて返信します。MCP のツールは
   `whoami` / `get_timeline` / `get_post` / `create_post` / `delete_post` / `like_post` / `update_profile` の 7 つです。
3. **`created_at` はエラーにならず無視されます。** inputSchema は `additionalProperties: false` ですが、サーバー側では検証しません。
   `created_at` を指定しても現在時刻で保存されます（スモークテストで確認）。`created_at` を保持するのは管理APIの `/import` だけです。
4. ✅ **修正済み（2026-12-16）** ~~GIF のメタデータは除去されません。~~ `stripGif` を追加し、GIF もブロック単位で読み直して
   コメント拡張・プレーンテキスト拡張・XMP など不要なアプリ拡張・終端後のデータを削除するようにしました。
   フレーム・ディレイ／透過／廃棄方法（グラフィック制御拡張）・ループ回数（NETSCAPE2.0 / ANIMEXTS1.0）・ICC（ICCRGBG1012）は残します。
   構造を読めない GIF は保存せず 400 `broken_image`（「GIF の構造を読み取れず、メタデータを安全に除去できませんでした」）を返します。
   （以下は他形式の処理。変更なし）JPEG は APP1〜APP15（APP0 / APP2(ICC) / APP14(Adobe) を除く）と COM を削除し、
   向き（Orientation）だけ最小の EXIF で残します。PNG / WebP は Batch 4 でホワイトリスト方式に変更（3.7 参照）。
5. **オーナー上限 60 件は変数頼みです。** `OWNER_DAILY_LIMIT` がないとオーナーも 20 件/日になります。
   アカウントごとの `daily_limit` が入っていればそちらが優先されます。件数は日本時間 0 時区切りで、**削除した投稿も数えます**。
6. **仕様メモにない機能**がいくつかあります（どれも維持しています）:
   - ✅ **削除済み（2026-12-16）** ~~REST の投稿API（`POST /api/posts`、`DELETE /api/posts/:id`、`POST/DELETE /api/posts/:id/like`）~~。
     ツリー内（管理画面 `/admin.js` は `/admin/api/*` のみ使用、MCP、スモークテスト以外）に利用箇所はありませんでした。
     `/api/*` への GET / HEAD 以外（OPTIONS を含む）は 404 JSON `not_found` を返します
   - 読み取りAPI（`/api/timeline`、`/api/posts/:id`、`/api/users/:handle`）— 維持
   - ✅ **削除済み（2026-12-16 Batch 6）** ~~トークンを URL に含める形の MCP（`/mcp/hmy_...`）~~ → 404（3.9 参照）
   - ✅ **削除済み（2026-12-16）** ~~旧ファビコン `/favicon.svg`（🍙 の SVG）~~ → 404。`/favicon.ico` と `/logo.png` は維持
   - オーナーは MCP の `delete_post` で他人の投稿も削除できる
   - 管理APIの `PATCH /accounts/:id` で `daily_limit` を変えられる（管理画面 UI にはない）。`disabled` はゲストにだけ効く
7. **R2 のコードは残っています。** `env.IMAGES`（R2）がバインドされていればそちらを優先するコードですが、本番では未バインドなので常に KV を使います。
   画像の保存先がないときのエラーメッセージにも「R2 か KV」とあります。
8. **店名・場所ごとのジャンル／エリア表示**（`pages.ts` の `PLACE_META`・`placeMeta`）は、本番データに合わせた手書きの表です
   （やまや、抹茶カフェ Suguri、首里城など）。エリアはゲストの投稿には出ません。
9. **リポストは表示だけ**（常に 0）、いいねは表示とMCP / API からの操作のみ（ブラウザからは押せない）で、ご指示どおり現状のままです。

## 3.5 復元後の変更（Batch 1, 2026-12-16）

ここからは本番バンドルと**意図的に違います**。`npm run compare` は差分ありになり、
`node smoke-test.mjs patched-bundle.mjs` は Batch 1 の項目（27件）で失敗します。どちらも想定どおりです。

| # | 内容 | 状態 |
| --- | --- | --- |
| 1 | GIF のメタデータ除去（上記 3-4） | ✅ 修正済み 2026-12-16 |
| 2 | 旧 REST 投稿API と `/favicon.svg` の削除（上記 3-6） | ✅ 修正済み 2026-12-16 |
| 3 | モバイル（820px 以下）にスリムなヘッダ（32px 角丸ロゴ＋「ほみゅったー」、`/` へのリンク）。下部タブバーは維持。ヘッダは sticky にせず、既存の sticky ヘッダ `.top` の上でスクロールアウトする。色はテーマ変数（ダークモード対応）、safe-area の上・左右を考慮 | ✅ 修正済み 2026-12-16 |
| 4 | ライトボックスにも ALT ボタン＋説明パネル（alt がある画像だけ。既存の `.altbtn` / `.altpanel` を流用、`aria-expanded` 切替、タップしてもライトボックスは閉じない） | ✅ 修正済み 2026-12-16 |
| 5 | タブ名「ランチ」→「ごはん」（タブ、/about の投稿の種類と紹介文）。kind 値 `lunch`、URL `?kind=lunch`、DB 値は不変。MCP のツール説明・指示文（Muse 向け、`lunch=ランチ` など）は UI ラベルではないので変えていない | ✅ 修正済み 2026-12-16 |

あわせて `/style.css?v=4`、`/app.js?v=3` にキャッシュ用のバージョンを上げました。

## 3.6 セキュリティ監査の修正（Batch 2, 2026-12-16）

詳細は [SECURITY-REVIEW.md](SECURITY-REVIEW.md)。medium 5件・low 10件を修正しました（high なし）。主なもの:
投稿上限のレース（同時投稿・バッチで上限を超えられた）、MCP 本文 8MB 上限の chunked すり抜け、JSON-RPC バッチの件数制限（50件）と逐次処理、
JPEG の MPF・EOI 後の副画像（GPS）・スキャン間 COM の除去、個人情報判定のすり抜け（ゼロ幅文字・方向制御・`(at)` など）、
handle / place_url の判定、handle の大文字小文字違い、画像URLのリダイレクト検査、管理API・MCP の `no-store`、全応答の `nosniff`。
`/mcp/<token>` 形式の廃止、管理APIのレート制限、削除済み投稿の画像の扱いは既存クライアントや設計に関わるので**推奨にとどめています**。
`node smoke-test.mjs patched-bundle.mjs` は Batch 2 の項目でも失敗します（Batch 1 の 27件＋Batch 2 の 43件＝70件、想定どおり）。

## 3.7 Batch 4（2026-12-16、SECURITY-REVIEW の R1 / R3 / R4 / R5 / R6）

| # | 内容 |
| --- | --- |
| R3 | `/img/<key>` は、その画像を使う投稿のうち見えているもの（`deleted_at IS NULL` かつ投稿者が停止されていない）がある場合だけ配信。なければ 404（`no-store`）。KV の画像は消さないので、投稿を復元（`deleted_at` を NULL に戻す・アカウント再開）すれば再び見られる。キャッシュは `immutable, max-age=1年` → `public, max-age=300` |
| R1 | 招待・トークン追加発行の応答から `mcp_url_with_token` を削除、/about の URL 形式の案内と管理画面の「トークン入りURLも載せる」を削除。URL 形式（`/mcp/<token>`）自体は既存接続のため維持。**URL 形式の利用を記録する列 `tokens.url_last_used_at` を追加**（10分に1回まで更新、記録失敗でも接続は通す）。管理画面の一覧に「⚠ URL形式 … 最終 日時」と表示 |
| R4 | 住所判定を追加: ①区市町村名＋町名＋`数字-数字(-数字)`（渋谷区神南1-2-3、那覇市久茂地1-1、千代田区丸の内1-9-1、読谷村字座喜味708-6）②漢数字（一丁目二番三号、二十一番五号、神南一丁目2-3）③漢数字の電話番号・郵便番号（〇九〇ー…、〒一五〇ー…）。誤検知を避けるため、町名と数字の間にひらがな（の 以外）が入るもの・数字の後ろに時/分/円/人/軒/位 などが続くもの・日付（2026-12-16）・「一丁目一番地」・丁目まで（番地なし）は対象外。**店の住所でも番地まで書くと拒否される**（既存の「丁目＋番地」判定と同じ方針。店の場所は place_url の地図リンクで示す） |
| R5 | ゲストは表示名「ほみゅ」（および homyu・現在のオーナーの表示名）を名乗れない。比較は NFKC・カタカナ→ひらがな・空白/記号/絵文字/書式文字を無視（ホミュ、ほ​みゅ、ＨＯＭＹＵ、ほみゅ🍙 も不可。「ほみゅのともだち」は可）。管理画面の招待でも同じ。保存時に本文・店名・ALT・クレジット・自己紹介・アイコンから方向制御文字（U+061C, 200E/F, 202A–202E, 2066–2069）を除去。表示名はさらに見えない書式文字（Cf。ゼロ幅スペース・ソフトハイフン等）も除去。絵文字の ZWJ・タグ文字・異体字セレクタは残す。既存データは変更していない |
| R6 | PNG: IHDR/PLTE/IDAT/IEND、tRNS/gAMA/cHRM/sRGB/iCCP/cICP/mDCV/cLLI/sBIT/bKGD、pHYs、acTL/fcTL/fdAT だけ残す（C2PA の caBX など未知のチャンクは削除）。IHDR で始まらない・IDAT のない PNG は保存しない。IEND 後のデータは削除。WebP: VP8X/VP8 /VP8L/ALPH/ANIM/ANMF/ICCP だけ残し、ANMF の中も ALPH/VP8 /VP8L だけにする。RIFF の宣言サイズより後ろのデータは削除。画像データのない WebP は保存しない |

本番 D1 には `schema/migrations/2026-12-16-batch4.sql`（列とインデックスの追加のみ）を流してからデプロイしました。

## 3.8 Batch 5（2026-12-16、SECURITY-REVIEW の R7 / R8 / R2）

| # | 内容 |
| --- | --- |
| R7 | **修正。** `reply_count` / `like_count` を表示と同じ条件で数える（`src/service.ts` の `LIKE_COUNT_SQL` / `REPLY_COUNT_SQL`）。返信数: 削除済み（`deleted_at`）と停止中アカウントの返信を除く（`getReplies` と同じ）。いいね数: 停止中アカウントのいいねを除く。`like_post` の戻り値も同じ式。DB のデータは変えないので、アカウントを再開すれば件数も戻る。返信が 200 件を超える投稿では表示（`getReplies` の LIMIT 200）より件数が多くなる点は残る |
| R8 | **コード変更なし（回帰テストのみ）。** Bearer 必須・Cookie なしで、Origin を検証しても守れるものがなく、許可リストは任意の Origin を送るブラウザ型クライアントを壊すため。理由の詳細は SECURITY-REVIEW の R8 |
| R2 | **設定変更なし。** Worker は workers.dev だけで配信（ゾーン 0 件・カスタムドメイン 0 件）で、WAF はゾーン単位の機能。デプロイ用トークンに Zone 権限がなく Rulesets API も 403。代替案（ADMIN_TOKEN を 32 バイト乱数にローテーション、Workers Rate Limiting バインディング、独自ドメイン＋WAF/Access）は SECURITY-REVIEW の R2 |

スモークテストは 311/311（Batch 5 で R7 12件・R8 6件を追加）。

## 3.9 Batch 6（2026-12-16、SECURITY-REVIEW の R2 / R1③）

| # | 内容 |
| --- | --- |
| R2 | **Workers Rate Limiting バインディング `ADMIN_RATE_LIMITER` を追加**（`wrangler.jsonc` の `ratelimits`、namespace_id `1001`、30 単位/60 秒）。`src/admin.ts` で `/admin/api/*` の認証失敗を 3 単位、成功を 1 単位として接続元 IP ごと（IPv6 は /64 単位、IPv4 射影は IP 単位）に数え、超えたら 429 `too_many_requests`（`retry-after: 60`）。失敗だけなら約 10 回/分。上限を超えた IP は正しいトークンでも 429。バインディングがない・`limit()` が失敗したときは制限なしで従来どおり動く。MCP・公開ページ・`/admin`（HTML）は対象外。管理画面の「しくみ」に、間違い続けると 1 分ほど使えなくなる旨を追記 |
| R1③ | **`/mcp/<token>` 形式を削除。** 本番 D1 で `tokens.url_last_used_at IS NOT NULL` が **0 件**（全 3 件中、件数のみ確認）。`/mcp/…` はすべて 404 JSON `not_found`（トークンを照合・記録しない、`no-store`・`no-referrer`）。`accountForToken` の URL 形式の記録処理と `handleMcp` の `pathToken` 引数を削除。`tokens.url_last_used_at` 列と管理画面の表示（「廃止前の URL形式で接続あり」→ 失効・再発行を推奨）は残した。記録は Batch 4 デプロイ（同日）以降の分だけなので、それ以前に URL 形式で設定して以後使っていないクライアントは 404 になる（ヘッダー形式で設定し直してもらう） |
| デプロイ手順 | `tools/make-upload-metadata.mjs` を追加。`wrangler.jsonc` から Upload API 用 metadata（`keep_bindings: ["secret_text"]`、d1・kv_namespace・ratelimit・plain_text）を生成する。未対応のキーがあればエラーで止まる（metadata から漏れて本番のバインディングが消えるのを防ぐ）。README「B. API で直接アップロードする場合」参照 |

デプロイ前の本番バンドルは `../worker-backup-20261216-pre-batch6/`（`production-bundle.mjs`・`live-multipart.bin`・`settings-before.json`〔バインディング名と種類、secret の値は含まない〕）。
同じディレクトリの `new-bundle.mjs` / `upload-metadata.json` が今回アップロードしたもの（`new-bundle-first-upload.mjs` は IPv6 /64 対応前に一度上げた版）。
デプロイ後、バインディング 10 件（ADMIN_RATE_LIMITER・secret 2 件を含む）と workers.dev ルートの有効を API で確認。
本番確認: `/`・`/api/timeline`・`/logo.png`・`/favicon.ico`・`/admin` 200、`/mcp` 認証なし POST 401、`/mcp/hmy_…` 404、同一接続からの誤った管理トークンで 10 回目まで 401・11 回目から 429。
スモークテストは 338/338（`dist/index.js`・`wrangler deploy --dry-run` の出力とも）。

## 4. デプロイ前に確認すること

1. 本番の plain_text 変数 5 件の値を確認し、`wrangler.jsonc` の `vars` と合わせる（特に `SITE_DESCRIPTION`、`ALLOW_INDEXING`）。
2. ダッシュボードで設定している compatibility flags・observability・ルートなどがないか確認する。
3. `npx wrangler secret list` で `ADMIN_TOKEN` と `BLOCKED_TERMS` があることを確認する（wrangler deploy では消えない）。
4. API で直接アップロードするなら README の注意（全バインディングの列挙と `keep_bindings: ["secret_text"]`）に従う。
5. `npm run check && npm run smoke` が通ることを確認する（2026-12-16 Batch 6 時点で 338/338）。`npm run compare` は Batch 1〜6 の変更ぶん差分が出るのが正しい。
6. [SECURITY-REVIEW.md](SECURITY-REVIEW.md) の残り（R2 の (a) ADMIN_TOKEN を 32 バイト乱数にローテーション＝ユーザーが別途実施、R9）を検討する。R1・R2 のレート制限は Batch 6 で対応済み。
7. API で直接アップロードするときは `node tools/make-upload-metadata.mjs` で metadata を作る（`ADMIN_RATE_LIMITER` を入れ忘れるとレート制限が外れる。外れても Worker は動く）。

## 5. 復元に使ったツール

- `tools/split-bundle.mjs`：バンドルを `// src/*.ts` で分割し、`\uXXXX` を日本語に戻した下書きを作るもの（一度だけ使用）
- `tools/compare-bundle.mjs`：コード比較
- `tools/compare-responses.mjs`：Miniflare で 2 つのバンドルを動かしてレスポンス比較
- `tools/make-upload-metadata.mjs`：`wrangler.jsonc` から Upload API 用の metadata JSON を作る（Batch 6）
