-- プロフィールカバー画像（2026-12-18）本番 D1 マイグレーション。デプロイ前に1回だけ流す（列の追加のみで既存データは変えない）。
-- 戻すとき: ALTER TABLE accounts DROP COLUMN cover_image_key;
ALTER TABLE accounts ADD COLUMN cover_image_key TEXT;
