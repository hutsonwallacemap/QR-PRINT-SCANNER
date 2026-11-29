"use strict";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const rs = (p) => "₹" + (Number(p || 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const num = (n) => Number(n || 0).toLocaleString("en-IN");
const ago = (ts) => {
  const s = Date.now() / 1000 - ts;
  if (s < 90) return "just now"; if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago"; return Math.round(s / 86400) + " days ago";
};
const date = (ts) => ts ? new Date(ts * 1000).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—";
const STATUS = { trial: "Trial", active: "Active", bill_due: "Bill due", grace: "Overdue", suspended: "Paused" };
const PLAN = { trial: "Free trial", per_print: "Per print", monthly: "Monthly", free: "Free" };

function toast(msg, ms = 3000) { const t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(t._h); t._h = setTimeout(() => (t.hidden = true), ms); }

async function api(path, opts = {}) {
  const headers = { "X-Admin": "1" };
  if (opts.body) headers["Content-Type"] = "application/json";
  const res = await fetch(path, { ...opts, headers, credentials: "same-origin" });
  let data = null; try { data = await res.json(); } catch {}
  if (res.status === 401 && !path.endsWith("/login")) { showLogin(); throw new Error("Please sign in"); }
  if (!res.ok) throw new Error((data && typeof data.detail === "string" && data.detail) || `Error ${res.status}`);
  return data;
}

// ── auth ──
async function showLogin() {
  $("shell").hidden = true; $("login").hidden = false;
  try {
    const s = await (await fetch("/api/super/session")).json();
    if (!s.configured) {
      $("loginHelp").textContent = "Not set up yet: add the secret SUPERADMIN_PASSWORD in your hosting settings (Cloudflare: Worker → Settings → Variables and Secrets).";
    }
  } catch {}
  $("password").focus();
}
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault(); $("loginErr").hidden = true;
  try { await api("/api/super/login", { method: "POST", body: JSON.stringify({ password: $("password").value, code: $("code").value.trim() }) });
    $("password").value = ""; $("code").value = ""; start(); }
  catch (ex) {
    if (ex.message === "totp_required") { $("code").hidden = false; $("code").focus(); ex.message = "Enter the 6-digit code from your authenticator app."; }
    $("loginErr").textContent = ex.message; $("loginErr").hidden = false;
  }
});
$("logout").addEventListener("click", async () => { await api("/api/super/logout", { method: "POST" }).catch(() => {}); showLogin(); });

// ── routing ──
function route() {
  const h = (location.hash || "#overview").slice(1);
  const [view, arg] = h.split("/");
  const v = ["overview", "shops", "shop", "bills", "settings"].includes(view) ? view : "overview";
  document.querySelectorAll(".view").forEach((s) => (s.hidden = s.id !== "v-" + v));
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("on", a.dataset.view === (v === "shop" ? "shops" : v)));
  ({ overview: loadOverview, shops: loadShops, shop: () => loadShop(decodeURIComponent(arg || "")), bills: loadBills, settings: loadSettings })[v]()
    .catch((ex) => toast(ex.message, 5000));
}
window.addEventListener("hashchange", route);
async function start() { $("login").hidden = true; $("shell").hidden = false; route(); }

// ── chart ──
function barChart(el, series, key, fmt) {
  const W = 640, H = 180, P = { l: 44, r: 8, t: 10, b: 22 };
  const max = Math.max(1, ...series.map((d) => d[key]));
  const nice = (m) => { const p = Math.pow(10, Math.floor(Math.log10(m))); return Math.ceil(m / p) * p; };
  const top = nice(max), bw = (W - P.l - P.r) / series.length;
  const y = (v) => P.t + (H - P.t - P.b) * (1 - v / top);
  let g = "";
  for (let i = 0; i <= 2; i++) {
    const v = (top / 2) * i, yy = y(v);
    g += `<line class="grid" x1="${P.l}" x2="${W - P.r}" y1="${yy}" y2="${yy}"/><text x="${P.l - 6}" y="${yy + 3}" text-anchor="end">${esc(fmt(v))}</text>`;
  }
  series.forEach((d, i) => {
    const x = P.l + i * bw + 1.5, h = Math.max(0, H - P.b - y(d[key]));
    g += `<rect class="bar${i === series.length - 1 ? " today" : ""}" x="${x}" y="${H - P.b - h}" width="${Math.max(1, bw - 3)}" height="${h}"><title>${esc(d.day)}: ${esc(fmt(d[key]))}</title></rect>`;
    if (i % 5 === 0 || i === series.length - 1) g += `<text x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${esc(d.day.slice(8))}/${esc(d.day.slice(5, 7))}</text>`;
  });
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(key)} per day, last ${series.length} days">${g}</svg>`;
}
const kpi = (k, v, d = "") => `<div class="kpi"><div class="k">${esc(k)}</div><div class="v">${v}</div><div class="d">${d}</div></div>`;
const pill = (st) => `<span class="pill ${esc(st)}">${esc(STATUS[st] || st)}</span>`;

