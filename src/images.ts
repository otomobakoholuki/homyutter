import type { Env } from "./types";
import { MIME, sniffImage, stripMetadata, type ImageType } from "./privacy";
import { HttpError, randomId } from "./util";

// 注意: 画像1枚の上限は 5MB（MCP リクエスト全体の上限 8MB とは別）
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const EXT: Record<ImageType, string> = { jpeg: "jpg", png: "png", webp: "webp", gif: "gif" };

/** メタデータを除去して保存し、image_key（YYYY/MM/<random>.<ext>）を返す */
export async function storeImage(env: Env, raw: Uint8Array): Promise<string> {
  if (raw.length > MAX_IMAGE_BYTES) throw new HttpError(413, "image_too_large", "画像は5MBまでです");
  const type = sniffImage(raw);
  if (!type) throw new HttpError(400, "unsupported_image", "画像は JPEG / PNG / WebP / GIF にしてください");
  let cleaned: Uint8Array;
  try {
    cleaned = stripMetadata(raw, type);
  } catch {
    if (type === "gif")
      throw new HttpError(400, "broken_image", "GIF の構造を読み取れず、メタデータを安全に除去できませんでした。別の画像にしてください");
    throw new HttpError(400, "broken_image", "画像ファイルが壊れているようです");
  }
  const d = new Date();
  const key = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${randomId()}.${EXT[type]}`;
  // 本番は R2 未使用（IMAGES 未バインド）なので KV に保存される
  if (env.IMAGES) {
    await env.IMAGES.put(key, cleaned, { httpMetadata: { contentType: MIME[type] } });
  } else if (env.IMAGES_KV) {
    await env.IMAGES_KV.put(key, cleaned, { metadata: { contentType: MIME[type] } });
  } else {
    throw new HttpError(503, "no_image_storage", "画像の保存先が設定されていません（R2 か KV を設定してください）");
  }
  return key;
}

export function decodeBase64Image(data: string): Uint8Array {
  const s = data.replace(/^data:[^;,]+;base64,/, "").replace(/\s+/g, "");
  if (s.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4) throw new HttpError(413, "image_too_large", "画像は5MBまでです");
  const normalized = s.replace(/-/g, "+").replace(/_/g, "/");
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (fromBase64) {
    try {
      return fromBase64(normalized);
    } catch {
      throw new HttpError(400, "invalid_base64", "image_base64 を読めませんでした");
    }
  }
  try {
    const bin = atob(normalized);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    throw new HttpError(400, "invalid_base64", "image_base64 を読めませんでした");
  }
}

/** 投稿が上限で保存されなかったときなどに、先に保存した画像を消す（失敗しても無視） */
export async function deleteImage(env: Env, key: string): Promise<void> {
  try {
    if (env.IMAGES) await env.IMAGES.delete(key);
    else if (env.IMAGES_KV) await env.IMAGES_KV.delete(key);
  } catch {}
}

const MAX_REDIRECTS = 3;

/**
 * 画像URLとして取りにいってよい宛先か。https のみ、認証情報つきURL不可、
 * localhost・内部向けホスト名・プライベート/ループバック/リンクローカル等の IP リテラルは不可。
 * （Workers の fetch はもともと内部ネットワークに届かないが、多層防御として弾く）
 */
export function isAllowedImageUrl(u: URL): boolean {
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (host.startsWith("[")) return false; // IPv6 リテラルは使わせない
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a === 169 && b === 254) return false; // リンクローカル（メタデータ）
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
  } else if (/^[\d.]+$/.test(host) || /^0x/i.test(host)) {
    return false; // 10進・16進などの変則 IP 表記
  }
  return true;
}

export async function downloadImage(url: string): Promise<Uint8Array> {
  let res: Response | null = null;
  let current = new URL(url);
  // リダイレクトは自前で追い、毎回宛先を検査する（https → http への格下げや内部宛てを防ぐ）
  for (let hop = 0; ; hop++) {
    if (!isAllowedImageUrl(current)) throw new HttpError(400, "image_url_not_allowed", "その画像URLには取りにいけません（https の公開URLにしてください）");
    try {
      res = await fetch(current.toString(), {
        headers: { accept: "image/*", "user-agent": "homyutter-image-fetcher/1.0" },
        redirect: "manual",
        signal: AbortSignal.timeout(15_000)
      });
    } catch {
      throw new HttpError(400, "image_fetch_failed", "画像URLにアクセスできませんでした");
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel();
      if (hop >= MAX_REDIRECTS) throw new HttpError(400, "image_fetch_failed", "画像URLのリダイレクトが多すぎます");
      try {
        current = new URL(res.headers.get("location")!, current);
      } catch {
        throw new HttpError(400, "image_fetch_failed", "画像URLのリダイレクト先を読めませんでした");
      }
      continue;
    }
    break;
  }
  if (!res) throw new HttpError(400, "image_fetch_failed", "画像URLにアクセスできませんでした");
  if (!res.ok || !res.body) throw new HttpError(400, "image_fetch_failed", `画像URLが ${res.status} を返しました`);
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_IMAGE_BYTES) throw new HttpError(413, "image_too_large", "画像は5MBまでです");
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_IMAGE_BYTES) {
      await reader.cancel();
      throw new HttpError(413, "image_too_large", "画像は5MBまでです");
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * 画像を公開してよいか: その画像を使っている投稿のうち、見えているもの（論理削除されておらず、
 * 投稿者が停止されていない）が1件以上あるか、停止されていないアカウントの画像アイコン・カバー画像であること。
 * 削除した投稿の画像・停止中アカウントのアイコンやカバー画像は URL を知っていても見られない。
 * KV の画像そのものは消さないので、投稿を復元（deleted_at を NULL に戻す・アカウントを再開）すれば再び見られる。
 */
async function isImagePublic(env: Env, key: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM posts p JOIN accounts a ON a.id = p.account_id
      WHERE p.image_key = ? AND p.deleted_at IS NULL AND a.disabled = 0
     UNION ALL
     SELECT 1 AS ok FROM accounts WHERE (avatar_image_key = ? OR cover_image_key = ?) AND disabled = 0 LIMIT 1`
  )
    .bind(key, key, key)
    .first<{ ok: number }>();
  return !!row;
}
/** 削除済み・存在しない画像の 404。復元したらすぐ見られるようにキャッシュさせない */
const imageNotFound = () => new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });

/** GET /img/<key> */
export async function serveImage(env: Env, key: string): Promise<Response> {
  if (!/^[0-9]{4}\/[0-9]{2}\/[A-Za-z0-9_-]+\.(jpg|png|webp|gif)$/.test(key)) return imageNotFound();
  if (!(await isImagePublic(env, key))) return imageNotFound();
  const headers = new Headers({
    // 削除が反映されるよう、以前の immutable・1年から短くした（ブラウザ・中間キャッシュとも5分）
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff",
    // 画像を直接開いたときにスクリプト等が動かないように（多層防御。中身は保存時に形式を確認済み）
    "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox"
  });
  if (env.IMAGES) {
    const obj = await env.IMAGES.get(key);
    if (!obj) return imageNotFound();
    headers.set("content-type", obj.httpMetadata?.contentType ?? "application/octet-stream");
    return new Response(obj.body, { headers });
  }
  if (env.IMAGES_KV) {
    const { value, metadata } = await env.IMAGES_KV.getWithMetadata<{ contentType?: string }>(key, "stream");
    if (!value) return imageNotFound();
    headers.set("content-type", metadata?.contentType ?? "application/octet-stream");
    return new Response(value, { headers });
  }
  return imageNotFound();
}
