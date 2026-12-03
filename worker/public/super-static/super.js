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
const when = (ts) => ts ? new Date(ts * 1000).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—";
const STATUS = { trial: "Trial", active: "Active", bill_due: "Bill due", grace: "Overdue", suspended: "Paused" };
const PLAN = { trial: "Free trial", per_print: "Per print", monthly: "Monthly", free: "Free" };
const RANK = { viewer: 1, staff: 2, owner: 3 };
let ME = { username: "", name: "", role: "viewer" };
let SESSION = {};
const can = (role) => (RANK[ME.role] || 0) >= RANK[role];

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
  try {
    await api("/api/super/login", { method: "POST", body: JSON.stringify({ username: $("username").value.trim(),
      password: $("password").value, code: $("code").value.trim() }) });
    $("password").value = ""; $("code").value = ""; start();
  } catch (ex) {
    if (ex.message === "totp_required") { $("code").hidden = false; $("code").focus(); ex.message = "Enter the 6-digit code from your authenticator app."; }
    $("loginErr").textContent = ex.message; $("loginErr").hidden = false;
  }
});
$("logout").addEventListener("click", async () => { await api("/api/super/logout", { method: "POST" }).catch(() => {}); showLogin(); });

// ── routing ──
const VIEWS = { overview: loadOverview, shops: loadShops, shop: (a) => loadShop(decodeURIComponent(a || "")), bills: loadBills,
  updates: loadUpdates,
  activity: loadAudit, team: loadTeam, settings: loadSettings, account: loadAccount };
function route() {
  const h = (location.hash || "#overview").slice(1);
  const [view, arg] = h.split("/");
  let v = view in VIEWS ? view : "overview";
  const link = document.querySelector(`#nav a[data-view="${v === "shop" ? "shops" : v}"]`);
  if (link && link.dataset.min && !can(link.dataset.min)) v = "overview";
  document.querySelectorAll(".view").forEach((s) => (s.hidden = s.id !== "v-" + v));
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("on", a.dataset.view === (v === "shop" ? "shops" : v)));
  VIEWS[v](arg).catch((ex) => toast(ex.message, 5000));
}
window.addEventListener("hashchange", route);
function applyRole() {
  document.querySelectorAll("[data-min]").forEach((el) => (el.hidden = !can(el.dataset.min)));
  $("meName").textContent = ME.name || ME.username;
  $("meRole").textContent = { owner: "Owner", staff: "Staff", viewer: "Viewer" }[ME.role] || ME.role;
  $("twoStepBanner").hidden = !!SESSION.two_step;
}
async function start() {
  SESSION = await (await fetch("/api/super/session")).json();
  ME = SESSION.me || ME;
  $("login").hidden = true; $("shell").hidden = false;
  applyRole(); route();
}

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
const verPill = (s) => s.outdated ? `<span class="pill grace" title="Older than the newest version">old ${esc(s.version || "?")}</span>` : esc(s.version);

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
    kpi("Old app version", num(d.shops.outdated), d.latest_version ? `newest is ${esc(d.latest_version)}` : "set the newest in Settings"),
  ].join("");
  barChart($("chartOrders"), d.series, "orders", (v) => num(Math.round(v)));
  barChart($("chartSales"), d.series, "paid_paise", (v) => "₹" + num(Math.round(v / 100)));
  const rows = [
    ...d.claimed.map((s) => `<div class="attnrow"><span><b>${esc(s.name || s.shop_id)}</b> says they paid ${rs(s.unpaid_paise)}</span><a class="btn sm" href="#bills">Check &amp; mark paid</a></div>`),
    ...d.attention.map((s) => `<div class="attnrow"><span><b>${esc(s.name || s.shop_id)}</b> ${s.outdated ? `<span class="pill grace">old app ${esc(s.version || "?")}</span>` : ""}
      ${s.status === "grace" || s.status === "suspended" ? pill(s.status) : ""} <span class="muted">${esc(s.status === "grace" || s.status === "suspended" ? s.message : "Needs the new app version")}</span></span>
      <a class="btn sm" href="#shop/${encodeURIComponent(s.shop_id)}">Open</a></div>`),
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
    if (f === "outdated") return s.outdated;
    return !f || s.status === f;
  });
  if (!list.length) { $("shopTable").innerHTML = `<tr><td class="empty">${shopsCache.length ? "No shops match." : "No shops yet. They appear here the first time QR Print Shop runs on a shop PC."}</td></tr>`; return; }
  $("shopTable").innerHTML = `<thead><tr><th>Shop</th><th>Status</th><th>Seen</th><th>Plan</th><th class="num">Orders (month)</th><th class="num">Sides</th><th class="num">Sales</th><th class="num">Unpaid</th><th>App version</th></tr></thead><tbody>` +
    list.map((s) => `<tr class="click" data-id="${esc(s.shop_id)}">
      <td><b>${esc(s.name || "(no name)")}</b><div class="muted small">${esc(s.shop_id)}${s.phone ? " · " + esc(s.phone) : ""}</div></td>
      <td>${pill(s.status)}</td>
      <td><span class="pill ${s.online ? "online" : "offline"}">${s.online ? "Online" : esc(ago(s.last_seen))}</span></td>
      <td>${esc(PLAN[s.plan.plan_type] || s.plan.plan_type)}</td>
      <td class="num">${num(s.this_month.orders)}</td><td class="num">${num(s.this_month.bw_sides + s.this_month.color_sides)}</td>
      <td class="num">${rs(s.this_month.paid_paise)}</td><td class="num">${s.unpaid_paise ? rs(s.unpaid_paise) : "—"}</td>
      <td>${verPill(s)}</td></tr>`).join("") + "</tbody>";
}
$("shopSearch").addEventListener("input", renderShops);
$("shopFilter").addEventListener("change", renderShops);
$("shopTable").addEventListener("click", (e) => { const tr = e.target.closest("tr[data-id]"); if (tr) location.hash = "shop/" + encodeURIComponent(tr.dataset.id); });

