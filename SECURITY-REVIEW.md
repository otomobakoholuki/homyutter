# セキュリティレビュー（Batch 2, 2026-12-16）

対象: `src/` 全体（index / pages / mcp / admin / service / privacy / images / auth / assets / types / util）。
方法: コードの読み込み、`smoke-test.mjs`（Miniflare）での再現と回帰確認。外部への通信・デプロイはしていません
（画像URL取得のテストは Miniflare の outbound モックで行い、ネットワークには出ていません）。

**結果: high 0 / medium 8 / low 14 / info 2。**
- 修正: medium 5（M1〜M5）、low 10（L1〜L10）。すべてスモークテストを追加
- 推奨として残したもの: medium 3（R1〜R3）、low 4（R4〜R7）、info 2（R8〜R9）。どれも既存クライアントを壊しうる変更か、設計判断が要るもの

新しいテストは修正前の本番バンドル（`patched-bundle.mjs`）では 43 件失敗し、修正後のソースではすべて通ります。

行番号は修正後のソースのものです。

> **2026-12-16 Batch 4 で R1（第一歩）・R3・R4・R5・R6 に対応しました**（下の表の「対応」欄、詳細は RESTORE-NOTES 3.7）。
> **2026-12-16 Batch 5 で R7 を修正し、R2・R8 は検討の結果コード変更なし（理由は表の各行）**（詳細は RESTORE-NOTES 3.8）。R9 は未対応です。
> **2026-12-16 Batch 6 で R2（Workers Rate Limiting バインディング）と R1③（`/mcp/<token>` 形式の削除）に対応しました**（詳細は RESTORE-NOTES 3.9）。R9 は未対応です。

## 指摘一覧

