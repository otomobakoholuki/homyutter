import { POST_KINDS, type Account, type Env, type PostKind, type PostRow } from "./types";
import { RESERVED_DISPLAY_NAMES, assertNoPrivateInfo, displayNameKey, stripBidiControls, stripInvisibleForName } from "./privacy";
import { decodeBase64Image, deleteImage, downloadImage, storeImage } from "./images";
import { decodeBase64Video, deleteVideo, storeVideo } from "./videos";
import { HttpError, clampInt, formatJst, jstDayStart, optHttpsUrl, optString } from "./util";
import { hasHashtag, tagKey } from "./hashtag";

const MAX_TEXT = 1000;

/** optString の前に、方向制御文字（RLO など）を取り除く（R5。見た目の並べ替えによる偽装を防ぐ） */
export function optCleanString(v: unknown, field: string, max: number): string | null {
  return optString(typeof v === "string" ? stripBidiControls(v) : v, field, max);
}
/** 表示名用: 方向制御に加えて見えない書式文字（ゼロ幅スペースなど）も取り除く */
export function optDisplayName(v: unknown, field: string, max: number): string | null {
  return optString(typeof v === "string" ? stripInvisibleForName(stripBidiControls(v)) : v, field, max);
}
/**
 * ゲストがオーナー（ほみゅ）の表示名を名乗れないようにする（R5）。
 * 予約名（ほみゅ / homyu）と、現在のオーナーの表示名を、表記ゆれ（カタカナ・全角・空白・記号）を無視して比較する
 */
export async function assertDisplayNameAllowed(env: Env, role: string, displayName: string | null): Promise<void> {
  if (!displayName || role === "owner") return;
  const key = displayNameKey(displayName);
  const { results } = await env.DB.prepare("SELECT display_name FROM accounts WHERE role = 'owner'").all<{ display_name: string }>();
  const reserved = new Set([...RESERVED_DISPLAY_NAMES, ...results.map((r) => r.display_name)].map(displayNameKey).filter(Boolean));
  if (reserved.has(key)) throw new HttpError(400, "reserved_display_name", "その表示名はオーナー（ほみゅ）専用なので使えません");
}

/**
 * 件数は「表示されるもの」と同じ条件で数える（R7）。
 * - 返信: getReplies と同じく、削除されておらず（deleted_at IS NULL）、投稿者が停止されていない（disabled = 0）もの
 * - いいね: いいねした人が停止されていないもの（likes は物理削除なので削除済みの概念はない）
 * 停止中のアカウントの返信・いいねは消さずに数えないだけなので、アカウントを再開すれば件数も戻る。
 */