// ── reminders (WhatsApp / SMS open with the message ready; you press send) ──
function phoneIntl(p) {
  let d = String(p || "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10) d = "91" + d;
  return d.length >= 11 ? d : "";
}
function reminderText(b, upiId) {
  const link = location.origin + b.invoice_path;
  return `Namaste ${b.name || b.shop_id}, your QR Print Shop bill for ${b.period} is ${rs(b.amount_paise)}` +
    ` (due ${date(b.due_at)}).` + (upiId ? ` Please pay by UPI to ${upiId}.` : "") +
    ` Invoice: ${link} - Thank you.`;
}
function billButtons(b, upiId) {
  const k = `data-shop="${esc(b.shop_id)}" data-period="${esc(b.period)}"`;
  const inv = `<a class="btn sm" href="${esc(b.invoice_path)}" target="_blank" rel="noopener">${b.status === "paid" ? "Receipt" : "Invoice"}</a>`;
  if (b.status !== "due") return inv + (can("staff") ? `<button type="button" class="btn sm ghost" data-bill="reopen" ${k}>Reopen</button>` : "");
  const phone = phoneIntl(b.phone);
  const text = encodeURIComponent(reminderText(b, upiId));
  const remind = phone ? `<a class="btn sm" data-remind="whatsapp" ${k} target="_blank" rel="noopener" href="https://wa.me/${phone}?text=${text}">WhatsApp</a>
      <a class="btn sm" data-remind="sms" ${k} href="sms:+${phone}?body=${text}">SMS</a>` : `<span class="muted small">no phone</span>`;
  const staff = can("staff") ? `<button type="button" class="btn sm primary" data-bill="paid" ${k}>Mark paid</button>
      <button type="button" class="btn sm" data-edit="1" ${k} data-amount="${b.amount_paise}">Edit amount</button>
      <button type="button" class="btn sm ghost" data-bill="waive" ${k}>Waive</button>` : "";
  return staff + inv + remind;
}
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-remind]"); if (!a) return;
  api(`/api/super/bills/${encodeURIComponent(a.dataset.shop)}/${encodeURIComponent(a.dataset.period)}`,
    { method: "POST", body: JSON.stringify({ action: "reminded", via: a.dataset.remind }) }).catch(() => {});
});