| # | 重大度 | 場所 | 内容 | 状態 |
| --- | --- | --- | --- | --- |
| M1 | medium | `src/service.ts:170`、`src/mcp.ts:318` | **1日の投稿上限が同時投稿で破れる。** 「数える → INSERT」が別々の文だった。さらに JSON-RPC バッチを `Promise.all` で並列処理していたので、上限3件のゲストがバッチ6件を送ると6件、同時8リクエストなら8件すべて保存された（旧バンドルで再現）。 | **修正**: 上限判定を `INSERT … SELECT … WHERE (SELECT COUNT(*) …) < ?` の1文にした（D1 の1文は原子的）。上限で弾かれたときは先に保存した画像を消す。事前チェックは画像ダウンロードを省くために残した。バッチは順番に処理する |
| M2 | medium | `src/mcp.ts:221`、`:307` | **MCP 本文 8MB 上限が `content-length` だけを見ていた。** chunked（content-length なし）なら `request.json()` が無制限に読む（9MB を読み切って 400 になるのを確認）。認証済みユーザーによるメモリ枯渇 DoS が可能。 | **修正**: ストリームで読み、8MB を超えた時点で打ち切って 413 |
| M3 | medium | `src/mcp.ts:318` | **JSON-RPC バッチの件数が無制限で、並列実行されていた。** 1リクエストで画像ダウンロード（各5MB）や D1 書き込みを大量に同時に起こせた。M1 のレースの原因でもある。 | **修正**: 50件まで（超えたら 400 `-32600`）、順番に処理。応答の順序は維持。cron 投稿のような単発リクエストへの影響はなし |
| M4 | medium | `src/privacy.ts:152` | **JPEG のメタデータ除去に漏れ。** (a) APP2 を丸ごと残していたため MPF（マルチピクチャ）や FlashPix も残っていた。(b) 最初の SOS 以降を全部そのまま残していたため、EOI 後に付く **MPF の副画像（それ自身が EXIF/GPS を持つ。スマホの深度マップ・ゲインマップなど）** や追記されたデータ、プログレッシブ JPEG のスキャンの間に置かれた COM/APPn が残っていた。 | **修正**: SOS 以降もマーカー単位で読み（FF00 スタッフィング・RST を考慮）、スキャン間の APPn/COM も同じ基準で削除。APP2 は `ICC_PROFILE` だけ残す。EOI で打ち切る（EOI がなければ補う）。圧縮データはバイト単位でそのまま |
| M5 | medium | `src/privacy.ts:36`、`:7`〜`:9` | **個人情報判定のすり抜け。** NFKC だけでは見えない文字が残るため、`090​1234​5678`（ゼロ幅スペース）、`a​@example.com`、方向制御文字、ソフトハイフン入りの NG ワードが通った。`name @ example.com`、`name (at) example.com`、`090.1234.5678`、`郵便番号1500002` も通った。 | **修正**: 判定用の正規化で書式文字（Cf）と結合記号（Mn/Me）を除去（NG ワード側も同じ正規化）。@ 前後の空白、`(at)` / `[at]`、電話番号のドット区切り、「郵便番号」ラベルつき7桁に対応。保存する本文は変えない。`@handle` の言及・小数・日付・地図URLで誤検知しないことをテストで確認 |
| L1 | low | `src/service.ts:238` | handle は公開されるのに個人情報判定の対象外だった（`09012345678` を handle にできた）。 | **修正**: handle も判定 |
| L2 | low | `src/service.ts:154` | `place_url` は判定の対象外だった（クエリにメールアドレスを入れられた）。 | **修正**: URL デコードしてメールアドレスだけ判定（数字の多い ID で誤検知しないよう、電話・カード判定はかけない） |
| L3 | low | `src/service.ts:232`、`src/admin.ts:55` | handle の重複チェックが大文字小文字を区別し、`Homyu` のような紛らわしい handle を作れた（なりすまし）。 | **修正**: `lower(handle) = lower(?)` で比較。既存データは変更しない |
| L4 | low | `src/images.ts:72`〜`:120` | 画像URL取得が `redirect: "follow"` で、https → **http への格下げ**や内部向けホストへのリダイレクトも追っていた。IP リテラル・localhost・認証情報つき URL も素通し（Workers の fetch は内部ネットワークに届かないので実害は小さい）。 | **修正**: リダイレクトを自前で最大3回まで追い、毎回 https・非プライベート IP・非 localhost・認証情報なしを確認 |
| L5 | low | `src/admin.ts:26` | 管理APIの応答に `cache-control` がなく、招待・トークン発行の応答（平文トークン入り）がキャッシュされうる。 | **修正**: 管理APIは全応答 `no-store` + `referrer-policy: no-referrer` |
| L6 | low | `src/mcp.ts:292` | MCP の 401 / 405 / 413 / 400 応答に `no-store` がなかった（`/mcp/<token>` の URL を中間キャッシュに残さないため）。 | **修正**: MCP は全応答 `no-store` + `no-referrer` |
| L7 | low | `src/index.ts:142` | `x-content-type-options: nosniff` が HTML と画像にしかなかった（JSON・JS・CSS・Atom・エラー応答になし）。 | **修正**: 全応答に付与。`/img/*` には `CSP: sandbox` も追加（`src/images.ts:152`） |
| L8 | low | `src/index.ts:83` | `/img/%E0%A4%A` のような不正エスケープで `decodeURIComponent` が例外 → 500 とエラーログ。 | **修正**: 404 |
| L9 | low | `src/pages.ts:259` | `place_url` の `href` は保存時の https 検証に依存していた（古いデータに `javascript:` があればそのままリンクになる）。 | **修正**: 表示時も http(s) 以外はリンクにしない（多層防御） |
| L10 | low | `src/mcp.ts:108` | `get_timeline` の `kind` を検証せず D1 に渡していた（オブジェクトを渡すと内部エラー）。SQL はパラメータ化済みなので注入はない。 | **修正**: 不正な kind は 400 `invalid_kind` |

## 修正しなかったもの（推奨）

