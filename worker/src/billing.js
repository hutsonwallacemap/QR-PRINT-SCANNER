// Plans, monthly bills and each shop's licence status (port of cloud/billing.py).

export const DAY = 86400;
const IST_OFFSET = 5.5 * 3600; // seconds

export const DEFAULTS = {
  upi_id: "",
  upi_name: "QR Print Shop",
  trial_days: "30",
  default_plan_type: "per_print",       // after the trial
  default_monthly_fee_paise: "49900",   // Rs 499 / month
  default_per_side_bw_paise: "20",      // Rs 0.20 per B&W side
  default_per_side_color_paise: "50",   // Rs 0.50 per colour side
  default_commission_bp: "0",           // basis points: 100 = 1 % of paid sales
  bill_due_days: "5",                   // days after month end
  grace_days: "7",                      // then new orders pause
  announcement: "",
  // on invoices
  biz_name: "",
  biz_address: "",
  biz_phone: "",
  biz_gstin: "",
  // shop app updates (the newest app, where to download it, its SHA-256)
  latest_version: "",
  update_url: "",
  update_sha256: "",
  update_notes: "",
  auto_update: "0",                     // "1": shops install by themselves when idle
  releases_repo: "",                    // GitHub "owner/repo" with the app releases (empty: default)
};

/** "4.2.0" < "4.10.1" etc. Unknown / empty versions count as oldest. */
export function versionLess(a, b) {
  const pa = String(a || "0").split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b || "0").split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

export function updateFor(shopVersion, cfg) {
  if (!cfg.latest_version || !cfg.update_url || !versionLess(shopVersion, cfg.latest_version)) return null;
  return { version: cfg.latest_version, url: cfg.update_url, sha256: cfg.update_sha256,
    notes: cfg.update_notes, auto: cfg.auto_update === "1" };
}

export const PLAN_TYPES = ["trial", "monthly", "per_print", "free"];

export async function settings(db) {
  const rows = await db.all("SELECT key, value FROM platform_settings");
  const out = { ...DEFAULTS };
  for (const r of rows) out[r.key] = r.value;
  return out;
}

// ── dates (India time) ────────────────────────────────────────────────
const pad = (n) => String(n).padStart(2, "0");

