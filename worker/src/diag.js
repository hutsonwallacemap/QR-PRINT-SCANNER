// Cleans up and checks the DATABASE_URL setting. NEVER returns or logs the password.

const FORM = /^(postgres(?:ql)?:\/\/)([^:@/\s]+):(.*)@([A-Za-z0-9.-]+(?::\d+)?\/[^@\s?#]*(?:\?[^@\s#]*)?)$/s;

/** Fix the common paste mistakes: quotes, "DATABASE_URL=" in front, and symbols in the password. */
export function normalizeDatabaseUrl(raw) {
  let text = String(raw || "").trim();
  text = text.replace(/^DATABASE_URL\s*=\s*/i, "").trim().replace(/^["']+|["']+$/g, "").trim();
  const m = text.match(FORM);
  if (!m) return text;
  const [, scheme, user, password, rest] = m;
  let plain = password;
  try { plain = decodeURIComponent(password); } catch { /* a lone % sign: keep as typed */ }
  return `${scheme}${user}:${encodeURIComponent(plain)}@${rest}`;
}

/** Returns a plain-language problem, or "" if the address looks usable. */
export function databaseUrlProblem(raw) {
  const text = normalizeDatabaseUrl(raw);
  if (!text) return "DATABASE_URL secret is not set (the value is empty).";
  if (!/^postgres(ql)?:\/\//i.test(text)) {
    return "DATABASE_URL does not start with postgresql:// - something else was pasted as the value.";
  }
  if (/\s/.test(text)) return "DATABASE_URL has spaces or a line break inside it. Paste the address as one line.";
  let u;
  try { u = new URL(text); } catch {
    return "DATABASE_URL is incomplete. It must look like postgresql://user:password@host:6543/postgres";
  }
  if (!u.password) return "DATABASE_URL has no password.";
  if (/YOUR-PASSWORD|^%5B.*%5D$/i.test(u.password)) {
    return "DATABASE_URL still has [YOUR-PASSWORD] or square brackets around the password. Replace them with only the password.";
  }
  return "";
}
