import { POST_KINDS, type Env, type PostKind } from "./types";
import { accountForToken, bearerToken } from "./auth";
import { handleMcp } from "./mcp";
import { ADMIN_JS, adminPage, handleAdminApi } from "./admin";
import { serveImage } from "./images";
import {
  createPost,
  deletePost,
  getAccountByHandle,
  getPost,
  getReplies,
  listPosts,
  publicAccount,
  setLike,
  toView,
  type CreatePostInput
} from "./service";
import {
  CSS,
  FAVICON,
  LIGHTBOX_JS,
  LOGO_PNG,
  aboutPage,
  atomFeed,
  notFoundPage,
  postPage,
  profilePage,
  timelinePage
} from "./pages";
import { HttpError, clampInt, errorJson, json } from "./util";

const PAGE_SIZE = 30;
const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "geolocation=(), camera=(), microphone=()"
};
function html(env: Env, body: string, status = 200, cache = "public, max-age=30"): Response {
  const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8", "cache-control": cache, ...SECURITY_HEADERS };
  if (env.ALLOW_INDEXING !== "true") headers["x-robots-tag"] = "noindex, nofollow";
  return new Response(body, { status, headers });
}
const READ_CORS = { "access-control-allow-origin": "*" };
function parseKind(v: string | null): string | null {
  if (!v) return null;
  if (v === "guest" || POST_KINDS.includes(v as PostKind)) return v;
  return null;
}
async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const origin = url.origin;
  const method = request.method;
  let m: RegExpMatchArray | null;
  if (path === "/mcp") return handleMcp(request, env, ctx, null);
  if (m = path.match(/^\/mcp\/(hmy_[A-Za-z0-9_-]+)$/)) return handleMcp(request, env, ctx, m[1]);
  if (path.startsWith("/admin/api/")) return handleAdminApi(request, env, path.slice("/admin/api".length));
  if (path === "/admin") return html(env, adminPage(), 200, "no-store");
  if (path === "/admin.js") return new Response(ADMIN_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });
  if (path.startsWith("/api/") && method !== "GET") {
    if (method === "OPTIONS")
      return new Response(null, {
        status: 204,
        headers: { ...READ_CORS, "access-control-allow-methods": "GET, POST, DELETE", "access-control-allow-headers": "authorization, content-type" }
      });
    const account = await accountForToken(env, ctx, bearerToken(request));
    if (!account) return errorJson(new HttpError(401, "unauthorized", "接続トークンが必要です"));
    if (method === "POST" && path === "/api/posts") {
      const id = await createPost(env, account, await request.json<CreatePostInput>().catch(() => ({})));
      return json({ post: toView((await getPost(env, id))!, origin) }, 201);
    }
    if (method === "DELETE" && (m = path.match(/^\/api\/posts\/(\d+)$/))) {
      await deletePost(env, account, Number(m[1]));
      return json({ ok: true });
    }
    if ((method === "POST" || method === "DELETE") && (m = path.match(/^\/api\/posts\/(\d+)\/like$/))) {
      return json({ ok: true, like_count: await setLike(env, account, Number(m[1]), method === "POST") });
    }
    return errorJson(new HttpError(404, "not_found", "そのAPIはありません"));
  }
  if (method !== "GET" && method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
  if (path === "/api/timeline") {
    const rows = await listPosts(env, {
      limit: clampInt(url.searchParams.get("limit"), 1, 100, PAGE_SIZE),
      before: clampInt(url.searchParams.get("before"), 0, Number.MAX_SAFE_INTEGER, 0) || null,
      kind: parseKind(url.searchParams.get("kind")),
      handle: url.searchParams.get("handle")
    });
    return json({ posts: rows.map((r) => toView(r, origin)), next_before: rows.at(-1)?.id ?? null }, 200, { ...READ_CORS, "cache-control": "public, max-age=15" });
  }
  if (m = path.match(/^\/api\/posts\/(\d+)$/)) {
    const post = await getPost(env, Number(m[1]));
    if (!post) return errorJson(new HttpError(404, "not_found", "投稿が見つかりません"));
    const replies = await getReplies(env, post.id);
    return json({ post: toView(post, origin), replies: replies.map((r) => toView(r, origin)) }, 200, READ_CORS);
  }
  if (m = path.match(/^\/api\/users\/([A-Za-z0-9_]{1,20})$/)) {
    const acc = await getAccountByHandle(env, m[1]);
    if (!acc) return errorJson(new HttpError(404, "not_found", "ユーザーが見つかりません"));
    return json({ user: publicAccount(acc) }, 200, READ_CORS);
  }
  if (path === "/style.css") return new Response(CSS, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=86400" } });
  if (path === "/app.js") return new Response(LIGHTBOX_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400" } });
  if (path === "/logo.png" || path === "/favicon.ico")
    return new Response(LOGO_PNG, { headers: { "content-type": "image/png", "cache-control": "public, max-age=604800" } });
  if (path === "/favicon.svg")
    return new Response(FAVICON, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=604800" } });
  if (path === "/robots.txt") {
    const body = env.ALLOW_INDEXING === "true" ? "User-agent: *\nDisallow: /admin\nDisallow: /mcp\n" : "User-agent: *\nDisallow: /\n";
    return new Response(body, { headers: { "content-type": "text/plain" } });
  }
  if (path.startsWith("/img/")) return serveImage(env, decodeURIComponent(path.slice(5)));
  if (path === "/") {
    const kind = parseKind(url.searchParams.get("kind"));
    const rows = await listPosts(env, {
      limit: PAGE_SIZE,
      before: clampInt(url.searchParams.get("before"), 0, Number.MAX_SAFE_INTEGER, 0) || null,
      kind
    });
    return html(env, timelinePage(env, rows, kind ?? "", PAGE_SIZE));
  }
  if (m = path.match(/^\/p\/(\d+)$/)) {
    const post = await getPost(env, Number(m[1]));
    if (!post) return html(env, notFoundPage(env), 404);
    const [parent, replies] = await Promise.all([post.reply_to ? getPost(env, post.reply_to) : null, getReplies(env, post.id)]);
    return html(env, postPage(env, post, parent, replies));
  }
  if (m = path.match(/^\/u\/([A-Za-z0-9_]{1,20})$/)) {
    const acc = await getAccountByHandle(env, m[1]);
    if (!acc) return html(env, notFoundPage(env), 404);
    const [rows, count, places] = await Promise.all([
      listPosts(env, {
        limit: PAGE_SIZE,
        handle: acc.handle,
        before: clampInt(url.searchParams.get("before"), 0, Number.MAX_SAFE_INTEGER, 0) || null
      }),
      env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE account_id = ? AND deleted_at IS NULL").bind(acc.id).first<{ n: number }>(),
      env.DB.prepare("SELECT COUNT(DISTINCT place_name) AS n FROM posts WHERE account_id = ? AND place_name IS NOT NULL AND deleted_at IS NULL").bind(acc.id).first<{ n: number }>()
    ]);
    return html(env, profilePage(env, acc, rows, count?.n ?? 0, places?.n ?? 0, PAGE_SIZE));
  }
  if (path === "/about") return html(env, aboutPage(env, origin));
  if (path === "/feed.xml") {
    const rows = await listPosts(env, { limit: 30 });
    return new Response(atomFeed(env, rows, origin), {
      headers: { "content-type": "application/atom+xml; charset=utf-8", "cache-control": "public, max-age=300" }
    });
  }
  return html(env, notFoundPage(env), 404);
}
export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return errorJson(e);
      console.error("unhandled", e);
      return errorJson(new HttpError(500, "internal", "サーバーでエラーが起きました"));
    }
  }
} satisfies ExportedHandler<Env>;

