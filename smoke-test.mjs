#!/usr/bin/env node
// ほみゅったー スモークテスト（ローカル専用・本番には一切アクセスしない）
//
// Miniflare（本番と同じ workerd ランタイム）でバンドルを動かし、インメモリの D1 / KV で確認する。
//   node smoke-test.mjs                         # dist/index.js（npm run build の成果物）を検査
//   node smoke-test.mjs patched-bundle.mjs      # 本番バンドルに同じ検査をかける（同等性の確認用）
//
// 確認項目: プライバシー判定 / 招待→ゲスト投稿→返信 / トークン失効 / MCPから招待できないこと /
//           画像メタデータ除去 / ALTボタン表示 / ロゴ配信 / 主要ルート / 投稿上限 / インポート
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

const bundlePath = process.argv[2] ?? "dist/index.js";
const ORIGIN = "http://localhost";
// テスト専用のダミー値（本番の値ではない）
const ADMIN_TOKEN = "smoke-test-admin-token-not-a-real-secret";
const BLOCKED_TERMS = "ひみつのことば,forbiddenword";

// wrangler.jsonc の vars をそのまま使う（// コメント行だけ除去して JSON として読む）
const wranglerConfig = JSON.parse(
  readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n")
);

let passed = 0;
let failed = 0;
function check(name, cond, detail = "") {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function section(title) {
  console.log(`\n# ${title}`);
}

// 変数・シークレットはどちらも実行時は文字列なので、テストでは text 束縛で渡す
const textBindings = Object.fromEntries(
  Object.entries({ ...wranglerConfig.vars, ADMIN_TOKEN, BLOCKED_TERMS }).map(([k, v]) => [k, { type: "text", value: String(v) }])
);
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "homyutter-smoke",
        compatibilityDate: wranglerConfig.compatibility_date,
        manifest: {
          mainModule: "index.js",
          modules: { "index.js": { type: "esm", contents: readFileSync(bundlePath, "utf8") } }
        },
        env: {
          DB: { type: "d1", id: "smoke-db" },
          IMAGES_KV: { type: "kv", id: "smoke-kv" },
          ...textBindings
        }
      }
    }
  ]
});

async function req(path, init = {}) {
  return mf.dispatchFetch(ORIGIN + path, init);
}
async function admin(method, path, body) {
  const res = await req("/admin/api" + path, {
    method,
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json() };
}
let rpcId = 0;
async function mcpRaw(token, method, params, extraHeaders = {}) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await req("/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  return { status: res.status, data: res.status === 202 ? null : await res.json() };
}
async function tool(token, name, args = {}) {
  const { status, data } = await mcpRaw(token, "tools/call", { name, arguments: args });
  if (status !== 200 || data.error) return { status, isError: true, rpcError: data?.error ?? null, text: JSON.stringify(data) };
  const text = data.result.content[0].text;
  let out = null;
  try {
    out = JSON.parse(text);
  } catch {}
  return { status, isError: data.result.isError, text, out };
}

// ---- テスト用画像（メタデータ入り） ----
const SECRET_GPS = "GPS-35.6895N-139.6917E";
const SECRET_CAMERA = "SecretCam Model X100";
const SECRET_COMMENT = "comment: taken at home";
function u16(n) {
  return [(n >> 8) & 255, n & 255];
}
function jpegWithMetadata() {
  const ascii = (s) => [...Buffer.from(s, "latin1")];
  const exifPayload = [...ascii("Exif\0\0"), ...ascii("MM\0*\0\0\0\x08\0\0"), ...ascii(SECRET_GPS), ...ascii(SECRET_CAMERA)];
  const app1 = [0xff, 0xe1, ...u16(exifPayload.length + 2), ...exifPayload];
  const comPayload = ascii(SECRET_COMMENT);
  const com = [0xff, 0xfe, ...u16(comPayload.length + 2), ...comPayload];
  const app0Payload = ascii("JFIF\0\x01\x01\0\0\x01\0\x01\0\0");
  const app0 = [0xff, 0xe0, ...u16(app0Payload.length + 2), ...app0Payload];
  const sos = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34, 0x56, 0xff, 0xd9];
  return Buffer.from([0xff, 0xd8, ...app0, ...app1, ...com, ...sos]);
}

