import type { Env } from "./types";
import { HttpError, randomId } from "./util";

// 動画1本の上限は 12MB（MCP リクエスト全体の上限 18MB とは別）。
// KV の値上限（25MiB）より十分小さく、base64 化してもリクエスト上限に収まる。
export const MAX_VIDEO_BYTES = 12 * 1024 * 1024;
const VIDEO_MIME = "video/mp4";

/** MP4 かどうか（ftyp ボックスのブランド確認）。WebM/MOV 等は受け付けない */
export function sniffMp4(raw: Uint8Array): boolean {
  if (raw.length < 16) return false;
  const boxSize = ((raw[0] << 24) | (raw[1] << 16) | (raw[2] << 8) | raw[3]) >>> 0;
  if (boxSize < 16 || boxSize > raw.length) return false;
  if (String.fromCharCode(raw[4], raw[5], raw[6], raw[7]) !== "ftyp") return false;
  const brands = new Set<string>();
  for (let i = 8; i + 4 <= boxSize; i += 4) {
    if (i === 12) continue; // minor_version
    brands.add(String.fromCharCode(raw[i], raw[i + 1], raw[i + 2], raw[i + 3]));
  }
  return ["isom", "iso2", "iso5", "iso6", "avc1", "mp41", "mp42", "M4V ", "dash", "MSNV"].some((b) => brands.has(b));
}

interface Box {
  start: number;
  size: number;
  type: string;
  header: number;
}
function readBox(raw: Uint8Array, start: number, end: number): Box | null {
  if (start + 8 > end) return null;
  let size = ((raw[start] << 24) | (raw[start + 1] << 16) | (raw[start + 2] << 8) | raw[start + 3]) >>> 0;
  const type = String.fromCharCode(raw[start + 4], raw[start + 5], raw[start + 6], raw[start + 7]);
  let header = 8;
  if (size === 1) {
    if (start + 16 > end) return null;
    const hi = ((raw[start + 8] << 24) | (raw[start + 9] << 16) | (raw[start + 10] << 8) | raw[start + 11]) >>> 0;
    const lo = ((raw[start + 12] << 24) | (raw[start + 13] << 16) | (raw[start + 14] << 8) | raw[start + 15]) >>> 0;
    if (hi !== 0) return null; // 4GB 超は上限超過なので壊れている扱い
    size = lo;
    header = 16;
  } else if (size === 0) {
    size = end - start; // ファイル末尾まで
  }
  if (size < header || start + size > end) return null;
  return { start, size, type, header };
}

// メタデータを持ちうるボックス（位置情報・撮影情報・カスタムデータ）。
// udta/meta は moov や trak の中にも入るので、コンテナは再帰して取り除く。
const DROP_BOXES = new Set(["udta", "meta", "uuid"]);
const CONTAINER_BOXES = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "mvex", "moof", "traf"]);