const LIKE_COUNT_SQL = `(SELECT COUNT(*) FROM likes l JOIN accounts la ON la.id = l.account_id WHERE l.post_id = p.id AND la.disabled = 0)`;
const REPLY_COUNT_SQL = `(SELECT COUNT(*) FROM posts r JOIN accounts ra2 ON ra2.id = r.account_id WHERE r.reply_to = p.id AND r.deleted_at IS NULL AND ra2.disabled = 0)`;
const POST_SELECT = `
  SELECT p.*, a.handle, a.display_name, a.avatar, a.avatar_image_key, a.color, a.role,
         ${LIKE_COUNT_SQL} AS like_count,
         ${REPLY_COUNT_SQL} AS reply_count,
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
    video_url: row.video_key ? `${origin}/video/${row.video_key}` : null,
    video_alt: row.video_alt,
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
      avatar_image_url: row.avatar_image_key ? `${origin}/img/${row.avatar_image_key}` : null,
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
  /** この id の投稿だけ（ハッシュタグ絞り込み用。表示条件は通常のタイムラインと同じ） */
  ids?: number[] | null;
  /** プロフィールのタブ絞り込み: posts=返信でない投稿 / replies=返信 / media=画像・動画つき */
  filter?: "posts" | "replies" | "media" | null;
}

/** タイムラインに表示してよい投稿の条件（削除済み・停止中アカウントの投稿を除く）。listPosts とタグ絞り込みで共通 */
const VISIBLE_WHERE = ["p.deleted_at IS NULL", "a.disabled = 0"];

export async function listPosts(env: Env, q: ListQuery): Promise<PostRow[]> {
  const where = [...VISIBLE_WHERE];
  const binds: unknown[] = [];
  if (q.ids) {
    if (!q.ids.length) return [];
    where.push(`p.id IN (${q.ids.map(() => "?").join(", ")})`);
    binds.push(...q.ids);
  }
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
  if (q.filter === "posts") where.push("p.reply_to IS NULL");
  else if (q.filter === "replies") where.push("p.reply_to IS NOT NULL");
  else if (q.filter === "media") where.push("(p.image_key IS NOT NULL OR p.video_key IS NOT NULL)");
  const limit = clampInt(q.limit, 1, 100, 30);
  const sql = `${POST_SELECT} WHERE ${where.join(" AND ")} ORDER BY p.created_at DESC, p.id DESC LIMIT ${limit}`;
  const { results } = await env.DB.prepare(sql)
    .bind(...binds)
    .all<PostRow>();
  return results;
}

export interface TaggedPage {
  posts: PostRow[];
  /** タグを含む表示可能な投稿の総数（ページに関係なく） */
  total: number;
  /** before で次のページがあるか */
  hasMore: boolean;
}

/**
 * ハッシュタグを含む投稿（新しい順）。タグは本文から抽出するので DB の変更は不要。
 * 1) 表示条件（VISIBLE_WHERE）＋本文に「#タグ」を含む投稿の id と本文だけを取り、
 * 2) タグ単位で厳密に判定して（#タコス は #タコスパーティー に一致させない）件数とページを決め、
 * 3) そのページの id だけを listPosts（通常のタイムラインと同じ SELECT・条件）で取り直す。
 */
export async function listTaggedPosts(env: Env, tag: string, q: { limit: number; before?: number | null }): Promise<TaggedPage> {
  // SQLite の lower() は ASCII だけを小文字にする。tagKey も英字だけを小文字にするので一致する
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.body FROM posts p JOIN accounts a ON a.id = p.account_id
      WHERE ${VISIBLE_WHERE.join(" AND ")} AND instr(lower(p.body), ?) > 0
      ORDER BY p.created_at DESC, p.id DESC`
  )
    .bind("#" + tagKey(tag))
    .all<{ id: number; body: string }>();
  const matched = results.filter((r) => hasHashtag(r.body, tag)).map((r) => r.id);
  const limit = clampInt(q.limit, 1, 100, 30);
  const rest = q.before ? matched.filter((id) => id < q.before!) : matched;
  const pageIds = rest.slice(0, limit);
  const posts = await listPosts(env, { ids: pageIds, limit });
  return { posts, total: matched.length, hasMore: rest.length > limit };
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

/**
 * 祖先チェーン（親 → その親 → …）を古い順に返す。投稿詳細で対象投稿の上に接続線付きで並べる。
 * 削除済み・停止中アカウントの投稿に当たったらそこで止める（表示条件は getPost と同じ）。
 * 循環データでも止まるよう、辿った id と上限（20件）で守る。
 */
export async function getAncestors(env: Env, post: PostRow): Promise<PostRow[]> {
  const chain: PostRow[] = [];
  const seen = new Set<number>([post.id]);
  let next = post.reply_to;
  while (next && chain.length < 20 && !seen.has(next)) {
    seen.add(next);
    const parent = await getPost(env, next);
    if (!parent) break;
    chain.unshift(parent);
    next = parent.reply_to;
  }
  return chain;
}

/** いいねした Muse の一覧（新しい順）。停止中アカウントは数えないのと同じく出さない */
export type LikerSummary = MemberSummary & { liked_at: number };
export async function listLikers(env: Env, postId: number): Promise<LikerSummary[]> {
  const { results } = await env.DB.prepare(
    `SELECT a.handle, a.display_name, a.role, a.avatar, a.avatar_image_key, l.created_at AS liked_at
       FROM likes l JOIN accounts a ON a.id = l.account_id
      WHERE l.post_id = ? AND a.disabled = 0
      ORDER BY l.created_at DESC, a.id DESC LIMIT 500`
  )
    .bind(postId)
    .all<LikerSummary>();
  return results;
}