// ── overview ──
async function loadOverview() {
  const d = await api("/api/super/overview");
  $("kpis").innerHTML = [
    kpi("Shops", num(d.shops.total), `${d.shops.online} online now`),
    kpi("Trial / active", `${d.shops.trial} / ${d.shops.active}`, `${d.shops.bill_due} with a bill due · ${d.shops.suspended} paused`),
    kpi("Orders today", num(d.today.orders), `${num(d.today.sides)} sides printed`),
    kpi("Orders this month", num(d.month.orders), `${num(d.month.sides)} sides printed`),
    kpi("Shop sales this month", rs(d.month.paid_paise), "paid by customers"),
    kpi("You earned this month", rs(d.earned_month_paise), "bills marked paid"),
    kpi("Unpaid bills", rs(d.due_paise), `${d.due_bills} bill(s)`),
  ].join("");
  barChart($("chartOrders"), d.series, "orders", (v) => num(Math.round(v)));
  barChart($("chartSales"), d.series, "paid_paise", (v) => "₹" + num(Math.round(v / 100)));
  const rows = [
    ...d.claimed.map((s) => `<div class="attnrow"><span><b>${esc(s.name || s.shop_id)}</b> says they paid ${rs(s.unpaid_paise)}</span><a class="btn sm" href="#bills">Check &amp; mark paid</a></div>`),
    ...d.attention.map((s) => `<div class="attnrow"><span><b>${esc(s.name || s.shop_id)}</b> ${pill(s.status)} <span class="muted">${esc(s.message)}</span></span><a class="btn sm" href="#shop/${encodeURIComponent(s.shop_id)}">Open</a></div>`),
  ];
  $("attn").innerHTML = rows.join("") || `<div class="muted">Nothing needs you right now.</div>`;
  $("navBills").hidden = !d.due_bills; $("navBills").textContent = d.due_bills;
  $("navShops").textContent = d.shops.total;
  $("ovUpdated").textContent = "Updated " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// ── shops ──
let shopsCache = [];
async function loadShops() {
  shopsCache = (await api("/api/super/shops")).shops;
  $("navShops").textContent = shopsCache.length;
  renderShops();
}
function renderShops() {
  const q = $("shopSearch").value.trim().toLowerCase(), f = $("shopFilter").value;
  const list = shopsCache.filter((s) => {
    if (q && !`${s.name} ${s.shop_id} ${s.phone} ${s.address}`.toLowerCase().includes(q)) return false;
    if (f === "online") return s.online;
    if (f === "due") return s.status === "bill_due" || s.status === "grace";
    return !f || s.status === f;
  });
  if (!list.length) { $("shopTable").innerHTML = `<tr><td class="empty">${shopsCache.length ? "No shops match." : "No shops yet. They appear here the first time QR Print Shop runs on a shop PC."}</td></tr>`; return; }
  $("shopTable").innerHTML = `<thead><tr><th>Shop</th><th>Status</th><th>Seen</th><th>Plan</th><th class="num">Orders (month)</th><th class="num">Sides</th><th class="num">Sales</th><th class="num">Unpaid</th><th>Version</th></tr></thead><tbody>` +
    list.map((s) => `<tr class="click" data-id="${esc(s.shop_id)}">
      <td><b>${esc(s.name || "(no name)")}</b><div class="muted small">${esc(s.shop_id)}${s.phone ? " · " + esc(s.phone) : ""}</div></td>
      <td>${pill(s.status)}</td>
      <td><span class="pill ${s.online ? "online" : "offline"}">${s.online ? "Online" : esc(ago(s.last_seen))}</span></td>
      <td>${esc(PLAN[s.plan.plan_type] || s.plan.plan_type)}</td>
      <td class="num">${num(s.this_month.orders)}</td><td class="num">${num(s.this_month.bw_sides + s.this_month.color_sides)}</td>
      <td class="num">${rs(s.this_month.paid_paise)}</td><td class="num">${s.unpaid_paise ? rs(s.unpaid_paise) : "—"}</td>
      <td class="muted">${esc(s.version)}</td></tr>`).join("") + "</tbody>";
}
$("shopSearch").addEventListener("input", renderShops);
$("shopFilter").addEventListener("change", renderShops);
$("shopTable").addEventListener("click", (e) => { const tr = e.target.closest("tr[data-id]"); if (tr) location.hash = "shop/" + encodeURIComponent(tr.dataset.id); });

// ── shop detail ──
let currentShop = null;
async function loadShop(id) {
  const d = await api("/api/super/shops/" + encodeURIComponent(id));
  const s = d.shop; currentShop = s;
  $("sdName").textContent = s.name || s.shop_id;
  $("sdSub").textContent = [s.shop_id, s.phone, s.address].filter(Boolean).join(" · ");
  $("sdPills").innerHTML = pill(s.status) + `<span class="pill ${s.online ? "online" : "offline"}">${s.online ? "Online" : "Last seen " + esc(ago(s.last_seen))}</span>` +
    (s.mobile_link ? `<span class="pill online">4G link working</span>` : "");
  const tm = s.this_month;
  $("sdKpis").innerHTML = [
    kpi("Orders this month", num(tm.orders), `${num(tm.printed)} printed`),
    kpi("Sides printed", num(tm.bw_sides + tm.color_sides), `${num(tm.bw_sides)} B&W · ${num(tm.color_sides)} colour`),
    kpi("Shop sales", rs(tm.paid_paise), "paid this month"),
    kpi("Unpaid to you", s.unpaid_paise ? rs(s.unpaid_paise) : "—", s.message || ""),
  ].join("");
  barChart($("sdChart"), d.series, "orders", (v) => num(Math.round(v)));
  // plan form
  const p = s.plan;
  $("pfType").value = p.plan_type; $("pfMonthly").value = p.monthly_fee_paise / 100;
  $("pfBw").value = p.per_side_bw_paise / 100; $("pfColor").value = p.per_side_color_paise / 100; $("pfPct").value = p.commission_bp / 100;
  $("pfTrial").value = p.plan_type === "trial" ? Math.max(0, Math.ceil((p.trial_ends - Date.now() / 1000) / 86400)) : 30;
  $("pfOverride").value = s.override || ""; $("pfNotes").value = s.notes || ""; $("pfMsg").textContent = "";
  showPlanRows();
  // bills
  $("sdBills").innerHTML = d.bills.map((b) => `<div class="billrow">
      <div><b>${esc(b.period)}</b> <span class="pill ${esc(b.status)}">${esc(b.status === "due" ? "Unpaid" : b.status)}</span>
        ${b.claimed_ref && b.status === "due" ? `<span class="pill grace">Shop says paid · ${esc(b.claimed_ref)}</span>` : ""}</div>
      <div><b>${rs(b.amount_paise)}</b></div>
      <div class="lines">${(b.details.lines || []).map((l) => esc(l.label) + " = " + rs(l.paise)).join(" · ")} · due ${date(b.due_at)}${b.paid_at ? " · settled " + date(b.paid_at) : ""}</div>
      <div class="btnrow" style="grid-column:1/-1">${billButtons(b)}</div></div>`).join("") || `<div class="muted">No bills yet. The first bill is made after the first finished month outside the trial.</div>`;
  // facts
  const info = s.info || {}, st = info.settings || {};
  const printers = (info.printers || []).map((x) => `${esc(x.name)} <span class="muted">(${esc(x.status)}${x.role ? ", " + esc(x.role) : ""})</span>`).join("<br>") || "—";
  $("sdFacts").innerHTML = `
    <dt>Printers</dt><dd>${printers}</dd>
    <dt>Prices</dt><dd>B&amp;W ₹${esc(st.price_bw ?? "—")} · Colour ₹${esc(st.price_color ?? "—")}</dd>
    <dt>Payments</dt><dd>${esc([st.razorpay ? "Razorpay" : "", st.upi ? "UPI" : "", st.counter && st.counter !== "off" ? "Cash (" + st.counter + ")" : ""].filter(Boolean).join(", ") || "—")}</dd>
    <dt>2-sided</dt><dd>${esc(st.duplex_mode || "—")}</dd>
    <dt>Taking orders</dt><dd>${st.accepting_orders === false ? "No (paused by shop)" : "Yes"}</dd>
    <dt>Security</dt><dd>${st.two_step ? "2-step login on" : "2-step login off"} · ${st.virus_scan === false ? "virus scan off" : "virus scan on"}</dd>
    <dt>Printer now</dt><dd>${info.printer_problem ? "⚠ " + esc(info.printer_problem.name) + ": " + esc(info.printer_problem.status) + " (orders waiting)" : "OK"}</dd>
    <dt>App restarts</dt><dd>${esc(info.restarts ?? 0)} since last start-up</dd>
    <dt>Joined</dt><dd>${date(s.first_seen)}</dd>
    <dt>App version</dt><dd>${esc(s.version || "—")}</dd>`;
  // orders
  $("sdOrders").innerHTML = d.orders.length ? `<thead><tr><th>Token</th><th>Time</th><th>Status</th><th>Payment</th><th class="num">Files</th><th class="num">B&amp;W</th><th class="num">Colour</th><th class="num">Amount</th></tr></thead><tbody>` +
    d.orders.map((o) => `<tr><td>#${esc(o.token)}</td><td>${esc(new Date(o.created_at * 1000).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }))}</td>
      <td>${esc(o.status)}</td><td>${esc(o.pay_method)}${o.paid ? "" : " · unpaid"}</td><td class="num">${num(o.files)}</td>
      <td class="num">${num(o.bw_sides)}</td><td class="num">${num(o.color_sides)}</td><td class="num">${rs(o.amount_paise)}</td></tr>`).join("") + "</tbody>"
    : `<tr><td class="empty">No orders yet.</td></tr>`;
}
function billButtons(b) {
  const k = `data-shop="${esc(b.shop_id)}" data-period="${esc(b.period)}"`;
  if (b.status === "due") return `<button type="button" class="btn sm primary" data-bill="paid" ${k}>Mark paid</button><button type="button" class="btn sm ghost" data-bill="waive" ${k}>Waive</button>`;
  return `<button type="button" class="btn sm ghost" data-bill="reopen" ${k}>Reopen</button>`;
}
function showPlanRows() { document.querySelectorAll("#planForm [data-plan]").forEach((r) => (r.hidden = r.dataset.plan !== $("pfType").value)); }
$("pfType").addEventListener("change", showPlanRows);
$("planForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const t = $("pfType").value, body = { plan_type: t, override: $("pfOverride").value, notes: $("pfNotes").value };
  if (t === "monthly") body.monthly_fee_paise = Math.round($("pfMonthly").value * 100);
  if (t === "per_print") Object.assign(body, { per_side_bw_paise: Math.round($("pfBw").value * 100),
    per_side_color_paise: Math.round($("pfColor").value * 100), commission_bp: Math.round($("pfPct").value * 100) });
  if (t === "trial") body.trial_days_from_now = Number($("pfTrial").value || 0);
  try { await api("/api/super/shops/" + encodeURIComponent(currentShop.shop_id), { method: "POST", body: JSON.stringify(body) });
    toast("Saved. The shop picks it up within a minute."); loadShop(currentShop.shop_id); }
  catch (ex) { toast(ex.message, 5000); }
});
let deleteArmed = false;
$("sdDelete").addEventListener("click", async () => {
  if (!deleteArmed) { deleteArmed = true; $("sdDelete").textContent = "Tap again to remove for good"; setTimeout(() => { deleteArmed = false; $("sdDelete").textContent = "Remove this shop"; }, 4000); return; }
  try { await api("/api/super/shops/" + encodeURIComponent(currentShop.shop_id), { method: "DELETE" }); toast("Shop removed"); location.hash = "shops"; }
  catch (ex) { toast(ex.message); }
});