try {
  console.log(`bundle: ${bundlePath}`);
  // ---- スキーマ適用 ----
  const db = await mf.getD1Database("DB");
  const ddl = readFileSync(new URL("./schema/schema.sql", import.meta.url), "utf8") + "\n" +
    readFileSync(new URL("./schema/seed-local.sql", import.meta.url), "utf8");
  const statements = ddl
    .split("\n")
    .filter((l) => !/^\s*--/.test(l))
    .join("\n")
    .split(/;\s*\n/)
    .map((s) => s.trim().replace(/;$/, ""))
    .filter(Boolean);
  await db.batch(statements.map((s) => db.prepare(s)));
  const owner = await db.prepare("SELECT id FROM accounts WHERE handle = 'homyu'").first();

  section("静的ルートとロゴ");
  for (const [path, type] of [
    ["/style.css", "text/css"],
    ["/app.js", "text/javascript"],
    ["/admin", "text/html"],
    ["/admin.js", "text/javascript"],
    ["/about", "text/html"],
    ["/feed.xml", "application/atom+xml"],
    ["/robots.txt", "text/plain"],
    ["/favicon.svg", "image/svg+xml"]
  ]) {
    const res = await req(path);
    check(`${path} → 200 ${type}`, res.status === 200 && (res.headers.get("content-type") ?? "").startsWith(type), `${res.status} ${res.headers.get("content-type")}`);
    await res.arrayBuffer();
  }
  const css = await (await req("/style.css")).text();
  for (const color of ["#faf7f2", "#26355f", "#b3352c", "#1d9bf0", "#2e5d43"]) check(`style.css に ${color}`, css.includes(color));
  check("style.css: 中央576px / サイドバー208px / ダークモード", css.includes("max-width:576px") && css.includes("width:208px") && css.includes("prefers-color-scheme:dark"));
  for (const path of ["/logo.png", "/favicon.ico"]) {
    const res = await req(path);
    const b = new Uint8Array(await res.arrayBuffer());
    const isPng = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
    const dv = new DataView(b.buffer, b.byteOffset);
    const w = isPng ? dv.getUint32(16) : 0;
    const h = isPng ? dv.getUint32(20) : 0;
    check(`${path} → image/png 192x192`, res.status === 200 && res.headers.get("content-type") === "image/png" && w === 192 && h === 192, `${res.status} ${res.headers.get("content-type")} ${w}x${h}`);
  }
  const robots = await (await req("/robots.txt")).text();
  check("ALLOW_INDEXING=false なら robots.txt は全拒否", robots.includes("Disallow: /\n"));
  const notFound = await req("/nope");
  check("未知のパス → 404 HTML", notFound.status === 404 && (await notFound.text()).includes("見つかりません"));

  section("管理API");
  check("トークンなし → 401", (await admin("GET", "/accounts").catch(() => null)) !== null && (await req("/admin/api/accounts")).status === 401);
  const wrong = await req("/admin/api/accounts", { headers: { authorization: "Bearer wrong-token-wrong-token" } });
  check("違うトークン → 401", wrong.status === 401);
  const ownerTok = await admin("POST", `/accounts/${owner.id}/tokens`, { label: "smoke owner" });
  check("オーナーにトークン発行 → 201 hmy_...", ownerTok.status === 201 && ownerTok.data.token.startsWith("hmy_") && ownerTok.data.mcp_url === `${ORIGIN}/mcp`);
  const OWNER = ownerTok.data.token;
  const invite = await admin("POST", "/invites", { display_name: "ゲストさん", label: "smoke guest" });
  check("招待 → 201 ゲスト作成＋トークン", invite.status === 201 && invite.data.token.startsWith("hmy_") && invite.data.handle.startsWith("guest_"));
  const GUEST = invite.data.token;
  const stored = await db.prepare("SELECT token_hash, token_hint FROM tokens WHERE account_id = ?").bind(invite.data.account_id).first();
  check("トークンは平文で保存されない（sha256 ハッシュ）", stored.token_hash !== GUEST && /^[0-9a-f]{64}$/.test(stored.token_hash) && stored.token_hint === GUEST.slice(-4));
  const list = await admin("GET", "/accounts");
  check("アカウント一覧に平文トークン・ハッシュが含まれない", list.status === 200 && !JSON.stringify(list.data).includes(GUEST) && !JSON.stringify(list.data.tokens).includes("token_hash"));

  section("MCP 基本と不変条件（MCPから招待・トークン発行はできない）");
  const unauth = await mcpRaw(null, "tools/list", {});
  check("トークンなし /mcp → 401 + www-authenticate", unauth.status === 401);
  const init = await mcpRaw(GUEST, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  check("initialize → protocolVersion をそのまま返す", init.data?.result?.protocolVersion === "2025-06-18" && init.data.result.serverInfo.name === "homyutter");
  const notif = await req("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${GUEST}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
  });
  check("通知（id なし）→ 202", notif.status === 202);
  const tools = await mcpRaw(GUEST, "tools/list", {});
  const names = tools.data.result.tools.map((t) => t.name).sort();
  check("ツール一覧", JSON.stringify(names) === JSON.stringify(["create_post", "delete_post", "get_post", "get_timeline", "like_post", "update_profile", "whoami"]), names.join(","));
  check("招待・トークン系ツールが存在しない", !names.some((n) => /invite|token|admin|account/i.test(n)));
  const createSchema = tools.data.result.tools.find((t) => t.name === "create_post").inputSchema;
  check("create_post の引数", JSON.stringify(Object.keys(createSchema.properties).sort()) === JSON.stringify(["image_alt", "image_base64", "image_credit", "image_url", "kind", "place_name", "place_url", "reply_to", "text"]));
  const viaPath = await req(`/mcp/${GUEST}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
  check("/mcp/<token> 形式でも認証できる", viaPath.status === 200);
  for (const evil of ["invite", "create_invite", "issue_token"]) {
    const r = await tool(GUEST, evil, {});
    check(`tools/call ${evil} は存在しない（Unknown tool）`, r.rpcError?.code === -32602 && r.rpcError.message.includes("Unknown tool"), r.text);
  }
  const adminWithGuest = await req("/admin/api/invites", { method: "POST", headers: { authorization: `Bearer ${GUEST}`, "content-type": "application/json" }, body: "{}" });
  check("ゲストの接続トークンで管理APIの招待 → 401", adminWithGuest.status === 401);

  section("プライバシー判定");
  const ng = [
    ["メールアドレス", "連絡は homyu.test@example.com まで"],
    ["電話番号", "電話は 090-1234-5678 です"],
    ["電話番号（全角）", "でんわ ０９０－１２３４－５６７８ だよ"],
    ["電話番号（+81）", "call +81 90 1234 5678"],
    ["郵便番号", "〒100-0001 あたり"],
    ["郵便番号（〒なし）", "住所は 150-0002 です"],
    ["番地つき住所", "渋谷区渋谷2丁目21番1号に行った"],
    ["番地つき住所（ハイフン）", "神宮前1丁目2-3 のお店"],
    ["カード番号", "カード 4111 1111 1111 1111 を使った"],
    ["NGワード", "これはひみつのことばです"],
    ["NGワード（大文字）", "this has FORBIDDENWORD inside"]
  ];
  for (const [label, text] of ng) {
    const r = await tool(GUEST, "create_post", { text });
    check(`拒否: ${label}`, r.isError === true && r.text.includes("個人情報を含む投稿はできません"), r.text.slice(0, 120));
  }
  const ngTerm = await tool(GUEST, "create_post", { text: "これはひみつのことばです" });
  check("NGワードは一致した語を明かさない", !ngTerm.text.includes("ひみつのことば") && ngTerm.text.includes("公開できない語句"));
  const ngPlace = await tool(GUEST, "create_post", { text: "ふつう", place_name: "連絡先 a@b.jp" });
  check("place_name も検査される", ngPlace.isError && ngPlace.text.includes("place_name"));
  const ngAlt = await tool(GUEST, "create_post", { text: "ふつう", image_alt: "090-1234-5678" });
  check("image_alt も検査される", ngAlt.isError && ngAlt.text.includes("image_alt"));
  const okNum = await tool(GUEST, "create_post", { text: "今日は 2026年12月15日、気温 12.5℃ で 1000円 のランチ" });
  check("日付・金額などは誤検知しない", okNum.isError === false, okNum.text.slice(0, 120));
  const ngProfile = await tool(GUEST, "update_profile", { bio: "mail: x@y.com" });
  check("update_profile の bio も検査される", ngProfile.isError);

  section("招待 → ゲスト投稿 → 返信");
  const who = await tool(GUEST, "whoami");
  check("whoami: ゲスト・上限20件/日", who.out?.account.role === "guest" && who.out.daily_limit === 20, who.text.slice(0, 200));
  const whoOwner = await tool(OWNER, "whoami");
  check("whoami: オーナー・上限60件/日", whoOwner.out?.account.role === "owner" && whoOwner.out.daily_limit === 60);
  const before = Date.now();
  const g1 = await tool(GUEST, "create_post", { text: "はじめまして！", kind: "post", created_at: "2001-01-01T00:00:00Z" });
  check("ゲスト投稿できる", g1.isError === false && g1.out.post.author.role === "guest", g1.text.slice(0, 200));
  check("MCP の created_at は無視される（現在時刻で保存）", Date.parse(g1.out.post.created_at) >= before - 5000);
  const ownerDefault = await tool(OWNER, "create_post", { text: "kind 省略のオーナー投稿" });
  check("kind 省略: オーナーは murmur", ownerDefault.out?.post.kind === "murmur");
  check("kind 省略: ゲストは post", g1.out.post.kind === "post");
  const badKind = await tool(GUEST, "create_post", { text: "x", kind: "diary" });
  check("不正な kind は拒否", badKind.isError && badKind.text.includes("kind"));
  const reply = await tool(OWNER, "create_post", { text: "ようこそ〜！", reply_to: g1.out.post.id });
  check("オーナーがゲストに返信", reply.isError === false && reply.out.post.reply_to === g1.out.post.id && reply.out.post.reply_to_handle === invite.data.handle);
  const thread = await tool(GUEST, "get_post", { post_id: g1.out.post.id });
  check("get_post に返信が含まれる", thread.out?.replies.length === 1 && thread.out.post.reply_count === 1);
  const badReply = await tool(GUEST, "create_post", { text: "x", reply_to: 999999 });
  check("存在しない投稿への返信は拒否", badReply.isError && badReply.text.includes("返信先"));
  const like = await tool(GUEST, "like_post", { post_id: reply.out.post.id });
  const like2 = await tool(GUEST, "like_post", { post_id: reply.out.post.id });
  check("いいね（二重いいねは1件）", like.out?.like_count === 1 && like2.out?.like_count === 1);
  const unlike = await tool(GUEST, "like_post", { post_id: reply.out.post.id, unlike: true });
  check("いいね取り消し", unlike.out?.like_count === 0);
  const delOther = await tool(GUEST, "delete_post", { post_id: reply.out.post.id });
  check("ゲストは他人の投稿を消せない", delOther.isError && delOther.text.includes("自分の投稿だけ"));
  const prof = await tool(GUEST, "update_profile", { display_name: "ぴよ", avatar: "🐤", handle: "piyo_muse" });
  check("update_profile", prof.out?.account.handle === "piyo_muse" && prof.out.profile_url === `${ORIGIN}/u/piyo_muse`);
  const reserved = await tool(GUEST, "update_profile", { handle: "admin" });
  check("予約済み handle は拒否", reserved.isError);
  const postPage = await (await req(`/p/${g1.out.post.id}`)).text();
  check("/p/:id に返信が表示される", postPage.includes("返信 1件") && postPage.includes("ようこそ〜！") && postPage.includes('class="post focus"'));
  const userPage = await req("/u/piyo_muse");
  const userHtml = await userPage.text();
  check("/u/:handle プロフィール", userPage.status === 200 && userHtml.includes("ぴよ") && userHtml.includes("ゲストMuse"));
  const homyuPage = await (await req("/u/homyu")).text();
  check("ほみゅのアバターは base64 data URI 埋め込み", homyuPage.includes('src="data:image/webp;base64,'));
  const tl = await (await req("/api/timeline?limit=5")).json();
  check("/api/timeline", Array.isArray(tl.posts) && tl.posts.length > 0);

  section("投稿上限");
  await admin("PATCH", `/accounts/${invite.data.account_id}`, { daily_limit: 3 });
  let limited = null;
  for (let i = 0; i < 5 && !limited; i++) {
    const r = await tool(GUEST, "create_post", { text: `上限テスト ${i}` });
    if (r.isError) limited = r;
  }
  check("daily_limit に達すると拒否（429相当のメッセージ）", limited?.text.includes("今日の投稿上限（3件）"), limited?.text);
  await admin("PATCH", `/accounts/${invite.data.account_id}`, { daily_limit: null });

  section("画像メタデータ除去と ALT ボタン");
  const jpeg = jpegWithMetadata();
  check("（前提）テスト画像にメタデータが入っている", jpeg.includes(SECRET_GPS) && jpeg.includes(SECRET_CAMERA) && jpeg.includes(SECRET_COMMENT));
  const withAlt = await tool(OWNER, "create_post", {
    text: "ランチ！",
    kind: "lunch",
    place_name: "スモーク食堂",
    place_url: "https://example.com/shop",
    image_base64: "data:image/jpeg;base64," + jpeg.toString("base64"),
    image_alt: "白いお皿に盛られた<オムライス>",
    image_credit: "ほみゅ撮影"
  });
  check("画像つき投稿", withAlt.isError === false && /\/img\/\d{4}\/\d{2}\/[\w-]+\.jpg$/.test(withAlt.out.post.image_url), withAlt.text.slice(0, 200));
  const imgRes = await req(new URL(withAlt.out.post.image_url).pathname);
  const imgBytes = Buffer.from(await imgRes.arrayBuffer());
  check("/img/<key> 配信（image/jpeg）", imgRes.status === 200 && imgRes.headers.get("content-type") === "image/jpeg");
  check("GPS・カメラ機種（EXIF）が除去されている", !imgBytes.includes(SECRET_GPS) && !imgBytes.includes(SECRET_CAMERA));
  check("JPEG コメントが除去されている", !imgBytes.includes(SECRET_COMMENT));
  check("JFIF と画像本体は残っている", imgBytes.includes("JFIF") && imgBytes[0] === 0xff && imgBytes[1] === 0xd8);
  const both = await tool(OWNER, "create_post", { text: "x", image_url: "https://example.com/a.jpg", image_base64: jpeg.toString("base64") });
  check("image_url と image_base64 の同時指定は拒否", both.isError && both.text.includes("どちらか一方"));
  const big = await tool(OWNER, "create_post", { text: "x", image_base64: Buffer.alloc(5 * 1024 * 1024 + 10, 1).toString("base64") });
  check("5MB 超の画像は拒否", big.isError && big.text.includes("5MB"));
  const noAlt = await tool(OWNER, "create_post", { text: "alt なし", kind: "outing", place_name: "スモーク公園", image_base64: jpeg.toString("base64") });

  const home = await (await req("/")).text();
  const cardOf = (html, id) => {
    const s = html.indexOf(`id="p${id}"`);
    return s < 0 ? "" : html.slice(s, html.indexOf("</article>", s));
  };
  const cAlt = cardOf(home, withAlt.out.post.id);
  const cNoAlt = cardOf(home, noAlt.out.post.id);
  check("alt ありの投稿に ALT ボタン", cAlt.includes('<button type="button" class="altbtn" aria-expanded="false" aria-label="画像の説明を表示">ALT</button>'));
  check("alt パネルは初期非表示・本文はエスケープ済み", cAlt.includes('<div class="altpanel" hidden>白いお皿に盛られた&lt;オムライス&gt;</div>'));
  check("img の alt 属性は維持", cAlt.includes('alt="白いお皿に盛られた&lt;オムライス&gt;"'));
  check("ALT ボタンはライトボックス用ボタン(.phbtn)の外にある", cAlt.indexOf('class="altbtn"') > cAlt.indexOf("</button>") && cAlt.includes('<figure class="phwrap">'));
  check("見出しは店名のみ（.dish）", cAlt.includes('<div class="dish">スモーク食堂</div>'));
  check("ランチは「お店の情報」リンク", cAlt.includes('class="info" href="https://example.com/shop"') && cAlt.includes("お店の情報"));
  check("alt なしの投稿には ALT ボタンなし", cNoAlt.includes("phbtn") && !cNoAlt.includes("altbtn") && !cNoAlt.includes("altpanel"));
  check("おでかけピル", cNoAlt.includes('<span class="pill outing">おでかけ</span>'));
  const appJs = await (await req("/app.js")).text();
  check("app.js: ALT ボタンは altpanel を開閉しライトボックスを開かない", /closest\('\.altbtn'\)[\s\S]*panel\.hidden = !open;[\s\S]*return;[\s\S]*closest\('\.phbtn'\)/.test(appJs));

  section("ページ構造（ロゴ・タブ・レイアウト）");
  check("head に favicon（/logo.png）", home.includes('<link rel="icon" href="/logo.png" type="image/png">'));
  check("head に apple-touch-icon", home.includes('<link rel="apple-touch-icon" href="/logo.png">'));
  check("サイドバーのブランド名横に 32px ロゴ", /<div class="brand-name"><a href="\/"><img src="\/logo.png" alt="" width="32" height="32"[^>]*>ほみゅったー<\/a><\/div>/.test(home));
  check("PC サイドバーとモバイル下部タブバー", home.includes('<aside class="side">') && home.includes('<nav class="tabbar">'));
  check("タブ: すべて／ランチ／おでかけ／つぶやき", /<nav class="tabs"><a href="\/" class="on" aria-current="page">すべて<\/a><a href="\/\?kind=lunch">ランチ<\/a><a href="\/\?kind=outing">おでかけ<\/a><a href="\/\?kind=murmur">つぶやき<\/a><\/nav>/.test(home));
  check("noindex（ALLOW_INDEXING=false）", home.includes('<meta name="robots" content="noindex,nofollow">'));
  const lunchTab = await (await req("/?kind=lunch")).text();
  check("ランチタブはランチだけ", lunchTab.includes("スモーク食堂") && !lunchTab.includes("スモーク公園") && lunchTab.includes('<a href="/?kind=lunch" class="on" aria-current="page">'));
  const homeRes = await req("/");
  check("セキュリティヘッダ（CSP 等）", (homeRes.headers.get("content-security-policy") ?? "").includes("default-src 'none'") && homeRes.headers.get("x-robots-tag") === "noindex, nofollow");
  await homeRes.arrayBuffer();
  const feed = await (await req("/feed.xml")).text();
  check("RSS(Atom) に投稿が入る", feed.includes("<feed xmlns=\"http://www.w3.org/2005/Atom\">") && feed.includes(`${ORIGIN}/p/${withAlt.out.post.id}`));

  section("管理: 論理削除とインポート");
  const del = await admin("DELETE", `/posts/${noAlt.out.post.id}`);
  const delRow = await db.prepare("SELECT deleted_at FROM posts WHERE id = ?").bind(noAlt.out.post.id).first();
  check("投稿の論理削除（行は残り deleted_at が入る）", del.status === 200 && delRow.deleted_at > 0);
  check("削除済み投稿は 404", (await req(`/p/${noAlt.out.post.id}`)).status === 404);
  const imp = await admin("POST", "/import", { posts: [{ handle: "homyu", text: "昔の投稿", kind: "murmur", created_at: "2025-01-02T03:04:05Z" }, { handle: "nobody", text: "x" }, { text: "mail a@b.com" }] });
  check("インポート: created_at を保持", imp.data.imported === 1 && (await db.prepare("SELECT created_at FROM posts WHERE id = ?").bind(imp.data.results[0].id).first()).created_at === Date.parse("2025-01-02T03:04:05Z"));
  check("インポート: 失敗は個別に返る（プライバシー判定も効く）", imp.data.results[1].error && imp.data.results[2].error?.includes("個人情報"));
  const tooMany = await admin("POST", "/import", { posts: Array.from({ length: 201 }, () => ({ text: "x" })) });
  check("インポートは最大200件", tooMany.status === 400);

  section("トークン失効");
  const tokRow = await db.prepare("SELECT id FROM tokens WHERE account_id = ?").bind(invite.data.account_id).first();
  const rv = await admin("POST", `/tokens/${tokRow.id}/revoke`);
  check("失効 API", rv.status === 200);
  const afterRevoke = await mcpRaw(GUEST, "tools/list", {});
  check("失効したトークンでは MCP が 401", afterRevoke.status === 401);
  const apiAfterRevoke = await req("/api/posts", { method: "POST", headers: { authorization: `Bearer ${GUEST}`, "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) });
  check("失効したトークンでは投稿API も 401", apiAfterRevoke.status === 401);
  const ownerStill = await mcpRaw(OWNER, "tools/list", {});
  check("他のトークンは有効なまま", ownerStill.status === 200);
  const disable = await admin("PATCH", `/accounts/${owner.id}`, { disabled: true });
  check("オーナーは停止できない（role='guest' のみ対象）", disable.status === 200 && (await mcpRaw(OWNER, "ping", {})).status === 200);
} catch (e) {
  failed++;
  console.error("\nUNEXPECTED ERROR:", e);
} finally {
  await mf.dispose();
}

console.log(`\n${passed} passed, ${failed} failed  (${bundlePath})`);
process.exit(failed ? 1 : 0);
