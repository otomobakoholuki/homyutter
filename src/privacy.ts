import type { Env } from "./types";
import { HttpError } from "./util";

// ---- 個人情報の検出（メール・電話・郵便番号・番地つき住所・カード番号・NGワード） ----
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
// 「name (at) example.com」「name [at] example.com」のような言い換え
const EMAIL_OBFUSCATED = /[A-Za-z0-9._%+-]+\s*[([]\s*at\s*[)\]]\s*[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i;
const PHONE_CANDIDATE = /(?<!\d)(?:\+81|0)[\d\-\s().]{8,16}\d(?!\d)/g;
const POSTAL = /〒\s*\d{3}-?\d{4}|郵便番号\s*:?\s*\d{3}-?\d{4}(?!\d)|(?<![\d-])\d{3}-\d{4}(?![\d-])/;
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
  return (env.BLOCKED_TERMS ?? "").split(/[,\n、]/).map((t) => normalizeForCheck(t).trim().toLowerCase()).filter((t) => t.length >= 2);
}
/**
 * 判定用の正規化。NFKC（全角→半角など）に加えて、見えない文字（ゼロ幅スペース・ソフトハイフン・
 * 方向制御などの書式文字 Cf）と結合記号（Mn/Me、異体字セレクタ含む）を取り除く。
 * 「090​1234​5678」「a​@example.com」のような、見た目は同じで検査だけすり抜ける書き方を防ぐ。
 * ※ 保存する本文は変えない（判定にだけ使う）
 */