// bill actions (shop detail + bills page)
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-bill]"); if (!b) return;
  const body = { action: b.dataset.bill };
  b.disabled = true;
  try {
    await api(`/api/super/bills/${encodeURIComponent(b.dataset.shop)}/${encodeURIComponent(b.dataset.period)}`, { method: "POST", body: JSON.stringify(body) });
    toast({ paid: "Marked paid", waive: "Bill waived", reopen: "Bill reopened" }[body.action]);
    route();
  } catch (ex) { toast(ex.message); b.disabled = false; }
});

// ── bills ──
async function loadBills() {
  const d = await api("/api/super/bills?status=" + encodeURIComponent($("billFilter").value));
  const now = d.now, grace = d.grace_days * 86400;
  $("billTable").innerHTML = d.bills.length ? `<thead><tr><th>Shop</th><th>Month</th><th class="num">Amount</th><th>Status</th><th>Due</th><th></th></tr></thead><tbody>` +
    d.bills.map((b) => {
      const late = b.status === "due" && now > b.due_at;
      const paused = b.status === "due" && now > b.due_at + grace;
      return `<tr><td><a href="#shop/${encodeURIComponent(b.shop_id)}"><b>${esc(b.name || b.shop_id)}</b></a><div class="muted small">${esc(b.shop_id)}</div></td>
        <td>${esc(b.period)}</td><td class="num"><b>${rs(b.amount_paise)}</b></td>
        <td><span class="pill ${paused ? "suspended" : late ? "grace" : esc(b.status)}">${paused ? "Shop paused" : late ? "Overdue" : esc(b.status === "due" ? "Unpaid" : b.status)}</span>
          ${b.claimed_ref && b.status === "due" ? `<span class="pill grace">Says paid · ${esc(b.claimed_ref)}</span>` : ""}</td>
        <td>${date(b.due_at)}</td><td><div class="btnrow">${billButtons(b)}</div></td></tr>`;
    }).join("") + "</tbody>" : `<tr><td class="empty">No bills here.</td></tr>`;
}
$("billFilter").addEventListener("change", () => loadBills().catch((ex) => toast(ex.message)));