// ── shop detail ──
let currentShop = null;
async function loadShop(id) {
  const d = await api("/api/super/shops/" + encodeURIComponent(id));
  const s = d.shop; currentShop = s;
  $("sdName").textContent = s.name || s.shop_id;
  $("sdSub").textContent = [s.shop_id, s.phone, s.address].filter(Boolean).join(" · ");
  $("sdPills").innerHTML = pill(s.status) + `<span class="pill ${s.online ? "online" : "offline"}">${s.online ? "Online" : "Last seen " + esc(ago(s.last_seen))}</span>` +
    (s.mobile_link ? `<span class="pill online">4G link working</span>` : "") +
    (s.outdated ? `<span class="pill grace">old app ${esc(s.version || "?")}</span>` : "");
  const tm = s.this_month;
  $("sdKpis").innerHTML = [
    kpi("Orders this month", num(tm.orders), `${num(tm.printed)} printed`),
    kpi("Sides printed", num(tm.bw_sides + tm.color_sides), `${num(tm.bw_sides)} B&W · ${num(tm.color_sides)} colour`),
    kpi("Shop sales", rs(tm.paid_paise), "paid this month"),
    kpi("Unpaid to you", s.unpaid_paise ? rs(s.unpaid_paise) : "—", s.message || ""),
  ].join("");
  barChart($("sdChart"), d.series, "orders", (v) => num(Math.round(v)));
  const p = s.plan;
  $("pfType").value = p.plan_type; $("pfMonthly").value = p.monthly_fee_paise / 100;
  $("pfBw").value = p.per_side_bw_paise / 100; $("pfColor").value = p.per_side_color_paise / 100; $("pfPct").value = p.commission_bp / 100;
  $("pfTrial").value = p.plan_type === "trial" ? Math.max(0, Math.ceil((p.trial_ends - Date.now() / 1000) / 86400)) : 30;
  $("pfOverride").value = s.override || ""; $("pfNotes").value = s.notes || ""; $("pfMsg").textContent = "";
  $("pfPilot").checked = s.channel === "beta";
  $("planForm").querySelectorAll("input,select,textarea").forEach((el) => (el.disabled = !can("staff")));
  showPlanRows();
  $("sdBills").innerHTML = d.bills.map((b) => {
    b.name = s.name; b.phone = s.phone;
    const adj = b.original_amount_paise != null && Number(b.original_amount_paise) !== Number(b.amount_paise);
    return `<div class="billrow">
      <div><b>${esc(b.period)}</b> <span class="pill ${esc(b.status)}">${esc(b.status === "due" ? "Unpaid" : b.status)}</span>
        ${b.claimed_ref && b.status === "due" ? `<span class="pill grace">Shop says paid · ${esc(b.claimed_ref)}</span>` : ""}</div>
      <div><b>${rs(b.amount_paise)}</b>${adj ? ` <span class="muted small">(was ${rs(b.original_amount_paise)})</span>` : ""}</div>
      <div class="lines">${(b.details.lines || []).map((l) => esc(l.label) + " = " + rs(l.paise)).join(" · ")} · due ${date(b.due_at)}${b.paid_at ? " · settled " + date(b.paid_at) : ""}${b.note ? " · " + esc(b.note) : ""}</div>
      <div class="btnrow" style="grid-column:1/-1">${billButtons(b, d.upi_id)}</div></div>`;
  }).join("") || `<div class="muted">No bills yet. The first bill is made after the first finished month outside the trial.</div>`;
  const info = s.info || {}, st = info.settings || {};
  const printers = (info.printers || []).map((x) => `${esc(x.name)} <span class="muted">(${esc(x.status)}${x.role ? ", " + esc(x.role) : ""})</span>`).join("<br>") || "—";
  $("sdFacts").innerHTML = `
    <dt>Printers</dt><dd>${printers}</dd>
    <dt>Prices</dt><dd>B&amp;W ₹${esc(st.price_bw ?? "—")} · Colour ₹${esc(st.price_color ?? "—")}</dd>
    <dt>Payments</dt><dd>${esc([st.razorpay ? "Razorpay" : "", st.zoho ? "Zoho" : "", st.upi ? "UPI" : "", st.counter && st.counter !== "off" ? "Cash (" + st.counter + ")" : ""].filter(Boolean).join(", ") || "—")}</dd>
    <dt>2-sided</dt><dd>${esc(st.duplex_mode || "—")}</dd>
    <dt>Taking orders</dt><dd>${st.accepting_orders === false ? "No (paused by shop)" : "Yes"}</dd>
    <dt>Security</dt><dd>${st.two_step ? "2-step login on" : "2-step login off"} · ${st.virus_scan === false ? "virus scan off" : "virus scan on"}</dd>
    <dt>Printer now</dt><dd>${info.printer_problem ? "⚠ " + esc(info.printer_problem.name) + ": " + esc(info.printer_problem.status) + " (orders waiting)" : "OK"}</dd>
    <dt>App restarts</dt><dd>${esc(info.restarts ?? 0)} since last start-up</dd>
    <dt>Joined</dt><dd>${date(s.first_seen)}</dd>
    <dt>App version</dt><dd>${verPill(s) || "—"}</dd>`;
  $("sdOrders").innerHTML = d.orders.length ? `<thead><tr><th>Token</th><th>Time</th><th>Status</th><th>Payment</th><th class="num">Files</th><th class="num">B&amp;W</th><th class="num">Colour</th><th class="num">Amount</th></tr></thead><tbody>` +
    d.orders.map((o) => `<tr><td>#${esc(o.token)}</td><td>${esc(when(o.created_at))}</td>
      <td>${esc(o.status)}</td><td>${esc(o.pay_method)}${o.paid ? "" : " · unpaid"}</td><td class="num">${num(o.files)}</td>
      <td class="num">${num(o.bw_sides)}</td><td class="num">${num(o.color_sides)}</td><td class="num">${rs(o.amount_paise)}</td></tr>`).join("") + "</tbody>"
    : `<tr><td class="empty">No orders yet.</td></tr>`;
}
function showPlanRows() { document.querySelectorAll("#planForm [data-plan]").forEach((r) => (r.hidden = r.dataset.plan !== $("pfType").value)); }
$("pfType").addEventListener("change", showPlanRows);
$("planForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const t = $("pfType").value, body = { plan_type: t, override: $("pfOverride").value, notes: $("pfNotes").value,
    channel: $("pfPilot").checked ? "beta" : "stable" };
  if (t === "monthly") body.monthly_fee_paise = Math.round($("pfMonthly").value * 100);
  if (t === "per_print") Object.assign(body, { per_side_bw_paise: Math.round($("pfBw").value * 100),
    per_side_color_paise: Math.round($("pfColor").value * 100), commission_bp: Math.round($("pfPct").value * 100) });
  if (t === "trial") body.trial_days_from_now = Number($("pfTrial").value || 0);
  try { await api("/api/super/shops/" + encodeURIComponent(currentShop.shop_id), { method: "POST", body: JSON.stringify(body) });
    toast("Saved. The shop picks it up within 5 minutes."); loadShop(currentShop.shop_id); }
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
  if (body.action === "paid") body.ref = prompt("UPI reference / UTR (optional):", "") ?? "";
  b.disabled = true;
  try {
    await api(`/api/super/bills/${encodeURIComponent(b.dataset.shop)}/${encodeURIComponent(b.dataset.period)}`, { method: "POST", body: JSON.stringify(body) });
    toast({ paid: "Marked paid", waive: "Bill waived", reopen: "Bill reopened" }[body.action]);
    route();
  } catch (ex) { toast(ex.message); b.disabled = false; }
});
let editing = null;
document.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-edit]"); if (!b) return;
  editing = { shop: b.dataset.shop, period: b.dataset.period };
  $("emSub").textContent = `${b.dataset.shop} · ${b.dataset.period} · now ${rs(b.dataset.amount)}`;
  $("emAmount").value = (Number(b.dataset.amount) / 100).toFixed(2); $("emNote").value = "";
  $("editModal").hidden = false; $("emAmount").focus();
});
$("emCancel").addEventListener("click", () => ($("editModal").hidden = true));
$("editForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api(`/api/super/bills/${encodeURIComponent(editing.shop)}/${encodeURIComponent(editing.period)}`, { method: "POST",
      body: JSON.stringify({ action: "edit", amount_paise: Math.round(Number($("emAmount").value) * 100), note: $("emNote").value.trim() }) });
    $("editModal").hidden = true; toast("Bill amount changed"); route();
  } catch (ex) { toast(ex.message, 5000); }
});

