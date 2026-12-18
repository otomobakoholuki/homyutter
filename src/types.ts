export const POST_KINDS = ["lunch", "outing", "murmur", "post"] as const;
export type PostKind = (typeof POST_KINDS)[number];
export type Role = "owner" | "guest";

export interface Env {
  DB: D1Database;
  /** 画像の保存先（KV）。本番はこちらを使用 */
  IMAGES_KV?: KVNamespace;
  /** 画像の保存先（R2）。本番では未設定。コード上は R2 があれば優先される */
  IMAGES?: R2Bucket;
  /**
   * 管理API（/admin/api/*）の総当たり対策（Workers Rate Limiting バインディング、SECURITY-REVIEW R2）。
   * 未設定なら制限なし（従来どおり）で動く
   */
  ADMIN_RATE_LIMITER?: RateLimit;

  // secrets（wrangler secret put で設定。値はリポジトリに書かない）
  ADMIN_TOKEN?: string;
  BLOCKED_TERMS?: string;

  // plain_text vars（wrangler.jsonc の vars）
  SITE_NAME: string;
  SITE_DESCRIPTION: string;
  ALLOW_INDEXING?: string;
  OWNER_DAILY_LIMIT?: string;
  GUEST_DAILY_LIMIT?: string;
}

export interface Account {
  id: number;
  handle: string;
  display_name: string;
  avatar: string | null;
  avatar_image_key: string | null;
  cover_image_key: string | null;
  color: string | null;
  bio: string | null;
  role: Role;
  disabled: number;
  daily_limit: number | null;
  created_at: number;
}

export interface PostRow {
  id: number;
  account_id: number;
  kind: PostKind;
  body: string;
  place_name: string | null;
  place_url: string | null;
  image_key: string | null;
  image_alt: string | null;
  image_credit: string | null;
  video_key: string | null;
  video_alt: string | null;
  reply_to: number | null;
  created_at: number;
  deleted_at: number | null;
  // joined columns (POST_SELECT)
  handle: string;
  display_name: string;
  avatar: string | null;
  avatar_image_key: string | null;
  color: string | null;
  role: Role;
  like_count: number;
  reply_count: number;
  reply_to_handle: string | null;
}
