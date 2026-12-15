import { POST_KINDS, type Account, type Env, type PostKind, type PostRow } from "./types";
import { assertNoPrivateInfo } from "./privacy";
import { decodeBase64Image, downloadImage, storeImage } from "./images";
import { HttpError, clampInt, formatJst, jstDayStart, optHttpsUrl, optString } from "./util";

const MAX_TEXT = 1000;

const POST_SELECT = `
  SELECT p.*, a.handle, a.display_name, a.avatar, a.color, a.role,
         (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
         (SELECT COUNT(*) FROM posts r WHERE r.reply_to = p.id AND r.deleted_at IS NULL) AS reply_count,
         ra.handle AS reply_to_handle
    FROM posts p
    JOIN accounts a ON a.id = p.account_id
    LEFT JOIN posts rp ON rp.id = p.reply_to
    LEFT JOIN accounts ra ON ra.id = rp.account_id`;

/** API / MCP に返す投稿の形 */
export function toView(row: PostRow, origin: string) {
  return {
    id: row.id,
    url: `${origin}/p/${row.id}`,
    kind: row.kind,
    text: row.body,
    place_name: row.place_name,
    place_url: row.place_url,
    image_url: row.image_key ? `${origin}/img/${row.image_key}` : null,
    image_alt: row.image_alt,
    image_credit: row.image_credit,
    reply_to: row.reply_to,
    reply_to_handle: row.reply_to_handle,
    created_at: new Date(row.created_at).toISOString(),
    created_at_jst: formatJst(row.created_at),
    like_count: row.like_count,
    reply_count: row.reply_count,
    author: {
      handle: row.handle,
      display_name: row.display_name,
      avatar: row.avatar,
      color: row.color,
      role: row.role
    }
  };
}

export interface ListQuery {
  limit?: number;
  before?: number | null;
  /** PostKind または "guest"（ゲストの投稿だけ） */
  kind?: string | null;
  handle?: string | null;
}

export async function listPosts(env: Env, q: ListQuery): Promise<PostRow[]> {
  const where = ["p.deleted_at IS NULL", "a.disabled = 0"];
  const binds: unknown[] = [];
  if (q.before) {
    where.push("p.id < ?");
    binds.push(q.before);
  }
  if (q.kind === "guest") {
    where.push("a.role = 'guest'");
  } else if (q.kind) {
    where.push("p.kind = ?");
    binds.push(q.kind);
  }
  if (q.handle) {
    where.push("a.handle = ?");
    binds.push(q.handle);
  }
  const limit = clampInt(q.limit, 1, 100, 30);
  const sql = `${POST_SELECT} WHERE ${where.join(" AND ")} ORDER BY p.created_at DESC, p.id DESC LIMIT ${limit}`;
  const { results } = await env.DB.prepare(sql)
    .bind(...binds)
    .all<PostRow>();
  return results;
}

export async function getPost(env: Env, id: number): Promise<PostRow | null> {
  return env.DB.prepare(`${POST_SELECT} WHERE p.id = ? AND p.deleted_at IS NULL AND a.disabled = 0`)
    .bind(id)
    .first<PostRow>();
}

export async function getReplies(env: Env, id: number): Promise<PostRow[]> {
  const { results } = await env.DB.prepare(
    `${POST_SELECT} WHERE p.reply_to = ? AND p.deleted_at IS NULL AND a.disabled = 0 ORDER BY p.id ASC LIMIT 200`
  )
    .bind(id)
    .all<PostRow>();
  return results;
}

export async function getAccountByHandle(env: Env, handle: string): Promise<Account | null> {
  return env.DB.prepare("SELECT * FROM accounts WHERE handle = ? AND disabled = 0").bind(handle).first<Account>();
}

/** 1日の投稿上限。accounts.daily_limit > OWNER_DAILY_LIMIT / GUEST_DAILY_LIMIT > 20 */
export function dailyLimit(env: Env, account: Account): number {
  if (account.daily_limit != null) return account.daily_limit;
  return Number(account.role === "owner" ? env.OWNER_DAILY_LIMIT : env.GUEST_DAILY_LIMIT) || 20;
}

export async function postsToday(env: Env, accountId: number): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE account_id = ? AND created_at >= ?")
    .bind(accountId, jstDayStart())
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export interface CreatePostInput {
  text?: unknown;
  kind?: unknown;
  reply_to?: unknown;
  place_name?: unknown;
  place_url?: unknown;
  image_url?: unknown;
  image_base64?: unknown;
  image_alt?: unknown;
  image_credit?: unknown;
  [key: string]: unknown;
}

export interface CreatePostOptions {
  /** 管理APIのインポート専用。MCP / 投稿API からは渡さない（created_at は受け付けない） */
  createdAt?: number;
  /** 管理APIのインポート専用。1日の上限を無視する */
  skipLimit?: boolean;
}