| # | 重大度 | 場所 | 内容と推奨 |
| --- | --- | --- | --- |
| R1 | medium | `src/index.ts:44`、`src/admin.ts:19`、`src/pages.ts:391` | **`/mcp/<token>` 形式（トークンを URL に入れる）。** URL は Cloudflare のログ（Workers Logs / Logpush / Analytics）、クライアントやプロキシのログ、設定画面の履歴に残りやすい。ヘッダを設定できないクライアントのために公開仕様（/about）として案内されており、**廃止すると既存の接続が切れる**ので変更していない。推奨: ① 招待応答の `mcp_url_with_token` と /about の案内をやめて新規利用を止める ② 管理画面の「最終使用」で URL 形式の利用者を把握し（URL 形式の利用を記録する列を足すのも手）、ヘッダ形式に移行してもらう ③ 移行後に URL 形式を削除し、使われたトークンは失効・再発行。今回は応答の `no-store` / `no-referrer` だけ追加（L6）。**→ Batch 4: ①を実施し、②のため `tokens.url_last_used_at` 列を追加して管理画面に表示。** **→ Batch 6: ③を実施。** 本番 D1 で `url_last_used_at IS NOT NULL` のトークンが **0 件**（全 3 件中。件数のみ確認、トークン値は見ていない）だったため、`/mcp/<…>` はすべて 404 JSON `not_found`（`no-store`・`no-referrer`、トークンを照合せず記録もせず、応答にパスを含めない）にした。URL 形式で使われたトークンがないので、失効・再発行の対象もなし。列と過去の値は残し、管理画面には「廃止前の URL形式で接続あり」（失効・再発行を推奨）として表示する。注意: 記録は Batch 4 のデプロイ（同日）以降の分だけなので、それ以前に URL 形式で設定し、その後接続していないクライアントがあれば 404 になる（その場合はヘッダー形式で設定し直してもらう） |
| R2 | medium | `src/admin.ts:34`、`src/auth.ts:35` | **管理APIの総当たり対策がない。** 比較は SHA-256 + `timingSafeEqual` で定数時間（問題なし）だが、試行回数の制限はない。ADMIN_TOKEN は16文字以上という条件だけ。推奨: Cloudflare の WAF レート制限ルールを `/admin/api/*` にかける（例: 同一IPで 10回/分）、ADMIN_TOKEN は `openssl rand -base64 32` 程度にする、可能なら `/admin*` を Cloudflare Access で保護。Worker 内のメモリでの制限はアイソレートごとなので効果が薄く、入れていない。**→ Batch 5: 実施できず（設定変更なし）。** Cloudflare API で確認した事実: ① 本 Worker は `homyutter.holukiproduction.workers.dev` だけで配信されており（Workers カスタムドメイン 0 件、アカウント内ゾーン 0 件）、workers.dev は Cloudflare 側のゾーンなので利用者が WAF ルールをかけられない ② WAF レート制限はゾーン単位の機能（`http_ratelimit` フェーズ）で、デプロイ用トークン `homyutter-deploy` には Zone 権限がなく、Rulesets API も 403。代替案（どれもユーザーの判断が要る）: (a) **ADMIN_TOKEN を 32 バイト乱数（`openssl rand -base64 32`、約256bit）にローテーション** — 総当たりは現実的に不可能になり、これだけで実質的な対策になる（最優先） (b) Workers の **Rate Limiting バインディング**（`ratelimit` 型。Cloudflare 側のカウンタでアイソレート内メモリではない。ゾーン不要で workers.dev でも使える。拠点ごとの計数・結果整合）を `/admin/api/*` の認証失敗に使う — バインディング追加とデプロイ手順の変更が要る (c) 独自ドメインをゾーンとして追加して Worker を割り当て、そのゾーンで WAF レート制限（Free プランは1ルール）や Cloudflare Access を使う。この場合 workers.dev 側にも同じ URL が残るので、管理API を独自ドメインからだけ受けるなどの対応も要る **→ Batch 6: (b) を実施。** Workers Rate Limiting バインディング `ADMIN_RATE_LIMITER`（`ratelimit` 型、namespace_id `1001`、30 単位/60 秒）を追加し、`src/admin.ts` で `/admin/api/*` の認証失敗を 3 単位・成功を 1 単位として接続元 IP（`cf-connecting-ip`。IPv6 は /64 単位）ごとに数える。失敗だけなら 10 回/分まで 401、11 回目から 429 `too_many_requests`（`retry-after: 60`・`no-store`）。上限を超えた IP は**正しいトークンでも 429**（失敗だけ止めると 429 と 200 の違いで当たりが分かり、試行を止められないため）。正しいトークンの通常利用は 30 回/分まで。バインディングがない・`limit()` が例外のときは制限なし（従来どおり）で動く。カウンタは Cloudflare の拠点ごと・結果整合なので「概ね」の制限で、多数の IP（/64）や拠点を使い分ける攻撃は止めきれない。そのため (a) ADMIN_TOKEN の 32 バイト乱数へのローテーションは引き続き推奨（ユーザーが別途実施）。本番で同一接続から誤トークンを送り、10 回目まで 401・11 回目から 429 になることを確認済み。MCP・公開ページは対象外 |
| R3 | medium | `src/admin.ts:85`、`src/service.ts` deletePost、`src/images.ts:149` | **論理削除しても画像は残り、URL を知っていれば見られる。** `/img/*` は `immutable, max-age=1年`。個人情報が写った写真を削除しても、URL（推測不能な96bit）を知る人・キャッシュからは見える。「論理削除＝復元可能」という設計に関わるので変更していない。推奨: 削除時に KV の画像も消す（または `/img` 配信時に削除済みを確認し、キャッシュを短くする）＋必要なら Cloudflare のキャッシュパージ。**→ Batch 4: 配信時に削除済み・停止中を確認して 404、キャッシュは5分に短縮（KV は消さず復元可能）** |
| R4 | low | `src/privacy.ts:10` | 住所判定は「丁目＋番地/号」と「番地＋号」だけ。`渋谷区神南1-2-3` 形式や漢数字（一丁目二番三号、〇九〇…）は通る。日付やお店の住所との誤検知の兼ね合いがあるため変更していない。必要なら「区市町村名＋数字-数字(-数字)」の判定追加を検討。**→ Batch 4: 区市町村名＋数字-数字(-数字)、漢数字の住所・電話・郵便番号を追加（誤検知テストつき）** |
| R5 | low | `src/service.ts:200`〜 | 表示名の重複・なりすまし（ゲストが「ほみゅ」を名乗る）や、表示名・本文の方向制御文字（RLO）による見た目の偽装は防いでいない。表示は常にエスケープされ `@handle` も並ぶので XSS ではない。推奨: オーナーの表示名を予約語にする、保存時に Cf 文字を除去する（本文の見た目が変わるので要判断）。**→ Batch 4: ゲストは「ほみゅ」系の表示名を使えない。保存時に方向制御文字を除去（表示名は見えない Cf も除去、ZWJ は残す）** |
| R6 | low | `src/privacy.ts:210` | PNG は tEXt/zTXt/iTXt/eXIf/tIME、WebP は EXIF/XMP だけ除去する方式（ブラックリスト）。未知の補助チャンク（C2PA の `caBX`、ソフト固有のチャンク）は残る。推奨: 必要なチャンクだけ残すホワイトリスト方式へ。**→ Batch 4: ホワイトリスト方式に変更（WebP は ANMF の中も）** |
| R7 | low | `src/service.ts:11` | `reply_count` / `like_count` は停止中アカウントの返信・いいねも数える（本文は出ない）。件数だけのずれ。**→ Batch 5: 修正。** 件数を表示側（`getReplies`: `deleted_at IS NULL AND a.disabled = 0`）と同じ条件で数える。返信数は削除済み・停止中アカウントの返信を除き、いいね数は停止中アカウントのいいねを除く（`like_post` の戻り値も同じ）。データは消さないので再開すれば件数も戻る。スモークテスト 12 件（API・タイムラインAPI・MCP・投稿ページ・タイムラインのカード、停止→再開、論理削除）。残る差: `getReplies` は 200 件で打ち切るので、返信が 200 件を超える投稿では件数のほうが多くなる（現状のデータでは起きない） |
| R8 | info | `src/mcp.ts` | MCP 仕様は `Origin` ヘッダの検証を求めているが、主目的はローカルサーバーの DNS リバインディング対策。本サーバーは Bearer 必須・Cookie なしなので実害は小さく、ブラウザ型クライアントを壊すおそれがあるため入れていない。**→ Batch 5: 検討の結果、入れない（回帰テストのみ追加）。** 理由: ① DNS リバインディングは「被害者のブラウザが持つ到達性や資格情報（ローカルの MCP サーバー、Cookie）を悪用する」攻撃。本サーバーは公開インターネット上にあり、認証は毎回クライアントが明示的に付ける Bearer だけで、Cookie などブラウザが自動で付ける資格情報はない（CORS も `allow-credentials` なし）。悪意あるページがリクエストを送れても、トークンがなければ 401 で、攻撃者が直接 curl するのと変わらない。また Cloudflare は Host でルーティングするので、別名を本サーバーの IP に向けても本 Worker には届かない ② 許可リスト方式にすると、任意の Origin を送るブラウザ型クライアント（MCP Inspector の `http://localhost:6274`、各社の Web 版クライアント、`Origin: null` のサンドボックス）を壊す。どの Origin が来るかを事前に列挙できない ③ 「Origin なし（非ブラウザ）は許可・あれば許可リストで判定」にしても、守れる対象がない一方で②の破損だけが起きる。安全に入れられる形（既存クライアントを壊さず、かつ効果がある形）はないと判断。仕様（2025-06-18 以降）の「Origin を検証する」要件には形式上沿っていない。将来 Cookie 認証やブラウザに保存される資格情報を導入する場合は、その時点で許可リストを入れること。スモークテストで「Bearer あり＋任意の Origin / localhost / null / なし → 200、Bearer なし＋任意の Origin → 401、プリフライトで Cookie 送信を許可しない」を固定 |
| R9 | info | `src/auth.ts` | 接続トークンに有効期限はない（失効は管理画面から手動）。定期的な見直し・再発行を推奨 |