/** Calendar fields of a unix time, in IST. */
export function ist(ts) {
  const d = new Date((ts + IST_OFFSET) * 1000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

export const dayOf = (ts) => { const t = ist(ts); return `${t.y}-${pad(t.m)}-${pad(t.d)}`; };
export const periodOf = (ts) => { const t = ist(ts); return `${t.y}-${pad(t.m)}`; };

/** [start, end, days] of a "YYYY-MM" month in IST, as unix seconds. */
export function monthBounds(period) {
  const [y, m] = period.split("-").map(Number);
  const start = Date.UTC(y, m - 1, 1) / 1000 - IST_OFFSET;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return [start, start + days * DAY, days];
}

/** Finished months between `since` and now (most recent `limit`), oldest first. */
export function prevPeriods(now, since, limit = 3) {
  const out = [];
  let { y, m } = ist(now);
  for (let i = 0; i < limit; i++) {
    m -= 1;
    if (m === 0) { m = 12; y -= 1; }
    const p = `${y}-${pad(m)}`;
    const [, end] = monthBounds(p);
    if (end <= since) break;
    out.push(p);
  }
  return out.reverse();
}

const fmt = (n, digits = 0) =>
  Number(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

// ── plans ─────────────────────────────────────────────────────────────

/** When a trial ends, switch the shop to the default plan (once). */
export async function applyDefaultPlan(db, shop, cfg, now) {
  if (shop.plan_type === "trial" && now >= shop.trial_ends) {
    Object.assign(shop, {
      plan_type: cfg.default_plan_type,
      monthly_fee_paise: Number(cfg.default_monthly_fee_paise),
      per_side_bw_paise: Number(cfg.default_per_side_bw_paise),
      per_side_color_paise: Number(cfg.default_per_side_color_paise),
      commission_bp: Number(cfg.default_commission_bp),
    });
    await db.run(
      "UPDATE shops SET plan_type=$1, monthly_fee_paise=$2, per_side_bw_paise=$3, per_side_color_paise=$4, " +
      "commission_bp=$5 WHERE shop_id=$6",
      [shop.plan_type, shop.monthly_fee_paise, shop.per_side_bw_paise, shop.per_side_color_paise,
        shop.commission_bp, shop.shop_id],
    );
  }
  return shop;
}

const USAGE_COLUMNS =
  "COUNT(*)::float8 AS orders, " +
  "COALESCE(SUM(CASE WHEN status='printed' THEN bw_sides ELSE 0 END),0)::float8 AS bw_sides, " +
  "COALESCE(SUM(CASE WHEN status='printed' THEN color_sides ELSE 0 END),0)::float8 AS color_sides, " +
  "COALESCE(SUM(CASE WHEN status='printed' THEN sheets ELSE 0 END),0)::float8 AS sheets, " +
  "COALESCE(SUM(CASE WHEN paid=1 THEN amount_paise ELSE 0 END),0)::float8 AS paid_paise, " +
  "COALESCE(SUM(CASE WHEN status='printed' THEN 1 ELSE 0 END),0)::float8 AS printed";

export const EMPTY_USAGE = { orders: 0, bw_sides: 0, color_sides: 0, sheets: 0, paid_paise: 0, printed: 0 };

export async function usage(db, shopId, start, end) {
  const r = await db.one(`SELECT ${USAGE_COLUMNS} FROM shop_orders WHERE shop_id=$1 AND created_at>=$2 AND created_at<$3`,
    [shopId, start, end]);
  return { ...EMPTY_USAGE, ...(r || {}) };
}

/** Usage of every shop in one query (keeps the overview fast with hundreds of shops). */
export async function usageByShop(db, start, end) {
  const rows = await db.all(
    `SELECT shop_id, ${USAGE_COLUMNS} FROM shop_orders WHERE created_at>=$1 AND created_at<$2 GROUP BY shop_id`,
    [start, end]);
  const out = {};
  for (const r of rows) { const { shop_id, ...u } = r; out[shop_id] = u; }
  return out;
}

/** What the shop owes for a finished month. null = nothing to bill. */
export async function chargeFor(db, shop, period) {
  let [start, end, days] = monthBounds(period);
  start = Math.max(start, shop.trial_ends || 0); // trial days are free
  if (start >= end || shop.plan_type === "trial" || shop.plan_type === "free") return null;
  const u = await usage(db, shop.shop_id, start, end);
  const lines = [];
  if (shop.plan_type === "monthly") {
    const activeDays = Math.max(0, Math.round((end - start) / DAY));
    const fee = Math.round(shop.monthly_fee_paise * Math.min(activeDays, days) / days);
    lines.push({ label: `Monthly plan (${activeDays}/${days} days)`, paise: fee });
  } else {
    if (shop.per_side_bw_paise) {
      lines.push({ label: `${u.bw_sides} B&W sides × ₹${shop.per_side_bw_paise / 100}`,
        paise: u.bw_sides * shop.per_side_bw_paise });
    }
    if (shop.per_side_color_paise) {
      lines.push({ label: `${u.color_sides} colour sides × ₹${shop.per_side_color_paise / 100}`,
        paise: u.color_sides * shop.per_side_color_paise });
    }
    if (shop.commission_bp) {
      lines.push({ label: `${shop.commission_bp / 100}% of ₹${fmt(u.paid_paise / 100)} paid sales`,
        paise: Math.round(u.paid_paise * shop.commission_bp / 10000) });
    }
  }
  const total = lines.reduce((a, l) => a + l.paise, 0);
  if (total <= 0) return null;
  return { amount_paise: total, lines, usage: u, plan_type: shop.plan_type };
}

/** Create any missing bills for finished months (idempotent). */
export async function ensureBills(db, shop, cfg, now) {
  const periods = prevPeriods(now, shop.first_seen);
  if (!periods.length) return;
  const marks = periods.map((_, i) => `$${i + 2}`).join(",");
  const have = new Set((await db.all(`SELECT period FROM bills WHERE shop_id=$1 AND period IN (${marks})`,
    [shop.shop_id, ...periods])).map((r) => r.period));
  for (const period of periods) {
    if (have.has(period)) continue;
    const charge = await chargeFor(db, shop, period);
    if (!charge) continue;
    const [, end] = monthBounds(period);
    await db.run(
      "INSERT INTO bills(shop_id, period, amount_paise, details, status, created_at, due_at) " +
      "VALUES($1,$2,$3,$4,'due',$5,$6) ON CONFLICT (shop_id, period) DO NOTHING",
      [shop.shop_id, period, charge.amount_paise, JSON.stringify(charge), now, end + Number(cfg.bill_due_days) * DAY],
    );
  }
}

export function upiUri(cfg, amountPaise, note) {
  if (!cfg.upi_id) return "";
  return `upi://pay?pa=${encodeURIComponent(cfg.upi_id)}&pn=${encodeURIComponent(cfg.upi_name || "QR Print Shop")}` +
    `&am=${(amountPaise / 100).toFixed(2)}&cu=INR&tn=${encodeURIComponent(note.slice(0, 50))}`;
}

// ── licence ───────────────────────────────────────────────────────────

/** Pure: what the shop app should do, given its unpaid bills and this month's usage. */
export function licenceFrom(shop, cfg, now, unpaidRows, thisMonth) {
  const grace = Number(cfg.grace_days) * DAY;
  const bills = unpaidRows.map((b) => ({
    period: b.period, amount_paise: b.amount_paise, due_at: b.due_at, pause_at: b.due_at + grace,
    claimed: Boolean(b.claimed_ref),
    upi: upiUri(cfg, b.amount_paise, `QRPrint ${shop.shop_id} ${b.period}`),
    details: JSON.parse(b.details || "{}"),
  }));
  const out = {
    plan: Object.fromEntries(["plan_type", "monthly_fee_paise", "per_side_bw_paise", "per_side_color_paise",
      "commission_bp", "trial_ends"].map((k) => [k, shop[k]])),
    this_month: { ...EMPTY_USAGE, ...(thisMonth || {}) },
    bills, upi_id: cfg.upi_id, announcement: cfg.announcement,
    update: updateFor(shop.version, cfg),
  };
  const done = (status, can, message) => Object.assign(out, { status, can_take_orders: can, message });

  if (shop.override === "suspended") return done("suspended", false, "Paused by the QR Print Shop team. Please contact support.");
  if (shop.override === "active") return done("active", true, "");
  const oldest = bills[0];
  if (oldest && now >= oldest.pause_at) {
    return done("suspended", false,
      `Bill for ${oldest.period} (₹${fmt(oldest.amount_paise / 100, 2)}) is unpaid. New orders are paused until it is paid.`);
  }
  if (oldest && now >= oldest.due_at) {
    const days = Math.max(1, Math.ceil((oldest.pause_at - now) / DAY));
    return done("grace", true, `Bill for ${oldest.period} is overdue. Pay within ${days} day(s) or new orders will pause.`);
  }
  if (oldest) return done("bill_due", true, `Bill for ${oldest.period} is ready: ₹${fmt(oldest.amount_paise / 100, 2)}.`);
  if (shop.plan_type === "trial" && now < shop.trial_ends) {
    const days = Math.max(1, Math.ceil((shop.trial_ends - now) / DAY));
    return done("trial", true, `Free trial: ${days} day(s) left.`);
  }
  return done("active", true, "");
}

export async function licence(db, shop, cfg, now) {
  const unpaid = await db.all("SELECT * FROM bills WHERE shop_id=$1 AND status='due' ORDER BY period", [shop.shop_id]);
  const [start, end] = monthBounds(periodOf(now));
  return licenceFrom(shop, cfg, now, unpaid, await usage(db, shop.shop_id, start, end));
}
