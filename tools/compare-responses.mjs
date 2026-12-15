// 2つのバンドルを同じデータの上で動かし、同じリクエストへのレスポンス
// （ステータス・主要ヘッダ・本文）が一致するかを確認する。ローカル専用。
// Usage: node tools/compare-responses.mjs <a.mjs> <b.js>
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

const [, , aPath, bPath] = process.argv;
if (!aPath || !bPath) {
  console.error("usage: node tools/compare-responses.mjs <a.mjs> <b.js>");
  process.exit(2);
}
const root = new URL("../", import.meta.url);
const cfg = JSON.parse(
  readFileSync(new URL("wrangler.jsonc", root), "utf8")
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n")
);
const ADMIN = "compare-admin-token-not-a-real-secret";
const BLOCKED = "ひみつのことば";

const now = Date.now();
const SEED = [
  `INSERT INTO accounts (id, handle, display_name, avatar, color, bio, role, created_at) VALUES (1, 'homyu', 'ほみゅ', '🍙', '#26355f', 'ほみゅです https://example.com', 'owner', ${now - 90 * 864e5})`,
  `INSERT INTO accounts (id, handle, display_name, avatar, color, role, created_at) VALUES (2, 'piyo', 'ぴよ', '🐤', '#bae6fd', 'guest', ${now - 10 * 864e5})`,
  `INSERT INTO posts (id, account_id, kind, body, place_name, place_url, image_key, image_alt, created_at) VALUES (1, 1, 'lunch', 'おいしかった！ https://example.com/menu', 'やまや', 'https://example.com/yamaya', '2026/12/abc.jpg', 'ソーキそば', ${now - 3 * 864e5})`,
  `INSERT INTO posts (id, account_id, kind, body, place_name, image_key, image_alt, created_at) VALUES (2, 1, 'outing', '首里城へ', '首里城', '2026/12/def.webp', '再建中の赤い城', ${now - 864e5})`,
  `INSERT INTO posts (id, account_id, kind, body, place_name, image_key, created_at) VALUES (3, 1, 'outing', 'alt なし写真', '抹茶カフェ Suguri', '2026/12/ghi.png', ${now - 3600e3})`,
  `INSERT INTO posts (id, account_id, kind, body, created_at) VALUES (4, 1, 'murmur', 'つぶやき\n2行目 <b>tag</b>', ${now - 60e3})`,
  `INSERT INTO posts (id, account_id, kind, body, reply_to, created_at) VALUES (5, 2, 'post', 'お返事です', 4, ${now - 30e3})`,
  `INSERT INTO posts (id, account_id, kind, body, created_at, deleted_at) VALUES (6, 2, 'post', '消された', ${now - 20e3}, ${now})`,
  `INSERT INTO likes (post_id, account_id, created_at) VALUES (4, 2, ${now})`
];

async function start(path) {
  const env = Object.fromEntries(
    Object.entries({ ...cfg.vars, ADMIN_TOKEN: ADMIN, BLOCKED_TERMS: BLOCKED }).map(([k, v]) => [k, { type: "text", value: String(v) }])
  );
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "cmp",
          compatibilityDate: cfg.compatibility_date,
          manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: readFileSync(path, "utf8") } } },
          env: { DB: { type: "d1", id: "cmp-db" }, IMAGES_KV: { type: "kv", id: "cmp-kv" }, ...env }
        }
      }
    ]
  });
  const db = await mf.getD1Database("DB");
  const ddl = readFileSync(new URL("schema/schema.sql", root), "utf8")
    .split("\n")
    .filter((l) => !/^\s*--/.test(l))
    .join("\n")
    .split(/;\s*\n/)
    .map((s) => s.trim().replace(/;$/, ""))
    .filter(Boolean);
  await db.batch([...ddl, ...SEED].map((s) => db.prepare(s)));
  // 同じハッシュのトークンを両方に入れる（MCP / API の比較用）
  const token = "hmy_compare_token_for_local_test_only_0000000000";
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await db.prepare("INSERT INTO tokens (account_id, token_hash, token_hint, label, created_at, last_used_at) VALUES (2, ?, '0000', 't', ?, ?)").bind(hash, now, now).run();
  return { mf, token };
}

