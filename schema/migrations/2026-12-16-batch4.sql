-- Batch 4（2026-12-16）本番 D1 マイグレーション。デプロイ前に1回だけ流す（どちらも追加のみで既存データは変えない）。
--   1. R1: /mcp/<token>（URL 形式）の利用を記録する列
--   2. R3: /img/<key> 配信時の確認（posts.image_key で検索）用のインデックス
-- 戻すとき: ALTER TABLE tokens DROP COLUMN url_last_used_at; DROP INDEX idx_posts_image_key;
ALTER TABLE tokens ADD COLUMN url_last_used_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_posts_image_key ON posts(image_key);
