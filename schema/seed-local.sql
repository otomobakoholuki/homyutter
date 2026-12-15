-- ローカル開発用の初期データ: オーナー（ほみゅ本人）アカウントだけを作る。
-- ⚠ 本番には流さないこと（本番にはすでに @homyu がいる）。
-- オーナーの接続トークンは管理API POST /admin/api/accounts/<id>/tokens で発行する。
INSERT OR IGNORE INTO accounts (handle, display_name, avatar, color, role, created_at)
VALUES ('homyu', 'ほみゅ', '🍙', '#26355f', 'owner', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