// ── settings ──
const SET_MAP = { s_monthly: ["default_monthly_fee_paise", 100], s_bw: ["default_per_side_bw_paise", 100], s_color: ["default_per_side_color_paise", 100], s_pct: ["default_commission_bp", 100] };
async function loadSettings() {
  const s = await api("/api/super/settings");
  ["upi_id", "upi_name", "trial_days", "default_plan_type", "bill_due_days", "grace_days", "announcement"].forEach((k) => ($("s_" + k).value = s[k] ?? ""));
  Object.entries(SET_MAP).forEach(([id, [k, div]]) => ($(id).value = Number(s[k] || 0) / div));
  $("setMsg").textContent = "";
  try { const ss = await (await fetch("/api/super/session")).json(); $("tsState").textContent = ss.two_step ? "On" : "Off"; } catch {}
}
$("tsMake").addEventListener("click", async () => {
  try { const r = await api("/api/super/two-step-setup");
    $("tsQr").src = r.qr; $("tsKey").textContent = r.secret; $("tsBox").hidden = false; }
  catch (ex) { toast(ex.message); }
});
$("setForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = {};
  ["upi_id", "upi_name", "trial_days", "default_plan_type", "bill_due_days", "grace_days", "announcement"].forEach((k) => (body[k] = $("s_" + k).value));
  Object.entries(SET_MAP).forEach(([id, [k, mul]]) => (body[k] = Math.round(Number($(id).value || 0) * mul)));
  try { await api("/api/super/settings", { method: "POST", body: JSON.stringify(body) }); $("setMsg").textContent = "Saved"; toast("Settings saved"); }
  catch (ex) { toast(ex.message, 5000); }
});

// ── boot ──
(async () => {
  try { const s = await (await fetch("/api/super/session")).json(); if (s.logged_in) return start(); } catch {}
  showLogin();
})();
setInterval(() => { if (!$("shell").hidden && !document.hidden && (location.hash || "#overview") === "#overview") loadOverview().catch(() => {}); }, 60000);