// ── bills ──
async function loadBills() {
  const d = await api("/api/super/bills?status=" + encodeURIComponent($("billFilter").value));
  const now = d.now, grace = d.grace_days * 86400;
  $("billTable").innerHTML = d.bills.length ? `<thead><tr><th>Shop</th><th>Month</th><th class="num">Amount</th><th>Status</th><th>Due</th><th></th></tr></thead><tbody>` +
    d.bills.map((b) => {
      const late = b.status === "due" && now > b.due_at;
      const paused = b.status === "due" && now > b.due_at + grace;
      const adj = b.original_amount_paise != null && Number(b.original_amount_paise) !== Number(b.amount_paise);
      return `<tr><td><a href="#shop/${encodeURIComponent(b.shop_id)}"><b>${esc(b.name || b.shop_id)}</b></a><div class="muted small">${esc(b.shop_id)}</div></td>
        <td>${esc(b.period)}</td><td class="num"><b>${rs(b.amount_paise)}</b>${adj ? `<div class="muted small">was ${rs(b.original_amount_paise)}</div>` : ""}</td>
        <td><span class="pill ${paused ? "suspended" : late ? "grace" : esc(b.status)}">${paused ? "Shop paused" : late ? "Overdue" : esc(b.status === "due" ? "Unpaid" : b.status)}</span>
          ${b.claimed_ref && b.status === "due" ? `<span class="pill grace">Says paid · ${esc(b.claimed_ref)}</span>` : ""}</td>
        <td>${date(b.due_at)}</td><td><div class="btnrow">${billButtons(b, d.upi_id)}</div></td></tr>`;
    }).join("") + "</tbody>" : `<tr><td class="empty">No bills here.</td></tr>`;
}
$("billFilter").addEventListener("change", () => loadBills().catch((ex) => toast(ex.message)));

