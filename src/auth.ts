import type { Account, Env } from "./types";
import { safeEqual, sha256Hex } from "./util";

export function bearerToken(request: Request): string | null {
  const h = request.headers.get("authorization");
  const m = h?.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/** MCP / 投稿API 用の接続トークン（hmy_...）からアカウントを引く。トークンはハッシュで照合 */
export async function accountForToken(env: Env, ctx: ExecutionContext, token: string | null, viaUrl = false): Promise<Account | null> {
  if (!token || !token.startsWith("hmy_") || token.length > 200) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT a.*, t.id AS token_id, t.last_used_at AS token_last_used
       FROM tokens t JOIN accounts a ON a.id = t.account_id
      WHERE t.token_hash = ? AND t.revoked_at IS NULL AND a.disabled = 0`
  )
    .bind(hash)
    .first<Account & { token_id: number; token_last_used: number | null }>();
  if (!row) return null;
  const now = Date.now();
  if (!row.token_last_used || now - row.token_last_used > 10 * 60_000) {
    ctx.waitUntil(env.DB.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").bind(now, row.token_id).run());
  }
  if (viaUrl) {
    // /mcp/<token>（URL 形式）で使われたことを記録する（段階的廃止に向けて利用者を把握するため。SECURITY-REVIEW R1）。
    // 10分に1回まで。記録に失敗しても接続は通す
    ctx.waitUntil(
      env.DB.prepare("UPDATE tokens SET url_last_used_at = ? WHERE id = ? AND (url_last_used_at IS NULL OR url_last_used_at < ?)")
        .bind(now, row.token_id, now - 10 * 60_000)
        .run()
        .catch(() => {})
    );
  }
  const { token_id: _t, token_last_used: _l, ...account } = row;
  return account;
}

/** 管理者判定。ADMIN_TOKEN シークレット（16文字以上）と Bearer を定数時間比較 */
export async function isAdmin(env: Env, request: Request): Promise<boolean> {
  const expected = env.ADMIN_TOKEN;
  const given = bearerToken(request);
  if (!expected || expected.length < 16 || !given) return false;
  return safeEqual(given, expected);
}
