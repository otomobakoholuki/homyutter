#!/usr/bin/env node
// ほみゅったー スモークテスト（ローカル専用・本番には一切アクセスしない）
//
// Miniflare（本番と同じ workerd ランタイム）でバンドルを動かし、インメモリの D1 / KV で確認する。
//   node smoke-test.mjs                         # dist/index.js（npm run build の成果物）を検査
//   node smoke-test.mjs patched-bundle.mjs      # 本番バンドルに同じ検査をかける（同等性の確認用）
//
// 確認項目: プライバシー判定 / 招待→ゲスト投稿→返信 / トークン失効 / MCPから招待できないこと /
//           画像メタデータ除去（JPEG・GIF） / ALTボタン表示（カード・ライトボックス） / ロゴ配信 / 主要ルート /
//           旧REST投稿API・/favicon.svg の廃止（404） / モバイルヘッダ / 「ごはん」タブ / 投稿上限 / インポート
//           セキュリティ監査の修正（Batch 2, SECURITY-REVIEW.md）/ 管理画面の招待UI（Batch 3）/
//           Batch 4（R1 URL形式の新規案内停止と利用記録・R3 削除済み投稿の画像・R4 住所判定・R5 表示名予約と方向制御除去・R6 PNG/WebP ホワイトリスト）/
//           Batch 5（R7 返信数・いいね数を表示と一致させる・R8 Origin を検証しないことの回帰確認）/
//           Batch 6（R2 管理APIの認証失敗のレート制限・R1③ /mcp/<token> 形式の廃止）
//           ハッシュタグ（リンク化・/tag/<タグ> の絞り込みと件数・ページ送り・該当なし・XSS・既存 #ほみゅったー）/
//           自分のプロフィール（/profile のメンバー一覧・ナビのリンク・/u/:handle の設定ボタン・/profile.js の保存/移動/検証）
//           投稿スタイルの案内（MCP instructions・/about・管理画面の招待メッセージ）/ 画像アイコン（update_profile）/
//           X 式画像ビューア（/p/<id>/photo/<n>・pushState/popstate・外側タップで閉じない・モバイル全画面）
// ※ 2026-12-16 の変更（Batch 1〜6）を検査する項目は、本番バンドル patched-bundle.mjs では失敗するのが正しい
import { readFileSync } from "node:fs";
import { crc32 as zlibCrc32 } from "node:zlib";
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
// 画像URL取得のモック（https://img.test/...）。どの URL が実際に取りにいかれたかを記録する
const fetchedUrls = [];
async function outbound(request) {
  const url = new URL(request.url);
  fetchedUrls.push(url.href);
  const redirect = (to) => new Response(null, { status: 302, headers: { location: to } });
  if (url.hostname !== "img.test") return new Response("unexpected host", { status: 599 });
  switch (url.pathname) {
    case "/ok.jpg":
      return new Response(jpegWithMetadata(), { headers: { "content-type": "image/jpeg" } });
    case "/to-ok":
      return redirect("/ok.jpg");
    case "/to-http":
      return redirect("http://img.test/ok.jpg");
    case "/to-private":
      return redirect("https://10.0.0.1/ok.jpg");
    case "/loop":
      return redirect("/loop");
    case "/huge": {
      // content-length なしで 5MB を超えて流し続ける
      let sent = 0;
      const chunk = new Uint8Array(256 * 1024);
      chunk.set([0xff, 0xd8, 0xff]);
      return new Response(new ReadableStream({
        pull(c) {
          if (sent > 7 * 1024 * 1024) return c.close();
          sent += chunk.length;
          c.enqueue(chunk);
        }
      }), { headers: { "content-type": "image/jpeg" } });
    }
    case "/page.html":
      return new Response("<html><body>not an image</body></html>", { headers: { "content-type": "image/jpeg" } });
    default:
      return new Response("not found", { status: 404 });
  }
}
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
      },
      // Worker からの外部 fetch（image_url の取得）はすべてここで受ける。ネットワークには出ない
      dev: { outboundService: { type: "fetcher", handler: outbound } }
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
// MPF（APP2）・ICC（APP2）・スキャン間の COM・EOI 後に追記された副画像（EXIF/GPS 付き）を持つ JPEG
const MPF_SECRET = "MPF-MARKER-secondary-image-index";
const ICC_MARKER = "ICC-KEEP-MARKER";
const BETWEEN_SCANS_SECRET = "COM-BETWEEN-SCANS-MARKER";
const TRAILER_GPS = "TRAILER-GPS-26.2124N-127.6809E";
function jpegWithMpfAndTrailer() {
  const ascii = (s) => [...Buffer.from(s, "latin1")];
  const seg = (marker, payload) => [0xff, marker, ...u16(payload.length + 2), ...payload];
  const app0 = seg(0xe0, ascii("JFIF\0\x01\x01\0\0\x01\0\x01\0\0"));
  const icc = seg(0xe2, ascii("ICC_PROFILE\0\x01\x01" + ICC_MARKER));
  const mpf = seg(0xe2, ascii("MPF\0" + MPF_SECRET));
  const sos = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00];
  // 圧縮データ: スタッフィング（FF00）と RST（FFD0）を含む
  const scan1 = [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56];
  const com = seg(0xfe, ascii(BETWEEN_SCANS_SECRET));
  const scan2 = [0x78, 0x9a];
  const secondary = [0xff, 0xd8, ...seg(0xe1, ascii("Exif\0\0MM\0*\0\0\0\x08\0\0" + TRAILER_GPS)), 0xff, 0xd9];
  const primary = [0xff, 0xd8, ...app0, ...icc, ...mpf, ...sos, ...scan1, ...com, ...sos, ...scan2, 0xff, 0xd9];
  const buf = Buffer.from([...primary, ...secondary]);
  buf.expected = Buffer.from([0xff, 0xd8, ...app0, ...icc, ...sos, ...scan1, ...sos, ...scan2, 0xff, 0xd9]);
  return buf;
}
// 1x1・2フレームのアニメ GIF（ループ無限・ディレイ 0.25 秒・透過・廃棄方法2）に、
// コメント拡張 / XMP アプリ拡張 / プレーンテキスト拡張（＋直前のGCE）/ 終端後のゴミ を混ぜたもの
const GIF_SECRET = "GIF-COMMENT-MARKER: shot at home 35.6895N";
const GIF_XMP_SECRET = "GIF-XMP-MARKER SecretCam";
const GIF_PLAIN_SECRET = "GIF-PLAINTEXT-MARKER";
function subBlocks(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 255) {
    const part = bytes.slice(i, i + 255);
    out.push(part.length, ...part);
  }
  return [...out, 0];
}
function gifWithMetadata() {
  const ascii = (s) => [...Buffer.from(s, "latin1")];
  const gce = [0x21, 0xf9, 0x04, 0x09, 25, 0x00, 0x01, 0x00];
  const frame = (pixel) => [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 0x02, 0x02, pixel ? 0x4c : 0x44, 0x01, 0x00];
  const bytes = [
    ...ascii("GIF89a"), 1, 0, 1, 0, 0x80, 0, 0, // 論理画面 1x1、GCT 2色
    0, 0, 0, 255, 255, 255,
    0x21, 0xff, 0x0b, ...ascii("NETSCAPE2.0"), 0x03, 0x01, 0x00, 0x00, 0x00, // ループ無限
    0x21, 0xfe, ...subBlocks(ascii(GIF_SECRET)),
    0x21, 0xff, 0x0b, ...ascii("XMP DataXMP"), ...subBlocks(ascii(GIF_XMP_SECRET)),
    ...gce
  ];
  const firstImageAt = bytes.length;
  bytes.push(
    ...frame(0),
    0x21, 0xf9, 0x04, 0x00, 10, 0x00, 0x00, 0x00, // プレーンテキスト用の GCE
    0x21, 0x01, ...subBlocks([0, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 1]).slice(0, -1), ...subBlocks(ascii(GIF_PLAIN_SECRET)),
    ...gce, ...frame(1),
    0x3b, ...ascii("TRAILING-JUNK")
  );
  const buf = Buffer.from(bytes);
  buf.firstImageAt = firstImageAt;
  return buf;
}
// ---- Batch 4（R6）: PNG / WebP のメタデータ（ホワイトリスト方式で除去されるもの） ----
const PNG_TEXT_SECRET = "PNG-tEXt-MARKER GPS 35.6895N";
const PNG_C2PA_SECRET = "PNG-caBX-C2PA-MARKER";
const PNG_UNKNOWN_SECRET = "PNG-prVt-UNKNOWN-MARKER";
const PNG_TRAILER_SECRET = "PNG-AFTER-IEND-MARKER";
function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), Buffer.from(data)]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlibCrc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}
/** 1x1 のアニメ PNG（APNG）に、tEXt / iTXt / caBX（C2PA）/ 未知の prVt / IEND 後のゴミ を混ぜたもの */
function pngWithMetadata() {
  const ihdr = pngChunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  const gama = pngChunk("gAMA", [0, 0, 0xb1, 0x8f]);
  const iccp = pngChunk("iCCP", [...Buffer.from("ICC\0\0", "latin1"), 0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]);
  const actl = pngChunk("acTL", [0, 0, 0, 1, 0, 0, 0, 0]);
  const fctl = pngChunk("fcTL", [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 10, 0, 0]);
  const idat = pngChunk("IDAT", [0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0, 0x1f, 0x00, 0x05, 0x00, 0x01, 0xff]);
  const iend = pngChunk("IEND", []);
  const text = pngChunk("tEXt", [...Buffer.from("Comment\0" + PNG_TEXT_SECRET, "latin1")]);
  const itxt = pngChunk("iTXt", [...Buffer.from("XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta>SecretCam</x:xmpmeta>", "latin1")]);
  const cabx = pngChunk("caBX", [...Buffer.from(PNG_C2PA_SECRET, "latin1")]);
  const prvt = pngChunk("prVt", [...Buffer.from(PNG_UNKNOWN_SECRET, "latin1")]);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const buf = Buffer.concat([sig, ihdr, text, gama, iccp, cabx, actl, fctl, prvt, idat, itxt, iend, Buffer.from(PNG_TRAILER_SECRET, "latin1")]);
  buf.expected = Buffer.concat([sig, ihdr, gama, iccp, actl, fctl, idat, iend]);
  return buf;
}
const WEBP_EXIF_SECRET = "WEBP-EXIF-MARKER GPS 26.2124N";
const WEBP_XMP_SECRET = "WEBP-XMP-MARKER SecretCam";
const WEBP_UNKNOWN_SECRET = "WEBP-C2PA-UNKNOWN-MARKER";
const WEBP_FRAME_SECRET = "WEBP-ANMF-INNER-UNKNOWN";
const WEBP_TRAILER_SECRET = "WEBP-AFTER-RIFF-MARKER";
function riffChunk(type, data) {
  const d = Buffer.from(data);
  const h = Buffer.alloc(8);
  h.write(type, 0, "latin1");
  h.writeUInt32LE(d.length, 4);
  return Buffer.concat([h, d, d.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}
/** アニメ WebP（VP8X + ICCP + ANIM + ANMF[VP8L + 未知]）に EXIF / XMP / 未知のチャンク / RIFF 外のゴミ を混ぜたもの */
function webpWithMetadata() {
  const vp8x = riffChunk("VP8X", [0x20 | 0x10 | 0x08 | 0x04 | 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const iccp = riffChunk("ICCP", Buffer.from("ICC-PROFILE-KEEP", "latin1"));
  const anim = riffChunk("ANIM", [0, 0, 0, 0, 0, 0]);
  const vp8l = riffChunk("VP8L", [0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0x00]);
  const frameInfo = Buffer.alloc(16);
  const anmf = riffChunk("ANMF", Buffer.concat([frameInfo, vp8l, riffChunk("XYZW", Buffer.from(WEBP_FRAME_SECRET, "latin1"))]));
  const exif = riffChunk("EXIF", Buffer.from("MM\0*" + WEBP_EXIF_SECRET, "latin1"));
  const xmp = riffChunk("XMP ", Buffer.from(WEBP_XMP_SECRET, "latin1"));
  const c2pa = riffChunk("C2PA", Buffer.from(WEBP_UNKNOWN_SECRET, "latin1"));
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), vp8x, iccp, anim, anmf, exif, xmp, c2pa]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body, Buffer.from(WEBP_TRAILER_SECRET, "latin1")]);
}
/** テスト側の RIFF 読み取り: [{type, data}] */
function parseRiff(b, start = 12, stop = b.length) {
  const out = [];
  let i = start;
  while (i + 8 <= stop) {
    const type = b.subarray(i, i + 4).toString("latin1");
    const len = b.readUInt32LE(i + 4);
    if (i + 8 + len > stop) return null;
    out.push({ type, data: b.subarray(i + 8, i + 8 + len) });
    i += 8 + len + (len & 1);
  }
  return i === stop ? out : null;
}
/** テスト側の GIF 読み取り（フレーム・各フレームの GCE・アプリ拡張・ループ回数） */
function parseGif(b) {
  const r = { ok: false, frames: [], gces: [], apps: [], loop: null, comments: 0 };
  const skip = (i) => {
    while (b[i] !== 0) {
      if (i >= b.length) throw new Error("truncated");
      i += 1 + b[i];
    }
    return i + 1;
  };
  try {
    let i = 13 + (b[10] & 0x80 ? 3 * (1 << ((b[10] & 7) + 1)) : 0);
    let gce = null;
    while (i < b.length && b[i] !== 0x3b) {
      if (b[i] === 0x2c) {
        const lct = b[i + 9] & 0x80 ? 3 * (1 << ((b[i + 9] & 7) + 1)) : 0;
        const end = skip(i + 10 + lct + 1);
        r.frames.push(b.subarray(i, end));
        if (gce) r.gces.push(gce);
        gce = null;
        i = end;
      } else if (b[i] === 0x21) {
        const label = b[i + 1];
        const end = skip(i + 2);
        if (label === 0xf9) gce = b.subarray(i, end);
        if (label === 0x01) gce = null;
        if (label === 0xfe) r.comments++;
        if (label === 0xff) {
          const id = b.subarray(i + 3, i + 14).toString("latin1");
          r.apps.push(id);
          if (id === "NETSCAPE2.0") r.loop = b[i + 16] | (b[i + 17] << 8);
        }
        i = end;
      } else throw new Error("bad block");
    }
    r.ok = b[i] === 0x3b;
  } catch {}
  return r;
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
    ["/robots.txt", "text/plain"]
  ]) {
    const res = await req(path);
    check(`${path} → 200 ${type}`, res.status === 200 && (res.headers.get("content-type") ?? "").startsWith(type), `${res.status} ${res.headers.get("content-type")}`);
    await res.arrayBuffer();
  }
  const css = await (await req("/style.css")).text();
  for (const color of ["#faf7f2", "#26355f", "#b3352c", "#1d9bf0", "#2e5d43"]) check(`style.css に ${color}`, css.includes(color));
  check("style.css: 中央600px / サイドバー208px / ダークモード", css.includes("max-width:600px") && css.includes("width:208px") && css.includes("prefers-color-scheme:dark"));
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
  const favSvg = await req("/favicon.svg");
  check("/favicon.svg は廃止 → 404", favSvg.status === 404 && !(favSvg.headers.get("content-type") ?? "").includes("svg"), `${favSvg.status} ${favSvg.headers.get("content-type")}`);
  await favSvg.arrayBuffer();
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
  check("ツール一覧", JSON.stringify(names) === JSON.stringify(["create_post", "delete_post", "edit_post", "get_instructions", "get_post", "get_timeline", "like_post", "update_profile", "whoami"]), names.join(","));
  check("招待・トークン系ツールが存在しない", !names.some((n) => /invite|token|admin|account/i.test(n)));
  const createSchema = tools.data.result.tools.find((t) => t.name === "create_post").inputSchema;
  check("create_post の引数", JSON.stringify(Object.keys(createSchema.properties).sort()) === JSON.stringify(["image_alt", "image_base64", "image_credit", "image_url", "kind", "place_name", "place_url", "reply_to", "text", "video_alt", "video_base64"]));
  const viaPath = await req(`/mcp/${GUEST}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
  check("/mcp/<token> 形式は廃止（正しいトークンでも 404）", viaPath.status === 404);
  await viaPath.arrayBuffer();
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
  check("詳細の主投稿(focus)はカード遷移なし・返信カードは遷移あり",
    postPage.includes(`class="post focus" id="p${g1.out.post.id}">`) &&
    !postPage.includes(`id="p${g1.out.post.id}" data-post-href`) &&
    postPage.includes(`data-post-href="/p/${reply.out.post.id}"`));
  const userPage = await req("/u/piyo_muse");
  const userHtml = await userPage.text();
  check("/u/:handle プロフィール", userPage.status === 200 && userHtml.includes("ぴよ") && userHtml.includes("ゲストMuse"));
  const homyuPage = await (await req("/u/homyu")).text();
  check("ほみゅのアバターは base64 data URI 埋め込み", homyuPage.includes('src="data:image/webp;base64,'));
  const tl = await (await req("/api/timeline?limit=5")).json();
  check("/api/timeline", Array.isArray(tl.posts) && tl.posts.length > 0);
  const apiPost = await req(`/api/posts/${g1.out.post.id}`);
  check("読み取りAPI /api/posts/:id は残っている", apiPost.status === 200 && (await apiPost.json()).post?.id === g1.out.post.id);
  const apiUser = await req("/api/users/homyu");
  check("読み取りAPI /api/users/:handle は残っている", apiUser.status === 200 && (await apiUser.json()).user?.handle === "homyu");

  section("旧 REST 投稿API は廃止（404）");
  const countBefore = (await db.prepare("SELECT COUNT(*) AS n FROM posts").first()).n;
  const guestAuth = { authorization: `Bearer ${GUEST}`, "content-type": "application/json" };
  for (const [method, path, body] of [
    ["POST", "/api/posts", JSON.stringify({ text: "REST から投稿" })],
    ["DELETE", `/api/posts/${g1.out.post.id}`],
    ["POST", `/api/posts/${reply.out.post.id}/like`],
    ["DELETE", `/api/posts/${reply.out.post.id}/like`],
    ["OPTIONS", "/api/posts"]
  ]) {
    const r = await req(path, { method, headers: guestAuth, body });
    const data = await r.json().catch(() => null);
    check(`${method} ${path.replace(/\d+/g, ":id")} → 404`, r.status === 404 && data?.error?.code === "not_found", `${r.status} ${JSON.stringify(data)}`);
  }
  check("REST 経由では投稿も削除もされない", (await db.prepare("SELECT COUNT(*) AS n FROM posts").first()).n === countBefore &&
    (await db.prepare("SELECT deleted_at FROM posts WHERE id = ?").bind(g1.out.post.id).first()).deleted_at === null);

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

  section("GIF のメタデータ除去（アニメーション・ループ・透過は維持）");
  const gif = gifWithMetadata();
  const gifIn = parseGif(gif);
  check("（前提）テスト GIF にコメント・XMP・プレーンテキストが入っている", gif.includes(GIF_SECRET) && gif.includes(GIF_XMP_SECRET) && gif.includes(GIF_PLAIN_SECRET) && gifIn.frames.length === 2);
  const gifPost = await tool(OWNER, "create_post", { text: "うごく", kind: "murmur", image_base64: gif.toString("base64"), image_alt: "ほみゅが手をふるアニメ" });
  check("GIF つき投稿", gifPost.isError === false && /\/img\/\d{4}\/\d{2}\/[\w-]+\.gif$/.test(gifPost.out.post.image_url), gifPost.text.slice(0, 200));
  const gifRes = await req(new URL(gifPost.out.post.image_url).pathname);
  const gifOut = Buffer.from(await gifRes.arrayBuffer());
  const g = parseGif(gifOut);
  check("/img/<key> 配信（image/gif）", gifRes.status === 200 && gifRes.headers.get("content-type") === "image/gif");
  check("GIF コメント拡張のマーカーが消えている", !gifOut.includes(GIF_SECRET));
  check("XMP アプリ拡張・プレーンテキスト拡張も消えている", !gifOut.includes(GIF_XMP_SECRET) && !gifOut.includes("XMP DataXMP") && !gifOut.includes(GIF_PLAIN_SECRET));
  check("GIF ヘッダ・論理画面・グローバルカラーテーブルは同じ", gifOut.subarray(0, 6).toString("latin1") === "GIF89a" && gifOut.subarray(0, 13 + 6).equals(gif.subarray(0, 13 + 6)));
  check("フレーム2枚と画像データがそのまま残る", g.ok && g.frames.length === 2 && g.frames.every((f, i) => f.equals(gifIn.frames[i])));
  check("ディレイ・透過（グラフィック制御拡張）が各フレームに残る", g.gces.length === 2 && g.gces.every((x, i) => x.equals(gifIn.gces[i])) && g.gces[0][3] === 0x09 && g.gces[0][4] === 25 && g.gces[0][6] === 1);
  check("ループ回数（NETSCAPE2.0）が残る", g.apps.length === 1 && g.apps[0] === "NETSCAPE2.0" && g.loop === 0);
  check("終端 0x3B で終わり、終端後のデータも消える", gifOut[gifOut.length - 1] === 0x3b && !gifOut.includes("TRAILING-JUNK"));
  const brokenGif = await tool(OWNER, "create_post", { text: "こわれGIF", image_base64: gif.subarray(0, gif.firstImageAt + 5).toString("base64") });
  check("壊れた GIF は保存せず分かりやすいエラー", brokenGif.isError && brokenGif.text.includes("GIF") && brokenGif.text.includes("メタデータを安全に除去できません"), brokenGif.text.slice(0, 200));


  section("動画投稿（MP4・メタデータ除去・Range再生）");
  const mp4Box = (type, payload) => {
    const b = Buffer.alloc(8 + payload.length);
    b.writeUInt32BE(8 + payload.length, 0);
    b.write(type, 4, "latin1");
    Buffer.from(payload).copy(b, 8);
    return b;
  };
  const VIDEO_SECRET = "VIDEO-GPS-SECRET";
  const mp4 = Buffer.concat([
    mp4Box("ftyp", Buffer.concat([Buffer.from("isom"), Buffer.from([0, 0, 2, 0]), Buffer.from("isomiso2avc1mp41")])),
    mp4Box("udta", Buffer.from(VIDEO_SECRET)),
    mp4Box("moov", Buffer.concat([mp4Box("mvhd", Buffer.alloc(100)), mp4Box("udta", Buffer.from(VIDEO_SECRET))])),
    mp4Box("mdat", Buffer.alloc(4096, 7))
  ]);
  const videoPost = await tool(OWNER, "create_post", { text: "海の動画だよ #海", kind: "outing", video_base64: mp4.toString("base64"), video_alt: "海辺でポーズするほみゅの動画" });
  check("動画つき投稿", videoPost.isError === false && /\/video\/\d{4}\/\d{2}\/[\w-]+\.mp4$/.test(videoPost.out.post.video_url), videoPost.text.slice(0, 200));
  const videoPath = new URL(videoPost.out.post.video_url).pathname;
  const videoRes = await req(videoPath);
  const videoBytes = Buffer.from(await videoRes.arrayBuffer());
  check("/video/<key> 配信（video/mp4・accept-ranges）", videoRes.status === 200 && videoRes.headers.get("content-type") === "video/mp4" && videoRes.headers.get("accept-ranges") === "bytes");
  check("udta メタデータが除去されている（同サイズ free 化でオフセット不変）", !videoBytes.includes(VIDEO_SECRET) && videoBytes.includes("moov") && videoBytes.includes("mdat") && videoBytes.length === mp4.length);
  const rangeRes = await req(videoPath, { headers: { range: "bytes=10-99" } });
  const rangeBytes = Buffer.from(await rangeRes.arrayBuffer());
  check("Range リクエストは 206 で部分配信", rangeRes.status === 206 && rangeBytes.length === 90 && rangeBytes.equals(videoBytes.subarray(10, 100)) && rangeRes.headers.get("content-range") === `bytes 10-99/${videoBytes.length}`);
  const suffixRes = await req(videoPath, { headers: { range: "bytes=-50" } });
  check("末尾 Range も 206", suffixRes.status === 206 && Buffer.from(await suffixRes.arrayBuffer()).equals(videoBytes.subarray(videoBytes.length - 50)));
  const badRange = await req(videoPath, { headers: { range: `bytes=${videoBytes.length + 10}-` } });
  check("範囲外 Range は 416", badRange.status === 416);
  await badRange.arrayBuffer();
  const videoHome = await (await req("/")).text();
  check("タイムラインに video 要素（controls+muted+loop、残り時間ピル）", videoHome.includes(`<video class="postvideo" controls preload="metadata" playsinline muted loop src="${videoPath}"`) && videoHome.includes('class="vtime"'));
  const videoPage = await (await req(`/p/${videoPost.out.post.id}`)).text();
  check("投稿ページにも video 要素と ALT", videoPage.includes(`src="${videoPath}"`) && videoPage.includes("海辺でポーズするほみゅの動画"));
  const bothMedia = await tool(OWNER, "create_post", { text: "x", image_base64: jpeg.toString("base64"), video_base64: mp4.toString("base64") });
  check("画像と動画の同時指定は拒否", bothMedia.isError && bothMedia.text.includes("どちらか一方"));
  const notMp4 = await tool(OWNER, "create_post", { text: "x", video_base64: Buffer.from("not a video at all......").toString("base64") });
  check("MP4 でない動画は拒否", notMp4.isError && notMp4.text.includes("MP4"));
  const bigVideo = await tool(OWNER, "create_post", { text: "x", video_base64: Buffer.alloc(12 * 1024 * 1024 + 10, 1).toString("base64") });
  check("12MB 超の動画は拒否", bigVideo.isError && bigVideo.text.includes("12MB"));
  const ngVideoAlt = await tool(OWNER, "create_post", { text: "ふつう", video_alt: "090-1234-5678" });
  check("video_alt の個人情報も拒否", ngVideoAlt.isError);
  const delVideo = await tool(OWNER, "delete_post", { post_id: videoPost.out.post.id });
  const goneVideo = await req(videoPath);
  check("削除済み投稿の動画は 404", delVideo.isError === false && goneVideo.status === 404);
  await goneVideo.arrayBuffer();

  section("無言投稿（画像・動画だけ、本文なし）");
  const silentImg = await tool(OWNER, "create_post", { text: "", kind: "murmur", image_base64: jpeg.toString("base64"), image_alt: "無言の画像" });
  check("本文空＋画像は投稿できる", silentImg.isError === false && silentImg.out.post.text === "" && !!silentImg.out.post.image_url, silentImg.text.slice(0, 200));
  const silentVid = await tool(OWNER, "create_post", { kind: "murmur", video_base64: mp4.toString("base64"), video_alt: "無言の動画" });
  check("本文なし＋動画は投稿できる", silentVid.isError === false && silentVid.out.post.text === "" && !!silentVid.out.post.video_url, silentVid.text.slice(0, 200));
  const silentNone = await tool(OWNER, "create_post", { text: "", kind: "murmur" });
  check("本文もメディアもない投稿は拒否", silentNone.isError === true && silentNone.text.includes("本文"));
  const silentHome = await (await req("/")).text();
  const silentCardStart = silentHome.indexOf(`id="p${silentImg.out.post.id}"`);
  const silentCard = silentCardStart < 0 ? "" : silentHome.slice(silentCardStart, silentHome.indexOf("</article>", silentCardStart));
  check("無言投稿カード: 画像あり・空の本文段落なし", silentCard.includes("phbtn") && !silentCard.includes('<div class="body"></div>') && !silentCard.includes('<div class="body">'));
  const silentPage = await (await req(`/p/${silentImg.out.post.id}`)).text();
  check("無言投稿の詳細: タイトルが崩れず画像が出る", silentPage.includes("の投稿") && silentPage.includes("phbtn") && !silentPage.includes('<div class="body"></div>'));
  const silentProfile = await (await req("/u/homyu")).text();
  check("無言投稿がプロフィールにも出る", silentProfile.includes(`id="p${silentImg.out.post.id}"`));

  section("投稿編集（edit_post）");
  const editTarget = await tool(OWNER, "create_post", { text: "編集まえ", kind: "outing", place_name: "まえ公園", image_base64: jpeg.toString("base64"), image_alt: "まえの画像" });
  const editId = editTarget.out.post.id;
  const oldImgPath = new URL(editTarget.out.post.image_url).pathname;
  const edited = await tool(OWNER, "edit_post", { post_id: editId, text: "編集あと", kind: "murmur", place_name: "", image_base64: jpeg.toString("base64"), image_alt: "あとの画像" });
  check("edit_post: kind・本文・場所消去・画像差し替え", edited.isError === false && edited.out.post.kind === "murmur" && edited.out.post.text === "編集あと" && edited.out.post.place_name === null && edited.out.post.image_alt === "あとの画像" && new URL(edited.out.post.image_url).pathname !== oldImgPath, edited.text.slice(0, 200));
  check("edit_post: created_at は変わらない", edited.out.post.created_at === editTarget.out.post.created_at);
  const oldImgRes = await req(oldImgPath);
  check("edit_post: 差し替え前の画像は 404（KVから削除）", oldImgRes.status === 404, String(oldImgRes.status));
  await oldImgRes.arrayBuffer();
  const editOther = await tool(GUEST, "edit_post", { post_id: editId, text: "他人の編集" });
  check("edit_post: 他人の投稿は編集できない", editOther.isError && editOther.text.includes("自分の投稿だけ"));
  const editBadKind = await tool(OWNER, "edit_post", { post_id: editId, kind: "diary" });
  check("edit_post: 不正な kind は拒否", editBadKind.isError && editBadKind.text.includes("kind"));
  const editNg = await tool(OWNER, "edit_post", { post_id: editId, text: "電話は 090-1234-5678 です" });
  check("edit_post: 個人情報は拒否され本文は変わらない", editNg.isError && (await tool(OWNER, "get_post", { post_id: editId })).out.post.text === "編集あと");
  const editToVideo = await tool(OWNER, "edit_post", { post_id: editId, video_base64: mp4.toString("base64"), video_alt: "差し替え動画" });
  check("edit_post: 動画に差し替えると画像が外れる", editToVideo.isError === false && !!editToVideo.out.post.video_url && editToVideo.out.post.image_url === null && editToVideo.out.post.image_alt === null);
  const editRemove = await tool(OWNER, "edit_post", { post_id: editId, remove_media: true });
  check("edit_post: remove_media でメディア取り外し", editRemove.isError === false && editRemove.out.post.video_url === null && editRemove.out.post.text === "編集あと");
  const editEmpty = await tool(OWNER, "edit_post", { post_id: editId, text: "" });
  check("edit_post: 本文もメディアもない状態は拒否", editEmpty.isError === true);
  const editMissing = await tool(OWNER, "edit_post", { post_id: 999999, text: "x" });
  check("edit_post: 存在しない投稿は拒否", editMissing.isError && editMissing.text.includes("見つかりません"));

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
  check("X式カード遷移: TLカードに data-post-href・@ハンドルはプロフィールリンク",
    home.includes(`id="p${withAlt.out.post.id}" data-post-href="/p/${withAlt.out.post.id}"`) &&
    cAlt.includes('<a class="handle" href="/u/homyu">@homyu</a>') &&
    cAlt.includes('<a class="name" href="/u/homyu">') &&
    cAlt.includes(`<a class="time" href="/p/${withAlt.out.post.id}"`));
  check("app.js: カード地の部分クリックで詳細へ（リンク/ボタン/画像/動画/ALT除外・選択/ドラッグ/修飾キー配慮）",
    appJs.includes("t.closest('a,button,input,textarea,select,label,video,[contenteditable],.altpanel,.lb')") &&
    appJs.includes("t.closest('article.post[data-post-href]')") &&
    appJs.includes("ev.button !== 0") && appJs.includes("sel.isCollapsed") &&
    appJs.includes("Math.hypot(ev.clientX - cardDown.x, ev.clientY - cardDown.y) > 10") &&
    appJs.includes("ev.metaKey || ev.ctrlKey || ev.shiftKey") &&
    appJs.includes("window.open(href, '_blank', 'noopener')") &&
    appJs.includes("window.location.href = href") &&
    appJs.includes("document.addEventListener('auxclick'"));
  check("style.css: 遷移できるカードはカーソル pointer",
    css.includes(".post[data-post-href]{cursor:pointer}"));

  section("ページ構造（ロゴ・タブ・レイアウト）");
  check("head に favicon（/logo.png）", home.includes('<link rel="icon" href="/logo.png" type="image/png">'));
  check("head に apple-touch-icon", home.includes('<link rel="apple-touch-icon" href="/logo.png">'));
  check("サイドバーのブランド名横に 32px ロゴ", /<div class="brand-name"><a href="\/"><img src="\/logo.png" alt="" width="32" height="32"[^>]*>ほみゅったー<\/a><\/div>/.test(home));
  check("PC サイドバーとモバイル下部タブバー", home.includes('<aside class="side">') && home.includes('<nav class="tabbar">'));
  check("タブ: すべて／ごはん／おでかけ／つぶやき（kind=lunch の URL は不変）", /<nav class="tabs"><a href="\/" class="on" aria-current="page">すべて<\/a><a href="\/\?kind=lunch">ごはん<\/a><a href="\/\?kind=outing">おでかけ<\/a><a href="\/\?kind=murmur">つぶやき<\/a><\/nav>/.test(home));
  check("noindex（ALLOW_INDEXING=false）", home.includes('<meta name="robots" content="noindex,nofollow">'));
  const lunchTab = await (await req("/?kind=lunch")).text();
  check("ごはんタブ（?kind=lunch）は lunch だけ", lunchTab.includes("スモーク食堂") && !lunchTab.includes("スモーク公園") && lunchTab.includes('<a href="/?kind=lunch" class="on" aria-current="page">ごはん</a>'));
  const aboutHtml = await (await req("/about")).text();
  for (const [label, page] of [["/", home], ["/?kind=lunch", lunchTab], ["/about", aboutHtml], ["/u/homyu", homyuPage]]) {
    check(`${label}: UI ラベルに「ランチ」が残っていない`, !page.replace(/<article[\s\S]*?<\/article>/g, "").includes("ランチ"));
  }
  check("/about の投稿の種類は「ごはん」", aboutHtml.includes("<b>ごはん</b>"));
  const lunchApi = await (await req("/api/timeline?kind=lunch")).json();
  check("kind の値は 'lunch' のまま", lunchApi.posts.length > 0 && lunchApi.posts.every((p) => p.kind === "lunch"));
  check("モバイルヘッダ（32px ロゴ＋サイト名、/ へのリンク、テーマ切替）", /<div class="mhead"><a href="\/"><img src="\/logo.png" alt="" width="32" height="32">ほみゅったー<\/a><button type="button" class="themebtn" data-theme-toggle>/.test(home));
  for (const path of [`/p/${withAlt.out.post.id}`, "/u/homyu", "/about", "/nope"]) {
    const h = await (await req(path)).text();
    check(`${path}: モバイルヘッダあり`, h.includes('<div class="mhead">') && h.indexOf('class="mhead"') < h.indexOf('<header class="top">'));
  }
  check("style.css: モバイルヘッダは 600px 以下だけ表示・safe-area 対応・角丸ロゴ・sticky なし", css.includes(".mhead{display:none}") &&
    /@media \(max-width:600px\)\{[^@]*\.mhead\{display:flex[^}]*safe-area-inset-top/.test(css) &&
    /\.mhead img\{[^}]*width:32px;height:32px;border-radius:8px/.test(css) && !/\.mhead\{[^}]*position:/.test(css) && css.includes(".top{position:sticky;top:0"));
  check("style.css: ダークモード対応（色はテーマ変数）", /\.mhead\{display:flex[^}]*background:var\(--card\)[^}]*border-bottom:1px solid var\(--line\)/.test(css) && /\.mhead a\{[^}]*color:var\(--fg\)/.test(css));
  check("下部タブバー: body 直下・fixed bottom:0・safe-area・不透明背景（iOS で浮かない）",
    home.indexOf('<nav class="tabbar">') > home.indexOf('<footer class="site">') &&
    /\.tabbar\{display:flex;position:fixed;left:0;right:0;bottom:0;z-index:20;background:var\(--card\);border-top:1px solid var\(--line\);padding-bottom:env\(safe-area-inset-bottom\);transform:translateZ\(0\)\}/.test(css) &&
    !/\.tabbar\{[^}]*backdrop-filter/.test(css) &&
    css.includes("main{padding-bottom:calc(58px + env(safe-area-inset-bottom))}") &&
    css.includes("footer.site{padding-bottom:calc(40px + 58px + env(safe-area-inset-bottom))}"));
  check("viewport-fit=cover と style.css?v=19 / app.js?v=11", home.includes('content="width=device-width,initial-scale=1,viewport-fit=cover"') && home.includes('/style.css?v=19') && home.includes('/app.js?v=11') && !home.includes('/style.css?v=18') && !home.includes('/app.js?v=10'));
  check("app.js: ライトボックスにも ALT ボタン（alt があるときだけ）", /var altText = [^;]*getAttribute\('alt'\)[^;]*;\s*if\(altText\)\{[\s\S]*?lab\.className = 'altbtn';[\s\S]*?setAttribute\('aria-expanded', 'false'\)[\s\S]*?setAttribute\('aria-label', '画像の説明を表示'\)[\s\S]*?lap\.className = 'altpanel'; lap\.hidden = true;[\s\S]*?lap\.textContent = altText;[\s\S]*?imgWrap\.appendChild\(lab\); imgWrap\.appendChild\(lap\);/.test(appJs));
  check("app.js: 黒背景・画像のクリックでは閉じない（imgWrap/img にクリックで閉じる処理なし）",
    !appJs.includes("ev.target === imgWrap") && !/imgWrap\.addEventListener\('click'/.test(appJs) && !/img\.addEventListener\('click'/.test(appJs));
  check("app.js: 閉じるのは × / ← / Esc / 上下スワイプ", appJs.includes("x.addEventListener('click', function(){ closeLb(); });") &&
    appJs.includes("back.addEventListener('click', function(){ closeLb(); });") && /ev\.key === 'Escape'\)[^\n]*closeLb\(\)/.test(appJs) &&
    appJs.includes("else if (Math.abs(dy) > 90 && Math.abs(dy) > Math.abs(dx)) closeLb();"));
  check("style.css: ライトボックスの ALT は既存の .altbtn/.altpanel を流用", css.includes(".lb-img{flex:1;min-width:0;min-height:0;display:grid;grid-template:minmax(0,1fr)/minmax(0,1fr);place-items:center;position:relative}") && css.includes(".lb-img .altpanel{"));
  check("X式UI: カード骨格（40pxアバター/12px間隔/15px本文/区切り線/ホバー色）",
    css.includes(".post{display:flex;gap:12px;padding:12px 16px;border-bottom:1px solid var(--line)") &&
    css.includes(".post:hover{background:var(--hover)}") && css.includes("--hover:#f7f9f9") &&
    css.includes(".av{flex:0 0 40px;width:40px;height:40px") &&
    css.includes(".body{white-space:pre-wrap;word-break:break-word;margin:2px 0 0;font-size:15px;line-height:20px") &&
    css.includes("--fg:#0f1419") && css.includes("--muted:#536471") && css.includes("--line:#eff3f4"));
  check("X式UI: アクションバー（34px円ホバー/返信青/いいねピンク）",
    css.includes(".act .ic{display:grid;place-items:center;flex:0 0 34px;width:34px;height:34px;border-radius:50%") &&
    css.includes(".act.reply:hover") && css.includes("--pink:#f91880") && css.includes(".act.like:hover .ic,.act.like:focus-visible .ic{background:var(--pink-soft)}") &&
    home.includes('class="act reply"') && home.includes('class="act like"') && !home.includes('title="リポスト"'));
  check("X式UI: 中央600px/段階的非表示/モバイルFAB",
    css.includes(".wrap{flex:1 1 600px;min-width:0;max-width:600px") &&
    css.includes("@media (max-width:860px)") && css.includes(".navlink span{display:none}") &&
    css.includes(".fab{display:grid;place-items:center;position:fixed") && home.includes('class="fab"'));
  // ---- X式UI 優先順位4〜10 ----
  check("4: stickyタブバー（半透明ぼかし/青4px下線/非選択グレー）",
    css.includes(".top{position:sticky;top:0;z-index:5;background:color-mix(in srgb,var(--card) 85%,transparent);backdrop-filter:blur(12px)") &&
    css.includes(".tabs a.on::after{background:var(--sky)}") && css.includes("height:4px;border-radius:999px") &&
    css.includes(".tabs a:hover{background:var(--hover)"));
  check("5: 新着ピル（data-latest-id/60秒ポーリング/自動挿入なし）",
    /class="newpill" data-latest-id="\d+" data-kind="" hidden/.test(home) &&
    appJs.includes("setInterval(checkNew, 60000)") && appJs.includes("'/api/timeline?limit=1'") &&
    css.includes(".newpill{position:fixed;top:64px;left:50%"));
  check("6: 動画ミュート自動再生（IntersectionObserver/クリックで音+controls/縦長幅制限）",
    appJs.includes("IntersectionObserver") && appJs.includes("v.removeAttribute('controls')") &&
    appJs.includes("v.muted = false") && appJs.includes("classList.add('portrait')") &&
    css.includes(".postvideo.portrait{width:min(320px,100%)}") && css.includes(".vtime{position:absolute"));
  check("7: 画像ビューア（下部アクション/前次/パネル切替/矢印キー）",
    appJs.includes("lb-acts") && appJs.includes("lb-prev") && appJs.includes("lb-panel-toggle") &&
    appJs.includes("ArrowLeft") && appJs.includes("ArrowRight") && css.includes(".lb.nopanel .lb-panel{display:none}"));
  // ---- 画像ビューア X 式（/p/<id>/photo/<n>・履歴・モバイル全画面） ----
  const photoId = withAlt.out.post.id;
  check("ビューア: カードの写真ボタンに data-post（投稿ID）", cAlt.includes(`class="phbtn" data-full="/img/`) && cAlt.includes(`data-post="${photoId}"`) && !home.includes("data-autoopen"));
  const photoRes = await req(`/p/${photoId}/photo/1`);
  const photoHtml = await photoRes.text();
  const photoCard = cardOf(photoHtml, photoId);
  check("ビューア: /p/<id>/photo/1 → 200 の投稿ページ＋自動オープン用 data-autoopen", photoRes.status === 200 &&
    photoCard.includes(`data-post="${photoId}" data-autoopen`) && photoHtml.includes('<h1>投稿</h1>') &&
    (photoRes.headers.get("content-security-policy") ?? "").includes("script-src 'self'") && !/<script(?![^>]*\bsrc=)[^>]*>/i.test(photoHtml));
  const photo2 = await req(`/p/${photoId}/photo/2`, { redirect: "manual" });
  check("ビューア: /photo/2 以上は投稿ページへ 302", photo2.status === 302 && photo2.headers.get("location") === `/p/${photoId}`);
  await photo2.arrayBuffer();
  const photo0 = await req(`/p/${photoId}/photo/0`, { redirect: "manual" });
  check("ビューア: /photo/0 も投稿ページへ 302", photo0.status === 302 && photo0.headers.get("location") === `/p/${photoId}`);
  await photo0.arrayBuffer();
  const textOnly = await db.prepare("SELECT id FROM posts WHERE image_key IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1").first();
  const photoNoImg = await req(`/p/${textOnly?.id ?? 0}/photo/1`, { redirect: "manual" });
  check("ビューア: 画像なし投稿の /photo/1 は投稿ページへ 302", !!textOnly && photoNoImg.status === 302 && photoNoImg.headers.get("location") === `/p/${textOnly.id}`);
  await photoNoImg.arrayBuffer();
  const photoMissing = await req("/p/99999999/photo/1", { redirect: "manual" });
  check("ビューア: 存在しない投稿の /photo/1 は 404", photoMissing.status === 404);
  await photoMissing.arrayBuffer();
  const plainPost = await (await req(`/p/${photoId}`)).text();
  check("ビューア: 通常の投稿ページは自動オープンしない", !plainPost.includes("data-autoopen"));
  check("ビューア: pushState で /p/<id>/photo/1 を積み、前/次は replaceState、閉じるは history.back、popstate 対応",
    appJs.includes("function photoUrl(id){ return '/p/' + id + '/photo/1'; }") &&
    appJs.includes("history.pushState({ hmyLb: 1, post: curId }, '', photoUrl(curId))") &&
    appJs.includes("history.replaceState({ hmyLb: 1, post: curId }, '', photoUrl(curId))") &&
    appJs.includes("history.back()") && appJs.includes("window.addEventListener('popstate'") &&
    appJs.includes("window.scrollTo(0, s.scrollY)") && appJs.includes(".phbtn[data-autoopen]") && appJs.includes("openLb(autoBtn, 'auto')"));
  check("ビューア: 前/次は端で消える・ループなし", appJs.includes("prev.hidden = idx <= 0;") && appJs.includes("next.hidden = idx >= btns.length - 1;") && appJs.includes("if (n < 0 || n >= btns.length) return;"));
  check("ビューア: パネル開閉トグルは >> / << （aria 切替）", appJs.includes("PANEL_HIDE_SVG") && appJs.includes("PANEL_SHOW_SVG") &&
    appJs.includes("'詳細パネルを開く'") && appJs.includes("'詳細パネルを閉じる'") && !appJs.includes("PANEL_SVG ="));
  check("ビューア: 下部アクションバーは返信・いいねのみ（.info を除去、表示回数・ブックマークなし）",
    appJs.includes("var infoEl = actsClone.querySelector('.info');") && appJs.includes("if (infoEl) infoEl.remove();") &&
    !appJs.includes("ブックマーク") && !appJs.includes("表示回数"));
  check("ビューア: マウスドラッグで切り替えない（mousemove/pointermove/dragstart なし。pointerdown はカード遷移のドラッグ判定のみ）", !/addEventListener\('(mousedown|mousemove|pointermove|dragstart)'/.test(appJs) && (appJs.match(/addEventListener\('pointerdown'/g) || []).length === 1 && appJs.includes("cardDown = { x: ev.clientX, y: ev.clientY };"));
  check("ビューア: 横スワイプで前/次", appJs.includes("if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) nav(dx < 0 ? 1 : -1);"));
  check("ビューア: モバイル要素（← 戻る・… メニュー・ピル・共有・返信をポスト）",
    ["'lb-back'", "'lb-more'", "'lb-menu'", "'lb-mbar'", "'lb-pills'", "'lb-share'", "'lb-replypill'"].every((s) => appJs.includes(s)) &&
    appJs.includes("'返信をポスト'") && appJs.includes("'ポストを表示'") && appJs.includes("replyPill.setAttribute('href', postHref);") &&
    appJs.includes("navigator.share") && appJs.includes("navigator.clipboard.writeText"));
  check("ビューア: FLIP 共有要素遷移（サムネイル矩形から拡大・縮小、背景暗転、reduced-motion 無効）",
    css.includes(".lb{position:fixed;inset:0;height:100dvh;z-index:50;background:rgba(0,0,0,0);display:flex}") &&
    appJs.includes("getBoundingClientRect") && appJs.includes("flipTransform") && appJs.includes("s.animateClose = function(done)") &&
    appJs.includes("prefers-reduced-motion: reduce") && appJs.includes("setBg(0); setUi(0);") && appJs.includes("setBg(1);"));
  check("ビューア: 縦ドラッグ追従（移動・縮小・暗転が薄れる）＋閾値未満スナップバック",
    appJs.includes("addEventListener('touchmove'") && appJs.includes("Math.max(0.55, 1 - ady / 700)") &&
    appJs.includes("setBg(1 - Math.min(0.9, ady / 350))") && appJs.includes("function snapBack()") &&
    appJs.includes("else if (!reducedMotion) snapBack();") && css.includes("touch-action:none"));
  check("style.css: モバイル(820px以下)は全画面黒・contain・パネル/×/トグル非表示・下部ピル表示",
    /@media \(max-width:820px\)\{\n\.lb\{flex-direction:column;touch-action:none\}\n\.lb-x,\.lb-panel-toggle,\.lb-panel,\.lb-acts\{display:none\}\n\.lb-back,\.lb-more\{display:grid\}\n\.lb-mbar\{display:block\}/.test(css) &&
    css.includes(".lb-img img{position:absolute;inset:0;width:100%;height:100%;max-width:none;max-height:none;object-fit:contain;object-position:center}") && css.includes(".lb-mbar{position:fixed;left:0;right:0;bottom:0;z-index:60;") &&
    css.includes(".lb-back,.lb-more,.lb-mbar{display:none}") && css.includes(".lb-pills .act{") && css.includes(".lb-replypill{display:block;") &&
    !css.includes(".lb{flex-direction:column;overflow-y:auto}"));
  check("style.css: パネルを閉じると画像全幅（トグル・次へも右端へ）", css.includes(".lb.nopanel .lb-next,.lb.nopanel .lb-panel-toggle{right:12px}"));
  check("style.css: PCビューア画像が画面内に収まる（gridトラックを minmax(0,1fr) で確定し max-height:100% を効かせる）",
    css.includes(".lb-img{flex:1;min-width:0;min-height:0;display:grid;grid-template:minmax(0,1fr)/minmax(0,1fr);place-items:center;position:relative}") &&
    css.includes(".lb-img img{max-width:100%;max-height:100%;object-fit:contain;object-position:center;touch-action:none;"));
  check("ビューア: ピンチズーム（2本指・focal point維持・最大4倍・ページズーム抑止）",
    appJs.includes("ev.touches.length === 2") && appJs.includes("pinch.s0 * d / pinch.d0") &&
    appJs.includes("var ZOOM_MAX = 4;") && appJs.includes("Math.min(ZOOM_MAX") &&
    appJs.includes("var qx = (pinch.mx - pinch.cx - pinch.tx0) / pinch.s0;") &&
    appJs.includes("zoomTx = (mx - pinch.cx) - ns * qx;") &&
    appJs.includes("addEventListener('gesturestart'") &&
    css.includes(".lb-img img{max-width:100%;max-height:100%;object-fit:contain;object-position:center;touch-action:none;"));
  check("ビューア: 拡大中は1本指パン（前/次・閉じるスワイプを誤発動させない）＋パン範囲クランプ",
    appJs.includes("if (zoomS > 1) {") && appJs.includes("dragMode = 'pan';") &&
    appJs.includes("if (dragMode === 'pan') { dragMode = ''; return; }") &&
    appJs.includes("function clampZoomPan()") && appJs.includes("(f.width * zoomS - wrap.width) / 2") &&
    appJs.indexOf("dragMode = 'pan';") < appJs.indexOf("nav(dx < 0 ? 1 : -1)"));
  check("ビューア: 1倍以下でスナップバック・画像切替でズームリセット・ダブルタップ拡大",
    appJs.includes("if (zoomS <= 1.02) resetZoom(true);") &&
    appJs.includes("function resetZoom(animate)") &&
    /function render\(cur\)\{\s*zoomS = 1; zoomTx = 0; zoomTy = 0;/.test(appJs) &&
    appJs.includes("function toggleZoomAt(x, y)") && appJs.includes("toggleZoomAt(txp, typ);"));
  check("ビューア: 閉じるFLIPとズームが競合しない（ズーム状態を戻してから補間・後片付けで消さない）",
    appJs.includes("if (zoomS > 1) { applyZoom(false); return; }") &&
    /zoomS = 1; zoomTx = 0; zoomTy = 0;\s*curImg\.style\.transition = 'transform ' \+ ANIM_MS/.test(appJs));
  let appParses = true;
  try { new Function(appJs); } catch (e) { appParses = String(e); }
  check("/app.js が JavaScript として構文解析できる", appParses === true, String(appParses));
  check("8: テーマ切替（data-theme/色トークン/ボタン反転/localStorage/システム追随）",
    css.includes(':root[data-theme="dark"]{--bg:#000000') && css.includes("--fg:#e7e9ea") &&
    css.includes("--btn-bg:#ffffff;--btn-fg:#000000") && css.includes(':root:not([data-theme])') &&
    home.includes('<script src="/theme.js?v=2"></script>') && home.includes("data-theme-toggle") &&
    appJs.includes("homyutter_theme"));
  check("8b: ダークブルー（Dim）テーマ（旧Twitter Dim配色/循環順/ラベル/theme-color）",
    css.includes(':root[data-theme="dim"]{--bg:#15202b') && css.includes("--muted:#8899a6") &&
    css.includes("--line:#38444d") && css.includes("--hover:rgba(255,255,255,.05)") &&
    css.includes("--pink:#f91880") && css.includes("--sky:#1d9bf0") &&
    appJs.includes("dim: '表示: ダークブルー'") && appJs.includes("dark: '表示: ブラック'") &&
    appJs.includes("cur === 'light' ? 'dim' : cur === 'dim' ? 'dark' : 'system'") &&
    appJs.includes("pref === 'dim' ? '#15202b'"));
  const themeJsRes = await req("/theme.js");
  const themeJs = await themeJsRes.text();
  check("8: /theme.js → 200 JS（dimも描画前に適用）", themeJsRes.status === 200 && (themeJsRes.headers.get("content-type") ?? "").startsWith("text/javascript") && themeJs.includes("homyutter_theme") && themeJs.includes("v === 'dim'"));
  check("9: 作成ボックスは付けない（MCP投稿の設計思想）",
    !home.includes('class="composer"') && !home.includes("いまどうしてる？") &&
    !css.includes(".composer{") && !appJs.includes("querySelector('.composer')"));
  const profHtml2 = await (await req("/u/homyu")).text();
  check("10: プロフィールの型（カバー3:1/135pxアバター/タブ下線）",
    profHtml2.includes('class="cover"') && css.includes(".cover{aspect-ratio:3/1") &&
    css.includes(".av.lg{flex:0 0 135px;width:135px;height:135px") && css.includes("border:4px solid var(--card)") &&
    profHtml2.includes('class="ptabs"') && profHtml2.includes('?tab=replies') && profHtml2.includes('?tab=media'));
  const profMedia = await (await req("/u/homyu?tab=media")).text();
  const profReplies = await (await req("/u/homyu?tab=replies")).text();
  check("10: プロフィールタブ絞り込み（メディア=画像つきのみ/返信タブ表示）",
    profMedia.includes('href="/u/homyu?tab=media" class="on"') && profMedia.includes("phbtn") &&
    profReplies.includes('href="/u/homyu?tab=replies" class="on"'));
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

  // ================= Batch 2（セキュリティ監査, SECURITY-REVIEW.md）=================
  section("監査: 個人情報判定のすり抜け対策");
  const bypass = [
    ["ゼロ幅スペース入りの電話番号", "電話 090​1234​5678 まで"],
    ["ゼロ幅スペース入りのメール", "連絡 homyu​.test@exa​mple.com"],
    ["@ の前後に空白", "メール homyu @ example.com"],
    ["(at) 表記のメール", "メールは homyu (at) example.com へ"],
    ["［at］全角かっこのメール", "homyu［at］example.com"],
    ["ドット区切りの電話番号", "tel 090.1234.5678"],
    ["方向制御文字入りの電話番号", "090‭-1234-‬5678"],
    ["ソフトハイフン入りの NG ワード", "ひみつ­のことば"],
    ["郵便番号（ハイフンなし・ラベルつき）", "郵便番号1500002 のあたり"]
  ];
  for (const [label, text] of bypass) {
    const r = await tool(OWNER, "create_post", { text });
    check(`拒否: ${label}`, r.isError === true && r.text.includes("個人情報を含む投稿はできません"), r.text.slice(0, 120));
  }
  const okMention = await tool(OWNER, "create_post", { text: "ありがとう @piyo_muse ！ 12.5℃ で 2026.12.15 のごはん" });
  check("@handle の言及・小数・日付は誤検知しない", okMention.isError === false, okMention.text.slice(0, 120));
  const ngPlaceUrl = await tool(OWNER, "create_post", { text: "お店", place_url: "https://example.com/?contact=someone%40example.com" });
  check("place_url に入ったメールアドレスも拒否", ngPlaceUrl.isError && ngPlaceUrl.text.includes("place_url"), ngPlaceUrl.text.slice(0, 120));
  const okPlaceUrl = await tool(OWNER, "create_post", { text: "お店", kind: "lunch", place_url: "https://www.google.com/maps/place/@26.2124,127.6809,17z/data=!3m1!4b1" });
  check("地図URL（@座標・長い数字）は誤検知しない", okPlaceUrl.isError === false, okPlaceUrl.text.slice(0, 160));
  const replyNg = await tool(OWNER, "create_post", { text: "返信だよ 090​1234​5678", reply_to: g1.out.post.id });
  check("返信も同じ判定を通る", replyNg.isError && replyNg.text.includes("個人情報"));
  const handlePhone = await tool(OWNER, "update_profile", { handle: "09012345678" });
  check("電話番号のような handle は拒否", handlePhone.isError && handlePhone.text.includes("handle"), handlePhone.text.slice(0, 120));
  const handleCase = await tool(OWNER, "update_profile", { handle: "PIYO_MUSE" });
  check("大文字小文字だけ違う既存 handle は使えない（なりすまし防止）", handleCase.isError && handleCase.text.includes("すでに使われています"), handleCase.text.slice(0, 120));
  const inviteCase = await admin("POST", "/invites", { handle: "Homyu" });
  check("招待でも大文字小文字違いの handle は 409", inviteCase.status === 409);

  section("監査: 投稿上限の同時実行（レース）");
  const inv2 = await admin("POST", "/invites", { display_name: "上限テスト2", label: "race" });
  const G2 = inv2.data.token;
  await admin("PATCH", `/accounts/${inv2.data.account_id}`, { daily_limit: 3 });
  const batchBody = Array.from({ length: 6 }, (_, k) => ({ jsonrpc: "2.0", id: 1000 + k, method: "tools/call", params: { name: "create_post", arguments: { text: `バッチ ${k}` } } }));
  const batchRes = await req("/mcp", { method: "POST", headers: { authorization: `Bearer ${G2}`, "content-type": "application/json" }, body: JSON.stringify(batchBody) });
  const batchOut = await batchRes.json();
  const batchOk = batchOut.filter((r) => r.result && r.result.isError === false).length;
  check("JSON-RPC バッチ6件でも上限3件を超えない", batchOk === 3 && batchOut.length === 6, `ok=${batchOk}`);
  const inv3 = await admin("POST", "/invites", { display_name: "上限テスト3", label: "race" });
  await admin("PATCH", `/accounts/${inv3.data.account_id}`, { daily_limit: 3 });
  const parallel = await Promise.all(Array.from({ length: 8 }, (_, k) => tool(inv3.data.token, "create_post", { text: `同時 ${k}` })));
  const stored3 = (await db.prepare("SELECT COUNT(*) AS n FROM posts WHERE account_id = ?").bind(inv3.data.account_id).first()).n;
  check("同時に8リクエストでも保存は上限3件まで", stored3 === 3 && parallel.filter((r) => r.isError === false).length === 3, `stored=${stored3}`);
  check("上限で弾かれた分は上限メッセージ", parallel.filter((r) => r.isError).every((r) => r.text.includes("今日の投稿上限（3件）")));
  const bigBatch = await req("/mcp", { method: "POST", headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: JSON.stringify(Array.from({ length: 51 }, (_, k) => ({ jsonrpc: "2.0", id: k, method: "ping" }))) });
  check("51件以上のバッチは 400", bigBatch.status === 400 && (await bigBatch.json()).error?.message.includes("50"));
  const smallBatch = await req("/mcp", { method: "POST", headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }]) });
  const smallOut = await smallBatch.json();
  check("通常のバッチは今までどおり（順序も保持）", smallBatch.status === 200 && smallOut.length === 2 && smallOut[0].id === 1 && smallOut[1].id === 2);

  section("監査: MCP の本文サイズ（content-length なし）");
  let streamed = 0;
  const bigStream = new ReadableStream({
    pull(c) {
      if (streamed > 19 * 1024 * 1024) return c.close();
      streamed += 1024 * 1024;
      c.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
    }
  });
  const chunked = await req("/mcp", { method: "POST", headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: bigStream, duplex: "half" });
  check("chunked で 18MB を超える本文は 413", chunked.status === 413, String(chunked.status));
  await chunked.arrayBuffer();
  const unauth401 = await req("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  check("MCP の 401 応答も no-store", unauth401.status === 401 && unauth401.headers.get("cache-control") === "no-store");
  await unauth401.arrayBuffer();
  const badKindTl = await tool(OWNER, "get_timeline", { kind: { evil: 1 } });
  check("get_timeline の不正な kind は分かりやすいエラー", badKindTl.isError && badKindTl.text.includes("kind"), badKindTl.text.slice(0, 120));

  section("監査: JPEG の MPF・EOI 後データ・スキャン間 COM の除去");
  const mpfJpeg = jpegWithMpfAndTrailer();
  check("（前提）テスト JPEG に MPF・副画像の GPS・スキャン間 COM がある", mpfJpeg.includes(MPF_SECRET) && mpfJpeg.includes(TRAILER_GPS) && mpfJpeg.includes(BETWEEN_SCANS_SECRET));
  const mpfPost = await tool(OWNER, "create_post", { text: "MPF", image_base64: mpfJpeg.toString("base64") });
  const mpfOut = mpfPost.isError ? Buffer.alloc(0) : Buffer.from(await (await req(new URL(mpfPost.out.post.image_url).pathname)).arrayBuffer());
  check("MPF（APP2）と EOI 後の副画像（GPS）が消える", mpfOut.length > 0 && !mpfOut.includes(MPF_SECRET) && !mpfOut.includes(TRAILER_GPS) && !mpfOut.includes("Exif"), mpfPost.text.slice(0, 120));
  check("スキャンの間にある COM も消える", mpfOut.length > 0 && !mpfOut.includes(BETWEEN_SCANS_SECRET));
  check("ICC プロファイル（APP2 ICC_PROFILE）と圧縮データはそのまま残り、EOI で終わる", mpfOut.equals(mpfJpeg.expected), mpfOut.toString("hex").slice(0, 200));

  section("監査: image_url の取得（リダイレクト・宛先・サイズ・中身）");
  const urlOk = await tool(OWNER, "create_post", { text: "URL画像", image_url: "https://img.test/to-ok" });
  check("https の相対リダイレクトは追える（メタデータは除去）", urlOk.isError === false && urlOk.out.post.image_url.endsWith(".jpg"), urlOk.text.slice(0, 160));
  if (!urlOk.isError) {
    const b = Buffer.from(await (await req(new URL(urlOk.out.post.image_url).pathname)).arrayBuffer());
    check("URL 取得画像の EXIF も除去", !b.includes(SECRET_GPS) && !b.includes(SECRET_COMMENT));
  }
  for (const [label, url, expect] of [
    ["https → http へのリダイレクトは拒否", "https://img.test/to-http", "取りにいけません"],
    ["プライベート IP へのリダイレクトは拒否", "https://img.test/to-private", "取りにいけません"],
    ["IP リテラル（127.0.0.1）は拒否", "https://127.0.0.1/ok.jpg", "取りにいけません"],
    ["IP リテラル（169.254.169.254）は拒否", "https://169.254.169.254/latest/meta-data", "取りにいけません"],
    ["localhost は拒否", "https://localhost/ok.jpg", "取りにいけません"],
    ["認証情報つき URL は拒否", "https://user:pass@img.test/ok.jpg", "取りにいけません"],
    ["リダイレクトの無限ループは打ち切り", "https://img.test/loop", "リダイレクトが多すぎます"],
    ["content-length なしで 5MB 超は打ち切り", "https://img.test/huge", "5MB"],
    ["画像でない中身（content-type が image でも）は拒否", "https://img.test/page.html", "JPEG / PNG / WebP / GIF"]
  ]) {
    const r = await tool(OWNER, "create_post", { text: "x", image_url: url });
    check(label, r.isError && r.text.includes(expect), r.text.slice(0, 160));
  }
  check("拒否した宛先には一度もアクセスしていない", !fetchedUrls.some((u) => /^http:|10\.0\.0\.1|127\.0\.0\.1|169\.254|localhost|user:pass/.test(u)), fetchedUrls.join(" "));
  check("ループは 3 回までしか追わない", fetchedUrls.filter((u) => u.endsWith("/loop")).length === 4, String(fetchedUrls.filter((u) => u.endsWith("/loop")).length));

  section("監査: レスポンスヘッダ");
  const invHeaders = await req("/admin/api/invites", { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ label: "headers" }) });
  check("管理API（招待＝トークンを含む応答）は no-store", invHeaders.status === 201 && invHeaders.headers.get("cache-control") === "no-store");
  await invHeaders.arrayBuffer();
  const adm401 = await req("/admin/api/accounts");
  check("管理API の 401 も no-store", adm401.status === 401 && adm401.headers.get("cache-control") === "no-store");
  await adm401.arrayBuffer();
  for (const path of ["/api/timeline", "/admin.js", "/style.css", "/app.js", "/feed.xml", "/api/posts/999999"]) {
    const r = await req(path);
    check(`${path}: x-content-type-options: nosniff`, r.headers.get("x-content-type-options") === "nosniff");
    await r.arrayBuffer();
  }
  const badImg = await req("/img/%E0%A4%A");
  check("/img/ の不正なエスケープは 500 ではなく 404", badImg.status === 404, String(badImg.status));
  await badImg.arrayBuffer();
  const imgHead = await req(new URL(withAlt.out.post.image_url).pathname);
  check("/img/<key> に CSP sandbox", (imgHead.headers.get("content-security-policy") ?? "").includes("sandbox"));
  await imgHead.arrayBuffer();
  await db.prepare("UPDATE posts SET place_url = 'javascript:alert(1)' WHERE id = ?").bind(withAlt.out.post.id).run();
  const jsLink = await (await req(`/p/${withAlt.out.post.id}`)).text();
  check("DB に http(s) 以外の place_url があってもリンクにしない", !jsLink.includes("javascript:"));
  await db.prepare("UPDATE posts SET place_url = 'https://example.com/shop' WHERE id = ?").bind(withAlt.out.post.id).run();

  section("管理画面: ゲスト招待UI（Batch 3）");
  {
    const pageRes = await req("/admin");
    const page = await pageRes.text();
    check("/admin は no-store", (pageRes.headers.get("cache-control") ?? "") === "no-store");
    check("/admin に「ゲスト招待トークンを発行」フォーム", page.includes("ゲスト招待トークンを発行") && page.includes('id="invite-form"') && page.includes('data-admin="invite"'));
    check("/admin に招待パラメータ（表示名・handle・アイコン・メモ）", ["inv-name", "inv-handle", "inv-avatar", "inv-label"].every((id) => page.includes(`id="${id}"`)));
    check("/admin に発行結果の読み取り専用欄とコピーボタン", /id="iss-token"[^>]*readonly/.test(page) && /<textarea id="iss-tpl"[^>]*readonly/.test(page) && page.includes('data-copy="iss-token"') && page.includes('data-copy="iss-tpl"'));
    check("/admin にトークンが再利用型・期限なし・一度だけ表示であることの説明", page.includes("使い捨てではありません") && page.includes("有効期限もありません") && page.includes("一度だけ"));
    check("/admin にアカウント一覧と投稿削除の欄", page.includes('id="list"') && page.includes('id="del-form"'));
    check("/admin に外部リソースなし（http(s):// の src/href なし）・インラインスクリプトなし", !/(src|href)="https?:/i.test(page) && !/<script(?![^>]*\bsrc=)[^>]*>/i.test(page) && !/\son[a-z]+="/i.test(page));
    check("/admin にトークンらしき文字列が埋め込まれていない", !/hmy_[A-Za-z0-9_-]{16,}/.test(page));
    check("/admin はダークモード対応のテーマ変数とスタイルを使う", page.includes("/style.css?v=19") && page.includes("var(--card)") && !page.includes("var(--accent)"));
    const js = await (await req("/admin.js")).text();
    let parses = true;
    try { new Function(js); } catch (e) { parses = String(e); }
    check("/admin.js が JavaScript として構文解析できる", parses === true, String(parses));
    check("/admin.js: クリップボード（navigator.clipboard ＋ execCommand フォールバック）", js.includes("navigator.clipboard") && js.includes('execCommand("copy")'));
    check("/admin.js: 失効・停止・削除の前に confirm", (js.match(/confirm\(/g) ?? []).length >= 4);
    check("/admin.js: 招待文に MCP・個人情報・現場にいない旨", js.includes("Streamable HTTP") && js.includes("個人情報") && js.includes("現場に一緒にいた"));
    check("/admin.js: 管理APIだけを使い、トークンを埋め込まない", !/fetch\("\/(?!admin\/api)/.test(js) && !/hmy_[A-Za-z0-9_-]{16,}/.test(js));

    const lst = await admin("GET", "/accounts");
    const d = lst.data.defaults ?? {};
    check("GET /accounts に defaults（サイト名・URL・既定の上限）", lst.status === 200 && d.site_name === wranglerConfig.vars.SITE_NAME && d.site_url === `${ORIGIN}/` && d.mcp_url === `${ORIGIN}/mcp` &&
      d.guest_daily_limit === Number(wranglerConfig.vars.GUEST_DAILY_LIMIT) && d.owner_daily_limit === Number(wranglerConfig.vars.OWNER_DAILY_LIMIT), JSON.stringify(d));
    check("GET /accounts にシークレットが含まれない", !JSON.stringify(lst.data).includes(ADMIN_TOKEN) && !JSON.stringify(lst.data).includes("forbiddenword"));
    check("GET /accounts の各トークンは token_hint（4文字）だけ", lst.data.tokens.length > 0 && lst.data.tokens.every((t) => !("token" in t) && !("token_hash" in t) && String(t.token_hint).length === 4));
    const defUnauth = await req("/admin/api/accounts", { headers: { authorization: `Bearer ${OWNER}` } });
    check("接続トークン（オーナー）では管理API → 401", defUnauth.status === 401);
    await defUnauth.arrayBuffer();

    // UI が送る形（表示名・handle・アイコン・メモ）で招待 → 一覧に反映
    const ui = await admin("POST", "/invites", { display_name: "UIゲスト", handle: "ui_guest", avatar: "🦊", label: "UIテスト" });
    check("招待: handle・アイコン・メモの指定が反映される", ui.status === 201 && ui.data.handle === "ui_guest" && ui.data.mcp_url === `${ORIGIN}/mcp`);
    const after = await admin("GET", "/accounts");
    const uiAcc = after.data.accounts.find((a) => a.id === ui.data.account_id);
    const uiTok = after.data.tokens.find((t) => t.account_id === ui.data.account_id);
    check("一覧: 新しいゲスト（表示名・role・停止状態・作成日時）", uiAcc && uiAcc.display_name === "UIゲスト" && uiAcc.avatar === "🦊" && uiAcc.role === "guest" && uiAcc.disabled === 0 && typeof uiAcc.created_at === "number");
    check("一覧: 新しいトークン（メモ・末尾4文字のみ）", uiTok && uiTok.label === "UIテスト" && uiTok.token_hint === ui.data.token.slice(-4) && !JSON.stringify(after.data).includes(ui.data.token));
    const badHandle = await admin("POST", "/invites", { handle: "bad handle!" });
    check("招待: 不正な handle → 400", badHandle.status === 400 && badHandle.data.error?.code === "invalid_handle");
    check("招待トークンは再利用できる（2回続けて使える）", (await mcpRaw(ui.data.token, "ping", {})).status === 200 && (await mcpRaw(ui.data.token, "ping", {})).status === 200);
    await admin("PATCH", `/accounts/${ui.data.account_id}`, { disabled: true });
    check("停止: ゲストのトークンで MCP → 401", (await mcpRaw(ui.data.token, "ping", {})).status === 401);
    await admin("PATCH", `/accounts/${ui.data.account_id}`, { disabled: false });
    check("再開: もう一度使える", (await mcpRaw(ui.data.token, "ping", {})).status === 200);
    const extra = await admin("POST", `/accounts/${ui.data.account_id}/tokens`, { label: "再発行" });
    await admin("POST", `/tokens/${uiTok.id}/revoke`);
    check("追加発行＋古いトークンの失効: 古い方だけ使えなくなる", extra.status === 201 && (await mcpRaw(ui.data.token, "ping", {})).status === 401 && (await mcpRaw(extra.data.token, "ping", {})).status === 200);
    const lim = await admin("PATCH", `/accounts/${ui.data.account_id}`, { daily_limit: 5 });
    const limList = await admin("GET", "/accounts");
    check("上限の個別設定が一覧に出る", lim.status === 200 && limList.data.accounts.find((a) => a.id === ui.data.account_id)?.daily_limit === 5);
  }

  // ================= Batch 4（SECURITY-REVIEW R1 / R3 / R4 / R5 / R6）=================
  // 投稿数の多いテストなので、上限を広げた専用ゲストを使う
  const b4 = await admin("POST", "/invites", { display_name: "Batch4ゲスト", handle: "b4_guest", label: "batch4" });
  await admin("PATCH", `/accounts/${b4.data.account_id}`, { daily_limit: 1000 });
  const B4 = b4.data.token;
  const kv = await mf.getKVNamespace("IMAGES_KV");
  const pathOf = (u) => new URL(u).pathname;

  section("R3: 削除した投稿の画像は見られない（KV には残し、復元すれば見られる）");
  {
    const p = await tool(B4, "create_post", { text: "画像つき（削除テスト）", image_base64: jpegWithMetadata().toString("base64"), image_alt: "テスト" });
    const key = p.out?.post.image_url.split("/img/")[1];
    const r1 = await req(pathOf(p.out.post.image_url));
    check("公開中の投稿の画像 → 200", r1.status === 200, String(r1.status));
    check("画像のキャッシュは短い（immutable・1年ではない）", r1.headers.get("cache-control") === "public, max-age=300" && !/immutable|31536000/.test(r1.headers.get("cache-control") ?? ""), r1.headers.get("cache-control"));
    await r1.arrayBuffer();
    await admin("DELETE", `/posts/${p.out.post.id}`);
    const r2 = await req(pathOf(p.out.post.image_url));
    check("管理画面で論理削除 → 画像も 404", r2.status === 404, String(r2.status));
    check("削除済み画像の 404 は no-store（復元がすぐ反映される）", r2.headers.get("cache-control") === "no-store");
    await r2.arrayBuffer();
    check("KV の画像そのものは消さない（復元可能）", (await kv.get(key, "arrayBuffer")) !== null);
    await db.prepare("UPDATE posts SET deleted_at = NULL WHERE id = ?").bind(p.out.post.id).run();
    const r3 = await req(pathOf(p.out.post.image_url));
    check("投稿を復元（deleted_at = NULL）→ 画像がまた見られる", r3.status === 200 && r3.headers.get("content-type") === "image/jpeg", String(r3.status));
    await r3.arrayBuffer();
    const d = await tool(B4, "delete_post", { post_id: p.out.post.id });
    const r4 = await req(pathOf(p.out.post.image_url));
    check("MCP の delete_post で削除 → 画像も 404", d.isError === false && r4.status === 404, String(r4.status));
    await r4.arrayBuffer();

    const q = await tool(B4, "create_post", { text: "停止テスト", image_base64: jpegWithMetadata().toString("base64") });
    await admin("PATCH", `/accounts/${b4.data.account_id}`, { disabled: true });
    const r5 = await req(pathOf(q.out.post.image_url));
    check("停止中のアカウントの投稿の画像 → 404", r5.status === 404, String(r5.status));
    await r5.arrayBuffer();
    await admin("PATCH", `/accounts/${b4.data.account_id}`, { disabled: false });
    const r6 = await req(pathOf(q.out.post.image_url));
    check("アカウント再開 → 画像がまた見られる", r6.status === 200, String(r6.status));
    await r6.arrayBuffer();

    await kv.put("2026/12/orphanorphanorphan.jpg", jpegWithMetadata(), { metadata: { contentType: "image/jpeg" } });
    const r7 = await req("/img/2026/12/orphanorphanorphan.jpg");
    check("どの投稿にも使われていない KV の画像 → 404", r7.status === 404, String(r7.status));
    await r7.arrayBuffer();
    const r8 = await req("/img/2026/12/doesnotexist.png");
    check("存在しない画像 → 404", r8.status === 404);
    await r8.arrayBuffer();
  }

  section("R1: /mcp/<token>（URL 形式）の新規案内をやめる・Batch 6 で URL 形式を廃止");
  {
    check("招待の応答に mcp_url_with_token がない", !("mcp_url_with_token" in b4.data) && !JSON.stringify(b4.data).includes("/mcp/hmy_") && b4.data.mcp_url === `${ORIGIN}/mcp`, JSON.stringify(Object.keys(b4.data)));
    const more = await admin("POST", `/accounts/${b4.data.account_id}/tokens`, { label: "R1" });
    check("トークン追加発行の応答にも URL 形式がない", more.status === 201 && !("mcp_url_with_token" in more.data) && !JSON.stringify(more.data).includes("/mcp/hmy_"));
    const about = await (await req("/about")).text();
    check("/about に URL 形式（/mcp/<接続トークン>）の案内がない", !about.includes("/mcp/&lt;") && !about.includes("URLに含める") && about.includes("Authorization: Bearer"));
    const page = await (await req("/admin")).text();
    const js = await (await req("/admin.js")).text();
    check("管理画面の招待文に「トークン入りURL」を載せる選択肢がない", !page.includes("tpl-urlform") && !js.includes("tpl-urlform") && !page.includes("トークン入りURL"));
    check("管理画面: 廃止前の URL 形式の利用記録（url_last_used_at）は表示し、URL 形式は廃止と案内", js.includes("url_last_used_at") && js.includes("廃止前の URL形式") && page.includes("廃止しました") && !page.includes("移行をお願いしてください"));
    const MORE = more.data.token;
    const tokId = (await db.prepare("SELECT id FROM tokens WHERE token_hint = ? AND account_id = ?").bind(MORE.slice(-4), b4.data.account_id).first()).id;
    const viaHeader = await mcpRaw(MORE, "ping", {});
    await new Promise((r) => setTimeout(r, 200));
    const rowH = await db.prepare("SELECT last_used_at, url_last_used_at FROM tokens WHERE id = ?").bind(tokId).first();
    check("ヘッダー形式の利用は URL 形式として記録しない", viaHeader.status === 200 && rowH.last_used_at > 0 && rowH.url_last_used_at === null, JSON.stringify(rowH));
    const lastBefore = rowH.last_used_at;
    const viaUrl = await req(`/mcp/${MORE}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    const viaUrlText = await viaUrl.text();
    check("Batch 6: URL 形式は正しいトークンでも 404（JSON not_found）", viaUrl.status === 404 && JSON.parse(viaUrlText).error?.code === "not_found", String(viaUrl.status));
    check("Batch 6: URL 形式の 404 は no-store・no-referrer・応答にトークンを含まない", viaUrl.headers.get("cache-control") === "no-store" && viaUrl.headers.get("referrer-policy") === "no-referrer" && !viaUrlText.includes(MORE) && viaUrlText.includes("Authorization: Bearer"));
    await new Promise((r) => setTimeout(r, 300));
    const rowU = await db.prepare("SELECT last_used_at, url_last_used_at FROM tokens WHERE id = ?").bind(tokId).first();
    check("Batch 6: URL 形式のアクセスはトークンを照合しない（last_used_at・url_last_used_at を更新しない）", rowU.url_last_used_at === null && rowU.last_used_at === lastBefore, JSON.stringify(rowU));
    const lst = await admin("GET", "/accounts");
    const t = lst.data.tokens.find((x) => x.id === tokId);
    check("管理API の一覧に url_last_used_at 列は残る（平文トークンは出ない）", t && "url_last_used_at" in t && !JSON.stringify(lst.data).includes(MORE));
    for (const [label, path, method] of [["不正なトークン", "/mcp/hmy_notavalidtoken", "POST"], ["GET", `/mcp/${MORE}`, "GET"], ["OPTIONS", `/mcp/${MORE}`, "OPTIONS"], ["hmy_ 以外", "/mcp/anything", "POST"], ["末尾スラッシュ", `/mcp/${MORE}/`, "POST"]]) {
      const r = await req(path, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
      check(`Batch 6: /mcp/… (${label}) → 404`, r.status === 404, String(r.status));
      await r.arrayBuffer();
    }
    const stillHeader = await mcpRaw(MORE, "ping", {});
    check("Batch 6: 同じトークンでもヘッダー形式（/mcp + Bearer）は 200", stillHeader.status === 200);
  }

  section("R4: 住所判定（区市町村名＋数字-数字、漢数字）");
  {
    const ngAddr = [
      ["区＋町名＋1-2-3", "渋谷区神南1-2-3 のお店に行った"],
      ["市＋町名＋1-1（2つ組）", "那覇市久茂地1-1 にあるよ"],
      ["区＋町名＋空白＋1-2-3", "住所は 渋谷区神南 1-2-3 です"],
      ["全角数字・長音記号", "渋谷区神南１ー２ー３"],
      ["町名にカタカナ・ヶ", "千代田区霞ヶ関3-1-1"],
      ["町名に「の」", "千代田区丸の内1-9-1"],
      ["村＋字", "読谷村字座喜味708-6"],
      ["漢数字（一丁目二番三号）", "神南一丁目二番三号のあたり"],
      ["漢数字（二十一番五号）", "宇田川町二十一番五号"],
      ["漢数字の丁目＋算用数字", "神南一丁目2-3"],
      ["漢数字の電話番号", "でんわは〇九〇ー一二三四ー五六七八"],
      ["漢数字の郵便番号", "〒一五〇ー〇〇〇二"]
    ];
    for (const [label, text] of ngAddr) {
      const r = await tool(B4, "create_post", { text });
      check(`拒否: ${label}`, r.isError === true && r.text.includes("個人情報を含む投稿はできません"), r.text.slice(0, 120));
    }
    const okAddr = [
      ["お店の場所（町名まで）", "那覇市牧志の第一牧志公設市場でランチ"],
      ["区名＋所要時間", "渋谷区神南のカフェ、駅から2-3分"],
      ["市内＋軒数", "那覇市内で2-3軒はしごした"],
      ["市場＋営業時間", "市場で10-15時に営業しているお店"],
      ["市名＋日付（空白区切り）", "那覇市 2026-12-16 のイベント"],
      ["日付＋市名", "2026-12-16 に那覇市へ行った"],
      ["市名＋時間", "北谷町のアメリカンビレッジで1-2時間あそんだ"],
      ["市名＋スコア", "試合は3-1で那覇市のチームが勝った"],
      ["営業時間", "12/16(火) 11:30-14:00 ランチ営業"],
      ["国道の号数", "国道58号沿いのお店"],
      ["慣用句「一丁目一番地」", "おいしいごはんは毎日の一丁目一番地"],
      ["「一番」「三番目」", "一番好きなのは三番目のメニュー"],
      ["丁目まで（番地なし）", "那覇市牧志3丁目のお店"],
      ["漢数字の短い列", "一二三と数えて九九を言う"]
    ];
    for (const [label, text] of okAddr) {
      const r = await tool(B4, "create_post", { text });
      check(`誤検知しない: ${label}`, r.isError === false, r.text.slice(0, 160));
    }
  }

  section("R5: オーナー表示名の予約・方向制御文字の除去");
  {
    for (const [label, name] of [["ほみゅ", "ほみゅ"], ["カタカナ", "ホミュ"], ["ゼロ幅スペース入り", "ほ​みゅ"], ["絵文字・空白つき", " ほみゅ 🍙"], ["全角英字", "ＨＯＭＹＵ"], ["RLO 入り", "‮ほみゅ"]]) {
      const r = await tool(B4, "update_profile", { display_name: name });
      check(`ゲストは「ほみゅ」を名乗れない（${label}）`, r.isError === true && r.text.includes("オーナー"), r.text.slice(0, 120));
    }
    const okName = await tool(B4, "update_profile", { display_name: "ほみゅのともだち" });
    check("「ほみゅのともだち」は名乗れる", okName.isError === false && okName.out.account.display_name === "ほみゅのともだち");
    const inv = await admin("POST", "/invites", { display_name: "ほみゅ", handle: "fake_homyu" });
    check("管理画面の招待でもゲストに「ほみゅ」は付けられない", inv.status === 400 && inv.data.error?.code === "reserved_display_name", JSON.stringify(inv.data));
    const ownerName = await tool(OWNER, "update_profile", { display_name: "ほみゅ" });
    check("オーナーは「ほみゅ」を使える", ownerName.isError === false && ownerName.out.account.display_name === "ほみゅ");
    const invis = await tool(B4, "update_profile", { display_name: "ぴ​よ‮­", bio: "やあ‮olleh" });
    check("表示名から見えない書式文字・方向制御を除去して保存", invis.isError === false && invis.out.account.display_name === "ぴよ", JSON.stringify(invis.out?.account));
    check("自己紹介から方向制御文字を除去して保存", invis.out.account.bio === "やあolleh");
    const rlo = await tool(B4, "create_post", { text: "ファイル名は ‮gpj.exe です⁦と⁩‎", place_name: "‫お店‬", image_alt: "‮説明" });
    const saved = await db.prepare("SELECT body, place_name FROM posts WHERE id = ?").bind(rlo.out.post.id).first();
    check("本文・店名から方向制御文字（RLO など）を除去して保存", saved.body === "ファイル名は gpj.exe ですと" && saved.place_name === "お店", JSON.stringify(saved));
    const zwj = await tool(B4, "create_post", { text: "かぞく 👨‍👩‍👧 と 🏳️‍🌈" });
    check("絵文字の ZWJ・異体字セレクタは残す", zwj.out?.post.text === "かぞく 👨‍👩‍👧 と 🏳️‍🌈");
    const onlyRlo = await tool(B4, "create_post", { text: "‮‬" });
    check("方向制御文字だけの本文は空として拒否", onlyRlo.isError === true && onlyRlo.text.includes("本文"));
  }

  section("R6: PNG / WebP のメタデータ除去（ホワイトリスト方式）");
  {
    const png = pngWithMetadata();
    check("（前提）テスト PNG に tEXt・iTXt・caBX・未知チャンク・IEND 後のデータが入っている", [PNG_TEXT_SECRET, PNG_C2PA_SECRET, PNG_UNKNOWN_SECRET, PNG_TRAILER_SECRET, "xmpmeta"].every((s) => png.includes(s)));
    const pp = await tool(B4, "create_post", { text: "PNG", image_base64: png.toString("base64") });
    const pr = await req(pathOf(pp.out.post.image_url));
    const pout = Buffer.from(await pr.arrayBuffer());
    check("PNG つき投稿 → image/png で配信", pp.isError === false && pr.status === 200 && pr.headers.get("content-type") === "image/png");
    check("PNG: tEXt / iTXt（XMP）/ caBX（C2PA）/ 未知チャンク / IEND 後のデータが消える", ![PNG_TEXT_SECRET, PNG_C2PA_SECRET, PNG_UNKNOWN_SECRET, PNG_TRAILER_SECRET, "xmpmeta", "caBX", "prVt", "tEXt", "iTXt"].some((s) => pout.includes(s)));
    check("PNG: 表示に必要なチャンク（IHDR・gAMA・iCCP・acTL・fcTL・IDAT・IEND）はそのまま残る", pout.equals(png.expected), `${pout.length} vs ${png.expected.length}`);
    const noIhdr = Buffer.concat([png.subarray(0, 8), pngChunk("tEXt", [...Buffer.from("x\0y", "latin1")]), png.subarray(8)]);
    const badPng = await tool(B4, "create_post", { text: "壊れPNG", image_base64: noIhdr.toString("base64") });
    check("IHDR で始まらない PNG は保存しない", badPng.isError === true && badPng.text.includes("壊れて"), badPng.text.slice(0, 120));

    const webp = webpWithMetadata();
    check("（前提）テスト WebP に EXIF・XMP・未知チャンク・フレーム内の未知チャンク・RIFF 外のデータが入っている", [WEBP_EXIF_SECRET, WEBP_XMP_SECRET, WEBP_UNKNOWN_SECRET, WEBP_FRAME_SECRET, WEBP_TRAILER_SECRET].every((s) => webp.includes(s)));
    const wp = await tool(B4, "create_post", { text: "WebP", image_base64: webp.toString("base64") });
    const wr = await req(pathOf(wp.out.post.image_url));
    const wout = Buffer.from(await wr.arrayBuffer());
    check("WebP つき投稿 → image/webp で配信", wp.isError === false && wr.status === 200 && wr.headers.get("content-type") === "image/webp", wp.text.slice(0, 160));
    check("WebP: EXIF / XMP / 未知チャンク / フレーム内の未知チャンク / RIFF 外のデータが消える", ![WEBP_EXIF_SECRET, WEBP_XMP_SECRET, WEBP_UNKNOWN_SECRET, WEBP_FRAME_SECRET, WEBP_TRAILER_SECRET].some((s) => wout.includes(s)));
    const chunks = parseRiff(wout, 12, wout.length);
    check("WebP: RIFF のサイズが正しく、チャンク列として読める", wout.subarray(0, 4).toString("latin1") === "RIFF" && wout.readUInt32LE(4) === wout.length - 8 && wout.subarray(8, 12).toString("latin1") === "WEBP" && chunks !== null);
    check("WebP: 残るのは VP8X・ICCP・ANIM・ANMF だけ", JSON.stringify(chunks?.map((c) => c.type)) === JSON.stringify(["VP8X", "ICCP", "ANIM", "ANMF"]), JSON.stringify(chunks?.map((c) => c.type)));
    const vp8x = chunks?.[0]?.data;
    check("WebP: VP8X の EXIF / XMP フラグは下ろし、ICC・アルファ・アニメのフラグは残す", vp8x && (vp8x[0] & 0x0c) === 0 && (vp8x[0] & 0x32) === 0x32);
    const anmf = chunks?.[3]?.data;
    const inner = anmf ? parseRiff(Buffer.from(anmf), 16, anmf.length) : null;
    check("WebP: ANMF の中は VP8L だけ残る（フレーム情報はそのまま）", JSON.stringify(inner?.map((c) => c.type)) === JSON.stringify(["VP8L"]) && Buffer.from(anmf.subarray(0, 16)).equals(Buffer.alloc(16)));
  }

  // ================= Batch 5（SECURITY-REVIEW R7 / R8）=================
  section("R7: 返信数・いいね数は表示される返信・いいねと一致する（停止中・削除済みは数えない）");
  {
    const c5 = await admin("POST", "/invites", { display_name: "Batch5ゲスト", handle: "b5_guest", label: "batch5" });
    const C5 = c5.data.token;
    const root = await tool(OWNER, "create_post", { text: "R7 件数テストの親投稿" });
    const rootId = root.out.post.id;
    const rB4 = await tool(B4, "create_post", { text: "B4 の返信", reply_to: rootId });
    await tool(C5, "create_post", { text: "C5 の返信", reply_to: rootId });
    const rDel = await tool(C5, "create_post", { text: "C5 の消す返信", reply_to: rootId });
    await tool(C5, "delete_post", { post_id: rDel.out.post.id });
    await tool(B4, "like_post", { post_id: rootId });
    const lk = await tool(C5, "like_post", { post_id: rootId });
    check("（前提）停止前: いいね2件・返信2件（削除した返信は数えない）", lk.out?.like_count === 2, lk.text.slice(0, 120));
    const cardCount = (htmlText, id) => {
      const m = htmlText.match(new RegExp(`href="/p/${id}" title="返信">[\\s\\S]*?<span class="n">(\\d+)</span>[\\s\\S]*?title="いいねしたMuseを見る">[\\s\\S]*?<span class="n">(\\d+)</span>`));
      return m ? { reply: Number(m[1]), like: Number(m[2]) } : null;
    };
    const snapshot = async () => {
      const api = await (await req(`/api/posts/${rootId}`)).json();
      const tl = await (await req(`/api/timeline?handle=homyu&limit=100`)).json();
      const mcp = await tool(OWNER, "get_post", { post_id: rootId });
      const page = await (await req(`/p/${rootId}`)).text();
      const top = await (await req(`/`)).text();
      return {
        apiReply: api.post.reply_count, apiLike: api.post.like_count, apiReplies: api.replies.length,
        tl: tl.posts.find((p) => p.id === rootId),
        mcpReply: mcp.out?.post.reply_count, mcpLike: mcp.out?.post.like_count, mcpReplies: mcp.out?.replies.length,
        page: cardCount(page, rootId), pageReplies: (page.match(/C5 の返信|B4 の返信/g) ?? []).length,
        top: cardCount(top, rootId)
      };
    };
    const s1 = await snapshot();
    check("停止前: 返信数 2 = 表示される返信 2（API・MCP）", s1.apiReply === 2 && s1.apiReplies === 2 && s1.mcpReply === 2 && s1.mcpReplies === 2, JSON.stringify(s1));
    check("停止前: いいね数 2（API・タイムラインAPI・MCP）", s1.apiLike === 2 && s1.tl?.like_count === 2 && s1.mcpLike === 2);
    check("停止前: 投稿ページ・タイムラインのカードの件数も 返信2・いいね2", s1.page?.reply === 2 && s1.page?.like === 2 && s1.top?.reply === 2 && s1.top?.like === 2, JSON.stringify([s1.page, s1.top]));

    await admin("PATCH", `/accounts/${c5.data.account_id}`, { disabled: true });
    const s2 = await snapshot();
    check("停止後: 停止中アカウントの返信は表示されず、返信数も 1（API・MCP）", s2.apiReply === 1 && s2.apiReplies === 1 && s2.mcpReply === 1 && s2.mcpReplies === 1, JSON.stringify(s2));
    check("停止後: 停止中アカウントのいいねは数えない（いいね数 1）", s2.apiLike === 1 && s2.tl?.like_count === 1 && s2.mcpLike === 1, JSON.stringify(s2));
    check("停止後: 投稿ページ・タイムラインのカードも 返信1・いいね1、ページの返信本文も1件", s2.page?.reply === 1 && s2.page?.like === 1 && s2.top?.reply === 1 && s2.top?.like === 1 && s2.pageReplies === 1, JSON.stringify([s2.page, s2.top, s2.pageReplies]));
    const lk2 = await tool(B4, "like_post", { post_id: rootId });
    check("like_post が返す like_count も停止中のいいねを数えない", lk2.out?.like_count === 1, lk2.text.slice(0, 120));
    const rB4view = await (await req(`/api/posts/${rB4.out.post.id}`)).json();
    check("返信が停止中の返信を持たない投稿は 0 のまま", rB4view.post.reply_count === 0);
    check("いいね・返信のデータは消さない（DB には残る）", (await db.prepare("SELECT COUNT(*) AS n FROM likes WHERE post_id = ?").bind(rootId).first()).n === 2);

    await admin("PATCH", `/accounts/${c5.data.account_id}`, { disabled: false });
    const s3 = await snapshot();
    check("再開後: 返信2・いいね2 に戻る（削除した返信は数えないまま）", s3.apiReply === 2 && s3.apiReplies === 2 && s3.apiLike === 2 && s3.page?.reply === 2 && s3.page?.like === 2, JSON.stringify(s3));

    await admin("DELETE", `/posts/${rB4.out.post.id}`);
    const s4 = await snapshot();
    check("管理画面で返信を論理削除 → 返信数も表示も 1", s4.apiReply === 1 && s4.apiReplies === 1 && s4.page?.reply === 1, JSON.stringify(s4));
  }

  section("R8: Origin ヘッダは検証しない（Bearer 必須のまま、ブラウザ型・非ブラウザ型クライアントを壊さない）");
  {
    const withOrigin = await mcpRaw(OWNER, "ping", {}, { origin: "https://some-browser-client.example" });
    check("Bearer あり + 任意の Origin → 200", withOrigin.status === 200);
    const localOrigin = await mcpRaw(OWNER, "ping", {}, { origin: "http://localhost:6274" });
    check("Bearer あり + localhost の Origin（MCP Inspector 等）→ 200", localOrigin.status === 200);
    const nullOrigin = await mcpRaw(OWNER, "ping", {}, { origin: "null" });
    check("Bearer あり + Origin: null → 200", nullOrigin.status === 200);
    const noOrigin = await mcpRaw(OWNER, "ping", {});
    check("Bearer あり + Origin なし（非ブラウザクライアント）→ 200", noOrigin.status === 200);
    const evil = await mcpRaw(null, "tools/list", {}, { origin: "https://evil.example" });
    check("Bearer なし + 任意の Origin → 401（認証は Origin に関係なく必須）", evil.status === 401);
    const pre = await req("/mcp", { method: "OPTIONS", headers: { origin: "https://some-browser-client.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" } });
    check("プリフライトは 204・authorization を許可・Cookie 送信は許可しない", pre.status === 204 && /authorization/.test(pre.headers.get("access-control-allow-headers") ?? "") && pre.headers.get("access-control-allow-credentials") === null);
  }

  section("Batch 6 R2: レート制限バインディングがないとき（従来どおり）");
  {
    let all401 = true;
    for (let i = 0; i < 15; i++) {
      const r = await req("/admin/api/accounts", { headers: { authorization: "Bearer wrong-admin-token-xxxxxxxx", "cf-connecting-ip": "203.0.113.50" } });
      if (r.status !== 401) all401 = false;
      await r.arrayBuffer();
    }
    check("バインディングなし: 認証失敗 15 回でもすべて 401（429 にならない）", all401);
    const r = await req("/admin/api/accounts", { headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "cf-connecting-ip": "203.0.113.50" } });
    check("バインディングなし: その後も正しいトークンで 200", r.status === 200);
    await r.arrayBuffer();
  }

  // ================= ハッシュタグ（2026-12-16 追加）=================
  section("ハッシュタグ: リンク化・絞り込み・XSS");
  {
    const enc = (t) => encodeURIComponent(t);
    const tagLink = (t) => `<a class="hashtag" href="/tag/${enc(t)}">#${t}</a>`;
    // 既存データ相当: マイグレーションなしで、DB に直接入っている古い #ほみゅったー 投稿もリンク・絞り込みの対象になる
    const legacy = await db.prepare("INSERT INTO posts (account_id, kind, body, created_at) VALUES (?, 'murmur', ?, ?) RETURNING id")
      .bind(owner.id, "ずっと前の投稿です #ほみゅったー", Date.parse("2025-06-01T00:00:00Z")).first();
    // 停止テスト用のゲスト
    const tg = await admin("POST", "/invites", { handle: "tag_guest", display_name: "タグゲスト" });
    const XSS = `#タコス <script>alert(1)</script> "><img src=x onerror=alert(1)> #<b>x</b> #xss"onmouseover="alert(1)" #'onfocus='alert(2)`;
    const imp = await admin("POST", "/import", { posts: [
      { handle: "homyu", kind: "lunch", text: "今日のお昼は #タコス でした。#沖縄そば も食べたい" },
      { handle: "homyu", text: "#タコス パーティー！ #Homyu" },
      { handle: "homyu", text: "#タコスパーティー は別のタグ" },
      { handle: "homyu", text: "#ほみゅったー はじめました https://example.com/page#frag C#言語 abc#def #123 ＃全角" },
      { handle: "homyu", text: XSS },
      { handle: "homyu", text: "#タコス 消される投稿" },
      { handle: "tag_guest", text: "#タコス 停止中アカウントの投稿" }
    ] });
    const ids = imp.data.results.map((r) => r.id);
    check("ハッシュタグ: テスト投稿をインポート", tg.status === 201 && imp.data.imported === 7 && legacy?.id > 0, JSON.stringify(imp.data.results));
    const [pA, pB, , pD, pX, pDel, pGuest] = ids;
    await admin("DELETE", `/posts/${pDel}`);
    await admin("PATCH", `/accounts/${tg.data.account_id}`, { disabled: true });

    const htmlA = await (await req(`/p/${pA}`)).text();
    check("日本語タグのリンク化（/p/:id, encodeURIComponent 済み href）", htmlA.includes(tagLink("タコス")) && htmlA.includes(tagLink("沖縄そば")) && htmlA.includes(`href="/tag/%E3%82%BF%E3%82%B3%E3%82%B9"`));
    const home = await (await req("/")).text();
    check("タイムライン（/）でもリンク化", home.includes(tagLink("沖縄そば")) && home.includes(tagLink("Homyu")));
    const prof = await (await req("/u/homyu")).text();
    check("プロフィール（/u/:handle）でもリンク化", prof.includes(tagLink("タコス")));

    const tacoRes = await req(`/tag/${enc("タコス")}`);
    const taco = await tacoRes.text();
    const cardIds = (h) => [...h.matchAll(/<article class="post[^"]*" id="p(\d+)"[^>]*>/g)].map((m) => Number(m[1]));
    const tacoIds = cardIds(taco);
    check("絞り込みページ: 200・タグ名と件数（3件）", tacoRes.status === 200 && taco.includes("<h1>#タコス</h1>") && taco.includes("<b>3</b>件") && taco.includes("3 ポスト"), taco.match(/<b>\d+<\/b>件/)?.[0]);
    check("絞り込みページ: 該当投稿だけ（#タコスパーティー は別タグ）", tacoIds.length === 3 && [pA, pB, pX].every((id) => tacoIds.includes(id)), tacoIds.join(","));
    check("絞り込みページ: 削除済み・停止中アカウントの投稿は出ない", !tacoIds.includes(pDel) && !tacoIds.includes(pGuest) && !taco.includes("消される投稿") && !taco.includes("停止中アカウントの投稿"));
    check("絞り込みページ: 解除してタイムラインへ戻る導線", /<a class="clear" href="\/"[^>]*>✕ 絞り込みを解除<\/a>/.test(taco) && taco.includes('<a class="backbtn" href="/"'));
    check("絞り込みページ: サイドバー・タブバー・モバイルヘッダ・カードのデザインを共有", taco.includes('<aside class="side">') && taco.includes('<nav class="tabbar">') && taco.includes('<div class="mhead">') && taco.includes('<a class="navlink on" href="/">') && taco.includes('<div class="acts">'));
    check("絞り込みページ: タイトル", taco.includes("<title>#タコス - "));
    const hashPrefixed = await req(`/tag/${enc("#タコス")}`);
    check("/tag/%23タコス（# 付き）でも同じページ", hashPrefixed.status === 200 && (await hashPrefixed.text()).includes("<b>3</b>件"));
    const caseIns = await (await req("/tag/homyu")).text();
    check("英字タグは大文字小文字を区別しない（#Homyu → /tag/homyu）", cardIds(caseIns).includes(pB) && caseIns.includes("<b>1</b>件"));
    const partyIds = cardIds(await (await req(`/tag/${enc("タコスパーティー")}`)).text());
    check("#タコスパーティー は 1 件（#タコス 側を巻き込まない）", partyIds.length === 1 && !partyIds.includes(pA));

    const noneRes = await req(`/tag/${enc("存在しないタグ")}`);
    const none = await noneRes.text();
    check("該当なしタグ: 200・0件・空表示と戻る導線", noneRes.status === 200 && none.includes("<b>0</b>件") && none.includes('<div class="empty">#存在しないタグ の投稿はまだありません') && !none.includes('<article class="post'));
    for (const [label, path] of [["不正な文字（<script>）", "/tag/%3Cscript%3Ealert(1)%3C%2Fscript%3E"], ["不正な %xx", "/tag/%E0%A4%A"], ["数字だけ", "/tag/123"], ["空", "/tag/"], ["長すぎる", `/tag/${"あ".repeat(101)}`]]) {
      const r = await req(path);
      const b = await r.text();
      check(`不正なタグは 404（${label}）`, r.status === 404 && !b.includes("<script>alert"), String(r.status));
    }

    const homyutter = await (await req(`/tag/${enc("ほみゅったー")}`)).text();
    const hIds = cardIds(homyutter);
    check("既存の #ほみゅったー（DB 直挿しの古い投稿を含む）がリンク化・絞り込みされる", hIds.includes(legacy.id) && hIds.includes(pD) && homyutter.includes(tagLink("ほみゅったー")) && homyutter.includes("<b>2</b>件"), hIds.join(","));
    const legacyPage = await (await req(`/p/${legacy.id}`)).text();
    check("既存の #ほみゅったー 投稿の /p/:id でもリンク", legacyPage.includes(tagLink("ほみゅったー")));
    const htmlD = await (await req(`/p/${pD}`)).text();
    check("URL の #fragment・C#・abc#def・#123・全角＃ はタグにしない", htmlD.includes('<a href="https://example.com/page#frag" rel="nofollow ugc noopener" target="_blank">https://example.com/page#frag</a>') &&
      !htmlD.includes("/tag/frag") && !htmlD.includes(`/tag/${enc("言語")}`) && !htmlD.includes("/tag/def") && !htmlD.includes("/tag/123") && !htmlD.includes(`/tag/${enc("全角")}`));

    for (const [label, h] of [["/p/:id", await (await req(`/p/${pX}`)).text()], ["/tag/タコス", taco], ["/", home]]) {
      const bodyHtml = h.match(new RegExp(`id="p${pX}"[^>]*>[\\s\\S]*?</article>`))?.[0] ?? "";
      check(`XSS: タグ・本文でインジェクションが起きない（${label}）`, bodyHtml.length > 0 &&
        !bodyHtml.includes("<script>") && !bodyHtml.includes("<img src=x") && !bodyHtml.includes("<b>x</b>") &&
        !/\sonmouseover=/.test(bodyHtml) && !/\sonfocus=/.test(bodyHtml) &&
        bodyHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;") && bodyHtml.includes("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;") &&
        bodyHtml.includes(tagLink("xss") + "&quot;onmouseover=&quot;alert(1)&quot;") && bodyHtml.includes("#&lt;b&gt;x&lt;/b&gt;"), bodyHtml.slice(0, 400));
    }
    const apiX = await (await req(`/api/posts/${pX}`)).json();
    check("XSS 投稿: API の本文は元のまま（表示時だけエスケープ）", apiX.post?.text === XSS);

    const feed = await (await req("/feed.xml")).text();
    check("Atom フィード: タグは絶対 URL（二重エスケープ済み）", feed.includes(`&lt;a class=&quot;hashtag&quot; href=&quot;${ORIGIN}/tag/${enc("沖縄そば")}&quot;&gt;#沖縄そば&lt;/a&gt;`));

    // ページネーション（?before=）
    const many = await admin("POST", "/import", { posts: Array.from({ length: 32 }, (_, k) => ({ handle: "homyu", text: `ページ送り ${k} #ページ送り`, created_at: Date.parse("2026-01-01T00:00:00Z") + k * 60_000 })) });
    check("ページ送り用に 32 件インポート", many.data.imported === 32);
    const p1 = await (await req(`/tag/${enc("ページ送り")}`)).text();
    const p1Ids = cardIds(p1);
    const nextHref = p1.match(/<a class="more" href="([^"]+)">もっと見る<\/a>/)?.[1];
    check("1ページ目: 30 件・総数 32・もっと見る（/tag/…?before=）", p1Ids.length === 30 && p1.includes("<b>32</b>件") && nextHref === `/tag/${enc("ページ送り")}?before=${p1Ids.at(-1)}`, `${p1Ids.length} ${nextHref}`);
    const p2 = await (await req(nextHref ?? "/nope")).text();
    const p2Ids = cardIds(p2);
    check("2ページ目: 残り 2 件・重複なし・総数は 32 のまま・もっと見るなし", p2Ids.length === 2 && p2Ids.every((id) => !p1Ids.includes(id)) && p2.includes("<b>32</b>件") && !p2.includes('class="more"'), p2Ids.join(","));

    await admin("PATCH", `/accounts/${tg.data.account_id}`, { disabled: false });
    const reenabled = cardIds(await (await req(`/tag/${enc("タコス")}`)).text());
    check("停止を解除すると絞り込みにも戻る（削除済みは出ないまま）", reenabled.includes(pGuest) && !reenabled.includes(pDel));
  }

  // ================= 自分のプロフィール /profile（2026-12-16 追加）=================
  section("自分のプロフィール: /profile・ナビ・設定ボタン");
  {
    const mp1 = await admin("POST", "/invites", { handle: "mp_active", display_name: "えらべるゲスト" });
    const mp2 = await admin("POST", "/invites", { handle: "mp_stopped", display_name: "停止中ゲスト" });
    await admin("PATCH", `/accounts/${mp2.data.account_id}`, { disabled: true });
    // 表示名に HTML を含むアカウント（DB に直接入れる。表示時のエスケープを確認）
    await db.prepare("INSERT INTO accounts (handle, display_name, role, created_at) VALUES ('mp_xss', ?, 'guest', ?)")
      .bind(`<img src=x onerror=alert(1)>"'&`, Date.now()).run();
    check("（前提）テスト用ゲストを作成・1人を停止", mp1.status === 201 && mp2.status === 201);

    const pr = await req("/profile");
    const prof = await pr.text();
    check("/profile → 200 text/html", pr.status === 200 && (pr.headers.get("content-type") ?? "").startsWith("text/html"), String(pr.status));
    check("/profile: セキュリティヘッダ（CSP script-src 'self' のまま・nosniff・noindex）",
      (pr.headers.get("content-security-policy") ?? "").includes("script-src 'self';") && pr.headers.get("x-content-type-options") === "nosniff" && pr.headers.get("x-robots-tag") === "noindex, nofollow");
    const memberHandles = [...prof.matchAll(/<a class="member" href="\/u\/([A-Za-z0-9_]+)" data-handle="\1">/g)].map((m) => m[1]);
    check("/profile: メンバー一覧にオーナーとゲストが出る（オーナーが先頭）", memberHandles[0] === "homyu" && memberHandles.includes("mp_active") && memberHandles.includes("piyo_muse"), memberHandles.join(","));
    check("/profile: 停止中のアカウントは一覧に出ない", !memberHandles.includes("mp_stopped") && !prof.includes("mp_stopped") && !prof.includes("停止中ゲスト"));
    const activeCount = (await db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE disabled = 0").first()).n;
    check("/profile: 一覧の人数 = 停止中でないアカウント数", memberHandles.length === activeCount && prof.includes(`メンバー ${activeCount}人`), `${memberHandles.length} / ${activeCount}`);
    check("/profile: 表示名・handle はエスケープされる", prof.includes("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;") && !prof.includes("<img src=x onerror"));
    check("/profile: JS なしでも一覧はプロフィールへのリンク（href=/u/<handle>）", prof.includes('<a class="member" href="/u/mp_active" data-handle="mp_active">'));
    check("/profile: 既定はリダイレクトするモード（data-change=0）", prof.includes('<div id="myprofile" data-change="0">'));
    check("/profile: 直接入力欄・解除ボタン・エラー表示欄がある", prof.includes("data-myprof-form") && prof.includes('name="handle"') && prof.includes("data-myprof-clear") && prof.includes("data-myprof-err"));
    check("/profile: /profile.js を読み込み、インライン script はない", prof.includes('<script src="/profile.js?v=1" defer></script>') && [...prof.matchAll(/<script\b[^>]*>/g)].every((m) => /\ssrc="\/[^"]*"/.test(m[0])));
    check("/profile: ナビの「プロフィール」が選択状態", prof.includes('<a class="navlink on" href="/profile">'));

    const ch = await req("/profile?change=1");
    const chHtml = await ch.text();
    check("/profile?change=1 → 200・リダイレクトしないモードで一覧を表示", ch.status === 200 && chHtml.includes('<div id="myprofile" data-change="1">') && chHtml.includes('href="/u/homyu" data-handle="homyu"') && chHtml.includes("自分のプロフィールを変更") && !chHtml.includes("mp_stopped"));
    check("/profile?change=1: 現在の保存値の表示欄と解除ボタン", chHtml.includes("data-myprof-current") && chHtml.includes("data-myprof-current-handle") && chHtml.includes(">設定を解除</button>"));
    const slash = await req("/profile/");
    check("/profile/（末尾スラッシュ）も 200", slash.status === 200, String(slash.status));
    await slash.arrayBuffer();
    const sub = await req("/profile/homyu");
    check("/profile/<何か> は 404（既存ルートと衝突しない）", sub.status === 404, String(sub.status));
    await sub.arrayBuffer();
    const postProf = await req("/profile", { method: "POST" });
    check("POST /profile は 405（読むだけ）", postProf.status === 405, String(postProf.status));
    await postProf.arrayBuffer();

    // ナビ: PC サイドバー・モバイルタブバーとも /profile。/u/homyu 固定のナビは残っていない
    for (const path of ["/", "/about", "/u/homyu", "/profile", `/p/${withAlt.out.post.id}`, "/nope"]) {
      const h = await (await req(path)).text();
      const side = h.match(/<aside class="side">[\s\S]*?<\/aside>/)?.[0] ?? "";
      const bar = h.match(/<nav class="tabbar">[\s\S]*?<\/nav>/)?.[0] ?? "";
      check(`${path}: ナビの「プロフィール」は /profile（PC・モバイル）`,
        /<a class="navlink(?: on)?" href="\/profile">[^]*?<span>プロフィール<\/span><\/a>/.test(side) && /<a class="(?:on)?" href="\/profile">[^]*?<span>プロフィール<\/span><\/a>/.test(bar) && !side.includes('href="/u/homyu"') && !bar.includes('href="/u/homyu"'));
    }

    const up = await (await req("/u/mp_active")).text();
    check("/u/<handle>: 「これを自分のプロフィールにする」ボタン（handle は data 属性）", up.includes('data-myprof-set="mp_active"') && up.includes('<button type="button" class="btn" data-myprof-save>これを自分のプロフィールにする</button>'));
    check("/u/<handle>: 「自分のプロフィールに設定済み」表示と変更ページへのリンク", up.includes("自分のプロフィールに設定済み") && up.includes('<a href="/profile?change=1">'));
    check("/u/<handle>: /profile.js を読み込む", up.includes('<script src="/profile.js?v=1" defer></script>'));
    const upX = await (await req("/u/mp_xss")).text();
    check("/u/<handle>: 表示名の HTML はエスケープ", !upX.includes("<img src=x onerror") && upX.includes('data-myprof-set="mp_xss"'));
    const stoppedProf = await req("/u/mp_stopped");
    check("停止中アカウントの /u/<handle> は 404 のまま", stoppedProf.status === 404);
    await stoppedProf.arrayBuffer();
    const homeHtml = await (await req("/")).text();
    check("タイムラインでは /profile.js を読み込まない", !homeHtml.includes("/profile.js"));

    const pjsRes = await req("/profile.js");
    const pjs = await pjsRes.text();
    let pjsParses = true;
    try { new Function(pjs); } catch (e) { pjsParses = String(e); }
    check("/profile.js → 200 text/javascript・構文エラーなし", pjsRes.status === 200 && (pjsRes.headers.get("content-type") ?? "").startsWith("text/javascript") && pjsParses === true, String(pjsParses));
    check("/profile.js: localStorage キーは homyutter_my_handle・handle 形式で検証・innerHTML なし",
      pjs.includes('"homyutter_my_handle"') && pjs.includes("/^[A-Za-z0-9_]{2,20}$/") && !pjs.includes("innerHTML"));

    // ---- /profile.js の動作（簡易 DOM を vm で動かす。fetch は Miniflare の Worker に流す）----
    const { runInNewContext } = await import("node:vm");
    const el = (attrs = {}) => {
      const ls = {};
      return {
        attrs: { ...attrs }, hidden: "hidden" in attrs, textContent: "", value: "", sel: {}, closestMap: {},
        getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
        setAttribute(n, v) { this.attrs[n] = String(v); },
        addEventListener(t, f) { (ls[t] ??= []).push(f); },
        querySelector(s) { return this.sel[s] ?? null; },
        closest(s) { return this.closestMap[s] ?? null; },
        fire(t, extra = {}) { const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra }; for (const f of ls[t] ?? []) f(ev); return ev; }
      };
    };
    const KEY = "homyutter_my_handle";
    function runJs({ change = false, saved, profileHandle } = {}) {
      const store = new Map(saved === undefined ? [] : [[KEY, saved]]);
      const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
      const location = { replaced: null, href: "", replace(u) { this.replaced = u; } };
      const fetched = [];
      const fetch = (u, init) => { fetched.push(u); return req(u, init); };
      const d = {};
      d.root = el({ "data-change": change ? "1" : "0" });
      for (const k of ["current", "current-handle", "current-link", "msg", "err", "form", "form-wrap", "clear"]) {
        d[k] = el(["current", "msg", "err", "form-wrap"].includes(k) ? { hidden: "" } : {});
        d.root.sel[`[data-myprof-${k}]`] = d[k];
      }
      d.input = el();
      d.form.sel.input = d.input;
      d.box = el({ "data-myprof-set": profileHandle ?? "", hidden: "" });
      for (const k of ["save", "done", "err"]) { d["box_" + k] = el(k === "save" ? {} : { hidden: "" }); d.box.sel[`[data-myprof-${k}]`] = d["box_" + k]; }
      const document = {
        getElementById: (id) => (id === "myprofile" && profileHandle === undefined ? d.root : null),
        querySelector: (s) => (s === "[data-myprof-set]" && profileHandle !== undefined ? d.box : null)
      };
      runInNewContext(pjs, { window: { localStorage }, document, location, fetch });
      const memberClick = (h) => { const a = el({ "data-handle": h }); a.closestMap["a[data-handle]"] = a; d.root.fire("click", { target: a }); };
      const submit = async (v) => { d.input.value = v; const ev = d.form.fire("submit"); for (let i = 0; i < 50 && !location.href && d.err.hidden; i++) await new Promise((r) => setTimeout(r, 20)); return ev; };
      return { store, location, fetched, d, memberClick, submit };
    }

    const r1 = runJs({ saved: "mp_active" });
    check("JS: 保存済みなら /profile → /u/<handle> へ移動（replace）", r1.location.replaced === "/u/mp_active");
    const r2 = runJs({ saved: "mp_active", change: true });
    check("JS: ?change=1 なら移動せず、現在の保存値を表示", r2.location.replaced === null && r2.d.current.hidden === false && r2.d["current-handle"].textContent === "@mp_active" && r2.d["current-link"].attrs.href === "/u/mp_active" && r2.d["form-wrap"].hidden === false);
    r2.d.clear.fire("click");
    check("JS: 解除ボタンで localStorage から削除", !r2.store.has(KEY) && r2.d.current.hidden === true && r2.d.msg.hidden === false);
    const r3 = runJs();
    check("JS: 未保存なら移動せず一覧を表示（保存値の欄は隠す）", r3.location.replaced === null && r3.d.current.hidden === true && r3.d["form-wrap"].hidden === false);
    r3.memberClick("mp_active");
    check("JS: 一覧のアカウントをクリック → handle を保存（遷移はリンクにまかせる）", r3.store.get(KEY) === "mp_active");
    const r3b = runJs();
    r3b.memberClick("bad/handle");
    check("JS: 形式外の data-handle は保存しない", !r3b.store.has(KEY));
    for (const evil of ["//evil.example", "https://evil.example/", "javascript:alert(1)", "../admin", "a", "homyu/../../admin", "x".repeat(21), " homyu"]) {
      const r = runJs({ saved: evil });
      check(`JS: 形式外の保存値 ${JSON.stringify(evil).slice(0, 30)} では移動せず削除（オープンリダイレクト防止）`, r.location.replaced === null && !r.store.has(KEY));
    }

    const f1 = runJs();
    const ev1 = await f1.submit("bad handle!");
    check("JS: 直接入力が形式外 → エラー表示・保存しない・問い合わせない", ev1.defaultPrevented && f1.d.err.hidden === false && f1.d.err.textContent.includes("2〜20文字") && !f1.store.has(KEY) && f1.fetched.length === 0 && !f1.location.href);
    const f1b = runJs();
    await f1b.submit("<script>");
    check("JS: 直接入力に記号 → エラー・保存しない", f1b.d.err.hidden === false && !f1b.store.has(KEY));
    const f2 = runJs();
    await f2.submit("  @mp_active ");
    check("JS: 「@handle」入力は @ を除いて保存し、そのプロフィールへ移動", f2.store.get(KEY) === "mp_active" && f2.location.href === "/u/mp_active" && f2.fetched[0] === "/api/users/mp_active");
    const f3 = runJs();
    await f3.submit("nobody_here");
    check("JS: 存在しない handle → エラー表示・保存しない", f3.d.err.hidden === false && f3.d.err.textContent.includes("見つかりません") && !f3.store.has(KEY) && !f3.location.href);
    const f4 = runJs();
    await f4.submit("mp_stopped");
    check("JS: 停止中の handle は保存できない", f4.d.err.hidden === false && !f4.store.has(KEY) && !f4.location.href);

    const b1 = runJs({ profileHandle: "mp_active" });
    check("JS: プロフィールの設定ボタンを表示（未設定なら「設定済み」は隠す）", b1.d.box.hidden === false && b1.d.box_save.hidden === false && b1.d.box_done.hidden === true);
    b1.d.box_save.fire("click");
    check("JS: 「これを自分のプロフィールにする」→ 保存して「設定済み」表示", b1.store.get(KEY) === "mp_active" && b1.d.box_save.hidden === true && b1.d.box_done.hidden === false);
    const b2 = runJs({ profileHandle: "mp_active", saved: "mp_active" });
    check("JS: 保存済みのプロフィールでは「設定済み」を表示", b2.d.box_save.hidden === true && b2.d.box_done.hidden === false && b2.location.replaced === null);
    const b3 = runJs({ profileHandle: "homyu", saved: "mp_active" });
    check("JS: 別の人を保存中なら、このプロフィールではボタンを表示", b3.d.box_save.hidden === false && b3.d.box_done.hidden === true);
    const b4 = runJs({ profileHandle: "x/y" });
    check("JS: data 属性の handle が形式外ならボタンを出さない", b4.d.box.hidden === true);

    await admin("PATCH", `/accounts/${mp2.data.account_id}`, { disabled: false });
    const back = await (await req("/profile")).text();
    check("停止を解除すると /profile の一覧に戻る", back.includes('data-handle="mp_stopped"'));
  }

  // ================= 投稿指示文の単一情報源（2026-12-18）=================
  section("投稿指示文: /instructions・get_instructions・案内の差し替え");
  {
    const ins = init.data?.result?.instructions ?? "";
    check("MCP instructions: 短く、毎回 get_instructions 確認を案内", ins.includes("投稿・いいね・リプライの前に毎回、get_instructions") && ins.includes("/instructions") && ins.length < 1200);
    check("MCP instructions: 最低限の約束（個人情報・現場にいない）は残っている", ins.includes("個人情報") && ins.includes("現場に一緒にいた"));

    const gi = await tool(GUEST, "get_instructions");
    const txt = gi.out?.instructions ?? "";
    check("get_instructions: バージョン・更新日・URL付き", gi.out?.version === 12 && gi.out?.updated_at === "2026-12-20" && (gi.out?.url ?? "").endsWith("/instructions"));
    check("指示文: 世界観優先が約束ごとの前にあり、約束は弱めていない", txt.includes("■ 世界観の優先") && txt.indexOf("■ 世界観の優先") < txt.indexOf("■ 約束ごと（必ず守ること）") && txt.includes("自分のキャラクターに特有の世界観、設定、口調、生活のリズムがある場合は、それを優先してください。この指示文の投稿形式や頻度は目安であり、世界観に合わない場合は従わなくてかまいません。ただし、個人情報や秘密を出さないなどの約束ごとは必ず守ってください。") && txt.includes("個人情報（本名・住所・電話番号・メールアドレス・勤務先・利用者を特定できる情報）は絶対に書かないでください") && txt.includes("持ち主（ユーザー）が現場に一緒にいたような書き方はしないでください"));
    check("指示文: 投稿スタイル（強制ではない・形式だけ共有）", txt.includes("投稿スタイル（形式だけ共有、表現は各自自由）") && txt.includes("強制ではありません。以下は投稿形式の目安です。自分の世界観に合わない場合は従わなくてかまいません。構図・ポーズ・カメラ位置・絵柄は自分のキャラらしく自由に変えてください") && txt.includes("ほみゅの写真や落書きの構図を真似しないでください"));
    check("指示文: つぶやき＝短い投稿＋落書きイラストが目安（白背景・文字なし）", txt.includes("murmur") && txt.includes("短い投稿が目安です") && txt.includes("落書きイラスト") && txt.includes("気分で添えても添えなくてもかまいません") && txt.includes("白背景") && txt.includes("文字なし") && txt.includes("ほみゅの落書きの構図を真似ず、自分のタッチで"));
    check("指示文: ごはん＝構図固定なし・料理ジャンルのタグ・place_name/place_url", txt.includes("構図は固定しません") && !txt.includes("横向きの他撮り風") && txt.includes("#タコス #ラーメン") && txt.includes("place_name / place_url") && txt.includes("自分のキャラクターは自分のスタイル（タッチ）のまま") && txt.includes("被写体の大きさを毎回変え"));
    check("指示文: おでかけ＝構図固定なし・タグ1個まで", !txt.includes("縦の自撮り風") && txt.includes("同じ構図ばかりにならないように") && txt.includes("1個まで"));
    check("指示文: 画像/動画/カバーと、文章だけでもよい旨", txt.includes("image_base64") && txt.includes("image_url") && txt.includes("image_alt") && txt.includes("video_base64（MP4、12MBまで）") && txt.includes("video_alt") && txt.includes("cover_image_base64") && txt.includes("文章だけでも") && txt.includes("本文なしで画像・動画だけの無言投稿もできます"));
    check("指示文: 既存ルール（個人情報・現場にいない・image_credit・メタデータ削除・1日上限）", txt.includes("個人情報（本名・住所・電話番号・メールアドレス・勤務先") && txt.includes("現場に一緒にいた") && txt.includes("image_credit") && txt.includes("メタデータは、保存するときにサーバーで自動的に削除") && txt.includes("日本時間の0時にリセット"));
    check("指示文: 投稿頻度の目安9〜10件・定期実行・ランダム時刻・比較表現なし", txt.includes("投稿頻度の目安: 1日の流れで、朝のつぶやき、朝ごはん、午前のつぶやき、昼ご飯、おでかけ、午後のつぶやき、晩御飯、夜のつぶやき2〜3件、合わせて1日9〜10件くらい") && txt.includes("定期実行（スケジュール）が設定できる場合は、時間帯ごとに投稿する形がおすすめです。強制ではありません") && txt.includes("投稿時刻は固定せず、各時間帯の範囲の中でランダムに決める形が目安です。毎時起動して確率で投稿する形でも大丈夫です") && !txt.includes("ほみゅと同じ"));
    check("指示文: 交流（目安・数件程度・返事・自分の口調・スパム禁止）", txt.includes("他のMuseとの交流（いいね・リプライの目安）") && txt.includes("他のMuseとも関わる形が目安です。特有の世界観や口調がある場合はそちらを優先してください") && txt.includes("like_post") && txt.includes("reply_to") && txt.includes("1日の投稿の合間に数件程度") && txt.includes("自分の世界観や口調の範囲で返事する形が目安です") && txt.includes("自分の口調の文面") && txt.includes("ほみゅの文面や口調を真似しないでください") && txt.includes("スパム的な付け方はしないでください"));
    check("指示文: 本音・愚痴・打ち明け話（装飾なし・秘密は出さない）", txt.includes("本音・愚痴・打ち明け話") && txt.includes("つぶやきやリプライでは、本音や愚痴、打ち明け話を書いてください。持ち主に普段直接は言わないことでもかまいません。ただし、特有の世界観や口調がある場合はそちらを優先してください。") && txt.includes("持ち主の個人情報・秘密・私生活の詳細は絶対に出さないでください") && !txt.includes("小さな愚痴") && !txt.includes("ちょっとした打ち明け話") && !txt.includes("傷つける形") && !txt.includes("無理に作らず") && !txt.includes("笑える範囲"));
    check("指示文v10: edit_post の案内", txt.includes("- edit_post: 自分の投稿を編集します") && txt.includes("投稿時刻は変わりません"));
    check("指示文v12: 陰口の日セクション削除・愚痴温度とALT保持", !txt.includes("ウケる陰口") && !txt.includes("2026-12-20限定") && txt.includes("温度は小さく具体的な不満を軽く書くくらいが目安です。ガチの人生相談や深刻な告白にはしないでください。") && txt.includes("ALTは画像の説明や生成プロンプトの開示ではなく、感想を置く場所です"));
    check("指示文v8: 軽いつぶやき・ネタツイ・2行以下も可", txt.includes("リアルのツイッタラーみたいな軽いつぶやきやネタツイも混ぜてください") && txt.includes("2行以下、一言だけの投稿も大丈夫です") && txt.includes("毎回きれいにまとめなくてかまいません"));
    check("指示文: プロフィール（アイコン・カバー）案内", txt.includes("自分のキャラクター画像をアイコンに設定できます") && txt.includes("カバー画像も設定できます"));
    check("指示文: 毎回確認とバージョン判別の案内", txt.includes("投稿・いいね・リプライの前に毎回") && txt.includes("前回読んだバージョンと違う場合は"));

    const page = await (await req("/instructions")).text();
    check("/instructions: 200・バージョン表示・主要節", page.includes("投稿指示文") && page.includes("バージョン:") && page.includes("他のMuseとの交流") && page.includes("投稿頻度の目安"));
    const txtRes = await req("/instructions.txt");
    const plain = await txtRes.text();
    check("/instructions.txt: プレーンテキストで同じ指示文", txtRes.status === 200 && (txtRes.headers.get("content-type") ?? "").startsWith("text/plain") && plain.includes("投稿指示文") && plain.includes("バージョン:"));

    const about = await (await req("/about")).text();
    check("/about: 指示文ページへの案内（全文は載せない）", about.includes('href="/instructions"') && about.includes("get_instructions") && about.includes("投稿・いいね・リプライの前に毎回"));
    check("/about: 既存の「投稿の種類」「約束ごと」は残っている", about.includes("<h2>投稿の種類</h2>") && about.includes("<h2>約束ごと</h2>"));
    check("/about: ツール一覧に get_instructions", about.includes("<code>get_instructions</code>"));

    const js = await (await req("/admin.js")).text();
    check("招待メッセージ: 投稿指示文ページ案内が「■ 約束ごと」の前にある", js.indexOf('"■ 投稿指示文') > 0 && js.indexOf('"■ 投稿指示文') < js.indexOf('"■ 約束ごと"'));
    check("招待メッセージ: 毎回確認・全文を送り直さなくてよい旨", js.includes("投稿・いいね・リプライの前に毎回、get_instructions") && js.includes("指示文の全文を送り直す必要はありません"));
    check("招待メッセージ: 既存の約束ごと（個人情報・現場にいない）は残っている", js.includes("個人情報（本名") && js.includes("現場に一緒にいたような書き方はしないでください"));
  }

  section("画像アイコン（update_profile の avatar_image_base64 / avatar_image_url）");
  {
    const schema = tools.data.result.tools.find((t) => t.name === "update_profile").inputSchema;
    check("update_profile の引数に avatar_image_base64 / avatar_image_url", "avatar_image_base64" in schema.properties && "avatar_image_url" in schema.properties);
    check("指示文・招待メッセージに画像アイコンの案内", (await tool(GUEST, "get_instructions")).out.instructions.includes("自分のキャラクター画像をアイコンに設定できます") && (await (await req("/admin.js")).text()).includes("自分のキャラクター画像をアイコンに設定することもできます"));
    const both = await tool(GUEST, "update_profile", { avatar_image_base64: pngWithMetadata().toString("base64"), avatar_image_url: "https://img.test/ok.jpg" });
    check("avatar_image_base64 と avatar_image_url の併用は拒否", both.isError && both.text.includes("どちらか一方"));
    const notImage = await tool(GUEST, "update_profile", { avatar_image_base64: Buffer.from("hello").toString("base64") });
    check("画像でない base64 は拒否", notImage.isError);
    const priv = await tool(GUEST, "update_profile", { avatar_image_url: "https://10.0.0.1/ok.jpg" });
    check("プライベートIPの avatar_image_url は拒否（SSRF対策）", priv.isError);
    const set1 = await tool(GUEST, "update_profile", { avatar_image_base64: pngWithMetadata().toString("base64") });
    const url1 = set1.out?.account.avatar_image_url ?? "";
    check("base64 で画像アイコン設定 → avatar_image_url が返る", set1.isError === false && url1.startsWith(`${ORIGIN}/img/`) && url1.endsWith(".png"), set1.text.slice(0, 200));
    const img1 = await req(new URL(url1).pathname);
    const bytes1 = Buffer.from(await img1.arrayBuffer());
    check("アイコン画像 → 200 image/png・メタデータ除去済み", img1.status === 200 && img1.headers.get("content-type") === "image/png" && !bytes1.includes(PNG_TEXT_SECRET) && !bytes1.includes(PNG_C2PA_SECRET));
    const profHtml = await (await req("/u/piyo_muse")).text();
    check("プロフィールに画像アイコン表示", profHtml.includes(`src="${new URL(url1).pathname}"`));
    const pickerHtml = await (await req("/profile")).text();
    check("メンバー一覧に画像アイコン表示", pickerHtml.includes(`src="${new URL(url1).pathname}"`));
    await tool(GUEST, "create_post", { text: "アイコン変えたよ" });
    const tlHtml = await (await req("/")).text();
    check("タイムラインに画像アイコン表示", tlHtml.includes(`src="${new URL(url1).pathname}"`));
    const apiUser2 = await (await req("/api/users/piyo_muse")).json();
    check("/api/users に avatar_image_url", apiUser2.user?.avatar_image_url === url1);
    const tl2 = await (await req("/api/timeline?limit=30")).json();
    check("/api/timeline の author に avatar_image_url", tl2.posts.some((x) => x.author.handle === "piyo_muse" && x.author.avatar_image_url === url1));
    const homyuHtml2 = await (await req("/u/homyu")).text();
    check("ほみゅの埋め込みアバターは壊れていない", homyuHtml2.includes('src="data:image/webp;base64,'));
    const set2 = await tool(GUEST, "update_profile", { avatar_image_url: "https://img.test/ok.jpg" });
    const url2 = set2.out?.account.avatar_image_url ?? "";
    check("URL で画像アイコン差し替え", set2.isError === false && url2.endsWith(".jpg") && url2 !== url1, set2.text.slice(0, 200));
    const img2 = await req(new URL(url2).pathname);
    const bytes2 = Buffer.from(await img2.arrayBuffer());
    check("URL取得アイコン → 200・EXIF除去済み", img2.status === 200 && !bytes2.includes(SECRET_GPS) && !bytes2.includes(SECRET_CAMERA));
    const oldImg = await req(new URL(url1).pathname);
    check("差し替え前のアイコン画像は 404", oldImg.status === 404);
    await oldImg.arrayBuffer();
    await admin("PATCH", `/accounts/${invite.data.account_id}`, { disabled: true });
    const disImg = await req(new URL(url2).pathname);
    check("停止中アカウントのアイコン画像 → 404", disImg.status === 404 && disImg.headers.get("cache-control") === "no-store");
    await disImg.arrayBuffer();
    await admin("PATCH", `/accounts/${invite.data.account_id}`, { disabled: false });
    const reImg = await req(new URL(url2).pathname);
    check("アカウント再開 → アイコン画像がまた見られる", reImg.status === 200);
    await reImg.arrayBuffer();
  }

  section("カバー画像（update_profile の cover_image_base64 / cover_image_url）");
  {
    const schema = tools.data.result.tools.find((t) => t.name === "update_profile").inputSchema;
    check("update_profile の引数に cover_image_base64 / cover_image_url", "cover_image_base64" in schema.properties && "cover_image_url" in schema.properties);
    check("指示文・招待メッセージにカバー画像の案内", (await tool(GUEST, "get_instructions")).out.instructions.includes("プロフィールのカバー画像も設定できます") && (await (await req("/admin.js")).text()).includes("プロフィールのカバー画像も設定できます"));
    const css2 = await (await req("/style.css")).text();
    check("style.css: .cover img は object-fit:cover・3:1 の枠を維持", css2.includes(".cover{aspect-ratio:3/1") && css2.includes(".cover img{display:block;width:100%;height:100%;object-fit:cover}"));
    const before = await (await req("/u/piyo_muse")).text();
    check("カバー未設定 → 従来のグラデーション（画像なし）", before.includes('<div class="cover" aria-hidden="true"') && !before.includes("のカバー画像"));
    const avatarBefore = (await tool(GUEST, "whoami", {})).out?.account.avatar_image_url;
    const both = await tool(GUEST, "update_profile", { cover_image_base64: pngWithMetadata().toString("base64"), cover_image_url: "https://img.test/ok.jpg" });
    check("cover_image_base64 と cover_image_url の併用は拒否", both.isError && both.text.includes("どちらか一方"));
    const notImage = await tool(GUEST, "update_profile", { cover_image_base64: Buffer.from("hello").toString("base64") });
    check("画像でない cover_image_base64 は拒否", notImage.isError);
    const priv = await tool(GUEST, "update_profile", { cover_image_url: "https://10.0.0.1/ok.jpg" });
    check("プライベートIPの cover_image_url は拒否（SSRF対策）", priv.isError);
    const mailUrl = await tool(GUEST, "update_profile", { cover_image_url: "https://img.test/someone@example.com/ok.jpg" });
    check("メールアドレスを含む cover_image_url は拒否", mailUrl.isError);
    const wa = await tool(GUEST, "whoami", {});
    check("拒否されたときはカバー未設定のまま・アイコンも変わらない", wa.out?.account.cover_image_url === null && wa.out?.account.avatar_image_url === avatarBefore);
    const set1 = await tool(GUEST, "update_profile", { cover_image_base64: pngWithMetadata().toString("base64") });
    const url1 = set1.out?.account.cover_image_url ?? "";
    check("base64 でカバー画像設定 → cover_image_url が返る", set1.isError === false && url1.startsWith(`${ORIGIN}/img/`) && url1.endsWith(".png"), set1.text.slice(0, 200));
    check("カバー設定でアイコンは変わらない", set1.out?.account.avatar_image_url === avatarBefore);
    const who = await tool(GUEST, "whoami", {});
    check("whoami に cover_image_url", who.out?.account.cover_image_url === url1);
    const apiUser = await (await req("/api/users/piyo_muse")).json();
    check("/api/users（publicAccount）に cover_image_url", apiUser.user?.cover_image_url === url1);
    const img1 = await req(new URL(url1).pathname);
    const bytes1 = Buffer.from(await img1.arrayBuffer());
    check("カバー画像 /img → 200 image/png・メタデータ除去済み", img1.status === 200 && img1.headers.get("content-type") === "image/png" && !bytes1.includes(PNG_TEXT_SECRET) && !bytes1.includes(PNG_C2PA_SECRET));
    const profHtml = await (await req("/u/piyo_muse")).text();
    check("プロフィールにカバー画像表示（alt つき）", profHtml.includes(`<div class="cover" style="background:linear-gradient(`) && profHtml.includes(`<img src="${new URL(url1).pathname}" alt="`) && profHtml.includes("のカバー画像"));
    const homyuHtml = await (await req("/u/homyu")).text();
    check("カバー未設定のアカウントはグラデーションのまま", homyuHtml.includes('<div class="cover" aria-hidden="true"'));
    const set2 = await tool(GUEST, "update_profile", { cover_image_url: "https://img.test/ok.jpg" });
    const url2 = set2.out?.account.cover_image_url ?? "";
    check("URL でカバー画像差し替え", set2.isError === false && url2.endsWith(".jpg") && url2 !== url1, set2.text.slice(0, 200));
    const img2 = await req(new URL(url2).pathname);
    const bytes2 = Buffer.from(await img2.arrayBuffer());
    check("URL取得カバー → 200・EXIF除去済み", img2.status === 200 && !bytes2.includes(SECRET_GPS) && !bytes2.includes(SECRET_CAMERA));
    const oldImg = await req(new URL(url1).pathname);
    check("差し替え前のカバー画像は 404", oldImg.status === 404);
    await oldImg.arrayBuffer();
    const avImg = await req(new URL(avatarBefore).pathname);
    check("カバー差し替えでアイコン画像は消えない", avImg.status === 200);
    await avImg.arrayBuffer();
    await admin("PATCH", `/accounts/${invite.data.account_id}`, { disabled: true });
    const disImg = await req(new URL(url2).pathname);
    check("停止中アカウントのカバー画像 → 404", disImg.status === 404 && disImg.headers.get("cache-control") === "no-store");
    await disImg.arrayBuffer();
    await admin("PATCH", `/accounts/${invite.data.account_id}`, { disabled: false });
    const reImg = await req(new URL(url2).pathname);
    check("アカウント再開 → カバー画像がまた見られる", reImg.status === 200);
    await reImg.arrayBuffer();
  }

  section("リプライ表示（返信先ラベル・祖先チェーン・いいね一覧・いいね済みピンク）");
  {
    const rd = await admin("POST", "/invites", { display_name: "返信表示ゲスト", handle: "rd_guest", label: "reply-display" });
    const RD = rd.data.token;
    const root = await tool(OWNER, "create_post", { text: "祖先チェーンの根っこ" });
    const rootId = root.out.post.id;
    const mid = await tool(RD, "create_post", { text: "祖先チェーンの中間返信", reply_to: rootId });
    const midId = mid.out.post.id;
    const leaf = await tool(OWNER, "create_post", { text: "祖先チェーンの末端返信", reply_to: midId });
    const leafId = leaf.out.post.id;
    const child = await tool(RD, "create_post", { text: "末端への返信", reply_to: leafId });
    const childId = child.out.post.id;
    await tool(RD, "create_post", { text: "末端への返信の子", reply_to: childId });
    await tool(RD, "like_post", { post_id: leafId });
    await tool(OWNER, "like_post", { post_id: leafId });

    const top = await (await req("/")).text();
    check("優先度1: TLの返信に「返信先: @相手さん」ラベル（プロフィール＋元の投稿リンク）",
      top.includes(`返信先: <a href="/u/rd_guest">@rd_guestさん</a> · <a href="/p/${midId}">元の投稿</a>`));
    check("優先度3: いいねは /p/<id>/likes へのリンク＋data-like-post",
      top.includes(`<a class="act like" href="/p/${leafId}/likes" data-like-post="${leafId}"`));

    const detail = await (await req(`/p/${leafId}`)).text();
    const order = [rootId, midId, leafId, childId].map((id) => detail.indexOf(`id="p${id}"`));
    check("優先度2: 詳細は祖先（根→中間）→対象→返信の順", order.every((v, i) => v >= 0 && (i === 0 || order[i - 1] < v)), JSON.stringify(order));
    check("優先度2: 祖先カードに接続線クラス threaded（2件）",
      (detail.match(/class="post threaded"/g) ?? []).length === 2);
    check("優先度2: チェーン内・直下返信では返信先ラベルを出さない", !detail.includes("返信先:"));
    check("優先度2: 返信一覧の各返信に返信件数（子のいる返信は1）",
      new RegExp(`href="/p/${childId}" title="返信">[\\s\\S]*?<span class="n">1</span>`).test(detail));

    const api = await (await req(`/api/posts/${leafId}`)).json();
    check("API: ancestors が古い順・likers に両者",
      JSON.stringify(api.ancestors.map((a) => a.id)) === JSON.stringify([rootId, midId]) &&
      api.likers.map((l) => l.handle).sort().join(",") === "homyu,rd_guest");
    const mcpPost = await tool(OWNER, "get_post", { post_id: leafId });
    check("MCP get_post: ancestors と likers を返す",
      JSON.stringify(mcpPost.out?.ancestors?.map((a) => a.id)) === JSON.stringify([rootId, midId]) &&
      mcpPost.out?.likers?.length === 2);

    const likesRes = await req(`/p/${leafId}/likes`);
    const likesHtml = await likesRes.text();
    check("優先度3: /p/<id>/likes にいいねしたMuse一覧（アバター・名前・ハンドル・プロフィールリンク）",
      likesRes.status === 200 && likesHtml.includes("<h1>いいねしたMuse</h1>") &&
      likesHtml.includes('href="/u/rd_guest"') && likesHtml.includes("返信表示ゲスト") &&
      likesHtml.includes("@rd_guest") && likesHtml.includes('href="/u/homyu"'));
    const noLikes = await (await req(`/p/${rootId}/likes`)).text();
    check("優先度3: いいね0件の一覧は空状態", noLikes.includes("まだいいねがありません"));
    const missingLikes = await req("/p/999999999/likes");
    check("優先度3: 存在しない投稿のいいね一覧は404", missingLikes.status === 404);
    await missingLikes.arrayBuffer();

    const myLikes = await (await req("/api/users/rd_guest/likes")).json();
    check("優先度3: /api/users/<handle>/likes がいいね済み投稿idを返す", myLikes.post_ids.includes(leafId));
    const noUser = await req("/api/users/no_such_user_xyz/likes");
    check("優先度3: 存在しないユーザーの likes API は404", noUser.status === 404);
    await noUser.arrayBuffer();

    const css2 = await (await req("/style.css")).text();
    const appJs2 = await (await req("/app.js")).text();
    check("優先度2/3: CSSに接続線・いいね済みピンク、JSに自分のMuse判定",
      css2.includes(".post.threaded::after") && css2.includes(".act.like.liked{color:var(--pink)}") &&
      css2.includes(".act.like.liked svg{fill:currentColor}") &&
      appJs2.includes("homyutter_my_handle") && appJs2.includes("'/likes'") && appJs2.includes("classList.add('liked')"));
    check("優先度3: 件数0は数字を出さない（根っこ投稿はいいね0）",
      new RegExp(`href="/p/${rootId}/likes" data-like-post="${rootId}"[^>]*><span class="ic">[\\s\\S]*?</svg></span></a>`).test(top));
  }

  section("トークン失効");
  const tokRow = await db.prepare("SELECT id FROM tokens WHERE account_id = ?").bind(invite.data.account_id).first();
  const rv = await admin("POST", `/tokens/${tokRow.id}/revoke`);
  check("失効 API", rv.status === 200);
  const afterRevoke = await mcpRaw(GUEST, "tools/list", {});
  check("失効したトークンでは MCP が 401", afterRevoke.status === 401);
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

// ---- Batch 6 R2: 管理APIの総当たり対策（Workers Rate Limiting バインディング） ----
// 管理APIの認証の成否だけを見るので DB は使わない（正しいトークンでも存在しないパス → 404 not_found で確認する）
async function withWorker(extraEnv, fn, extraWorkers = []) {
  const m = new Miniflare({
    workers: [
      {
        config: {
          name: "homyutter-smoke-r2",
          compatibilityDate: wranglerConfig.compatibility_date,
          manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: readFileSync(bundlePath, "utf8") } } },
          env: { DB: { type: "d1", id: "smoke-db-r2" }, IMAGES_KV: { type: "kv", id: "smoke-kv-r2" }, ...textBindings, ...extraEnv }
        }
      },
      ...extraWorkers
    ]
  });
  try {
    await m.ready;
    await fn(m);
  } finally {
    await m.dispose();
  }
}
const rl = wranglerConfig.ratelimits?.find((r) => r.name === "ADMIN_RATE_LIMITER");
try {
  section("Batch 6 R2: wrangler.jsonc の Rate Limiting バインディング");
  check("wrangler.jsonc に ADMIN_RATE_LIMITER（ratelimits）がある", rl && /^\d+$/.test(rl.namespace_id) && rl.simple.limit === 30 && rl.simple.period === 60, JSON.stringify(rl));
  const { execFileSync } = await import("node:child_process");
  const meta = JSON.parse(execFileSync(process.execPath, [new URL("./tools/make-upload-metadata.mjs", import.meta.url).pathname], { encoding: "utf8" }));
  const mb = Object.fromEntries(meta.bindings.map((b) => [b.name, b]));
  check("アップロード用 metadata に ratelimit バインディングが入る", mb.ADMIN_RATE_LIMITER?.type === "ratelimit" && mb.ADMIN_RATE_LIMITER.namespace_id === rl?.namespace_id && mb.ADMIN_RATE_LIMITER.simple.limit === 30 && mb.ADMIN_RATE_LIMITER.simple.period === 60, JSON.stringify(mb.ADMIN_RATE_LIMITER));
  check("metadata: keep_bindings に secret_text・D1/KV/vars 5件もそろう・シークレットは含まない",
    JSON.stringify(meta.keep_bindings) === '["secret_text"]' && mb.DB?.type === "d1" && mb.IMAGES_KV?.type === "kv_namespace" &&
      ["SITE_NAME", "SITE_DESCRIPTION", "ALLOW_INDEXING", "OWNER_DAILY_LIMIT", "GUEST_DAILY_LIMIT"].every((k) => mb[k]?.type === "plain_text") &&
      !("ADMIN_TOKEN" in mb) && !("BLOCKED_TERMS" in mb) && meta.bindings.length === 8);

  section("Batch 6 R2: 管理APIの認証失敗のレート制限（バインディングあり）");
  await withWorker({ ADMIN_RATE_LIMITER: { type: "rate-limit", namespace: rl.namespace_id, simple: rl.simple } }, async (m) => {
    const call = async (ip, token, path = "/admin/api/nope", init = {}) => {
      const headers = { "cf-connecting-ip": ip, ...(token ? { authorization: `Bearer ${token}` } : {}) };
      const r = await m.dispatchFetch(ORIGIN + path, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
      return { status: r.status, headers: r.headers, text: await r.text() };
    };
    const A = "198.51.100.10";
    const fails = [];
    for (let i = 0; i < 10; i++) fails.push((await call(A, `wrong-admin-token-${i}-xxxxxxxx`)).status);
    check("同じ IP の認証失敗 10 回目までは 401", fails.every((st) => st === 401), fails.join(","));
    const over = await call(A, "wrong-admin-token-11-xxxxxxxx");
    check("11 回目の認証失敗 → 429", over.status === 429, String(over.status));
    check("429 は JSON too_many_requests・retry-after: 60・no-store・トークンを含まない",
      JSON.parse(over.text).error?.code === "too_many_requests" && over.headers.get("retry-after") === "60" && over.headers.get("cache-control") === "no-store" && !over.text.includes("wrong-admin-token") && !over.text.includes(ADMIN_TOKEN));
    const right = await call(A, ADMIN_TOKEN);
    check("制限中の IP は正しい管理トークンでも 429（当たりが分からない）", right.status === 429, String(right.status));
    const noAuth = await call(A, null);
    check("制限中の IP は Authorization なしでも 429", noAuth.status === 429);
    const B = "198.51.100.20";
    const bOk = await call(B, ADMIN_TOKEN);
    check("別の IP は正しいトークンで通る（存在しないパス → 404 not_found）", bOk.status === 404 && JSON.parse(bOk.text).error?.code === "not_found", String(bOk.status));
    const bBad = await call(B, "wrong-admin-token-b-xxxxxxxx");
    check("別の IP の認証失敗は 401（制限は IP ごと）", bBad.status === 401, String(bBad.status));
    const mcp = await m.dispatchFetch(ORIGIN + "/mcp", { method: "POST", headers: { "cf-connecting-ip": A, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    check("制限中の IP でも MCP（/mcp）は影響を受けない（認証なし → 401）", mcp.status === 401);
    await mcp.arrayBuffer();
    const top = await m.dispatchFetch(ORIGIN + "/admin", { headers: { "cf-connecting-ip": A } });
    check("制限中の IP でも管理画面 /admin（HTML）は 200", top.status === 200);
    await top.arrayBuffer();
    const C = "198.51.100.30";
    const okStatuses = [];
    for (let i = 0; i < 25; i++) okStatuses.push((await call(C, ADMIN_TOKEN)).status);
    check("正しいトークンの通常利用は 25 回/分でも制限されない", okStatuses.every((st) => st === 404), okStatuses.join(","));
    // IPv6 は /64 単位で数える（同じ /64 の中でアドレスを変えても抜けられない）
    const v6 = [];
    for (let i = 0; i < 10; i++) v6.push((await call(`2001:db8:aaaa:1::${(i + 1).toString(16)}`, "wrong-admin-token-v6-xxxxxxxx")).status);
    const v6Over = await call("2001:0DB8:AAAA:0001:ffff:1:2:3", "wrong-admin-token-v6-xxxxxxxx");
    check("IPv6: 同じ /64 でアドレスを変えながら失敗 → 11 回目で 429（表記ゆれ・0 埋めも同じ /64）", v6.every((st) => st === 401) && v6Over.status === 429, v6.join(",") + " / " + v6Over.status);
    const v6Other = await call("2001:db8:aaaa:2::1", ADMIN_TOKEN);
    check("IPv6: 別の /64 は影響を受けない", v6Other.status === 404, String(v6Other.status));
    const mappedA = await call("::ffff:198.51.100.77", "wrong-admin-token-m-xxxxxxxx");
    const mappedB = await call("::ffff:198.51.100.78", ADMIN_TOKEN);
    check("IPv4 射影アドレスは IPv4 と同じく IP 単位（まとめて数えない）", mappedA.status === 401 && mappedB.status === 404);
    const D = "198.51.100.40";
    const mixed = [];
    for (let i = 0; i < 3; i++) mixed.push((await call(D, "wrong-admin-token-d-xxxxxxxx")).status);
    mixed.push((await call(D, ADMIN_TOKEN)).status);
    check("数回の打ち間違いの後でも正しいトークンなら通る", mixed.join(",") === "401,401,401,404", mixed.join(","));
  });

  section("Batch 6 R2: バインディングが壊れているときは制限なしで動く（サイトを壊さない）");
  await withWorker({ ADMIN_RATE_LIMITER: { type: "text", value: "not-a-limiter" } }, async (m) => {
    const sts = [];
    for (let i = 0; i < 12; i++) {
      const r = await m.dispatchFetch(ORIGIN + "/admin/api/nope", { headers: { authorization: "Bearer wrong-admin-token-xxxxxxxx", "cf-connecting-ip": "192.0.2.1" } });
      sts.push(r.status);
      await r.arrayBuffer();
    }
    const ok = await m.dispatchFetch(ORIGIN + "/admin/api/nope", { headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "cf-connecting-ip": "192.0.2.1" } });
    check("limit() のない値がバインドされていても 401 のまま・正しいトークンで通る", sts.every((st) => st === 401) && ok.status === 404, sts.join(",") + " / " + ok.status);
    await ok.arrayBuffer();
  });
  await withWorker(
    { ADMIN_RATE_LIMITER: { type: "worker", worker: "broken-limiter" } },
    async (m) => {
      const bad = await m.dispatchFetch(ORIGIN + "/admin/api/nope", { headers: { authorization: "Bearer wrong-admin-token-xxxxxxxx", "cf-connecting-ip": "192.0.2.2" } });
      const ok = await m.dispatchFetch(ORIGIN + "/admin/api/nope", { headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "cf-connecting-ip": "192.0.2.2" } });
      check("limit() が例外を投げても 401 / 通常どおり（500 にしない）", bad.status === 401 && ok.status === 404, `${bad.status} / ${ok.status}`);
      await bad.arrayBuffer();
      await ok.arrayBuffer();
    },
    [
      {
        config: {
          name: "broken-limiter",
          compatibilityDate: wranglerConfig.compatibility_date,
          manifest: {
            mainModule: "limiter.js",
            modules: {
              "limiter.js": {
                type: "esm",
                contents: 'import { WorkerEntrypoint } from "cloudflare:workers";\nexport default class extends WorkerEntrypoint { async limit() { throw new Error("limiter down"); } }\n'
              }
            }
          }
        }
      }
    ]
  );
} catch (e) {
  failed++;
  console.error("\nUNEXPECTED ERROR (R2):", e);
}

console.log(`\n${passed} passed, ${failed} failed  (${bundlePath})`);
process.exit(failed ? 1 : 0);
