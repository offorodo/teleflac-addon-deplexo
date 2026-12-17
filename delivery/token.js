// KEEP IN SYNC with src/token.js in offorodo/teleflac-new.
import crypto from "node:crypto";
const VERSION = 1;
const INFO = "teleflac-stream-token-v1";
export const MIN_KEY_LENGTH = 32;
function deriveKey(secret) {
  const s = String(secret || "");
  if (s.length < MIN_KEY_LENGTH) throw new Error(`STREAM_TOKEN_KEY must be at least ${MIN_KEY_LENGTH} characters`);
  return Buffer.from(crypto.hkdfSync("sha256", s, "teleflac", INFO, 32));
}
const keyCache = new Map();
function keyFor(secret) {
  let k = keyCache.get(secret);
  if (!k) { k = deriveKey(secret); if (keyCache.size > 4) keyCache.clear(); keyCache.set(secret, k); }
  return k;
}
export function sealToken(secret, payload, ttlSeconds, now = Date.now()) {
  const body = JSON.stringify({ v: VERSION, e: Math.floor(now / 1000) + ttlSeconds, ...payload });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyFor(secret), iv);
  const enc = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString("base64url");
}
export function openToken(secret, token, now = Date.now()) {
  if (typeof token !== "string" || token.length < 40 || token.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(token)) return { ok: false, reason: "malformed" };
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.length < 30) return { ok: false, reason: "malformed" };
    const decipher = crypto.createDecipheriv("aes-256-gcm", keyFor(secret), raw.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(raw.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8"));
    if (payload?.v !== VERSION) return { ok: false, reason: "invalid" };
    if (!Number.isFinite(payload.e) || payload.e * 1000 < now) return { ok: false, reason: "expired" };
    return { ok: true, payload };
  } catch { return { ok: false, reason: "invalid" }; }
}