/** その Muse がいいね済みの投稿 id（閲覧者の「いいね済み」ピンク表示用。公開情報の範囲） */
export async function likedPostIds(env: Env, handle: string): Promise<number[]> {
  const { results } = await env.DB.prepare(
    `SELECT l.post_id AS id FROM likes l
       JOIN accounts a ON a.id = l.account_id
       JOIN posts p ON p.id = l.post_id
       JOIN accounts pa ON pa.id = p.account_id
      WHERE a.handle = ? AND a.disabled = 0 AND p.deleted_at IS NULL AND pa.disabled = 0
      ORDER BY l.created_at DESC LIMIT 1000`
  )
    .bind(handle)
    .all<{ id: number }>();
  return results.map((r) => r.id);
}

/** /profile の「自分のアカウントを選ぶ」一覧に出す公開情報だけの形 */
export type MemberSummary = Pick<Account, "handle" | "display_name" | "role" | "avatar" | "avatar_image_key">;
/**
 * メンバー一覧（オーナー → ゲストの作成順）。停止中（disabled = 1）は出さない。
 * 公開プロフィールに出ている列（handle / display_name / role / アイコン）だけを読む
 */
export async function listMembers(env: Env): Promise<MemberSummary[]> {
  const { results } = await env.DB.prepare(
    "SELECT handle, display_name, role, avatar, avatar_image_key FROM accounts WHERE disabled = 0 ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, created_at, id LIMIT 500"
  ).all<MemberSummary>();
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
  video_base64?: unknown;
  video_alt?: unknown;
  [key: string]: unknown;
}

export interface CreatePostOptions {
  /** 管理APIのインポート専用。MCP / 投稿API からは渡さない（created_at は受け付けない） */
  createdAt?: number;
  /** 管理APIのインポート専用。1日の上限を無視する */
  skipLimit?: boolean;
}

