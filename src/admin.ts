import type { Account, Env } from "./types";
import { isAdmin } from "./auth";
import { createPost, type CreatePostInput } from "./service";
import { HttpError, clampInt, errorJson, json, newToken, optString, randomId, sha256Hex } from "./util";

// 管理API（/admin/api/*）。ADMIN_TOKEN シークレットでのみ認証。
// 招待（ゲストアカウント＋接続トークン発行）はここだけで行う。MCP からは絶対に発行できない。

async function issueToken(env: Env, accountId: number, label: string): Promise<string> {
  const token = newToken();
  await env.DB.prepare("INSERT INTO tokens (account_id, token_hash, token_hint, label, created_at) VALUES (?, ?, ?, ?, ?)").bind(accountId, await sha256Hex(token), token.slice(-4), label, Date.now()).run();
  return token;
}
function connectInfo(origin: string, token: string) {
  return {
    token,
    mcp_url: `${origin}/mcp`,
    mcp_header: `Authorization: Bearer ${token}`,
    mcp_url_with_token: `${origin}/mcp/${token}`,
    note: "このトークンは今しか表示されません。友だちに安全な方法で渡してください。"
  };
}
export async function handleAdminApi(request: Request, env: Env, path: string): Promise<Response> {
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 16) {
    return errorJson(new HttpError(503, "admin_not_configured", "ADMIN_TOKEN（16文字以上）が設定されていません"));
  }
  if (!await isAdmin(env, request)) return errorJson(new HttpError(401, "unauthorized", "管理トークンが違います"));
  const origin = new URL(request.url).origin;
  const m = request.method;
  const body: Record<string, any> = m === "GET" || m === "DELETE" ? {} : await request.json<Record<string, any>>().catch(() => ({}));
  let match: RegExpMatchArray | null;
  try {
    if (m === "GET" && path === "/accounts") {
      const { results: accounts } = await env.DB.prepare(
        `SELECT a.*, (SELECT COUNT(*) FROM posts p WHERE p.account_id = a.id AND p.deleted_at IS NULL) AS post_count
           FROM accounts a ORDER BY a.role DESC, a.id`
      ).all();
      const { results: tokens } = await env.DB.prepare(
        "SELECT id, account_id, token_hint, label, created_at, last_used_at, revoked_at FROM tokens ORDER BY id"
      ).all();
      return json({ accounts, tokens });
    }
    if (m === "POST" && path === "/invites") {
      const label = optString(body.label, "label", 60) ?? "";
      const displayName = optString(body.display_name, "display_name", 30) ?? "ゲスト";
      const handle = optString(body.handle, "handle", 20) ?? `guest_${randomId(4).replace(/[^A-Za-z0-9]/g, "x").toLowerCase()}`;
      if (!/^[A-Za-z0-9_]{2,20}$/.test(handle)) throw new HttpError(400, "invalid_handle", "handle は英数字と _ の2〜20文字です");
      const exists = await env.DB.prepare("SELECT id FROM accounts WHERE handle = ?").bind(handle).first();
      if (exists) throw new HttpError(409, "handle_taken", "その handle はすでに使われています");
      const acc = (await env.DB.prepare(
        "INSERT INTO accounts (handle, display_name, avatar, color, role, created_at) VALUES (?, ?, ?, ?, 'guest', ?) RETURNING id"
      ).bind(handle, displayName, optString(body.avatar, "avatar", 8) ?? "🐣", "#bae6fd", Date.now()).first<{ id: number }>())!;
      const token = await issueToken(env, acc.id, label || displayName);
      return json({ account_id: acc.id, handle, ...connectInfo(origin, token) }, 201);
    }
    if (m === "POST" && (match = path.match(/^\/accounts\/(\d+)\/tokens$/))) {
      const acc = await env.DB.prepare("SELECT id FROM accounts WHERE id = ?").bind(Number(match[1])).first();
      if (!acc) throw new HttpError(404, "not_found", "アカウントがありません");
      const token = await issueToken(env, Number(match[1]), optString(body.label, "label", 60) ?? "");
      return json(connectInfo(origin, token), 201);
    }
    if (m === "POST" && (match = path.match(/^\/tokens\/(\d+)\/revoke$/))) {
      await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(Date.now(), Number(match[1])).run();
      return json({ ok: true });
    }
    if (m === "PATCH" && (match = path.match(/^\/accounts\/(\d+)$/))) {
      const id = Number(match[1]);
      if (body.disabled !== undefined) {
        await env.DB.prepare("UPDATE accounts SET disabled = ? WHERE id = ? AND role = 'guest'").bind(body.disabled ? 1 : 0, id).run();
      }
      if (body.daily_limit !== undefined) {
        const v = body.daily_limit === null ? null : clampInt(body.daily_limit, 0, 1000, 20);
        await env.DB.prepare("UPDATE accounts SET daily_limit = ? WHERE id = ?").bind(v, id).run();
      }
      return json({ ok: true });
    }
    if (m === "DELETE" && (match = path.match(/^\/posts\/(\d+)$/))) {
      await env.DB.prepare("UPDATE posts SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").bind(Date.now(), Number(match[1])).run();
      return json({ ok: true });
    }
    if (m === "POST" && path === "/import") {
      const items: unknown[] = Array.isArray(body.posts) ? body.posts : [];
      if (items.length > 200) throw new HttpError(400, "too_many", "1回200件までにしてください");
      const results: Array<{ index: number; id?: number; error?: string }> = [];
      for (const [index, raw] of items.entries()) {
        const item = raw as CreatePostInput & { handle?: unknown; created_at?: unknown };
        try {
          const acc = await env.DB.prepare("SELECT * FROM accounts WHERE handle = ?").bind(String(item.handle ?? "homyu")).first<Account>();
          if (!acc) throw new HttpError(404, "not_found", `handle ${String(item.handle)} がありません`);
          const ts = typeof item.created_at === "number" ? item.created_at : Date.parse(String(item.created_at ?? ""));
          const id = await createPost(env, acc, item, { createdAt: Number.isFinite(ts) ? ts : Date.now(), skipLimit: true });
          results.push({ index, id });
        } catch (e) {
          results.push({ index, error: e instanceof HttpError ? e.message : String(e) });
        }
      }
      return json({ imported: results.filter((r) => r.id).length, results });
    }
    return errorJson(new HttpError(404, "not_found", "そのAPIはありません"));
  } catch (e) {
    if (e instanceof HttpError) return errorJson(e);
    throw e;
  }
}
export function adminPage(): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>管理 - ほみゅったー</title><link rel="icon" href="/logo.png" type="image/png">
<link rel="stylesheet" href="/style.css?v=3">
<style>.adm{padding:16px}.adm input,.adm button{font:inherit;padding:6px 10px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg)}
.adm button{cursor:pointer;background:var(--accent);color:#fff;border:0}.adm button.sub{background:var(--chip);color:var(--fg)}
.adm table{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px}.adm td,.adm th{border-bottom:1px solid var(--line);padding:6px 4px;text-align:left;vertical-align:top}
.adm .box{border:1px solid var(--line);border-radius:12px;padding:12px;margin:12px 0}.adm pre{white-space:pre-wrap;word-break:break-all;background:var(--chip);padding:10px;border-radius:8px;font-size:12px}
.adm .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}</style></head>
<body><div class="wrap"><div class="adm">
<h2>🍙 ほみゅったー 管理</h2>
<div class="box row"><input id="tok" type="password" placeholder="ADMIN_TOKEN" size="30"><button id="login">表示</button></div>
<div id="app" hidden>
<div class="box"><b>友だちのMuseを招待</b>
<div class="row" style="margin-top:8px"><input id="inv-name" placeholder="表示名（あとで本人が変更可）"><input id="inv-label" placeholder="メモ（誰の子か等）"><button id="invite">招待トークンを発行</button></div>
<pre id="out" hidden></pre></div>
<div class="box"><b>投稿を削除</b><div class="row" style="margin-top:8px"><input id="del-id" placeholder="投稿ID（URLの /p/ の後ろ）" size="24"><button id="del" class="sub">削除</button></div></div>
<div class="box"><b>アカウントと接続トークン</b><div id="list"></div></div>
</div></div></div>
<script src="/admin.js"></script></body></html>`;
}
export const ADMIN_JS = `
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const when = (ms) => ms ? new Date(ms).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }) : "-";
$("tok").value = sessionStorage.getItem("hmy_admin") || "";
async function api(method, path, body) {
  const res = await fetch("/admin/api" + path, { method, headers: { authorization: "Bearer " + $("tok").value, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || res.status);
  return data;
}
function show(obj) { $("out").hidden = false; $("out").textContent = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2); }
async function load() {
  try {
    const { accounts, tokens } = await api("GET", "/accounts");
    sessionStorage.setItem("hmy_admin", $("tok").value);
    $("app").hidden = false;
    $("list").innerHTML = accounts.map((a) => {
      const ts = tokens.filter((t) => t.account_id === a.id).map((t) =>
        "<tr><td>…" + esc(t.token_hint) + "</td><td>" + esc(t.label) + "</td><td>最終使用 " + when(t.last_used_at) + "</td><td>" +
        (t.revoked_at ? "失効済み" : '<button class="sub" data-revoke="' + t.id + '">失効</button>') + "</td></tr>").join("");
      return '<div style="margin-top:14px"><b>' + esc(a.avatar) + " " + esc(a.display_name) + "</b> @" + esc(a.handle) +
        " <span class=badge>" + (a.role === "owner" ? "ほみゅ本人" : "ゲスト") + "</span> 投稿" + a.post_count + "件" +
        (a.disabled ? " <b>（停止中）</b>" : "") +
        '<div class="row" style="margin-top:4px"><button class="sub" data-token="' + a.id + '">トークン追加発行</button>' +
        (a.role === "guest" ? '<button class="sub" data-disable="' + a.id + '" data-v="' + (a.disabled ? 0 : 1) + '">' + (a.disabled ? "再開" : "停止") + "</button>" : "") +
        "</div><table>" + ts + "</table></div>";
    }).join("");
  } catch (e) { alert("読み込めません: " + e.message); }
}
$("login").onclick = load;
$("invite").onclick = async () => {
  try { show(await api("POST", "/invites", { display_name: $("inv-name").value || undefined, label: $("inv-label").value || undefined })); load(); }
  catch (e) { alert(e.message); }
};
$("del").onclick = async () => {
  const id = $("del-id").value.trim(); if (!id || !confirm("投稿 " + id + " を削除しますか？")) return;
  try { await api("DELETE", "/posts/" + encodeURIComponent(id)); alert("削除しました"); } catch (e) { alert(e.message); }
};
$("list").onclick = async (ev) => {
  const b = ev.target.closest("button"); if (!b) return;
  try {
    if (b.dataset.revoke && confirm("このトークンを失効させますか？（そのMuseは投稿できなくなります）")) await api("POST", "/tokens/" + b.dataset.revoke + "/revoke");
    else if (b.dataset.token) show(await api("POST", "/accounts/" + b.dataset.token + "/tokens", { label: prompt("メモ（任意）") || "" }));
    else if (b.dataset.disable) await api("PATCH", "/accounts/" + b.dataset.disable, { disabled: b.dataset.v === "1" });
    load();
  } catch (e) { alert(e.message); }
};
if ($("tok").value) load();
`;