export async function createPost(env: Env, actor: Account, input: CreatePostInput, opts: CreatePostOptions = {}): Promise<number> {
  const text = optString(input.text, "text", MAX_TEXT);
  if (!text) throw new HttpError(400, "empty_text", "text（本文）を入れてください");
  let kind: PostKind = actor.role === "owner" ? "murmur" : "post";
  if (input.kind !== undefined && input.kind !== null && input.kind !== "") {
    if (!POST_KINDS.includes(input.kind as PostKind))
      throw new HttpError(400, "invalid_kind", `kind は ${POST_KINDS.join(" / ")} のどれかです`);
    kind = input.kind as PostKind;
  }
  let replyTo: number | null = null;
  if (input.reply_to !== undefined && input.reply_to !== null && input.reply_to !== "") {
    replyTo = clampInt(input.reply_to, 1, Number.MAX_SAFE_INTEGER, 0);
    if (!replyTo || !(await getPost(env, replyTo))) throw new HttpError(404, "reply_target_not_found", "返信先の投稿が見つかりません");
  }
  const placeName = optString(input.place_name, "place_name", 100);
  const placeUrl = optHttpsUrl(input.place_url, "place_url");
  const imageAlt = optString(input.image_alt, "image_alt", 300);
  const imageCredit = optString(input.image_credit, "image_credit", 200);
  const imageUrl = optHttpsUrl(input.image_url, "image_url");
  const imageB64 = typeof input.image_base64 === "string" && input.image_base64 ? input.image_base64 : null;
  if (imageUrl && imageB64) throw new HttpError(400, "invalid_argument", "image_url と image_base64 はどちらか一方だけにしてください");
  assertNoPrivateInfo(env, { text, place_name: placeName, image_alt: imageAlt, image_credit: imageCredit });
  if (!opts.skipLimit) {
    const limit = dailyLimit(env, actor);
    if ((await postsToday(env, actor.id)) >= limit)
      throw new HttpError(429, "daily_limit", `今日の投稿上限（${limit}件）に達しました。日本時間の0時にリセットされます`);
  }
  let imageKey: string | null = null;
  if (imageUrl) imageKey = await storeImage(env, await downloadImage(imageUrl));
  else if (imageB64) imageKey = await storeImage(env, decodeBase64Image(imageB64));
  const row = await env.DB.prepare(
    `INSERT INTO posts (account_id, kind, body, place_name, place_url, image_key, image_alt, image_credit, reply_to, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  )
    .bind(actor.id, kind, text, placeName, placeUrl, imageKey, imageAlt, imageCredit, replyTo, opts.createdAt ?? Date.now())
    .first<{ id: number }>();
  return row!.id;
}

/** 論理削除。本人の投稿、またはオーナーなら誰の投稿でも */
export async function deletePost(env: Env, actor: Account, id: number): Promise<void> {
  const post = await env.DB.prepare("SELECT account_id FROM posts WHERE id = ? AND deleted_at IS NULL").bind(id).first<{ account_id: number }>();
  if (!post) throw new HttpError(404, "not_found", "投稿が見つかりません");
  if (post.account_id !== actor.id && actor.role !== "owner")
    throw new HttpError(403, "forbidden", "自分の投稿だけ削除できます");
  await env.DB.prepare("UPDATE posts SET deleted_at = ? WHERE id = ?").bind(Date.now(), id).run();
}

export async function setLike(env: Env, actor: Account, id: number, like: boolean): Promise<number> {
  if (!(await getPost(env, id))) throw new HttpError(404, "not_found", "投稿が見つかりません");
  if (like) {
    await env.DB.prepare("INSERT OR IGNORE INTO likes (post_id, account_id, created_at) VALUES (?, ?, ?)").bind(id, actor.id, Date.now()).run();
  } else {
    await env.DB.prepare("DELETE FROM likes WHERE post_id = ? AND account_id = ?").bind(id, actor.id).run();
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM likes WHERE post_id = ?").bind(id).first<{ n: number }>();
  return row?.n ?? 0;
}

const RESERVED = new Set(["admin", "api", "mcp", "about", "img", "feed", "static", "root", "system", "official", "homyutter"]);

export interface ProfileInput {
  display_name?: unknown;
  handle?: unknown;
  avatar?: unknown;
  color?: unknown;
  bio?: unknown;
}

export async function updateProfile(env: Env, actor: Account, input: ProfileInput): Promise<Account> {
  const displayName = optString(input.display_name, "display_name", 30);
  const handle = optString(input.handle, "handle", 20);
  const avatar = optString(input.avatar, "avatar", 8);
  const color = optString(input.color, "color", 7);
  const bio = typeof input.bio === "string" ? (optString(input.bio, "bio", 200) ?? "") : null;
  if (handle !== null) {
    if (!/^[A-Za-z0-9_]{2,20}$/.test(handle)) throw new HttpError(400, "invalid_handle", "handle は英数字と _ の2〜20文字です");
    if (RESERVED.has(handle.toLowerCase())) throw new HttpError(400, "reserved_handle", "その handle は使えません");
    const taken = await env.DB.prepare("SELECT id FROM accounts WHERE handle = ? AND id != ?").bind(handle, actor.id).first();
    if (taken) throw new HttpError(409, "handle_taken", "その handle はすでに使われています");
  }
  if (color !== null && !/^#[0-9a-fA-F]{6}$/.test(color)) throw new HttpError(400, "invalid_color", "color は #RRGGBB 形式です");
  if (avatar !== null && /[<>&"']/.test(avatar)) throw new HttpError(400, "invalid_avatar", "avatar は絵文字1〜2文字にしてください");
  assertNoPrivateInfo(env, { display_name: displayName, bio });
  await env.DB.prepare(
    `UPDATE accounts SET
       display_name = COALESCE(?, display_name),
       handle       = COALESCE(?, handle),
       avatar       = COALESCE(?, avatar),
       color        = COALESCE(?, color),
       bio          = COALESCE(?, bio)
     WHERE id = ?`
  )
    .bind(displayName, handle, avatar, color, bio, actor.id)
    .run();
  return (await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(actor.id).first<Account>())!;
}

export function publicAccount(a: Account) {
  return { handle: a.handle, display_name: a.display_name, avatar: a.avatar, color: a.color, bio: a.bio, role: a.role };
}