// ── app updates ──
async function loadUpdates(refresh) {
  const d = await api("/api/super/releases" + (refresh === true ? "?refresh=1" : ""));
  $("dlLink").textContent = location.origin + "/download";
  $("relRepo").textContent = "from github.com/" + d.repo;
  $("relChecked").textContent = (d.error ? "GitHub: " + d.error + " · " : "") + (d.checked_at ? "checked " + ago(d.checked_at) : "");
  const count = {};
  d.shops.forEach((s) => (count[s.version] = (count[s.version] || 0) + 1));
  $("relTable").innerHTML = d.releases.length ? `<thead><tr><th>Version</th><th>Published</th><th>Shops on it</th><th>What's new</th><th></th></tr></thead><tbody>` +
    d.releases.map((r, i) => `<tr><td><b>${esc(r.version)}</b> ${r.version === d.stable ? `<span class="pill active">all shops</span>` : i === 0 ? `<span class="pill trial">pilots</span>` : ""}</td>
      <td>${esc(r.published_at ? new Date(r.published_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "")}</td>
      <td class="num">${num(count[r.version] || 0)}</td>
      <td class="muted" style="white-space:normal;max-width:380px">${esc(r.notes)}</td>
      <td>${r.version !== d.stable && can("owner") ? `<button class="btn sm primary" data-promote="${esc(r.version)}">Send to all shops</button>` : ""}
        <a class="btn sm" href="${esc(r.url)}">Download</a></td></tr>`).join("") + "</tbody>"
    : `<tr><td class="empty">No version published yet. Publishing a version tag on GitHub builds and publishes one.</td></tr>`;
  const vs = Object.keys(count).sort((a, b) => (a < b ? 1 : -1));
  $("relShops").innerHTML = d.shops.length ? `<thead><tr><th>Shop</th><th>Version</th><th>Group</th><th>Seen</th></tr></thead><tbody>` +
    d.shops.map((s) => `<tr class="click" data-id="${esc(s.shop_id)}"><td><b>${esc(s.name || s.shop_id)}</b><div class="muted small">${esc(s.shop_id)}</div></td>
      <td>${esc(s.version || "?")} ${d.stable && s.version !== d.stable ? `<span class="pill grace">not ${esc(d.stable)}</span>` : ""}</td>
      <td>${s.channel === "beta" ? `<span class="pill trial">pilot</span>` : "all"}</td>
      <td><span class="pill ${s.online ? "online" : "offline"}">${s.online ? "Online" : esc(ago(s.last_seen))}</span></td></tr>`).join("") + "</tbody>"
    : `<tr><td class="empty">No shops yet.</td></tr>`;
  void vs;
}
$("relRefresh").addEventListener("click", () => loadUpdates(true).catch((ex) => toast(ex.message, 5000)));
$("dlCopy").addEventListener("click", async () => { try { await navigator.clipboard.writeText($("dlLink").textContent); toast("Link copied"); } catch { toast("Select the link and copy it"); } });
$("relShops").addEventListener("click", (e) => { const tr = e.target.closest("tr[data-id]"); if (tr) location.hash = "shop/" + encodeURIComponent(tr.dataset.id); });
$("relTable").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-promote]"); if (!b) return;
  if (!confirm(`Send version ${b.dataset.promote} to ALL shops? Each shop gets "Update now" (or installs by itself when idle).`)) return;
  try { await api("/api/super/releases/promote", { method: "POST", body: JSON.stringify({ version: b.dataset.promote }) });
    toast("Sent to all shops. They pick it up within 5 minutes."); loadUpdates(); }
  catch (ex) { toast(ex.message, 6000); }
});