function normalizeForCheck(s: string): string {
  return s.normalize("NFKC").replace(/[\p{Cf}\p{Mn}\p{Me}]/gu, "");
}
export function findPrivacyProblem(text: string, env: Env): string | null {
  const t = normalizeForCheck(text).replace(/[‐‑‒–—―−ー](?=\d)/g, "-");
  // 「name @ example.com」のように @ の前後に空白を入れたものも拾う
  if (EMAIL.test(t) || EMAIL.test(t.replace(/\s*@\s*/g, "@")) || EMAIL_OBFUSCATED.test(t)) return "メールアドレスのようなものが含まれています";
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
    case "gif":
      return stripGif(b);
    default:
      throw new Error("unsupported image");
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
const ICC_ID = [73, 67, 67, 95, 80, 82, 79, 70, 73, 76, 69, 0]; // "ICC_PROFILE\0"
function isIccApp2(b: Uint8Array, payloadStart: number, end: number): boolean {
  if (payloadStart + ICC_ID.length > end) return false;
  return ICC_ID.every((c, k) => b[payloadStart + k] === c);
}
// JPEG: マーカー単位で読み直す。
//   残す: APP0(JFIF) / APP2 のうち ICC_PROFILE だけ / APP14(Adobe) / 画像の復号に必要なセグメントと圧縮データ
//   消す: APP1(EXIF/XMP) / APP2 の MPF・FlashPix など / APP3〜13・15 / COM（スキャンの間にあるものも）、
//         EOI(FFD9) より後ろのデータ（MPF の副画像＝それぞれ EXIF/GPS を持ちうる、追記されたファイルなど）
//   向き（Orientation）だけは最小の EXIF で残す
function stripJpeg(b: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [b.subarray(0, 2)];
  let orientation: number | null = null;
  let sawEoi = false;
  let i = 2;
  while (i + 2 <= b.length) {
    if (b[i] !== 255) throw new Error("broken jpeg");
    const marker = b[i + 1];
    if (marker === 255) {
      i++;
      continue;
    }
    if (marker === 217) {
      out.push(b.subarray(i, i + 2));
      sawEoi = true;
      break; // EOI 以降は捨てる
    }
    if (marker === 1 || marker >= 208 && marker <= 215) {
      out.push(b.subarray(i, i + 2));
      i += 2;
      continue;
    }
    if (i + 4 > b.length) throw new Error("broken jpeg");
    const len = b[i + 2] << 8 | b[i + 3];
    const end = i + 2 + len;
    if (len < 2 || end > b.length) throw new Error("broken jpeg");
    if (marker === 218) {
      // SOS: ヘッダの後ろは圧縮データ。FF00（スタッフィング）と RST 以外の FFxx が来たら次のマーカー
      let j = end;
      while (j < b.length) {
        if (b[j] === 255 && j + 1 < b.length) {
          const n = b[j + 1];
          if (n === 0 || (n >= 208 && n <= 215)) {
            j += 2;
            continue;
          }
          if (n !== 255) break;
        }
        j++;
      }
      out.push(b.subarray(i, j));
      i = j;
      continue;
    }
    const seg = b.subarray(i, end);
    const isApp = marker >= 224 && marker <= 239;
    const isComment = marker === 254;
    if (marker === 225) {
      orientation ??= readExifOrientation(b.subarray(i + 4, end));
    }
    const keep = !isComment && (!isApp || marker === 224 || marker === 238 || (marker === 226 && isIccApp2(b, i + 4, end)));
    if (keep) out.push(seg);
    i = end;
  }
  if (!sawEoi) out.push(new Uint8Array([255, 217]));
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
// GIF: ブロック単位で読み直し、表示に必要なものだけ残す。
//   残す: ヘッダ・論理画面記述子・グローバルカラーテーブル、画像記述子＋ローカルカラーテーブル＋画像データ、
//         グラフィック制御拡張（ディレイ・透過・廃棄方法）、NETSCAPE2.0 / ANIMEXTS1.0（ループ回数）、ICCRGBG1（色）
//   消す: コメント拡張、プレーンテキスト拡張（と直前のグラフィック制御拡張）、その他のアプリ拡張（XMP など）、終端後のデータ
//   読めない構造は例外にする（呼び出し側で 400 broken_image。除去できないまま保存はしない）
const GIF_KEEP_APP = new Set<string>(["NETSCAPE2.0", "ANIMEXTS1.0", "ICCRGBG1012"]);
function stripGif(b: Uint8Array): Uint8Array {
  const sig = String.fromCharCode(...b.subarray(0, 6));
  if (sig !== "GIF87a" && sig !== "GIF89a") throw new Error("broken gif");
  if (b.length < 13) throw new Error("broken gif");
  const need = (end: number) => {
    if (end > b.length) throw new Error("broken gif");
  };
  /** サブブロック列（長さ+データ … 0x00）の終わり（終端 0 の次）を返す */
  const skipSubBlocks = (i: number): number => {
    for (;;) {
      need(i + 1);
      const len = b[i];
      i += 1 + len;
      if (len === 0) return i;
      need(i);
    }
  };
  const out: Uint8Array[] = [];
  let i = 13;
  if (b[10] & 0x80) i += 3 * (1 << ((b[10] & 7) + 1));
  need(i);
  out.push(b.subarray(0, i));
  let pendingGce: Uint8Array | null = null;
  let frames = 0;
  while (i < b.length) {
    const intro = b[i];
    if (intro === 0x3b) break;
    if (intro === 0x2c) {
      need(i + 10);
      let end = i + 10;
      if (b[i + 9] & 0x80) end += 3 * (1 << ((b[i + 9] & 7) + 1));
      need(end + 1); // LZW 最小コードサイズ
      end = skipSubBlocks(end + 1);
      if (pendingGce) out.push(pendingGce);
      pendingGce = null;
      out.push(b.subarray(i, end));
      frames++;
      i = end;
      continue;
    }
    if (intro === 0x21) {
      need(i + 2);
      const label = b[i + 1];
      const end = skipSubBlocks(i + 2);
      const block = b.subarray(i, end);
      if (label === 0xf9) {
        pendingGce = block;
      } else if (label === 0x01) {
        pendingGce = null; // プレーンテキスト拡張は文字を含みうるので消す（対応するGCEも捨てる）
      } else if (label === 0xff) {
        const id = b[i + 2] === 11 && i + 14 <= end ? String.fromCharCode(...b.subarray(i + 3, i + 14)) : "";
        if (GIF_KEEP_APP.has(id)) out.push(block);
      }
      // 0xfe（コメント）やその他の拡張は捨てる
      i = end;
      continue;
    }
    throw new Error("broken gif");
  }
  // 終端（0x3B）がない GIF もブラウザは表示するので、画像が1枚以上読めていれば終端を補う
  if (!frames) throw new Error("broken gif");
  out.push(new Uint8Array([0x3b]));
  return concat(out);
}

