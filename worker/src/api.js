// Platform HTTP API (port of cloud/api.py) - framework-free so it runs on Cloudflare
// Workers and in Node tests. handle(request, { db, env, assets, now }) -> Response.

import qrcode from "qrcode-generator";
import * as billing from "./billing.js";
import { getSetting, setSetting } from "./db.js";
import { hmacSha256Hex, newTotpSecret, safeEqual, sha256Hex, totpUri, totpVerify } from "./crypto.js";

export const ONLINE_AFTER = 900;   // shop app syncs every 5 min (and at once when its link changes)
const SESSION_HOURS = 12;
const COOKIE = "qp_super";
const SHOP_ID_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const NO_STORE = { "Cache-Control": "no-store" };

class HttpError extends Error {
  constructor(status, detail) { super(detail); this.status = status; }
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...NO_STORE, ...headers } });
const html = (body, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE } });

const validTarget = (url) => {
  try { const u = new URL(url); return u.protocol === "https:" && !!u.hostname && !u.username; } catch { return false; }
};
const clientIp = (req) =>
  req.headers.get("cf-connecting-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "?";
const cookie = (req, name) => {
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
};
const str = (v, max) => String(v ?? "").slice(0, max);
const int = (v) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) ? n : 0; };

export const OFFLINE = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shop offline</title><meta http-equiv="refresh" content="15"></head>
<body style="font-family:system-ui,sans-serif;background:#f6f7fb;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center">
<div style="max-width:380px;background:#fff;border-radius:18px;padding:32px;box-shadow:0 10px 30px rgba(0,0,0,.08)">
<div style="font-size:44px">&#128424;</div><h2 style="margin:8px 0">The print shop is offline</h2>
<p style="color:#555">The shop's computer is switched off or not connected to the internet. Please ask at the
counter. This page retries by itself.</p></div></body></html>`;

const HOME = "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'>" +
  "<title>QR Print Shop</title><body style='font-family:system-ui;padding:40px;text-align:center'>" +
  "<h2>QR Print Shop</h2><p>Scan the QR code at your print shop to print from your phone.</p></body>";

export async function handle(req, ctx) {
  try {
    return await route(req, ctx);
  } catch (e) {
    if (e instanceof HttpError) return json({ detail: e.message }, e.status);
    console.error(e);
    return json({ detail: "Server error" }, 500);
  }
}

async function body(req) {
  try { return (await req.json()) || {}; } catch { throw new HttpError(400, "Invalid JSON body"); }
}

async function route(req, ctx) {
  const { db, env } = ctx;
  const now = ctx.now ? ctx.now() : Date.now() / 1000;
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const M = req.method;
  let m;

  // ── public ──
  if (M === "GET" && path === "/") return html(HOME);
  if (M === "GET" && path === "/healthz") {
    return json({ ok: true, role: "registry", platform: true, host: "cloudflare", storage: ctx.storage || "postgres" });
  }
  if (M === "GET" && (m = path.match(/^\/s\/([^/]+)$/))) {
    const row = await db.one("SELECT target_url, url_updated_at FROM shops WHERE shop_id=$1", [m[1].toLowerCase()]);
    if (row && row.target_url && now - row.url_updated_at < ONLINE_AFTER) {
      return new Response(null, { status: 307, headers: { Location: row.target_url, ...NO_STORE } });
    }
    return html(OFFLINE, 503);
  }

  // ── shop app ──
  if (M === "POST" && path === "/api/registry/heartbeat") return heartbeat(await body(req), db, now);
  if (M === "POST" && path === "/api/shop/sync") return sync(await body(req), db, now);
  if (M === "POST" && path === "/api/shop/claim-paid") return claimPaid(await body(req), db, now);

  // ── super admin ──
  if (M === "GET" && path === "/super") {
    if (!ctx.assets) return html("<h1>Admin panel files missing</h1>", 500);
    const page = await ctx.assets.fetch(new URL("/super-static/super.html", url));
    return new Response(page.body, {
      status: page.status,
      headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE, "X-Frame-Options": "DENY" },
    });
  }
  if (path.startsWith("/api/super/")) return superApi(req, ctx, path, M, now);

  return json({ detail: "Not Found" }, 404);
}

// ── shops: identity ───────────────────────────────────────────────────

async function claimShop(db, shopId, secret, now) {
  const sid = String(shopId || "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  if (!SHOP_ID_RE.test(sid)) throw new HttpError(400, "Invalid shop ID (3-40 letters, numbers, hyphens).");
  if (String(secret || "").length < 16) throw new HttpError(400, "Missing shop secret. Please update QR Print Shop.");
  const hash = await sha256Hex(secret);
  let shop = await db.one("SELECT * FROM shops WHERE shop_id=$1", [sid]);
  if (shop) {
    if (!safeEqual(shop.secret_hash, hash)) {
      throw new HttpError(403, "This shop ID belongs to another shop. Choose a different shop ID.");
    }
    return shop;
  }
  const cfg = await billing.settings(db);
  await db.run(
    "INSERT INTO shops(shop_id, secret_hash, first_seen, last_seen, trial_ends) VALUES($1,$2,$3,$4,$5) " +
    "ON CONFLICT (shop_id) DO NOTHING",
    [sid, hash, now, now, now + Number(cfg.trial_days) * billing.DAY]);
  shop = await db.one("SELECT * FROM shops WHERE shop_id=$1", [sid]);
  if (!shop || !safeEqual(shop.secret_hash, hash)) throw new HttpError(403, "This shop ID belongs to another shop.");
  return shop;
}

async function heartbeat(b, db, now) {
  if (!validTarget(b.target_url)) throw new HttpError(400, "Target must be an https:// address.");
  const shop = await claimShop(db, b.shop_id, b.secret, now);
  const name = str(b.shop_name, 80);
  await db.run(
    "UPDATE shops SET target_url=$1, url_updated_at=$2, last_seen=$2, name=CASE WHEN $3<>'' THEN $3 ELSE name END " +
    "WHERE shop_id=$4", [String(b.target_url).replace(/\/+$/, ""), now, name, shop.shop_id]);
  return json({ ok: true });
}

async function sync(b, db, now) {
  let shop = await claimShop(db, b.shop_id, b.secret, now);
  const sets = ["name=$1", "phone=$2", "address=$3", "version=$4", "info=$5", "last_seen=$6"];
  const params = [str(b.name, 80), str(b.phone, 30), str(b.address, 120), str(b.version, 20),
    JSON.stringify(b.info || {}).slice(0, 20000), now];
  if (b.target_url && validTarget(b.target_url)) {
    sets.push("target_url=$7", "url_updated_at=$6");
    params.push(String(b.target_url).replace(/\/+$/, ""));
  }
  params.push(shop.shop_id);
  await db.run(`UPDATE shops SET ${sets.join(", ")} WHERE shop_id=$${params.length}`, params);

  const orders = Array.isArray(b.orders) ? b.orders.slice(0, 500) : [];
  if (orders.length) {
    // One multi-row upsert (one round trip) instead of one query per order.
    const cols = 14, values = [], p = [];
    orders.forEach((o, i) => {
      values.push(`(${Array.from({ length: cols }, (_, j) => `$${i * cols + j + 1}`).join(",")})`);
      p.push(shop.shop_id, str(o.order_id, 40), int(o.token), str(o.day, 10), Number(o.created_at) || 0,
        str(o.status, 20), str(o.pay_method, 20), o.paid ? 1 : 0, Math.max(0, int(o.amount_paise)),
        Math.max(0, int(o.bw_sides)), Math.max(0, int(o.color_sides)), Math.max(0, int(o.sheets)),
        Math.max(0, int(o.files)), o.two_sided ? 1 : 0);
    });
    await db.run(
      "INSERT INTO shop_orders(shop_id, order_id, token, day, created_at, status, pay_method, paid, amount_paise, " +
      `bw_sides, color_sides, sheets, files, two_sided) VALUES ${values.join(",")} ` +
      "ON CONFLICT (shop_id, order_id) DO UPDATE SET status=excluded.status, paid=excluded.paid, " +
      "amount_paise=excluded.amount_paise, bw_sides=excluded.bw_sides, color_sides=excluded.color_sides, " +
      "sheets=excluded.sheets, files=excluded.files, two_sided=excluded.two_sided, pay_method=excluded.pay_method", p);
  }
  const cfg = await billing.settings(db);
  shop = await db.one("SELECT * FROM shops WHERE shop_id=$1", [shop.shop_id]);
  shop = await billing.applyDefaultPlan(db, shop, cfg, now);
  await billing.ensureBills(db, shop, cfg, now);
  const lic = await billing.licence(db, shop, cfg, now);
  lic.received = orders.length;
  return json(lic);
}

async function claimPaid(b, db, now) {
  const shop = await claimShop(db, b.shop_id, b.secret, now);
  const ref = String(b.ref || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 30) || "claimed";
  const n = await db.run("UPDATE bills SET claimed_ref=$1, claimed_at=$2 WHERE shop_id=$3 AND period=$4 AND status='due'",
    [ref, now, shop.shop_id, str(b.period, 7)]);
  if (!n) throw new HttpError(404, "No unpaid bill for that month.");
  return json({ ok: true });
}

// ── super admin ───────────────────────────────────────────────────────

async function signingSecret(env) {
  return env.SUPERADMIN_SECRET || (await sha256Hex("qp-super:" + (env.SUPERADMIN_PASSWORD || "")));
}

async function makeToken(env, now) {
  const exp = Math.floor(now + SESSION_HOURS * 3600);
  return `${exp}.${await hmacSha256Hex(await signingSecret(env), String(exp))}`;
}

async function validToken(env, tok, now) {
  const [exp, sig] = String(tok || "").split(".");
  if (!exp || !sig || !(Number(exp) > now)) return false;
  return safeEqual(sig, await hmacSha256Hex(await signingSecret(env), exp));
}

async function requireAdmin(req, env, now) {
  if (!env.SUPERADMIN_PASSWORD || !(await validToken(env, cookie(req, COOKIE), now))) {
    throw new HttpError(401, "Please log in.");
  }
  if (req.method !== "GET" && req.method !== "HEAD" && req.headers.get("x-admin") !== "1") {
    throw new HttpError(403, "Missing admin header.");
  }
}

function shopRow(shop, lic, now) {
  return {
    shop_id: shop.shop_id, name: shop.name, phone: shop.phone, address: shop.address,
    version: shop.version, first_seen: shop.first_seen, last_seen: shop.last_seen,
    online: now - shop.last_seen < ONLINE_AFTER,
    mobile_link: Boolean(shop.target_url) && now - shop.url_updated_at < ONLINE_AFTER,
    status: lic.status, message: lic.message, plan: lic.plan, this_month: lic.this_month,
    unpaid_paise: lic.bills.reduce((a, b) => a + b.amount_paise, 0),
    claimed: lic.bills.some((b) => b.claimed),
    override: shop.override, notes: shop.notes, info: JSON.parse(shop.info || "{}"),
  };
}

/** Every shop with its licence, in 4 queries total (fast with hundreds of shops). */
async function allShops(db, now) {
  const cfg = await billing.settings(db);
  const shops = await db.all("SELECT * FROM shops ORDER BY last_seen DESC");
  const unpaid = await db.all("SELECT * FROM bills WHERE status='due' ORDER BY period");
  const [start, end] = billing.monthBounds(billing.periodOf(now));
  const used = await billing.usageByShop(db, start, end);
  const bills = {};
  for (const b of unpaid) (bills[b.shop_id] ||= []).push(b);
  const out = [];
  for (let s of shops) {
    s = await billing.applyDefaultPlan(db, s, cfg, now); // writes only when a trial just ended
    out.push(shopRow(s, billing.licenceFrom(s, cfg, now, bills[s.shop_id] || [], used[s.shop_id]), now));
  }
  return out;
}

async function series(db, shopId, days, now) {
  const start = billing.dayOf(now - (days - 1) * billing.DAY);
  const params = [start];
  let where = "day>=$1";
  if (shopId) { where += " AND shop_id=$2"; params.push(shopId); }
  const rows = await db.all(
    "SELECT day, COUNT(*)::float8 AS orders, " +
    "COALESCE(SUM(CASE WHEN status='printed' THEN bw_sides+color_sides ELSE 0 END),0)::float8 AS sides, " +
    "COALESCE(SUM(CASE WHEN paid=1 THEN amount_paise ELSE 0 END),0)::float8 AS paid_paise " +
    `FROM shop_orders WHERE ${where} GROUP BY day ORDER BY day`, params);
  const by = Object.fromEntries(rows.map((r) => [r.day, r]));
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = billing.dayOf(now - (days - 1 - i) * billing.DAY);
    const r = by[d] || {};
    out.push({ day: d, orders: r.orders || 0, sides: r.sides || 0, paid_paise: r.paid_paise || 0 });
  }
  return out;
}

async function superApi(req, ctx, path, M, now) {
  const { db, env } = ctx;
  let m;

  if (M === "GET" && path === "/api/super/session") {
    return json({
      logged_in: await validToken(env, cookie(req, COOKIE), now),
      configured: Boolean(env.SUPERADMIN_PASSWORD),
      two_step: Boolean((env.SUPERADMIN_TOTP_SECRET || "").trim()),
    });
  }

  if (M === "POST" && path === "/api/super/login") {
    const b = await body(req);
    const pw = env.SUPERADMIN_PASSWORD || "";
    if (!pw) throw new HttpError(400, "Set SUPERADMIN_PASSWORD in Cloudflare → Worker → Settings → Variables and Secrets.");
    const ip = clientIp(req);
    await db.run("DELETE FROM login_attempts WHERE at<$1", [now - 3600]);
    const recent = await db.one("SELECT COUNT(*)::float8 AS n FROM login_attempts WHERE ip=$1 AND at>$2", [ip, now - 600]);
    if (recent && recent.n >= 6) throw new HttpError(429, "Too many wrong attempts. Wait 10 minutes.");
    if (!safeEqual(String(b.password || ""), pw)) {
      await db.run("INSERT INTO login_attempts(ip, at) VALUES($1,$2)", [ip, now]);
      throw new HttpError(401, "Wrong password.");
    }
    const tfa = (env.SUPERADMIN_TOTP_SECRET || "").trim();
    if (tfa) {
      if (!b.code) throw new HttpError(401, "totp_required");
      if (!(await totpVerify(tfa, b.code, now))) {
        await db.run("INSERT INTO login_attempts(ip, at) VALUES($1,$2)", [ip, now]);
        throw new HttpError(401, "Wrong 6-digit code.");
      }
    }
    const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
    return json({ ok: true }, 200, {
      "Set-Cookie": `${COOKIE}=${await makeToken(env, now)}; Max-Age=${SESSION_HOURS * 3600}; Path=/; HttpOnly; SameSite=Strict${secure}`,
    });
  }

  if (M === "POST" && path === "/api/super/logout") {
    return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict` });
  }

  await requireAdmin(req, env, now);

  if (M === "GET" && path === "/api/super/two-step-setup") {
    const secret = newTotpSecret();
    const qr = qrcode(0, "M");
    qr.addData(totpUri(secret, "Super admin"));
    qr.make();
    return json({ secret, qr: qr.createDataURL(6, 2), enabled: Boolean((env.SUPERADMIN_TOTP_SECRET || "").trim()) });
  }

  if (M === "GET" && path === "/api/super/overview") {
    const shops = await allShops(db, now);
    const [ps, pe] = billing.monthBounds(billing.periodOf(now));
    const totals = async (where, params) => {
      const r = await db.one("SELECT COUNT(*)::float8 AS orders, " +
        "COALESCE(SUM(CASE WHEN status='printed' THEN bw_sides+color_sides ELSE 0 END),0)::float8 AS sides, " +
        "COALESCE(SUM(CASE WHEN paid=1 THEN amount_paise ELSE 0 END),0)::float8 AS paid_paise " +
        `FROM shop_orders WHERE ${where}`, params);
      return { orders: 0, sides: 0, paid_paise: 0, ...(r || {}) };
    };
    const earned = await db.one("SELECT COALESCE(SUM(amount_paise),0)::float8 AS p FROM bills " +
      "WHERE status='paid' AND paid_at>=$1 AND paid_at<$2", [ps, pe]);
    const due = await db.one("SELECT COALESCE(SUM(amount_paise),0)::float8 AS p, COUNT(*)::float8 AS n FROM bills WHERE status='due'");
    const count = (st) => shops.filter((s) => s.status === st).length;
    return json({
      shops: { total: shops.length, online: shops.filter((s) => s.online).length, trial: count("trial"),
        active: count("active"), bill_due: count("bill_due") + count("grace"), suspended: count("suspended") },
      today: await totals("day=$1", [billing.dayOf(now)]),
      month: await totals("created_at>=$1 AND created_at<$2", [ps, pe]),
      earned_month_paise: earned?.p || 0, due_paise: due?.p || 0, due_bills: due?.n || 0,
      claimed: shops.filter((s) => s.claimed),
      attention: shops.filter((s) => s.status === "grace" || s.status === "suspended"),
      series: await series(db, null, 30, now),
    });
  }

  if (M === "GET" && path === "/api/super/shops") return json({ shops: await allShops(db, now) });

  if ((m = path.match(/^\/api\/super\/shops\/([^/]+)$/))) {
    const id = decodeURIComponent(m[1]);
    if (M === "GET") {
      let s = await db.one("SELECT * FROM shops WHERE shop_id=$1", [id]);
      if (!s) throw new HttpError(404, "Shop not found");
      const cfg = await billing.settings(db);
      s = await billing.applyDefaultPlan(db, s, cfg, now);
      await billing.ensureBills(db, s, cfg, now);
      const bills = await db.all("SELECT * FROM bills WHERE shop_id=$1 ORDER BY period DESC", [id]);
      for (const b of bills) b.details = JSON.parse(b.details || "{}");
      const orders = await db.all("SELECT * FROM shop_orders WHERE shop_id=$1 ORDER BY created_at DESC LIMIT 60", [id]);
      return json({ shop: shopRow(s, await billing.licence(db, s, cfg, now), now), bills, orders,
        series: await series(db, id, 30, now) });
    }
    if (M === "POST") {
      if (!(await db.one("SELECT 1 AS x FROM shops WHERE shop_id=$1", [id]))) throw new HttpError(404, "Shop not found");
      const b = await body(req);
      const ch = {};
      if ("plan_type" in b) {
        if (!billing.PLAN_TYPES.includes(b.plan_type)) throw new HttpError(400, "Unknown plan.");
        ch.plan_type = b.plan_type;
      }
      for (const k of ["monthly_fee_paise", "per_side_bw_paise", "per_side_color_paise", "commission_bp"]) {
        if (k in b) {
          const v = Number(b[k]);
          if (!Number.isFinite(v)) throw new HttpError(400, `${k} must be a whole number.`);
          ch[k] = Math.max(0, Math.min(Math.trunc(v), 10_000_000));
        }
      }
      if ("override" in b) {
        if (!["", "active", "suspended"].includes(b.override)) throw new HttpError(400, "Unknown override.");
        ch.override = b.override;
      }
      if ("notes" in b) ch.notes = str(b.notes, 2000);
      if ("trial_days_from_now" in b) {
        ch.trial_ends = now + Math.max(0, Math.min(int(b.trial_days_from_now), 365)) * billing.DAY;
        ch.plan_type = "trial";
      }
      const keys = Object.keys(ch);
      if (keys.length) {
        await db.run(`UPDATE shops SET ${keys.map((k, i) => `${k}=$${i + 1}`).join(", ")} WHERE shop_id=$${keys.length + 1}`,
          [...keys.map((k) => ch[k]), id]);
      }
      return json({ ok: true });
    }
    if (M === "DELETE") {
      for (const t of ["shop_orders", "bills", "shops"]) await db.run(`DELETE FROM ${t} WHERE shop_id=$1`, [id]);
      return json({ ok: true });
    }
  }

  if (M === "GET" && path === "/api/super/bills") {
    const status = new URL(req.url).searchParams.get("status") || "";
    let q = "SELECT b.*, s.name FROM bills b JOIN shops s ON s.shop_id=b.shop_id";
    const params = [];
    if (["due", "paid", "waived"].includes(status)) { q += " WHERE b.status=$1"; params.push(status); }
    const rows = await db.all(q + " ORDER BY b.period DESC, b.shop_id", params);
    for (const b of rows) b.details = JSON.parse(b.details || "{}");
    return json({ bills: rows, now, grace_days: Number((await billing.settings(db)).grace_days) });
  }

  if (M === "POST" && (m = path.match(/^\/api\/super\/bills\/([^/]+)\/([^/]+)$/))) {
    const [id, period] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])];
    const b = await body(req);
    let n;
    if (b.action === "paid") {
      n = await db.run("UPDATE bills SET status='paid', paid_at=$1, ref=$2 WHERE shop_id=$3 AND period=$4",
        [now, str(b.ref, 60), id, period]);
    } else if (b.action === "waive") {
      n = await db.run("UPDATE bills SET status='waived', paid_at=$1 WHERE shop_id=$2 AND period=$3", [now, id, period]);
    } else if (b.action === "reopen") {
      n = await db.run("UPDATE bills SET status='due', paid_at=NULL WHERE shop_id=$1 AND period=$2", [id, period]);
    } else {
      throw new HttpError(400, "Unknown action.");
    }
    if (!n) throw new HttpError(404, "Bill not found.");
    return json({ ok: true });
  }

  if (path === "/api/super/settings") {
    if (M === "GET") return json(await billing.settings(db));
    if (M === "POST") {
      const b = await body(req);
      for (let [k, v] of Object.entries(b)) {
        if (!(k in billing.DEFAULTS)) continue;
        v = String(v ?? "").trim();
        if (/(_paise|_bp|_days)$/.test(k)) {
          const n = Number(v);
          if (!Number.isFinite(n)) throw new HttpError(400, `${k} must be a number.`);
          v = String(Math.max(0, Math.min(Math.trunc(n), 10_000_000)));
        }
        if (k === "default_plan_type" && !["monthly", "per_print", "free"].includes(v)) {
          throw new HttpError(400, "Unknown default plan.");
        }
        if (k === "upi_id" && v && !v.includes("@")) throw new HttpError(400, "UPI ID looks wrong (e.g. yourname@okaxis).");
        await setSetting(db, k, v.slice(0, 500));
      }
      return json(await billing.settings(db));
    }
  }

  return json({ detail: "Not Found" }, 404);
}

export { getSetting }; // re-export for tests