// ── activity ──
const ACTIONS = { login: "Signed in", login_failed: "Failed sign-in", logout: "Signed out", logout_all_devices: "Signed out on all devices",
  logout_everyone: "Signed everyone out", shop_changed: "Changed shop", shop_removed: "Removed shop", bill_paid: "Marked bill paid",
  bill_waive: "Waived bill", bill_reopen: "Reopened bill", bill_edit: "Changed bill amount", bill_reminder: "Sent reminder",
  bill_paid_online: "Shop paid bill online", settings_changed: "Changed settings", admin_added: "Added team member",
  admin_changed: "Changed team member", admin_removed: "Removed team member", two_step_on: "Turned on 2-step",
  two_step_off: "Turned off 2-step", password_changed: "Changed password", export: "Downloaded CSV",
  release_to_all: "Sent version to all shops" };
async function loadAudit() {
  const ev = (await api("/api/super/audit?limit=300")).events;
  $("auditTable").innerHTML = ev.length ? `<thead><tr><th>When</th><th>Who</th><th>What</th><th>On</th><th>Details</th><th>From</th></tr></thead><tbody>` +
    ev.map((e) => `<tr><td>${esc(when(e.at))}</td><td><b>${esc(e.username)}</b></td>
      <td>${e.action === "login_failed" ? `<span class="pill suspended">${esc(ACTIONS[e.action])}</span>` : esc(ACTIONS[e.action] || e.action)}</td>
      <td>${esc(e.target)}</td><td class="muted" style="white-space:normal;max-width:360px">${esc(e.detail)}</td><td class="muted small">${esc(e.ip)}</td></tr>`).join("") + "</tbody>"
    : `<tr><td class="empty">Nothing yet.</td></tr>`;
}