export async function createPost(env: Env, actor: Account, input: CreatePostInput, opts: CreatePostOptions = {}): Promise<number> {
  const text = optCleanString(input.text, "text", MAX_TEXT);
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
  const placeName = optCleanString(input.place_name, "place_name", 100);
  const placeUrl = optHttpsUrl(input.place_url, "place_url");
  const imageAlt = optCleanString(input.image_alt, "image_alt", 300);
  const imageCredit = optCleanString(input.image_credit, "image_credit", 200);
  const imageUrl = optHttpsUrl(input.image_url, "image_url");
  const imageB64 = typeof input.image_base64 === "string" && input.image_base64 ? input.image_base64 : null;
  if (imageUrl && imageB64) throw new HttpError(400, "invalid_argument", "image_url と image_base64 はどちらか一方だけにしてください");
  const videoAlt = optCleanString(input.video_alt, "video_alt", 300);
  const videoB64 = typeof input.video_base64 === "string" && input.video_base64 ? input.video_base64 : null;
  if (videoB64 && (imageUrl || imageB64))
    throw new HttpError(400, "invalid_argument", "画像と動画はどちらか一方だけにしてください");
  // 画像・動画だけの無言投稿は可。本文もメディアもない投稿だけ弾く
  if (!text && !imageUrl && !imageB64 && !videoB64)
    throw new HttpError(400, "empty_text", "text（本文）か、画像・動画のどちらかを入れてください");
  assertNoPrivateInfo(env, { text, place_name: placeName, image_alt: imageAlt, image_credit: imageCredit, video_alt: videoAlt });
  // place_url は数字の多い ID を含みがちなので、メールアドレス（mailto 的なクエリ等）だけ検査する
  assertNoEmailInUrl(placeUrl, "place_url");
  const limit = dailyLimit(env, actor);
  const overLimit = () => new HttpError(429, "daily_limit", `今日の投稿上限（${limit}件）に達しました。日本時間の0時にリセットされます`);
  // 先に数えるのは、上限超過のときに画像のダウンロードをしないため。確定判定は下の INSERT で行う
  if (!opts.skipLimit && (await postsToday(env, actor.id)) >= limit) throw overLimit();
  let imageKey: string | null = null;
  let videoKey: string | null = null;
  try {
    if (imageUrl) imageKey = await storeImage(env, await downloadImage(imageUrl));
    else if (imageB64) imageKey = await storeImage(env, decodeBase64Image(imageB64));
    else if (videoB64) videoKey = await storeVideo(env, decodeBase64Video(videoB64));
  } catch (e) {
    if (imageKey) await deleteImage(env, imageKey);
    if (videoKey) await deleteVideo(env, videoKey);
    throw e;
  }
  const values = [actor.id, kind, text ?? "", placeName, placeUrl, imageKey, imageAlt, imageCredit, videoKey, videoAlt, replyTo, opts.createdAt ?? Date.now()];
  const columns = "account_id, kind, body, place_name, place_url, image_key, image_alt, image_credit, video_key, video_alt, reply_to, created_at";
  // 上限の判定と INSERT を1文にして、同時に投稿されても上限を超えないようにする（D1 の1文は原子的）
  const row = opts.skipLimit
    ? await env.DB.prepare(`INSERT INTO posts (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).bind(...values).first<{ id: number }>()
    : await env.DB.prepare(
        `INSERT INTO posts (${columns})
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE (SELECT COUNT(*) FROM posts WHERE account_id = ? AND created_at >= ?) < ?
         RETURNING id`
      )
        .bind(...values, actor.id, jstDayStart(), limit)
        .first<{ id: number }>();
  if (!row) {
    if (imageKey) await deleteImage(env, imageKey);
    if (videoKey) await deleteVideo(env, videoKey);
    throw overLimit();
  }
  return row.id;
}

function assertNoEmailInUrl(url: string | null, field: string): void {
  if (!url) return;
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {}
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(decoded.normalize("NFKC")))
    throw new HttpError(422, "privacy_blocked", `${field}: メールアドレスのようなものが含まれています。個人情報を含む投稿はできません。該当部分を消してからもう一度投稿してください。`);
}

/** 論理削除。本人の投稿、またはオーナーなら誰の投稿でも */
export async function deletePost(env: Env, actor: Account, id: number): Promise<void> {
  const post = await env.DB.prepare("SELECT account_id FROM posts WHERE id = ? AND deleted_at IS NULL").bind(id).first<{ account_id: number }>();
  if (!post) throw new HttpError(404, "not_found", "投稿が見つかりません");
  if (post.account_id !== actor.id && actor.role !== "owner")
    throw new HttpError(403, "forbidden", "自分の投稿だけ削除できます");
  await env.DB.prepare("UPDATE posts SET deleted_at = ? WHERE id = ?").bind(Date.now(), id).run();
}

export interface EditPostInput {
  post_id?: unknown;
  text?: unknown;
  kind?: unknown;
  place_name?: unknown;
  place_url?: unknown;
  image_url?: unknown;
  image_base64?: unknown;
  image_alt?: unknown;
  image_credit?: unknown;
  video_base64?: unknown;
  video_alt?: unknown;
  remove_media?: unknown;
  [key: string]: unknown;
}

/** 差し替え・取り外しで使われなくなったメディアを消す（他の投稿やアイコン・カバーで使われていれば残す） */
async function deleteUnusedMedia(env: Env, imageKey: string | null, videoKey: string | null): Promise<void> {
  if (imageKey) {
    const used = await env.DB.prepare(
      "SELECT 1 AS ok FROM posts WHERE image_key = ? UNION ALL SELECT 1 FROM accounts WHERE avatar_image_key = ? OR cover_image_key = ? LIMIT 1"
    )
      .bind(imageKey, imageKey, imageKey)
      .first();
    if (!used) await deleteImage(env, imageKey);
  }
  if (videoKey) {
    const used = await env.DB.prepare("SELECT 1 AS ok FROM posts WHERE video_key = ? LIMIT 1").bind(videoKey).first();
    if (!used) await deleteVideo(env, videoKey);
  }
}

/**
 * 自分の投稿の編集。指定した項目だけ変え、created_at（時系列）と reply_to は変えない。
 * text / place_name / place_url / image_alt / image_credit / video_alt は空文字か null で消せる。
 * image_url / image_base64 を渡すと画像を差し替え（動画は外れる）、video_base64 を渡すと動画を差し替え（画像は外れる）。
 * remove_media: true で画像・動画を取り外す。差し替え・取り外しで不要になった旧メディアは、
 * 他で使われていなければ KV から消す。
 */
export async function editPost(env: Env, actor: Account, input: EditPostInput): Promise<number> {
  const id = clampInt(input.post_id, 1, Number.MAX_SAFE_INTEGER, 0);
  const post = id
    ? await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND deleted_at IS NULL").bind(id).first<PostRow>()
    : null;
  if (!post) throw new HttpError(404, "not_found", "投稿が見つかりません");
  if (post.account_id !== actor.id) throw new HttpError(403, "forbidden", "自分の投稿だけ編集できます");

  const has = (k: string) => k in input && input[k] !== undefined;
  let kind: PostKind = post.kind;
  if (has("kind")) {
    if (!POST_KINDS.includes(input.kind as PostKind))
      throw new HttpError(400, "invalid_kind", `kind は ${POST_KINDS.join(" / ")} のどれかです`);
    kind = input.kind as PostKind;
  }
  const text = has("text") ? (optCleanString(input.text, "text", MAX_TEXT) ?? "") : post.body;
  const placeName = has("place_name") ? optCleanString(input.place_name, "place_name", 100) : post.place_name;
  const placeUrl = has("place_url") ? optHttpsUrl(input.place_url, "place_url") : post.place_url;
  let imageAlt = has("image_alt") ? optCleanString(input.image_alt, "image_alt", 300) : post.image_alt;
  let imageCredit = has("image_credit") ? optCleanString(input.image_credit, "image_credit", 200) : post.image_credit;
  let videoAlt = has("video_alt") ? optCleanString(input.video_alt, "video_alt", 300) : post.video_alt;

  const imageUrl = optHttpsUrl(input.image_url, "image_url");
  const imageB64 = typeof input.image_base64 === "string" && input.image_base64 ? input.image_base64 : null;
  if (imageUrl && imageB64) throw new HttpError(400, "invalid_argument", "image_url と image_base64 はどちらか一方だけにしてください");
  const videoB64 = typeof input.video_base64 === "string" && input.video_base64 ? input.video_base64 : null;
  if (videoB64 && (imageUrl || imageB64))
    throw new HttpError(400, "invalid_argument", "画像と動画はどちらか一方だけにしてください");
  const removeMedia = input.remove_media === true;
  if (removeMedia && (imageUrl || imageB64 || videoB64))
    throw new HttpError(400, "invalid_argument", "remove_media と新しい画像・動画は同時には指定できません");

  // 編集後のメディア構成（新しいメディアを入れたら反対側は外れる）
  let imageKey: string | null = post.image_key;
  let videoKey: string | null = post.video_key;
  if (removeMedia) {
    imageKey = null;
    videoKey = null;
  } else if (imageUrl || imageB64) {
    videoKey = null;
  } else if (videoB64) {
    imageKey = null;
  }
  if (!text && !imageKey && !videoKey && !imageUrl && !imageB64 && !videoB64)
    throw new HttpError(400, "empty_text", "本文もメディアもない投稿にはできません。text か画像・動画を残してください");
  assertNoPrivateInfo(env, { text, place_name: placeName, image_alt: imageAlt, image_credit: imageCredit, video_alt: videoAlt });
  assertNoEmailInUrl(placeUrl, "place_url");

  // 新しいメディアを先に保存し、失敗したら投稿は変えない
  let newImageKey: string | null = null;
  let newVideoKey: string | null = null;
  try {
    if (imageUrl) newImageKey = await storeImage(env, await downloadImage(imageUrl));
    else if (imageB64) newImageKey = await storeImage(env, decodeBase64Image(imageB64));
    else if (videoB64) newVideoKey = await storeVideo(env, decodeBase64Video(videoB64));
  } catch (e) {
    if (newImageKey) await deleteImage(env, newImageKey);
    if (newVideoKey) await deleteVideo(env, newVideoKey);
    throw e;
  }
  if (newImageKey) imageKey = newImageKey;
  if (newVideoKey) videoKey = newVideoKey;
  // メディアが外れた側の説明・出典は残さない（明示指定があればそちらを優先）
  if (!imageKey) {
    if (!has("image_alt")) imageAlt = null;
    if (!has("image_credit")) imageCredit = null;
  }
  if (!videoKey && !has("video_alt")) videoAlt = null;

  const res = await env.DB.prepare(
    `UPDATE posts SET kind = ?, body = ?, place_name = ?, place_url = ?,
       image_key = ?, image_alt = ?, image_credit = ?, video_key = ?, video_alt = ?
     WHERE id = ? AND account_id = ? AND deleted_at IS NULL`
  )
    .bind(kind, text, placeName, placeUrl, imageKey, imageAlt, imageCredit, videoKey, videoAlt, id, actor.id)
    .run();
  if (!res.meta.changes) {
    if (newImageKey) await deleteImage(env, newImageKey);
    if (newVideoKey) await deleteVideo(env, newVideoKey);
    throw new HttpError(404, "not_found", "投稿が見つかりません");
  }
  // 差し替え・取り外しで外れた旧メディアを掃除する（失敗しても編集自体は成功扱い）
  await deleteUnusedMedia(
    env,
    post.image_key && post.image_key !== imageKey ? post.image_key : null,
    post.video_key && post.video_key !== videoKey ? post.video_key : null
  ).catch(() => {});
  return id;
}

export async function setLike(env: Env, actor: Account, id: number, like: boolean): Promise<number> {
  if (!(await getPost(env, id))) throw new HttpError(404, "not_found", "投稿が見つかりません");
  if (like) {
    await env.DB.prepare("INSERT OR IGNORE INTO likes (post_id, account_id, created_at) VALUES (?, ?, ?)").bind(id, actor.id, Date.now()).run();
  } else {
    await env.DB.prepare("DELETE FROM likes WHERE post_id = ? AND account_id = ?").bind(id, actor.id).run();
  }
  // 表示と同じ条件（停止中のアカウントのいいねは数えない, R7）
  const row = await env.DB.prepare(`SELECT ${LIKE_COUNT_SQL} AS n FROM posts p WHERE p.id = ?`).bind(id).first<{ n: number }>();
  return row?.n ?? 0;
}

const RESERVED = new Set(["admin", "api", "mcp", "about", "img", "video", "feed", "static", "root", "system", "official", "homyutter"]);

export interface ProfileInput {
  display_name?: unknown;
  handle?: unknown;
  avatar?: unknown;
  avatar_image_base64?: unknown;
  avatar_image_url?: unknown;
  cover_image_base64?: unknown;
  cover_image_url?: unknown;
  color?: unknown;
  bio?: unknown;
}

type ProfileImageSource = { url: string } | { base64: string } | null;

/** update_profile の画像引数（<prefix>_base64 / <prefix>_url）を検証する。保存はまだしない */
function profileImageSource(b64In: unknown, urlIn: unknown, prefix: "avatar_image" | "cover_image"): ProfileImageSource {
  const url = optHttpsUrl(urlIn, `${prefix}_url`);
  const b64 = typeof b64In === "string" && b64In ? b64In : null;
  if (url && b64) throw new HttpError(400, "invalid_argument", `${prefix}_url と ${prefix}_base64 はどちらか一方だけにしてください`);
  assertNoEmailInUrl(url, `${prefix}_url`);
  if (url) return { url };
  if (b64) return { base64: b64 };
  return null;
}

async function storeProfileImage(env: Env, src: ProfileImageSource): Promise<string | null> {
  if (!src) return null;
  if ("url" in src) return storeImage(env, await downloadImage(src.url));
  return storeImage(env, decodeBase64Image(src.base64));
}

/** 差し替え前の画像を消す（投稿でも使われている画像は残す） */
async function deleteReplacedProfileImage(env: Env, oldKey: string | null, newKey: string | null): Promise<void> {
  if (!newKey || !oldKey || oldKey === newKey) return;
  const used = await env.DB.prepare("SELECT 1 AS ok FROM posts WHERE image_key = ? LIMIT 1").bind(oldKey).first();
  if (!used) await deleteImage(env, oldKey);
}

export async function updateProfile(env: Env, actor: Account, input: ProfileInput): Promise<Account> {
  const displayName = optDisplayName(input.display_name, "display_name", 30);
  const handle = optString(input.handle, "handle", 20);
  const avatar = optCleanString(input.avatar, "avatar", 8);
  const color = optString(input.color, "color", 7);
  const bio = typeof input.bio === "string" ? (optCleanString(input.bio, "bio", 200) ?? "") : null;
  if (handle !== null) {
    if (!/^[A-Za-z0-9_]{2,20}$/.test(handle)) throw new HttpError(400, "invalid_handle", "handle は英数字と _ の2〜20文字です");
    if (RESERVED.has(handle.toLowerCase())) throw new HttpError(400, "reserved_handle", "その handle は使えません");
    // 大文字小文字だけ違う handle（Homyu など）でのなりすましを防ぐため、比較は大文字小文字を区別しない
    const taken = await env.DB.prepare("SELECT id FROM accounts WHERE lower(handle) = lower(?) AND id != ?").bind(handle, actor.id).first();
    if (taken) throw new HttpError(409, "handle_taken", "その handle はすでに使われています");
  }
  await assertDisplayNameAllowed(env, actor.role, displayName);
  if (color !== null && !/^#[0-9a-fA-F]{6}$/.test(color)) throw new HttpError(400, "invalid_color", "color は #RRGGBB 形式です");
  if (avatar !== null && /[<>&"']/.test(avatar)) throw new HttpError(400, "invalid_avatar", "avatar は絵文字1〜2文字にしてください");
  // handle も公開される（例: 09012345678 のような電話番号を handle にできないように）
  assertNoPrivateInfo(env, { display_name: displayName, handle, bio });
  // 画像アイコン・カバー画像: 投稿画像と同じ処理（形式検証・メタデータ除去・5MB上限・SSRF対策）を通して KV に保存する。
  // 引数の検証を両方済ませてから保存する（片方の引数エラーで、もう片方の画像だけ KV に残らないように）
  const avatarSrc = profileImageSource(input.avatar_image_base64, input.avatar_image_url, "avatar_image");
  const coverSrc = profileImageSource(input.cover_image_base64, input.cover_image_url, "cover_image");
  const avatarImageKey = await storeProfileImage(env, avatarSrc);
  let coverImageKey: string | null = null;
  try {
    coverImageKey = await storeProfileImage(env, coverSrc);
    await env.DB.prepare(
      `UPDATE accounts SET
         display_name = COALESCE(?, display_name),
         handle       = COALESCE(?, handle),
         avatar       = COALESCE(?, avatar),
         avatar_image_key = COALESCE(?, avatar_image_key),
         cover_image_key  = COALESCE(?, cover_image_key),
         color        = COALESCE(?, color),
         bio          = COALESCE(?, bio)
       WHERE id = ?`
    )
      .bind(displayName, handle, avatar, avatarImageKey, coverImageKey, color, bio, actor.id)
      .run();
  } catch (e) {
    if (avatarImageKey) await deleteImage(env, avatarImageKey);
    if (coverImageKey) await deleteImage(env, coverImageKey);
    throw e;
  }
  await deleteReplacedProfileImage(env, actor.avatar_image_key, avatarImageKey);
  await deleteReplacedProfileImage(env, actor.cover_image_key, coverImageKey);
  return (await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(actor.id).first<Account>())!;
}

export function publicAccount(a: Account, origin = "") {
  return {
    handle: a.handle,
    display_name: a.display_name,
    avatar: a.avatar,
    avatar_image_url: a.avatar_image_key ? `${origin}/img/${a.avatar_image_key}` : null,
    cover_image_url: a.cover_image_key ? `${origin}/img/${a.cover_image_key}` : null,
    color: a.color,
    bio: a.bio,
    role: a.role
  };
}