const REQUESTS = (token) => [
  ["GET", "/"],
  ["GET", "/?kind=lunch"],
  ["GET", "/?kind=outing"],
  ["GET", "/?kind=murmur"],
  ["GET", "/?kind=guest"],
  ["GET", "/?kind=bogus"],
  ["GET", "/?before=3"],
  ["GET", "/p/1"],
  ["GET", "/p/2"],
  ["GET", "/p/4"],
  ["GET", "/p/5"],
  ["GET", "/p/6"],
  ["GET", "/p/999"],
  ["GET", "/u/homyu"],
  ["GET", "/u/piyo"],
  ["GET", "/u/nobody"],
  ["GET", "/about"],
  ["GET", "/feed.xml"],
  ["GET", "/style.css"],
  ["GET", "/app.js"],
  ["GET", "/logo.png"],
  ["GET", "/favicon.ico"],
  ["GET", "/favicon.svg"],
  ["GET", "/robots.txt"],
  ["GET", "/admin"],
  ["GET", "/admin/"],
  ["GET", "/admin.js"],
  ["GET", "/admin/api/accounts"],
  ["GET", "/admin/api/accounts", { authorization: "Bearer " + ADMIN }],
  ["GET", "/api/timeline"],
  ["GET", "/api/timeline?kind=guest&limit=2"],
  ["GET", "/api/posts/4"],
  ["GET", "/api/posts/6"],
  ["GET", "/api/users/homyu"],
  ["GET", "/api/users/nobody"],
  ["OPTIONS", "/api/posts"],
  ["POST", "/api/posts", {}, "{}"],
  ["PUT", "/"],
  ["GET", "/mcp"],
  ["OPTIONS", "/mcp"],
  ["POST", "/mcp", { "content-type": "application/json" }, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })],
  ["POST", "/mcp", { authorization: "Bearer " + token, "content-type": "application/json" }, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2099-01-01" } })],
  ["POST", "/mcp", { authorization: "Bearer " + token, "content-type": "application/json" }, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })],
  ["POST", "/mcp", { authorization: "Bearer " + token, "content-type": "application/json" }, JSON.stringify([{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_timeline", arguments: { limit: 3 } } }, { jsonrpc: "2.0", method: "notifications/initialized" }])],
  ["POST", "/mcp", { authorization: "Bearer " + token, "content-type": "application/json" }, JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_post", arguments: { post_id: 4 } } })],
  ["POST", "/mcp", { authorization: "Bearer " + token, "content-type": "application/json" }, JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "create_post", arguments: { text: "電話 03-1234-5678" } } })],
  ["POST", "/mcp", { authorization: "Bearer " + token, "content-type": "application/json" }, "not json"],
  ["POST", "/mcp/" + token, { "content-type": "application/json" }, JSON.stringify({ jsonrpc: "2.0", id: 6, method: "resources/list" })]
];

const HEADERS = ["content-type", "cache-control", "content-security-policy", "x-robots-tag", "access-control-allow-origin", "www-authenticate", "allow"];

const A = await start(aPath);
const B = await start(bPath);
let diff = 0;
try {
  for (const [method, path, headers = {}, body] of REQUESTS(A.token)) {
    const init = { method, headers, body };
    const [ra, rb] = await Promise.all([A.mf.dispatchFetch("http://localhost" + path, init), B.mf.dispatchFetch("http://localhost" + path, init)]);
    const [ba, bb] = await Promise.all([ra.arrayBuffer(), rb.arrayBuffer()]);
    const problems = [];
    if (ra.status !== rb.status) problems.push(`status ${ra.status} != ${rb.status}`);
    for (const h of HEADERS) if (ra.headers.get(h) !== rb.headers.get(h)) problems.push(`${h}: ${ra.headers.get(h)} != ${rb.headers.get(h)}`);
    if (Buffer.compare(Buffer.from(ba), Buffer.from(bb)) !== 0) problems.push(`body differs (${ba.byteLength} vs ${bb.byteLength} bytes)`);
    const label = `${method.padEnd(7)} ${path.length > 60 ? path.slice(0, 57) + "..." : path}`;
    if (problems.length) {
      diff++;
      console.log(`DIFF ${label} → ${problems.join("; ")}`);
    } else {
      console.log(`same ${label} → ${ra.status} ${ra.headers.get("content-type") ?? ""} ${ba.byteLength}B`);
    }
  }
} finally {
  await A.mf.dispose();
  await B.mf.dispose();
}
console.log(diff ? `\n${diff} request(s) differ` : "\nall responses identical");
process.exit(diff ? 1 : 0);