// ── team ──
async function loadTeam() {
  const d = await api("/api/super/admins");
  const rows = [`<tr><td><b>owner</b><div class="muted small">You</div></td><td>Owner</td><td><span class="pill active">Active</span></td>
    <td>${SESSION.two_step ? "On" : "<span class='pill grace'>Off</span>"}</td><td class="num">${d.owner_sessions}</td><td>—</td><td></td></tr>`];
  for (const a of d.admins) {
    rows.push(`<tr data-user="${esc(a.username)}"><td><b>${esc(a.username)}</b><div class="muted small">${esc(a.name)}</div></td>
      <td><select data-act="role"><option value="staff" ${a.role === "staff" ? "selected" : ""}>Staff</option><option value="viewer" ${a.role === "viewer" ? "selected" : ""}>Viewer</option></select></td>
      <td>${a.active ? `<span class="pill active">Active</span>` : `<span class="pill suspended">Disabled</span>`}</td>
      <td>${a.two_step ? "On" : "Off"}</td><td class="num">${a.sessions}</td><td>${a.last_login ? esc(when(a.last_login)) : "never"}</td>
      <td><div class="btnrow">
        <button type="button" class="btn sm" data-act="active">${a.active ? "Disable" : "Enable"}</button>
        <button type="button" class="btn sm" data-act="password">New password</button>
        ${a.two_step ? `<button type="button" class="btn sm" data-act="reset_two_step">Reset 2-step</button>` : ""}
        <button type="button" class="btn sm" data-act="logout">Sign out</button>
        <button type="button" class="btn sm ghost bad" data-act="delete">Remove</button></div></td></tr>`);
  }
  $("teamTable").innerHTML = `<thead><tr><th>Person</th><th>Role</th><th>Status</th><th>2-step</th><th class="num">Signed in</th><th>Last sign-in</th><th></th></tr></thead><tbody>${rows.join("")}</tbody>`;
  $("teamTable").dataset.admins = JSON.stringify(d.admins.map((a) => [a.username, a.active]));
}
$("teamTable").addEventListener("change", async (e) => {
  const sel = e.target.closest("select[data-act='role']"); if (!sel) return;
  const u = sel.closest("tr").dataset.user;
  try { await api("/api/super/admins/" + encodeURIComponent(u), { method: "POST", body: JSON.stringify({ role: sel.value }) }); toast("Role changed"); }
  catch (ex) { toast(ex.message); loadTeam(); }
});
$("teamTable").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-act]"); if (!b) return;
  const u = b.closest("tr").dataset.user, act = b.dataset.act;
  const active = Object.fromEntries(JSON.parse($("teamTable").dataset.admins || "[]"))[u];
  let body = {};
  if (act === "active") body = { active: !active };
  if (act === "logout") body = { logout: true };
  if (act === "reset_two_step") body = { reset_two_step: true };
  if (act === "password") {
    const pw = prompt(`New password for ${u} (10+ characters). Tell them in person:`, "");
    if (!pw) return; body = { password: pw };
  }
  try {
    if (act === "delete") {
      if (!confirm(`Remove ${u}? They can't sign in any more.`)) return;
      await api("/api/super/admins/" + encodeURIComponent(u), { method: "DELETE" });
    } else {
      await api("/api/super/admins/" + encodeURIComponent(u), { method: "POST", body: JSON.stringify(body) });
    }
    toast("Done"); loadTeam();
  } catch (ex) { toast(ex.message, 5000); }
});
$("teamForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/super/admins", { method: "POST", body: JSON.stringify({ username: $("tmUser").value.trim(), name: $("tmName").value.trim(),
      role: $("tmRole").value, password: $("tmPass").value }) });
    ["tmUser", "tmName", "tmPass"].forEach((id) => ($(id).value = ""));
    toast("Added"); loadTeam();
  } catch (ex) { toast(ex.message, 5000); }
});

// ── settings ──
const SET_MAP = { s_monthly: ["default_monthly_fee_paise", 100], s_bw: ["default_per_side_bw_paise", 100], s_color: ["default_per_side_color_paise", 100], s_pct: ["default_commission_bp", 100] };
const SET_TEXT = ["upi_id", "upi_name", "trial_days", "default_plan_type", "bill_due_days", "grace_days", "announcement",
  "biz_name", "biz_address", "biz_phone", "biz_gstin", "latest_version", "update_url", "update_sha256", "update_notes", "auto_update"];
