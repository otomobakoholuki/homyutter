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

export async function downloadImage(url: string): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { accept: "image/*", "user-agent": "homyutter-image-fetcher/1.0" },
      redirect: "follow",
      signal: AbortSignal.timeout(15_000)
    });
  } catch {
    throw new HttpError(400, "image_fetch_failed", "画像URLにアクセスできませんでした");
  }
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

/** GET /img/<key> */
export async function serveImage(env: Env, key: string): Promise<Response> {
  if (!/^[0-9]{4}\/[0-9]{2}\/[A-Za-z0-9_-]+\.(jpg|png|webp|gif)$/.test(key)) return new Response("Not found", { status: 404 });
  const headers = new Headers({
    "cache-control": "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff"
  });
  if (env.IMAGES) {
    const obj = await env.IMAGES.get(key);
    if (!obj) return new Response("Not found", { status: 404 });
    headers.set("content-type", obj.httpMetadata?.contentType ?? "application/octet-stream");
    return new Response(obj.body, { headers });
  }
  if (env.IMAGES_KV) {
    const { value, metadata } = await env.IMAGES_KV.getWithMetadata<{ contentType?: string }>(key, "stream");
    if (!value) return new Response("Not found", { status: 404 });
    headers.set("content-type", metadata?.contentType ?? "application/octet-stream");
    return new Response(value, { headers });
  }
  return new Response("Not found", { status: 404 });
}
