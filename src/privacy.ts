import type { Env } from "./types";
import { HttpError } from "./util";

// ---- 個人情報の検出（メール・電話・郵便番号・番地つき住所・カード番号・NGワード） ----
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
// 「name (at) example.com」「name [at] example.com」のような言い換え
const EMAIL_OBFUSCATED = /[A-Za-z0-9._%+-]+\s*[([]\s*at\s*[)\]]\s*[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i;
const PHONE_CANDIDATE = /(?<!\d)(?:\+81|0)[\d\-\s().]{8,16}\d(?!\d)/g;
const POSTAL = /〒\s*\d{3}-?\d{4}|郵便番号\s*:?\s*\d{3}-?\d{4}(?!\d)|(?<![\d-])\d{3}-\d{4}(?![\d-])/;
const CHOME_ADDRESS = /\d{1,4}\s*丁目\s*\d{1,4}\s*(?:番地?|-)\s*\d{1,4}|\d{1,4}\s*番地?\s*\d{1,4}\s*号/;
// 漢数字の住所（一丁目二番三号、二十一番五号、神南一丁目2-3 など）。
// 「一丁目一番地」（慣用句）のように番地の後ろに数字が続かないものは対象外
const KANJI_ADDRESS = /[0-9〇零一二三四五六七八九十百]{1,5}\s*丁目\s*[0-9〇零一二三四五六七八九十百]{1,5}\s*(?:番地?|-)\s*[0-9〇零一二三四五六七八九十百]{1,5}|[〇零一二三四五六七八九十百]{1,5}\s*番地?\s*[0-9〇零一二三四五六七八九十百]{1,5}\s*号/;
// 区市町村名＋数字-数字(-数字)（渋谷区神南1-2-3、那覇市久茂地1-1 など）。
//   区市町村名の直後〜数字までは町名（漢字・カタカナ・ヶ・ノ・の、12文字まで）だけを許す。
//   「那覇市で2-3軒」「市場で10-15時」のように、ひらがな（の 以外）や記号が挟まるものは対象外。
//   2つ組（1-1）は町名に直接続くものだけ。3つ組は空白を挟んでもよいが、先頭は3桁まで（2026-12-16 のような日付を除く）。
//   後ろに時・分・円・人・軒・位など（時刻・金額・人数・順位）が続くものは対象外。
const TOWN = String.raw`[\p{sc=Han}\p{sc=Katakana}々ヶケノ]{1,8}[区市町村][\p{sc=Han}\p{sc=Katakana}々ヶケノの]{0,12}?`;
const NOT_COUNTER = String.raw`(?![\d時分秒日月年円%℃度人名個回件軒杯枚歳点位線泊本:.])`;
const CITY_BLOCK_ADDRESS = new RegExp(
  `${TOWN}(?:\\s*\\d{1,3}\\s*-\\s*\\d{1,4}\\s*-\\s*\\d{1,4}|\\d{1,4}-\\d{1,4})${NOT_COUNTER}`,
  "u"
);
const KANJI_DIGIT: Record<string, string> = { 〇: "0", 零: "0", 一: "1", 二: "2", 三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9" };
/** 漢数字が3つ以上並んだ部分（〇九〇ー一二三四ー五六七八 など）を算用数字にする。電話・郵便番号の判定用 */
function kanjiDigitRuns(s: string): string {
  return s.replace(/[〇零一二三四五六七八九](?:[\s‐‑‒–—―−ー－-]*[〇零一二三四五六七八九]){2,}/g, (m) => m.replace(/[〇零一二三四五六七八九]/g, (c) => KANJI_DIGIT[c]));
}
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
  const t = kanjiDigitRuns(normalizeForCheck(text)).replace(/[‐‑‒–—―−ー](?=\d)/g, "-");
  // 「name @ example.com」のように @ の前後に空白を入れたものも拾う
  if (EMAIL.test(t) || EMAIL.test(t.replace(/\s*@\s*/g, "@")) || EMAIL_OBFUSCATED.test(t)) return "メールアドレスのようなものが含まれています";
  for (const m of t.matchAll(PHONE_CANDIDATE)) {
    const digits = m[0].replace(/^\+81/, "0").replace(/\D/g, "");
    if (digits.length >= 10 && digits.length <= 11) return "電話番号のようなものが含まれています";
  }
  if (POSTAL.test(t)) return "郵便番号のようなものが含まれています";
  if (CHOME_ADDRESS.test(t) || KANJI_ADDRESS.test(t) || CITY_BLOCK_ADDRESS.test(t)) return "番地まで含む住所のようなものが含まれています";
  for (const m of t.matchAll(CARD_CANDIDATE)) {
    const digits = m[0].replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return "カード番号のようなものが含まれています";
  }
  const lower = t.toLowerCase();
  if (blockedTerms(env).some((term) => lower.includes(term))) return "公開できない語句が含まれています";
  return null;
}
// ---- 見た目の偽装対策（R5） ----
// 方向制御文字（RLO など。U+061C, U+200E/F, U+202A–202E, U+2066–2069）
const BIDI_CONTROLS = /[؜‎‏‪-‮⁦-⁩]/g;
/**
 * 保存前に本文などから方向制御文字を取り除く（「‮gpj.exe」のような表示の並べ替えによる偽装を防ぐ）。
 * ZWJ（U+200D）などそれ以外の書式文字は絵文字の組み立てに使われるので残す。
 */
export function stripBidiControls(s: string): string {
  return s.replace(BIDI_CONTROLS, "");
}
/**
 * 表示名用。方向制御に加え、見えない書式文字（ゼロ幅スペース・ソフトハイフン・BOM など Cf）も取り除く。
 * 絵文字に必要な ZWJ（U+200D）とタグ文字（U+E0020–E007F, 旗の絵文字）は残す。
 */
export function stripInvisibleForName(s: string): string {
  return s.replace(/[\p{Cf}]/gu, (c) => (c === "‍" || (c.codePointAt(0)! >= 0xe0020 && c.codePointAt(0)! <= 0xe007f) ? c : ""));
}
/** 表示名の比較用キー。NFKC・書式文字/結合記号/空白/記号の除去・カタカナ→ひらがな・小文字化 */
export function displayNameKey(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Mn}\p{Me}\p{Z}\p{P}\p{S}\s]/gu, "")
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .toLowerCase();
}
/** オーナー（ほみゅ）の表示名として予約している名前。ゲストは名乗れない */
export const RESERVED_DISPLAY_NAMES = ["ほみゅ", "homyu"];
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
// PNG: ホワイトリスト方式（R6）。表示に必要なチャンクだけ残し、それ以外（tEXt/zTXt/iTXt/eXIf/tIME、
// C2PA の caBX、ソフト固有のチャンクなど未知のもの）はすべて捨てる。IEND より後ろのデータも捨てる。
//   残す: 必須（IHDR/PLTE/IDAT/IEND）、透過・色（tRNS/gAMA/cHRM/sRGB/iCCP/cICP/mDCV/cLLI/sBIT/bKGD）、
//         画素の縦横比（pHYs）、APNG（acTL/fcTL/fdAT）
const PNG_KEEP = new Set<string>([
  "IHDR", "PLTE", "IDAT", "IEND",
  "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "cICP", "mDCV", "cLLI", "sBIT", "bKGD",
  "pHYs",
  "acTL", "fcTL", "fdAT"
]);
const PNG_IEND = new Uint8Array([0, 0, 0, 0, 73, 69, 78, 68, 0xae, 0x42, 0x60, 0x82]);
function stripPng(b: Uint8Array): Uint8Array {
  if (b.length < 8 + 25 || b[1] !== 80 || b[2] !== 78 || b[3] !== 71 || b[4] !== 13 || b[5] !== 10 || b[6] !== 26 || b[7] !== 10)
    throw new Error("broken png");
  const out = [b.subarray(0, 8)];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let i = 8;
  let sawIend = false;
  let idat = 0;
  while (i + 12 <= b.length) {
    const len = dv.getUint32(i);
    const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
    const end = i + 12 + len;
    if (end > b.length) throw new Error("broken png");
    if (i === 8 && type !== "IHDR") throw new Error("broken png");
    if (PNG_KEEP.has(type)) out.push(b.subarray(i, end));
    if (type === "IDAT") idat++;
    i = end;
    if (type === "IEND") {
      sawIend = true;
      break;
    }
  }
  if (!idat) throw new Error("broken png");
  if (!sawIend) out.push(PNG_IEND); // 終端が欠けた PNG もブラウザは表示するので補う
  return concat(out);
}
// WebP: ホワイトリスト方式（R6）。RIFF の宣言サイズより後ろのデータは捨てる。
//   残す: VP8X（EXIF/XMP フラグは下ろす）/ VP8 / VP8L / ALPH / ANIM / ANMF / ICCP
//   ANMF（アニメのフレーム）の中も読み直し、ALPH / VP8 / VP8L だけ残す
//   消す: EXIF / XMP / それ以外の未知のチャンク
const WEBP_KEEP = new Set<string>(["VP8X", "VP8 ", "VP8L", "ALPH", "ANIM", "ANMF", "ICCP"]);
const WEBP_FRAME_KEEP = new Set<string>(["ALPH", "VP8 ", "VP8L"]);
/** RIFF チャンク列 b[start, stop) を読み、keep に入る種類のチャンクを（パディング込みで）返す */
function webpChunks(b: Uint8Array, start: number, stop: number, keep: Set<string>, onChunk?: (type: string, chunk: Uint8Array) => Uint8Array): Uint8Array[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const chunks: Uint8Array[] = [];
  let i = start;
  while (i + 8 <= stop) {
    const type = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    const len = dv.getUint32(i + 4, true);
    const dataEnd = i + 8 + len;
    if (dataEnd > stop) throw new Error("broken webp");
    if (keep.has(type)) {
      let chunk: Uint8Array = b.slice(i, dataEnd);
      if (onChunk) chunk = onChunk(type, chunk);
      chunks.push(chunk);
      if (chunk.length & 1) chunks.push(new Uint8Array(1)); // 奇数長はパディングを付ける（欠けていても補う）
    }
    i = dataEnd + (len & 1);
  }
  return chunks;
}
function stripWebp(b: Uint8Array): Uint8Array {
  const riffSize = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(4, true);
  const stop = Math.min(b.length, 8 + riffSize);
  let image = 0;
  const chunks = webpChunks(b, 12, stop, WEBP_KEEP, (type, chunk) => {
    if (type === "VP8X") {
      if (chunk.length < 9) throw new Error("broken webp");
      chunk[8] &= ~(8 | 4); // EXIF / XMP ありのフラグを下ろす
    }
    if (type === "VP8 " || type === "VP8L") image++;
    if (type === "ANMF") {
      // ANMF: 8(ヘッダ) + 16(フレーム情報) + フレームのチャンク列
      if (chunk.length < 24) throw new Error("broken webp");
      const inner = webpChunks(chunk, 24, chunk.length, WEBP_FRAME_KEEP, (t, c) => {
        if (t === "VP8 " || t === "VP8L") image++;
        return c;
      });
      const rebuilt = concat([chunk.subarray(0, 24), ...inner]);
      new DataView(rebuilt.buffer).setUint32(4, rebuilt.length - 8, true);
      return rebuilt;
    }
    return chunk;
  });
  if (!image) throw new Error("broken webp");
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