async function loadSettings() {
  const s = await api("/api/super/settings");
  SET_TEXT.forEach((k) => ($("s_" + k).value = s[k] ?? ""));
  Object.entries(SET_MAP).forEach(([id, [k, div]]) => ($(id).value = Number(s[k] || 0) / div));
  $("setMsg").textContent = "";
  $("updHint").textContent = s.latest_version ? `Shops older than ${s.latest_version} are marked "old" and offered the update.` : "";
}
$("setForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = {};
  SET_TEXT.forEach((k) => (body[k] = $("s_" + k).value));
  Object.entries(SET_MAP).forEach(([id, [k, mul]]) => (body[k] = Math.round(Number($(id).value || 0) * mul)));
  try { await api("/api/super/settings", { method: "POST", body: JSON.stringify(body) }); $("setMsg").textContent = "Saved"; toast("Settings saved"); loadSettings(); }
  catch (ex) { toast(ex.message, 5000); }
});

// ── my account ──
async function loadAccount() {
  SESSION = await (await fetch("/api/super/session")).json();
  applyRole();
  const owner = ME.username === "owner";
  $("tsState").textContent = SESSION.two_step ? "On" : "Off";
  $("tsOff").hidden = !!SESSION.two_step; $("tsOn").hidden = !SESSION.two_step;
  $("tsOffRow").hidden = !!SESSION.two_step_in_cloudflare && owner;
  $("tsCloudNote").hidden = !(SESSION.two_step_in_cloudflare && owner);
  $("tsBox").hidden = true;
  $("pwOwnerNote").hidden = !owner; $("pwRow").hidden = owner; $("pwBtn").hidden = owner;
}
let pendingSecret = "";
$("tsMake").addEventListener("click", async () => {
  try { const r = await api("/api/super/two-step-setup"); pendingSecret = r.secret;
    $("tsQr").src = r.qr; $("tsKey").textContent = r.secret; $("tsBox").hidden = false; $("tsCode").focus(); }
  catch (ex) { toast(ex.message); }
});
$("tsConfirm").addEventListener("click", async () => {
  try { await api("/api/super/two-step", { method: "POST", body: JSON.stringify({ secret: pendingSecret, code: $("tsCode").value.trim() }) });
    $("tsCode").value = ""; toast("2-step login is on"); loadAccount(); }
  catch (ex) { toast(ex.message, 6000); }
});
$("tsTurnOff").addEventListener("click", async () => {
  try { await api("/api/super/two-step", { method: "POST", body: JSON.stringify({ off: true, password: $("tsPass").value }) });
    $("tsPass").value = ""; toast("2-step login is off"); loadAccount(); }
  catch (ex) { toast(ex.message, 5000); }
});
$("pwForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try { await api("/api/super/me/password", { method: "POST", body: JSON.stringify({ current: $("pwCur").value, new: $("pwNew").value }) });
    $("pwCur").value = $("pwNew").value = ""; toast("Password changed. Other devices were signed out."); }
  catch (ex) { toast(ex.message, 5000); }
});
$("logoutAll").addEventListener("click", async () => {
  if (!confirm("Sign out on all your devices, including this one?")) return;
  await api("/api/super/logout-all", { method: "POST", body: JSON.stringify({}) }).catch(() => {}); showLogin();
});
$("logoutEveryone").addEventListener("click", async () => {
  if (!confirm("Sign out EVERY team member and you, on all devices?")) return;
  await api("/api/super/logout-all", { method: "POST", body: JSON.stringify({ everyone: true }) }).catch(() => {}); showLogin();
});

// ── boot ──
(async () => {
  try { const s = await (await fetch("/api/super/session")).json(); if (s.logged_in) return start(); } catch {}
  showLogin();
})();
setInterval(() => { if (!$("shell").hidden && !document.hidden && (location.hash || "#overview") === "#overview") loadOverview().catch(() => {}); }, 60000);
