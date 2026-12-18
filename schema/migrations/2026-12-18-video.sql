-- 動画投稿（2026-12-18）
ALTER TABLE posts ADD COLUMN video_key TEXT;
ALTER TABLE posts ADD COLUMN video_alt TEXT;
CREATE INDEX IF NOT EXISTS idx_posts_video_key ON posts(video_key);
