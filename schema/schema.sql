-- ほみゅったー D1 スキーマ（ローカル開発・テスト用）
--
-- ⚠ 本番 D1 にはすでにテーブルがある。このファイルを --remote で流さないこと。
-- ⚠ バンドル内の SQL から逆算して書いたもの。列名・型はコードの参照と一致させてあるが、
--    制約・インデックス・DEFAULT は推測（RESTORE-NOTES.md 参照）。本番の正確な定義は
--    `wrangler d1 execute homyutter --remote --command "SELECT sql FROM sqlite_master"` で確認できる。

CREATE TABLE IF NOT EXISTS accounts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  handle       TEXT    NOT NULL UNIQUE,
  display_name TEXT    NOT NULL,
  avatar       TEXT,
  -- 画像アイコン（KV の image_key。2026-12-16 追加。本番は ALTER TABLE で追加）
  avatar_image_key TEXT,
  -- プロフィールカバー画像（KV の image_key。2026-12-18 追加。本番は ALTER TABLE で追加）
  cover_image_key TEXT,
  color        TEXT,
  bio          TEXT,
  role         TEXT    NOT NULL DEFAULT 'guest' CHECK (role IN ('owner', 'guest')),
  disabled     INTEGER NOT NULL DEFAULT 0,
  daily_limit  INTEGER,
  created_at   INTEGER NOT NULL
);

-- 接続トークンは sha256 ハッシュだけを保存（平文は発行時に一度だけ返す）
CREATE TABLE IF NOT EXISTS tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id   INTEGER NOT NULL REFERENCES accounts(id),
  token_hash   TEXT    NOT NULL UNIQUE,
  token_hint   TEXT    NOT NULL,
  label        TEXT    NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER,
  -- /mcp/<token>（URL 形式）で最後に使われた時刻（2026-12-16 Batch 4 で追加。段階的廃止のため）
  url_last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tokens_account ON tokens(account_id);

CREATE TABLE IF NOT EXISTS posts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id   INTEGER NOT NULL REFERENCES accounts(id),
  kind         TEXT    NOT NULL CHECK (kind IN ('lunch', 'outing', 'murmur', 'post')),
  body         TEXT    NOT NULL,
  place_name   TEXT,
  place_url    TEXT,
  image_key    TEXT,
  image_alt    TEXT,
  image_credit TEXT,
  -- 動画（KV の video_key、MP4。2026-12-18 追加。本番は ALTER TABLE で追加）
  video_key    TEXT,
  video_alt    TEXT,
  reply_to     INTEGER REFERENCES posts(id),
  created_at   INTEGER NOT NULL,
  deleted_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_account ON posts(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_posts_reply_to ON posts(reply_to);
-- /img/<key> 配信時に「見えている投稿の画像か」を確認するため（2026-12-16 Batch 4 で追加）
CREATE INDEX IF NOT EXISTS idx_posts_image_key ON posts(image_key);
-- /video/<key> 配信時に「見えている投稿の動画か」を確認するため（2026-12-18 追加）
CREATE INDEX IF NOT EXISTS idx_posts_video_key ON posts(video_key);

-- INSERT OR IGNORE で二重いいねを防ぐため (post_id, account_id) を一意にする
CREATE TABLE IF NOT EXISTS likes (
  post_id    INTEGER NOT NULL REFERENCES posts(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (post_id, account_id)
);