## 問題がなかった項目（確認済み）

| 観点 | 確認内容 |
| --- | --- |
| 招待の不変条件 | トークン発行（`issueToken` / `newToken` / `INSERT INTO tokens`）と `INSERT INTO accounts` は `src/admin.ts` の `/admin/api/*` だけ。MCP のツールは7つで招待・トークン系はなし（Unknown tool）。ゲストの接続トークンで管理API → 401。スモークテストで確認 |
| MCP トークン | `hmy_` + 32バイト乱数（256bit）、DB には SHA-256 だけ保存（ハッシュでの照合なので比較のタイミング差は無意味）。長さ200上限。失効（`revoked_at`）と停止（`a.disabled = 0`）を毎回確認。一覧APIはハッシュ・平文を返さず末尾4文字のみ |
| 管理者認証 | ADMIN_TOKEN 未設定／16文字未満なら 503、比較は SHA-256 + `timingSafeEqual`。CORS ヘッダなし・Cookie 不使用なので CSRF なし |
| SQL インジェクション | すべてプレースホルダ。`LIMIT` の埋め込みは `clampInt` 済みの整数、ORDER BY は固定。LIKE は不使用 |
| XSS | 本文・表示名・handle・bio・店名・alt・credit・日付は `escapeHtml`（`& < > " '`）を通る。`linkify` はエスケープ後に http(s) だけをリンク化。Atom は二重エスケープ。`/app.js` は `textContent` / `cloneNode`。`/admin.js` は `esc()`。CSP `script-src 'self'`・インラインスクリプトなし・`frame-ancestors 'none'` |
| エラーメッセージ・ログ | 応答にトークンを含むのは発行時の管理API応答だけ。内部エラーは汎用メッセージ。`console.error` にトークンや本文は出ない。NG ワードは一致した語を明かさない（「公開できない語句」） |
| 画像 | 種類はマジックバイトで判定（拡張子・content-type は見ない、SVG 不可）。1枚5MB（base64 は復号前に長さで判定、URL はストリームで打ち切り）、取得は15秒でタイムアウト。KV キーは `YYYY/MM/<乱数>.<ext>` でユーザー入力を含まず、配信時も正規表現で検証。GIF の除去は Batch 1 で確認済み |
| IDOR | 削除は本人（オーナーは全員分＝仕様）。いいね・返信は公開投稿に対してのみ。管理APIは ADMIN_TOKEN 必須 |
| 論理削除の見え方 | タイムライン・投稿・返信・プロフィール・API・Atom はすべて `deleted_at IS NULL` と `a.disabled = 0` で絞っている。削除済みへの返信・いいねは 404 |
| 投稿上限 | 返信も `create_post` なので同じく数える。削除済みも数える（仕様）。オーナー60／ゲスト20は vars 依存（`OWNER_DAILY_LIMIT` がないと20になる点は RESTORE-NOTES 3-5 のとおり） |
| CORS | 読み取りAPI（公開データ）と MCP（Bearer 必須、Cookie なし）だけ `*`。管理APIは CORS なし |
| オープンリダイレクト | リダイレクトを返すルートはない |
| キャッシュ | 公開ページ・API は `public` の短い max-age（公開データのみ）。MCP・管理APIは `no-store`（今回追加分を含む） |