function stripBoxes(raw: Uint8Array, start: number, end: number, depth: number): Uint8Array {
  if (depth > 8) throw new Error("too deep");
  const parts: Uint8Array[] = [];
  let pos = start;
  while (pos < end) {
    const box = readBox(raw, pos, end);
    if (!box) throw new Error("broken box");
    if (DROP_BOXES.has(box.type)) {
      // 削除ではなく同サイズの free ボックスに置き換える。
      // moov 内の stco（チャンクの絶対オフセット）をずらさないため、全体のサイズを変えない。
      const free = new Uint8Array(box.size);
      free[0] = (box.size >>> 24) & 0xff;
      free[1] = (box.size >>> 16) & 0xff;
      free[2] = (box.size >>> 8) & 0xff;
      free[3] = box.size & 0xff;
      free.set([0x66, 0x72, 0x65, 0x65], 4); // "free"
      parts.push(free);
    } else {
      if (CONTAINER_BOXES.has(box.type)) {
        const inner = stripBoxes(raw, box.start + box.header, box.start + box.size, depth + 1);
        const head = raw.slice(box.start, box.start + box.header);
        const newSize = box.header + inner.length;
        head[0] = (newSize >>> 24) & 0xff;
        head[1] = (newSize >>> 16) & 0xff;
        head[2] = (newSize >>> 8) & 0xff;
        head[3] = newSize & 0xff;
        if (box.header === 16) {
          head[8] = head[9] = head[10] = head[11] = 0;
          head[12] = (newSize >>> 24) & 0xff;
          head[13] = (newSize >>> 16) & 0xff;
          head[14] = (newSize >>> 8) & 0xff;
          head[15] = newSize & 0xff;
        }
        parts.push(head, inner);
      } else {
        parts.push(raw.subarray(box.start, box.start + box.size));
      }
    }
    pos += box.size;
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** udta/meta/uuid ボックスを取り除いてメタデータを消す。構造が読めなければ例外 */
export function stripMp4Metadata(raw: Uint8Array): Uint8Array {
  const out = stripBoxes(raw, 0, raw.length, 0);
  // moov と mdat が残っていること（再生できる最低条件）
  let pos = 0;
  let hasMoov = false;
  let hasMdat = false;
  while (pos < out.length) {
    const box = readBox(out, pos, out.length);
    if (!box) throw new Error("broken box");
    if (box.type === "moov") hasMoov = true;
    if (box.type === "mdat") hasMdat = true;
    pos += box.size;
  }
  if (!hasMoov || !hasMdat) throw new Error("missing moov/mdat");
  return out;
}

/** メタデータを除去して保存し、video_key（YYYY/MM/<random>.mp4）を返す */
export async function storeVideo(env: Env, raw: Uint8Array): Promise<string> {
  if (raw.length > MAX_VIDEO_BYTES) throw new HttpError(413, "video_too_large", "動画は12MBまでです。圧縮してから投稿してください");
  if (!sniffMp4(raw)) throw new HttpError(400, "unsupported_video", "動画は MP4（H.264 + AAC 推奨）にしてください");
  let cleaned: Uint8Array;
  try {
    cleaned = stripMp4Metadata(raw);
  } catch {
    throw new HttpError(400, "broken_video", "動画ファイルの構造を読み取れず、メタデータを安全に除去できませんでした。別のファイルにしてください");
  }
  const d = new Date();
  const key = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${randomId()}.mp4`;
  if (env.IMAGES) {
    await env.IMAGES.put(key, cleaned, { httpMetadata: { contentType: VIDEO_MIME } });
  } else if (env.IMAGES_KV) {
    await env.IMAGES_KV.put(key, cleaned, { metadata: { contentType: VIDEO_MIME, size: cleaned.length } });
  } else {
    throw new HttpError(503, "no_video_storage", "動画の保存先が設定されていません（R2 か KV を設定してください）");
  }
  return key;
}

export function decodeBase64Video(data: string): Uint8Array {
  const s = data.replace(/^data:[^;,]+;base64,/, "").replace(/\s+/g, "");
  if (s.length > Math.ceil((MAX_VIDEO_BYTES * 4) / 3) + 4)
    throw new HttpError(413, "video_too_large", "動画は12MBまでです。圧縮してから投稿してください");
  const normalized = s.replace(/-/g, "+").replace(/_/g, "/");
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (fromBase64) {
    try {
      return fromBase64(normalized);
    } catch {
      throw new HttpError(400, "invalid_base64", "video_base64 を読めませんでした");
    }
  }
  try {
    const bin = atob(normalized);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    throw new HttpError(400, "invalid_base64", "video_base64 を読めませんでした");
  }
}

/** 投稿が上限で保存されなかったときなどに、先に保存した動画を消す（失敗しても無視） */
export async function deleteVideo(env: Env, key: string): Promise<void> {
  try {
    if (env.IMAGES) await env.IMAGES.delete(key);
    else if (env.IMAGES_KV) await env.IMAGES_KV.delete(key);
  } catch {}
}

/**
 * 動画を公開してよいか: その動画を使っている投稿のうち、見えているもの
 * （論理削除されておらず、投稿者が停止されていない）が1件以上あること。
 * 画像（isImagePublic）と同じ考え方。
 */
async function isVideoPublic(env: Env, key: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM posts p JOIN accounts a ON a.id = p.account_id
      WHERE p.video_key = ? AND p.deleted_at IS NULL AND a.disabled = 0 LIMIT 1`
  )
    .bind(key)
    .first<{ ok: number }>();
  return !!row;
}
const videoNotFound = () => new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });

/** Range ヘッダーを解釈する。対応できない形式は null（全体を返す） */
function parseRange(header: string | null, size: number): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const m = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix <= 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || end < start) return "unsatisfiable";
  return { start, end };
}

/** GET / HEAD /video/<key>（Range 対応。ブラウザのシーク再生用） */
export async function serveVideo(env: Env, key: string, request: Request): Promise<Response> {
  if (!/^[0-9]{4}\/[0-9]{2}\/[A-Za-z0-9_-]+\.mp4$/.test(key)) return videoNotFound();
  if (!(await isVideoPublic(env, key))) return videoNotFound();
  let data: Uint8Array | null = null;
  if (env.IMAGES) {
    const obj = await env.IMAGES.get(key);
    if (!obj) return videoNotFound();
    data = new Uint8Array(await obj.arrayBuffer());
  } else if (env.IMAGES_KV) {
    const buf = await env.IMAGES_KV.get(key, "arrayBuffer");
    if (!buf) return videoNotFound();
    data = new Uint8Array(buf);
  }
  if (!data) return videoNotFound();
  const size = data.length;
  const headers = new Headers({
    "content-type": VIDEO_MIME,
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff",
    "accept-ranges": "bytes",
    "content-security-policy": "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; sandbox"
  });
  const range = parseRange(request.headers.get("range"), size);
  if (range === "unsatisfiable") {
    headers.set("content-range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  if (range) {
    const slice = data.subarray(range.start, range.end + 1);
    headers.set("content-range", `bytes ${range.start}-${range.end}/${size}`);
    headers.set("content-length", String(slice.length));
    return new Response(request.method === "HEAD" ? null : slice, { status: 206, headers });
  }
  headers.set("content-length", String(size));
  return new Response(request.method === "HEAD" ? null : data, { status: 200, headers });
}
