import { escapeHtml } from "./util";

/**
 * ハッシュタグ（2026-12-16 追加）
 *
 * - タグは投稿本文から都度抽出する（DB に列やテーブルは足さない。本番 D1 のスキーマは変えない）
 * - タグに使える文字: ひらがな・カタカナ・漢字（々〆・長音ー を含む）・ASCII 英数字・_
 * - 半角 # のみ（全角＃は対象外）。直前が ASCII 英数字・_ の # はタグにしない（C# や abc#def、URL の #fragment 対策）
 * - 数字だけのタグ（#1 など）はタグにしない
 * - 英字の大文字小文字は区別しない（#Homyu と #homyu は同じタグ）
 */
const TAG_CHARS = "\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Han}ー々〆ｰA-Za-z0-9_";
export const TAG_MAX = 100;
const TAG_ONLY_RE = new RegExp(`^[${TAG_CHARS}]{1,${TAG_MAX}}$`, "u");
// 本文を「URL」「タグ」「その他」に分ける。URL を先に取るので URL 中の #fragment はタグにならない
const TOKEN_RE = new RegExp(`(https?:\\/\\/[^\\s<>"']+)|(?<![A-Za-z0-9_])#([${TAG_CHARS}]+)`, "gu");

/** 比較用のキー（英字だけ小文字化。かな・漢字はそのまま） */
export function tagKey(tag: string): string {
  return tag.replace(/[A-Z]+/g, (s) => s.toLowerCase());
}

/** # を除いたタグ文字列として有効か */
export function isValidTag(tag: string): boolean {
  return TAG_ONLY_RE.test(tag) && !/^[0-9]+$/.test(tag);
}

type Token = { type: "text" | "url"; value: string } | { type: "tag"; value: string; tag: string };

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    const idx = m.index ?? 0;
    let tok: Token;
    if (m[1]) tok = { type: "url", value: m[1] };
    else if (m[2] && isValidTag(m[2])) tok = { type: "tag", value: m[0], tag: m[2] };
    else continue; // 数字だけ・長すぎるタグは普通の文字として扱う
    if (idx > last) out.push({ type: "text", value: text.slice(last, idx) });
    out.push(tok);
    last = idx + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", value: text.slice(last) });
  return out;
}

/** 本文に含まれるタグ（# なし、重複なし、出現順） */
export function extractHashtags(text: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const t of tokenize(text)) {
    if (t.type !== "tag" || seen.has(tagKey(t.tag))) continue;
    seen.add(tagKey(t.tag));
    tags.push(t.tag);
  }
  return tags;
}

/** 本文が指定のタグを含むか（部分一致ではなくタグ単位。#タコス は #タコスパーティー に一致しない） */
export function hasHashtag(text: string, tag: string): boolean {
  const key = tagKey(tag);
  return extractHashtags(text).some((t) => tagKey(t) === key);
}

/** タグページのパス（URL エンコード済み）。origin を渡すと絶対 URL（Atom フィード用） */
export function tagPath(tag: string, origin = ""): string {
  return `${origin}/tag/${encodeURIComponent(tag)}`;
}

/**
 * 投稿本文・bio の HTML 化。URL とハッシュタグをリンクにし、それ以外は escapeHtml する。
 * どの断片も必ず escapeHtml を通す（href 属性内も）。
 */
export function renderRichText(text: string, origin = ""): string {
  return tokenize(text)
    .map((t) => {
      if (t.type === "url") {
        const u = escapeHtml(t.value);
        return `<a href="${u}" rel="nofollow ugc noopener" target="_blank">${u}</a>`;
      }
      if (t.type === "tag") return `<a class="hashtag" href="${escapeHtml(tagPath(t.tag, origin))}">#${escapeHtml(t.tag)}</a>`;
      return escapeHtml(t.value);
    })
    .join("");
}
