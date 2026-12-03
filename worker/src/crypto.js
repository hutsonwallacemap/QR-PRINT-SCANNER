// Small crypto helpers on Web Crypto (available in Cloudflare Workers and Node 20+).

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(text) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

async function hmac(algo, keyBytes, data) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: algo }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

export async function hmacSha256Hex(secret, message) {
  return hex(await hmac("SHA-256", enc.encode(secret), enc.encode(message)));
}

/** Constant-time string comparison. */
export function safeEqual(a, b) {
  a = String(a ?? "");
  b = String(b ?? "");
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// ── 6-digit authenticator codes (RFC 6238 TOTP, SHA-1, 30 s) ──────────
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(s) {
  s = s.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0, value = 0;
  const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("bad base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return new Uint8Array(out);
}

export function newTotpSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export async function totpCode(secret, at = Date.now() / 1000) {
  const counter = Math.floor(at / 30);
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setUint32(4, counter); // high 32 bits stay 0 until year 6000+
  new DataView(msg.buffer).setUint32(0, Math.floor(counter / 2 ** 32));
  const d = await hmac("SHA-1", base32Decode(secret), msg);
  const off = d[d.length - 1] & 0x0f;
  const v = (((d[off] & 0x7f) << 24) | (d[off + 1] << 16) | (d[off + 2] << 8) | d[off + 3]) % 1_000_000;
  return String(v).padStart(6, "0");
}

const lastUsed = new Map(); // per instance: blocks re-using the same code right away

export async function totpVerify(secret, code, at = Date.now() / 1000) {
  code = String(code || "").replace(/\D/g, "");
  if (!secret || code.length !== 6) return false;
  const step = Math.floor(at / 30);
  for (let c = step - 1; c <= step + 1; c++) {
    if (safeEqual(await totpCode(secret, c * 30), code)) {
      if ((lastUsed.get(secret) ?? -1) >= c) return false;
      lastUsed.set(secret, c);
      return true;
    }
  }
  return false;
}

export function totpUri(secret, account, issuer = "QR Print Shop") {
  const e = encodeURIComponent;
  return `otpauth://totp/${e(issuer)}:${e(account)}?secret=${secret}&issuer=${e(issuer)}&digits=6&period=30`;
}

// ── team passwords (PBKDF2-SHA256) ────────────────────────────────────
// 10,000 rounds: slow for an attacker with a stolen copy, still inside the free
// Workers CPU budget per login. Logins are also rate limited.
const PBKDF2_ROUNDS = 10000;

export function randomHex(bytes = 24) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return hex(a);
}

async function pbkdf2(password, saltHex, rounds) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds }, key, 256));
}

export async function hashPassword(password) {
  const salt = randomHex(16);
  return `pbkdf2$${PBKDF2_ROUNDS}$${salt}$${await pbkdf2(password, salt, PBKDF2_ROUNDS)}`;
}

export async function checkPassword(password, stored) {
  const [kind, rounds, salt, want] = String(stored || "").split("$");
  if (kind !== "pbkdf2" || !salt || !want) return false;
  return safeEqual(await pbkdf2(String(password || ""), salt, Number(rounds) || PBKDF2_ROUNDS), want);
}
