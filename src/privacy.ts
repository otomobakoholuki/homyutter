import type { Env } from "./types";
import { HttpError } from "./util";

// ---- 個人情報の検出（メール・電話・郵便番号・番地つき住所・カード番号・NGワード） ----
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_CANDIDATE = /(?<!\d)(?:\+81|0)[\d\-\s()]{8,16}\d(?!\d)/g;
const POSTAL = /〒\s*\d{3}-?\d{4}|(?<![\d-])\d{3}-\d{4}(?![\d-])/;
const CHOME_ADDRESS = /\d{1,4}\s*丁目\s*\d{1,4}\s*(?:番地?|-)\s*\d{1,4}|\d{1,4}\s*番地?\s*\d{1,4}\s*号/;
const CARD_CANDIDATE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;
function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}
/** BLOCKED_TERMS シークレット（, 、 改行区切り）。一致した語はエラーに含めない */
function blockedTerms(env: Env): string[] {
  return (env.BLOCKED_TERMS ?? "").split(/[,\n、]/).map((t) => t.normalize("NFKC").trim().toLowerCase()).filter((t) => t.length >= 2);
}
export function findPrivacyProblem(text: string, env: Env): string | null {
  const t = text.normalize("NFKC").replace(/[‐‑‒–—―−ー](?=\d)/g, "-");
  if (EMAIL.test(t)) return "メールアドレスのようなものが含まれています";
  for (const m of t.matchAll(PHONE_CANDIDATE)) {
    const digits = m[0].replace(/^\+81/, "0").replace(/\D/g, "");
    if (digits.length >= 10 && digits.length <= 11) return "電話番号のようなものが含まれています";
  }
  if (POSTAL.test(t)) return "郵便番号のようなものが含まれています";
  if (CHOME_ADDRESS.test(t)) return "番地まで含む住所のようなものが含まれています";
  for (const m of t.matchAll(CARD_CANDIDATE)) {
    const digits = m[0].replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return "カード番号のようなものが含まれています";
  }
  const lower = t.toLowerCase();
  if (blockedTerms(env).some((term) => lower.includes(term))) return "公開できない語句が含まれています";
  return null;
}
export function assertNoPrivateInfo(env: Env, fields: Record<string, string | null>): void {
  for (const [name, value] of Object.entries(fields)) {
    if (!value) continue;
    const problem = findPrivacyProblem(value, env);
    if (problem) {
      throw new HttpError(
        422,
        "privacy_blocked",
        `${name}: ${problem}。個人情報を含む投稿はできません。該当部分を消してからもう一度投稿してください。`
      );
    }
  }
}
// ---- 画像の判別とメタデータ除去（GPS・機種・コメント等） ----
export type ImageType = "jpeg" | "png" | "webp" | "gif";

export const MIME: Record<ImageType, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif"
};
export function sniffImage(b: Uint8Array): ImageType | null {
  if (b.length < 12) return null;
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return "jpeg";
  if (b[0] === 137 && b[1] === 80 && b[2] === 78 && b[3] === 71) return "png";
  if (b[0] === 82 && b[1] === 73 && b[2] === 70 && b[3] === 70 && b[8] === 87 && b[9] === 69 && b[10] === 66 && b[11] === 80)
    return "webp";
  if (b[0] === 71 && b[1] === 73 && b[2] === 70) return "gif";
  return null;
}
export function stripMetadata(b: Uint8Array, type: ImageType): Uint8Array {
  switch (type) {
    case "jpeg":
      return stripJpeg(b);
    case "png":
      return stripPng(b);
    case "webp":
      return stripWebp(b);
    default:
      return b;
  }
}
function readExifOrientation(seg: Uint8Array): number | null {
  if (seg.length < 14 || seg[0] !== 69 || seg[1] !== 120 || seg[2] !== 105 || seg[3] !== 102) return null;
  const tiff = seg.subarray(6);
  const le = tiff[0] === 73 && tiff[1] === 73;
  const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  try {
    const ifd = dv.getUint32(4, le);
    const count = dv.getUint16(ifd, le);
    for (let i = 0; i < count; i++) {
      const p = ifd + 2 + i * 12;
      if (dv.getUint16(p, le) === 274) {
        const v = dv.getUint16(p + 8, le);
        return v >= 1 && v <= 8 ? v : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}
function minimalExif(orientation: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xe1, 0x00, 0x22, // APP1, length 34
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // big-endian TIFF, IFD0 @ 8
    0x00, 0x01, // 1 entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // Orientation SHORT
    0x00, 0x00, 0x00, 0x00 // next IFD = none
  ]);
}
function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
function stripJpeg(b: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [b.subarray(0, 2)];
  let orientation: number | null = null;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 255) throw new Error("broken jpeg");
    const marker = b[i + 1];
    if (marker === 255) {
      i++;
      continue;
    }
    if (marker === 218) {
      out.push(b.subarray(i));
      break;
    }
    if (marker === 1 || marker >= 208 && marker <= 215) {
      out.push(b.subarray(i, i + 2));
      i += 2;
      continue;
    }
    const len = b[i + 2] << 8 | b[i + 3];
    const end = i + 2 + len;
    if (end > b.length) throw new Error("broken jpeg");
    const seg = b.subarray(i, end);
    const isApp = marker >= 224 && marker <= 239;
    const isComment = marker === 254;
    if (marker === 225) {
      orientation ??= readExifOrientation(b.subarray(i + 4, end));
    }
    const keep = !isComment && (!isApp || marker === 224 || marker === 226 || marker === 238);
    if (keep) out.push(seg);
    i = end;
  }
  if (orientation && orientation !== 1) out.splice(1, 0, minimalExif(orientation));
  return concat(out);
}
const PNG_DROP = new Set<string>(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);
function stripPng(b: Uint8Array): Uint8Array {
  const out = [b.subarray(0, 8)];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let i = 8;
  while (i + 12 <= b.length) {
    const len = dv.getUint32(i);
    const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
    const end = i + 12 + len;
    if (end > b.length) throw new Error("broken png");
    if (!PNG_DROP.has(type)) out.push(b.subarray(i, end));
    i = end;
    if (type === "IEND") break;
  }
  return concat(out);
}
function stripWebp(b: Uint8Array): Uint8Array {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const chunks: Uint8Array[] = [];
  let i = 12;
  while (i + 8 <= b.length) {
    const type = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    const len = dv.getUint32(i + 4, true);
    const end = i + 8 + len + (len & 1);
    if (end > b.length + 1) throw new Error("broken webp");
    if (type !== "EXIF" && type !== "XMP ") {
      const chunk = b.slice(i, Math.min(end, b.length));
      if (type === "VP8X") chunk[8] &= ~(8 | 4);
      chunks.push(chunk);
    }
    i = end;
  }
  const body = concat(chunks);
  const header = new Uint8Array(12);
  header.set(b.subarray(0, 4));
  new DataView(header.buffer).setUint32(4, body.length + 4, true);
  header.set(b.subarray(8, 12), 8);
  return concat([header, body]);
}