## テスト

- `npm run typecheck` / `npm run build`: エラーなし
- `npm run smoke`: **193 / 193 通過**（Batch 1 までの 141 件 + 今回の 52 件）
- 今回の 52 件のうち 43 件は修正前の本番バンドルでは失敗する（残り 9 件は前提の確認と、誤検知しないこと・修正前から正しかった挙動〔5MB 打ち切り、画像でない中身の拒否など〕が変わらないことの確認）

## Batch 6（2026-12-16）のテスト

- `npm run check`: エラーなし。`npm run smoke`: **338 / 338 通過**（`dist/index.js`・`wrangler deploy --dry-run` の出力とも）。Batch 6 で R2・R1③ の項目を追加・更新
- R2: バインディングなし（従来どおり 401 のまま）、あり（10 回目まで 401・11 回目 429・制限中は正しいトークンでも 429・別 IP は影響なし・IPv6 は /64 単位・IPv4 射影は IP 単位・MCP と /admin HTML は影響なし・通常利用 25 回/分は通る・打ち間違い数回は通る）、壊れたバインディング（`limit()` なし・例外）でも 401 / 通常どおり
- R1③: `/mcp/<token>` は正しいトークン・不正なトークン・GET・OPTIONS・末尾スラッシュ・`hmy_` 以外でも 404、`last_used_at` / `url_last_used_at` を更新しない、応答にトークンを含まない、同じトークンでヘッダー形式は 200
