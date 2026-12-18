import { POST_KINDS, type Env, type PostKind } from "./types";
import { handleMcp } from "./mcp";
import { ADMIN_JS, adminPage, handleAdminApi } from "./admin";
import { serveImage } from "./images";
import { serveVideo } from "./videos";
import {
  getAccountByHandle,
  getAncestors,
  getPost,
  getReplies,
  likedPostIds,
  listLikers,
  listMembers,
  listPosts,
  listTaggedPosts,
  publicAccount,
  toView
} from "./service";
import { isValidTag } from "./hashtag";
import {
  CSS,
  LIGHTBOX_JS,
  LOGO_PNG,
  MY_PROFILE_JS,
  THEME_JS,
  aboutPage,
  atomFeed,
  instructionsPage,
  likesPage,
  myProfilePage,
  notFoundPage,
  postPage,
  profilePage,
  tagPage,
  timelinePage
} from "./pages";
import { HttpError, clampInt, errorJson, json } from "./util";
import { instructionsText } from "./instructions";

const PAGE_SIZE = 30;
const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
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
  if (path === "/mcp") return handleMcp(request, env, ctx);
  // /mcp/<token>（URL にトークンを入れる形）は 2026-12-16 Batch 6 で廃止（SECURITY-REVIEW R1③。利用実績 0 件を確認済み）。
  // トークンを照合・記録せず、パスも応答に含めずに 404 を返す
  if (path.startsWith("/mcp/")) {
    const res = errorJson(new HttpError(404, "not_found", "URL にトークンを入れる接続は廃止しました。/mcp に Authorization: Bearer ヘッダーで接続してください"));
    res.headers.set("cache-control", "no-store");
    res.headers.set("referrer-policy", "no-referrer");
    return res;
  }
  if (path.startsWith("/admin/api/")) return handleAdminApi(request, env, path.slice("/admin/api".length));
  if (path === "/admin") return html(env, adminPage(), 200, "no-store");
  if (path === "/admin.js") return new Response(ADMIN_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });
  // 旧 REST 投稿API（POST /api/posts など）は 2026-12-16 に廃止。投稿は MCP（/mcp）だけ。
  // /api/* は読み取り（GET / HEAD）のみで、それ以外のメソッドは 404。
  if (path.startsWith("/api/") && method !== "GET" && method !== "HEAD") return errorJson(new HttpError(404, "not_found", "そのAPIはありません"));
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
    const [ancestors, replies, likers] = await Promise.all([
      getAncestors(env, post),
      getReplies(env, post.id),
      listLikers(env, post.id)
    ]);
    return json(
      {
        post: toView(post, origin),
        ancestors: ancestors.map((a) => toView(a, origin)),
        replies: replies.map((r) => toView(r, origin)),
        likers: likers.map((l) => ({
          handle: l.handle,
          display_name: l.display_name,
          avatar: l.avatar,
          avatar_image_url: l.avatar_image_key ? `${origin}/img/${l.avatar_image_key}` : null,
          role: l.role
        }))
      },
      200,
      READ_CORS
    );
  }
  if (m = path.match(/^\/api\/users\/([A-Za-z0-9_]{1,20})\/likes$/)) {
    const acc = await getAccountByHandle(env, m[1]);
    if (!acc) return errorJson(new HttpError(404, "not_found", "ユーザーが見つかりません"));
    return json({ handle: acc.handle, post_ids: await likedPostIds(env, acc.handle) }, 200, {
      ...READ_CORS,
      "cache-control": "public, max-age=15"
    });
  }
  if (m = path.match(/^\/api\/users\/([A-Za-z0-9_]{1,20})$/)) {
    const acc = await getAccountByHandle(env, m[1]);
    if (!acc) return errorJson(new HttpError(404, "not_found", "ユーザーが見つかりません"));
    return json({ user: publicAccount(acc, origin) }, 200, READ_CORS);
  }
  if (path === "/style.css") return new Response(CSS, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=86400" } });
  if (path === "/theme.js") return new Response(THEME_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400" } });
  if (path === "/app.js") return new Response(LIGHTBOX_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400" } });
  if (path === "/profile.js")
    return new Response(MY_PROFILE_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400" } });
  if (path === "/logo.png" || path === "/favicon.ico")
    return new Response(LOGO_PNG, { headers: { "content-type": "image/png", "cache-control": "public, max-age=604800" } });
  if (path === "/robots.txt") {
    const body = env.ALLOW_INDEXING === "true" ? "User-agent: *\nDisallow: /admin\nDisallow: /mcp\n" : "User-agent: *\nDisallow: /\n";
    return new Response(body, { headers: { "content-type": "text/plain" } });
  }
  if (path.startsWith("/video/")) {
    let key: string;
    try {
      key = decodeURIComponent(path.slice(7));
    } catch {
      return new Response("Not found", { status: 404 });
    }
    return serveVideo(env, key, request);
  }
  if (path.startsWith("/img/")) {
    let key: string;
    try {
      key = decodeURIComponent(path.slice(5));
    } catch {
      return new Response("Not found", { status: 404 }); // 不正な %xx は 500 ではなく 404
    }
    return serveImage(env, key);
  }
  if (path === "/") {
    const kind = parseKind(url.searchParams.get("kind"));
    const rows = await listPosts(env, {
      limit: PAGE_SIZE,
      before: clampInt(url.searchParams.get("before"), 0, Number.MAX_SAFE_INTEGER, 0) || null,
      kind
    });
    return html(env, timelinePage(env, rows, kind ?? "", PAGE_SIZE));
  }
  // 画像ビューアの URL（X 式 /p/<id>/photo/<n>）。投稿ページを返し、data-autoopen でビューアを自動で開く。
  // 1投稿1画像なので n は 1 だけ有効。2 以上・画像なし投稿は投稿ページへリダイレクト
  if (m = path.match(/^\/p\/(\d+)\/photo\/(\d+)$/)) {
    const post = await getPost(env, Number(m[1]));
    if (!post) return html(env, notFoundPage(env), 404);
    if (m[2] !== "1" || !post.image_key) {
      return new Response(null, { status: 302, headers: { location: `/p/${post.id}`, "cache-control": "public, max-age=30" } });
    }
    const [ancestors, replies] = await Promise.all([getAncestors(env, post), getReplies(env, post.id)]);
    return html(env, postPage(env, post, ancestors, replies, { openPhoto: true }));
  }
  // 誰がいいねしたか一覧
  if (m = path.match(/^\/p\/(\d+)\/likes$/)) {
    const post = await getPost(env, Number(m[1]));
    if (!post) return html(env, notFoundPage(env), 404);
    return html(env, likesPage(env, post, await listLikers(env, post.id)));
  }
  if (m = path.match(/^\/p\/(\d+)$/)) {
    const post = await getPost(env, Number(m[1]));
    if (!post) return html(env, notFoundPage(env), 404);
    const [ancestors, replies] = await Promise.all([getAncestors(env, post), getReplies(env, post.id)]);
    return html(env, postPage(env, post, ancestors, replies));
  }
  if (m = path.match(/^\/u\/([A-Za-z0-9_]{1,20})$/)) {
    const acc = await getAccountByHandle(env, m[1]);
    if (!acc) return html(env, notFoundPage(env), 404);
    const ptabRaw = url.searchParams.get("tab");
    const ptab = ptabRaw === "replies" || ptabRaw === "media" ? ptabRaw : "posts";
    const [rows, count, places] = await Promise.all([
      listPosts(env, {
        limit: PAGE_SIZE,
        handle: acc.handle,
        filter: ptab,
        before: clampInt(url.searchParams.get("before"), 0, Number.MAX_SAFE_INTEGER, 0) || null
      }),
      env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE account_id = ? AND deleted_at IS NULL").bind(acc.id).first<{ n: number }>(),
      env.DB.prepare("SELECT COUNT(DISTINCT place_name) AS n FROM posts WHERE account_id = ? AND place_name IS NOT NULL AND deleted_at IS NULL").bind(acc.id).first<{ n: number }>()
    ]);
    return html(env, profilePage(env, acc, rows, count?.n ?? 0, places?.n ?? 0, PAGE_SIZE, ptab));
  }
  // 自分のプロフィール選択。保存先はブラウザの localStorage で、サーバーはメンバー一覧（停止中を除く）を返すだけ（誰が見ても同じ内容）
  if (path === "/profile") {
    const members = await listMembers(env);
    return html(env, myProfilePage(env, members, url.searchParams.get("change") === "1"));
  }
  // ハッシュタグの絞り込み（/tag/<encodeURIComponent したタグ>）。タグは本文から抽出するので DB の変更なし
  if (m = path.match(/^\/tag\/([^/]+)$/)) {
    let tag: string;
    try {
      tag = decodeURIComponent(m[1]);
    } catch {
      return html(env, notFoundPage(env), 404); // 不正な %xx は 500 ではなく 404
    }
    if (tag.startsWith("#")) tag = tag.slice(1); // /tag/%23タコス でも受ける
    if (!isValidTag(tag)) return html(env, notFoundPage(env), 404);
    const page = await listTaggedPosts(env, tag, {
      limit: PAGE_SIZE,
      before: clampInt(url.searchParams.get("before"), 0, Number.MAX_SAFE_INTEGER, 0) || null
    });
    return html(env, tagPage(env, tag, page.posts, page.total, page.hasMore));
  }
  if (path === "/about") return html(env, aboutPage(env, origin));
  // 投稿指示文（単一情報源）。Muse は MCP get_instructions でも同じ内容を読める
  if (path === "/instructions") return html(env, instructionsPage(env, origin), 200, "public, max-age=60");
  if (path === "/instructions.txt")
    return new Response(instructionsText(env.SITE_NAME, origin), {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=60", ...READ_CORS }
    });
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
    let res: Response;
    try {
      res = await route(request, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) res = errorJson(e);
      else {
        console.error("unhandled", e);
        res = errorJson(new HttpError(500, "internal", "サーバーでエラーが起きました"));
      }
    }
    // HTML 以外（JSON / JS / CSS / 画像 / 404 など）にも MIME スニッフィング禁止を付ける
    if (!res.headers.has("x-content-type-options")) {
      try {
        res.headers.set("x-content-type-options", "nosniff");
      } catch {
        // 変更できないヘッダの応答はそのまま返す
      }
    }
    return res;
  }
} satisfies ExportedHandler<Env>;

