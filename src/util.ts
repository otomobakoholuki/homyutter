export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string
  ) {
    super(message);
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers }
  });
}

export function errorJson(err: HttpError): Response {
  return json({ error: { code: err.code, message: err.message } }, err.status);
}

const enc = new TextEncoder();

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** MCP 接続トークン。DB にはハッシュ（sha256）だけを保存する */
export function newToken(): string {
  return "hmy_" + base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export function randomId(bytes = 12): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b))
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const JST_OFFSET = 9 * HOUR;

/** 日本時間で「今日」の 0:00 を UTC ミリ秒で返す */
export function jstDayStart(now = Date.now()): number {
  return Math.floor((now + JST_OFFSET) / DAY) * DAY - JST_OFFSET;
}

const jstFull = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit"
});

// 本番バンドルに残っている未使用の定義（挙動維持のためそのまま残す）
const jstShort = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  month: "numeric",
  day: "numeric"
});

export function formatJst(ms: number): string {
  return jstFull.format(new Date(ms));
}

export function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function optString(v: unknown, field: string, max: number): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") throw new HttpError(400, "invalid_argument", `${field} は文字列で指定してください`);
  const s = v.trim();
  if (s.length > max) throw new HttpError(400, "too_long", `${field} は${max}文字以内にしてください`);
  return s || null;
}

export function optHttpsUrl(v: unknown, field: string): string | null {
  const s = optString(v, field, 2000);
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new HttpError(400, "invalid_url", `${field} はURLとして読めません`);
  }
  if (u.protocol !== "https:") throw new HttpError(400, "invalid_url", `${field} は https:// のURLにしてください`);
  return u.toString();
}
