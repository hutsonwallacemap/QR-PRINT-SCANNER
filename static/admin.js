"use strict";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const rupees = (p) => "₹" + (p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const timeOf = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

let state = null;
let rev = -1;
let ordersCache = [];
let seenAttention = new Set();
let soundOn = localStorage.getItem("qp_sound") !== "off";
let pollTimer = null;
let firstLoad = true;

function toast(msg, ms = 3000) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => (t.hidden = true), ms);
}

async function api(path, opts = {}) {
  const headers = { "X-Admin": "1" };
  if (opts.body && !(opts.body instanceof FormData)) headers["Content-Type"] = "application/json";
  const res = await fetch(path, { ...opts, headers: { ...headers, ...(opts.headers || {}) }, credentials: "same-origin" });
  let data = null;
  try { data = await res.json(); } catch {}
  if (res.status === 401 && !path.includes("/login") && !path.includes("/pin")) { showAuth(); throw new Error("Please log in"); }
  if (!res.ok) throw new Error((data && typeof data.detail === "string" && data.detail) || `Error ${res.status}`);
  return data;
}

// ── auth ──
let authMode = "login";
async function boot() {
  const s = await api("/api/admin/session");
  if (s.logged_in) return startApp();
  showAuth(s);
}
async function showAuth(s) {
  stopPolling();
  s = s || await api("/api/admin/session").catch(() => ({ pin_set: true }));
  $("app").hidden = true; $("authView").hidden = false;
  if (!s.pin_set) {
    authMode = "setup";
    $("authTitle").textContent = "Welcome! Create your shop PIN";
    $("authHelp").textContent = s.local
      ? "This PIN protects your dashboard, prices and payment settings. Choose 4-12 digits."
      : "Open this page on the shop computer itself (http://localhost:8500/admin) to create the PIN.";
    $("pin2").hidden = false; $("authBtn").textContent = "Create PIN";
    $("authBtn").disabled = !s.local;
  } else {
    authMode = "login";
    $("authTitle").textContent = s.shop_name || "Shop login";
    $("authHelp").textContent = "Enter your shop PIN.";
    $("pin2").hidden = true; $("authBtn").textContent = "Log in";
  }
  $("pin").focus();
}
$("authForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("authErr"); err.hidden = true;
  const pin = $("pin").value.trim();
  try {
    if (authMode === "setup") {
      if (pin !== $("pin2").value.trim()) throw new Error("The two PINs don't match.");
      await api("/api/admin/setup", { method: "POST", body: JSON.stringify({ pin }) });
    } else {
      try {
        await api("/api/admin/login", { method: "POST", body: JSON.stringify({ pin, code: $("code").value.trim() }) });
      } catch (ex) {
        if (ex.message === "totp_required") {
          $("codeWrap").hidden = false; $("code").focus();
          throw new Error("Enter the 6-digit code from your authenticator app.");
        }
        throw ex;
      }
    }
    $("code").value = ""; $("codeWrap").hidden = true;
    $("pin").value = $("pin2").value = "";
    startApp();
  } catch (ex) { err.textContent = ex.message; err.hidden = false; }
});
$("logout").addEventListener("click", async () => { await api("/api/admin/logout", { method: "POST" }).catch(() => {}); showAuth(); });

// ── tabs ──
$("tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-tab]"); if (!b) return;
  document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll(".tab").forEach((t) => (t.hidden = t.id !== "tab-" + b.dataset.tab));
  if (b.dataset.tab === "reports") loadReport();
  if (b.dataset.tab === "activity") loadActivity();
  if (b.dataset.tab === "qr") $("qrImg").src = "/api/qr.png?t=" + Date.now();
});

// ── app ──
async function startApp() {
  $("authView").hidden = true; $("app").hidden = false;
  await loadState();
  rev = -1; firstLoad = true;
  await loadOrders();
  startPolling();
}
function startPolling() {
  stopPolling();
  let n = 0;
  pollTimer = setInterval(() => { loadOrders(); if (++n % 10 === 0) loadState(); }, 2000);
}
function stopPolling() { if (pollTimer) clearInterval(pollTimer); pollTimer = null; }

async function loadState() {
  state = await api("/api/admin/state");
  const s = state.settings;
  $("tShop").textContent = s.shop_name;
  const pr = state.printers.find((p) => p.name === state.active_printer);
  const cp = state.color_printer !== state.active_printer ? state.printers.find((p) => p.name === state.color_printer) : null;
  $("tPrinter").innerHTML = (pr ? `<span class="dot ${pr.ok ? "" : "bad"}"></span>${esc(pr.name)} · ${esc(pr.status)}` : "No printer selected")
    + (cp ? ` &nbsp; <span class="dot ${cp.ok ? "" : "bad"}"></span>Colour: ${esc(cp.name)} · ${esc(cp.status)}` : "");
  $("tAccepting").checked = s.accepting_orders;
  $("tAuto").checked = s.auto_print;
  $("tDuplex").checked = s.duplex_mode !== "off";
  if (s.duplex_mode !== "off") { try { localStorage.setItem("qp_duplex_on_mode", s.duplex_mode); } catch {} }
  $("soundBtn").textContent = soundOn ? "🔔 Sound on" : "🔕 Sound off";

  // alerts
  const alerts = [];
  if (cp && !cp.ok) alerts.push(["bad", `Colour printer problem: ${cp.status}.`]);
  if (!pr) alerts.push(["bad", "No printer is selected — open 'Printer & prices'."]);
  else if (!pr.ok) alerts.push(["bad", `Printer problem: ${pr.status}. Orders will wait/fail until fixed.`]);
  else if (pr.virtual) alerts.push(["", `"${pr.name}" is not a real printer. Choose your actual printer in 'Printer & prices'.`]);
  if (!s.razorpay_key_id && !s.upi_id && s.counter_payment === "off") alerts.push(["bad", "No payment method set up."]);
  const lic = state.licence || {};
  if (lic.status === "suspended") alerts.push(["bad", lic.message + " Open the Subscription tab to pay."]);
  else if (lic.status === "grace" || lic.status === "bill_due") alerts.push(["", lic.message + " See the Subscription tab."]);
  if (lic.announcement) alerts.push(["", lic.announcement]);
  const upd = state.update || {};
  if (upd.offer) alerts.push(["", `New app version ${upd.offer.version} is ready - Subscription tab → Update now.`]);
  renderSubscription();
  const sec = state.security || {};
  $("tfaOff").hidden = !!sec.totp; $("tfaOn").hidden = !sec.totp;
  $("virus_scan").checked = !!sec.virus_scan; $("allow_file_view").checked = !!sec.allow_file_view;
  $("avInfo").textContent = sec.virus_scanner ? "Uses Windows Defender, built into Windows." :
    "Windows Defender isn't available on this PC (another antivirus may be installed). Uploads are still checked page by page.";
  if (!state.mobile.ok && s.enable_tunnel) alerts.push(["", "Mobile data (4G/5G): " + state.mobile.text]);
  if (!s.accepting_orders) alerts.push(["", "You are NOT taking orders. Customers see a 'closed' message."]);
  const ab = $("alertBar");
  ab.hidden = !alerts.length;
  ab.className = "alertbar" + (alerts.some((a) => a[0] === "bad") ? " bad" : "");
  ab.textContent = alerts.map((a) => a[1]).join("  •  ");

  // setup fields (don't overwrite a field the user is typing in)
  const setVal = (id, v) => { const el = $(id); if (el && document.activeElement !== el) el.value = v ?? ""; };
  ["price_bw", "price_color", "min_order_amount", "shop_name", "shop_address", "shop_phone", "file_retention_minutes",
    "razorpay_key_id", "upi_id", "upi_payee_name", "counter_payment", "payment_timeout_minutes", "registry_url",
    "shop_id", "public_url"].forEach((k) => setVal(k, s[k]));
  setVal("price_bw_duplex", s.price_bw_duplex || "");
  setVal("price_color_duplex", s.price_color_duplex || "");
  setVal("price_photo_sheet", s.price_photo_sheet || "");
  setVal("price_id_card_sheet", s.price_id_card_sheet || "");
  $("razorpay_key_secret").placeholder = s.razorpay_secret_set ? "•••••••• saved (type to change)" : "Key secret";
  $("rzpPill").hidden = !(s.razorpay_key_id && s.razorpay_secret_set);
  ["zoho_account_id", "zoho_api_key", "zoho_client_id"].forEach((k) => setVal(k, s[k]));
  $("zoho_client_secret").placeholder = s.zoho_secret_set ? "•••••••• saved (type to change)" : "Client secret";
  $("zoho_test_mode").checked = !!s.zoho_test_mode;
  $("zohoPill").hidden = !s.zoho_connected;
  $("zohoPill").textContent = s.zoho_test_mode ? "connected · sandbox" : "connected";
  if (document.activeElement !== $("online_gateway")) $("online_gateway").value = s.online_gateway || "auto";
  $("gatewayNow").textContent = "Now: " + ({ razorpay: "Razorpay", zoho: "Zoho Payments" }[s.gateway_active]
    || "no online gateway (UPI / counter only)");
  $("zohoRedirect").textContent = location.origin.replace(/\/\/[^:/]+/, "//localhost") + "/api/admin/zoho/callback";
  $("enable_tunnel").checked = s.enable_tunnel;
  $("manual_duplex_reverse").checked = s.manual_duplex_reverse;
  if (document.activeElement !== $("duplex_mode")) $("duplex_mode").value = s.duplex_mode || "auto";
  const real = state.printers.filter((p) => !p.virtual || p.name === s.printer_color);
  if (document.activeElement !== $("printer_color")) {
    $("printer_color").innerHTML = `<option value="">Same printer as B&amp;W</option>` +
      real.filter((p) => p.name !== state.active_printer).map((p) =>
        `<option value="${esc(p.name)}" ${p.name === s.printer_color ? "selected" : ""}>${esc(p.name)}${p.caps.color ? "" : " (B&W only!)"}</option>`).join("");
  }
  const targets = [...new Set([state.active_printer, state.color_printer])].filter(Boolean);
  $("duplexInfo").textContent = s.duplex_mode === "off" ? "Customers only see 1-sided."
    : targets.map((n) => {
        const p = state.printers.find((x) => x.name === n);
        const auto = p && p.caps.duplex && s.duplex_mode === "auto";
        return `${n}: ${auto ? "flips paper by itself" : "you turn the pages over when asked"}`;
      }).join(" · ");
  $("autostart").checked = state.autostart.enabled;
  $("autostart").disabled = !state.autostart.supported;
  $("papers").innerHTML = state.paper_sizes.map((p) =>
    `<label><input type="checkbox" value="${p}" ${s.allowed_paper_sizes.includes(p) ? "checked" : ""}>${p}</label>`).join("");

  $("printers").innerHTML = state.printers.map((p) => `
    <div class="printer ${p.name === state.active_printer ? "sel" : ""}" data-name="${esc(p.name)}">
      <div><div class="pn">${esc(p.name)}${p.is_default ? ' <span class="muted small">(Windows default)</span>' : ""}</div>
        <div class="ps muted"><span class="dot ${p.ok ? "" : "bad"}"></span>${esc(p.status)} · ${p.caps.color ? "Colour" : "B&W only"}
        · ${p.caps.duplex ? "2-sided" : "1-sided"}${p.virtual ? " · not a real printer" : ""}${p.jobs ? ` · ${p.jobs} in Windows queue` : ""}</div></div>
      ${p.name === state.active_printer ? "<strong>✓</strong>" : '<button class="btn sm">Use</button>'}
    </div>`).join("") || '<div class="muted">No printers installed in Windows.</div>';

  $("custUrl").textContent = state.customer_url;
  $("openCust").href = state.customer_url;
  $("lanUrl").textContent = state.local_url;
  $("tunnelUrl").textContent = state.tunnel.url || ({ cloudflared_not_installed: "cloudflared not installed", inactive: "off", starting: "starting…" }[state.tunnel.status] || state.tunnel.status);
  $("regStatus").textContent = state.registry_status || (s.registry_url ? "waiting" : "not used");
  $("qrNote").textContent = state.customer_url.startsWith("http://")
    ? "This QR works only on your shop Wi-Fi." : "This QR never changes - print the poster once.";
  $("mobileStatus").innerHTML = `<span class="dot ${state.mobile.ok ? "" : "warn"}"></span>${esc(state.mobile.text)}`;
  $("verInfo").textContent = "v" + state.version;

  // QR on the home page (and the QR tab): reload only when the address changes
  for (const id of ["homeQr", "qrImg"]) {
    const img = $(id);
    if (img.dataset.url !== state.customer_url) { img.src = "/api/qr.png?t=" + Date.now(); img.dataset.url = state.customer_url; }
  }
  $("homeUrl").textContent = state.customer_url;
  const wifiOnly = state.customer_url.startsWith("http://");
  $("homeQrNote").textContent = wifiOnly
    ? "Right now this QR works only for phones on your shop Wi-Fi."
    : "Print the poster once and stick it on the counter. This QR never changes.";
  $("homeMobile").innerHTML = state.mobile.ok ? `<span class="pill printed">4G/5G working</span>`
    : `<span class="pill awaiting_payment">${s.enable_tunnel ? "4G/5G not working" : "Shop Wi-Fi only"}</span>`;

  // status chips in the top bar (lic: the plan, read above)
  const chip = (ok, text) => `<span class="chip ${ok === true ? "ok" : ok === false ? "bad" : "warn"}">${esc(text)}</span>`;
  const prOk = pr && pr.ok && !pr.virtual;
  $("chips").innerHTML = [
    chip(prOk ? true : pr && pr.virtual ? null : false, prOk ? "Printer ready" : pr && pr.virtual ? "No real printer" : "Printer problem"),
    chip(state.mobile.ok ? true : null, state.mobile.ok ? "4G/5G link on" : "4G/5G link off"),
    lic.status ? chip(lic.status === "suspended" ? false : ["grace", "bill_due"].includes(lic.status) ? null : true,
      { trial: "Free trial", active: "Plan active", bill_due: "Bill ready", grace: "Bill overdue", suspended: "Paused" }[lic.status] || lic.status) : "",
  ].join("");
}

$("printers").addEventListener("click", async (e) => {
  const row = e.target.closest(".printer"); if (!row || row.classList.contains("sel")) return;
  try { await api("/api/admin/settings", { method: "POST", body: JSON.stringify({ printer_name: row.dataset.name }) });
    toast("Printer changed"); loadState(); } catch (ex) { toast(ex.message); }
});
$("testPrint").addEventListener("click", async (e) => {
  e.target.disabled = true;
  try { toast((await api("/api/admin/test-print", { method: "POST" })).message); } catch (ex) { toast(ex.message, 6000); }
  e.target.disabled = false;
});

async function saveSettings(obj, msg = "Saved") {
  try { await api("/api/admin/settings", { method: "POST", body: JSON.stringify(obj) }); toast(msg); await loadState(); return true; }
  catch (ex) { toast(ex.message, 5000); return false; }
}
$("tAccepting").addEventListener("change", (e) => saveSettings({ accepting_orders: e.target.checked }, e.target.checked ? "Taking orders" : "Paused — customers see 'closed'"));
$("tDuplex").addEventListener("change", (e) => {
  let onMode = "auto";
  try { onMode = localStorage.getItem("qp_duplex_on_mode") || "auto"; } catch {}
  saveSettings({ duplex_mode: e.target.checked ? onMode : "off" },
    e.target.checked ? "2-sided is on - customers can choose it" : "2-sided is off - customers see 1-sided only");
});
$("tAuto").addEventListener("change", (e) => saveSettings({ auto_print: e.target.checked }, e.target.checked ? "Auto-print on" : "Auto-print off — you approve each order"));
$("enable_tunnel").addEventListener("change", () => {});
$("duplex_mode").addEventListener("change", (e) => saveSettings({ duplex_mode: e.target.value }, "2-sided setting saved"));
$("printer_color").addEventListener("change", (e) => saveSettings({ printer_color: e.target.value }, e.target.value ? `Colour jobs → ${e.target.value}` : "Colour jobs use the same printer"));
$("manual_duplex_reverse").addEventListener("change", (e) => saveSettings({ manual_duplex_reverse: e.target.checked }));
$("closeApp").addEventListener("click", async () => {
  const btn = $("closeApp");
  if (btn.dataset.armed !== "1") { btn.dataset.armed = "1"; btn.textContent = "Tap again to close"; setTimeout(() => { btn.dataset.armed = ""; btn.textContent = "Close QR Print Shop"; }, 4000); return; }
  try { await api("/api/admin/shutdown", { method: "POST" }); } catch {}
  stopPolling();
  document.body.innerHTML = '<div class="login"><div class="card"><div class="big-ico">✅</div><h2>QR Print Shop is closed</h2><p class="muted">Customers now see "shop is offline". To start again, double-click <b>QRPrintShop.exe</b> or the QR Print Shop icon.</p></div></div>';
});
document.querySelectorAll("[data-save]").forEach((btn) => btn.addEventListener("click", async () => {
  const body = {};
  for (const k of btn.dataset.save.split(",")) {
    if (k === "allowed_paper_sizes") { body[k] = [...$("papers").querySelectorAll("input:checked")].map((i) => i.value); continue; }
    const el = $(k);
    if (el.type === "checkbox") body[k] = el.checked;
    else if (el.type === "number") body[k] = el.value === "" ? 0 : Number(el.value);
    else body[k] = el.value;
  }
  btn.disabled = true;
  if (await saveSettings(body)) {
    if (body.razorpay_key_secret) $("razorpay_key_secret").value = "";
    if (body.zoho_client_secret) $("zoho_client_secret").value = "";
  }
  btn.disabled = false;
}));
$("zohoConnect").addEventListener("click", async () => {
  try {
    const r = await api("/api/admin/zoho/connect", { method: "POST" });
    if (!/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
      toast("Do Connect Zoho on the shop PC itself (Zoho sends you back to localhost).", 7000);
    }
    window.open(r.url, "_blank", "noopener");
  } catch (ex) { toast(ex.message, 6000); }
});
$("zohoCheck").addEventListener("click", async () => {
  try { const r = await api("/api/admin/zoho-check", { method: "POST" }); toast(r.message, 5000); loadState(); }
  catch (ex) { toast(ex.message, 7000); }
});
$("zohoDisconnect").addEventListener("click", async () => {
  if (!confirm("Disconnect Zoho Payments? Customers can't pay with Zoho until you connect again.")) return;
  try { await api("/api/admin/zoho/disconnect", { method: "POST" }); toast("Zoho disconnected"); loadState(); }
  catch (ex) { toast(ex.message); }
});
$("rzpCheck").addEventListener("click", async () => {
  try { toast((await api("/api/admin/razorpay-check", { method: "POST" })).message, 5000); } catch (ex) { toast(ex.message, 6000); }
});
$("rzpClear").addEventListener("click", async () => {
  if (!confirm("Remove Razorpay keys? Customers will pay by UPI / counter instead.")) return;
  await saveSettings({ razorpay_key_id: "" }, "Razorpay removed");
});
$("autostart").addEventListener("change", async (e) => {
  try { await api(`/api/admin/autostart?enable=${e.target.checked}`, { method: "POST" }); toast(e.target.checked ? "Will start with Windows" : "Auto-start off"); }
  catch (ex) { toast(ex.message); e.target.checked = !e.target.checked; }
});
$("logoFile").addEventListener("change", async (e) => {
  const f = e.target.files[0]; if (!f) return;
  const fd = new FormData(); fd.append("file", f);
  try { await api("/api/admin/logo", { method: "POST", body: fd }); toast("Logo updated"); } catch (ex) { toast(ex.message); }
  e.target.value = "";
});
$("logoDel").addEventListener("click", async () => { await api("/api/admin/logo", { method: "DELETE" }).catch(() => {}); toast("Logo removed"); });
$("soundBtn").addEventListener("click", () => {
  soundOn = !soundOn; localStorage.setItem("qp_sound", soundOn ? "on" : "off");
  $("soundBtn").textContent = soundOn ? "🔔 Sound on" : "🔕 Sound off";
  if (soundOn) beep();
});
$("changePin").addEventListener("click", async () => {
  try {
    await api("/api/admin/pin", { method: "POST", body: JSON.stringify({ current_pin: $("curPin").value, new_pin: $("newPin").value }) });
    $("curPin").value = $("newPin").value = ""; toast("PIN changed. Other devices were logged out.");
  } catch (ex) { toast(ex.message, 5000); }
});

// ── printer problem: queue is held, nothing fails ──
let lastProblem = "";
function showPrinterProblem(p) {
  const key = p ? p.name + "|" + p.status : "";
  if (key === lastProblem) return;
  lastProblem = key;
  const bar = $("printerBar");
  if (!p) { bar.hidden = true; toast("Printer is ready again - printing the waiting orders"); return; }
  bar.hidden = false;
  bar.innerHTML = `<b>Printer needs you:</b> ${esc(p.name)} - ${esc(p.status)}. Orders are waiting safely and will print by themselves once it's fixed (load paper, clear the jam, switch it on, check the cable).`;
  beep(); setTimeout(beep, 700);
  if ("Notification" in window && Notification.permission === "granted") new Notification("Printer needs attention", { body: `${p.name}: ${p.status}` });
}

// ── security: 2-step login, file settings ──
$("tfaStart").addEventListener("click", async () => {
  try { const r = await api("/api/admin/2fa/start", { method: "POST" });
    $("tfaQr").src = r.qr; $("tfaKey").textContent = r.secret.replace(/(.{4})/g, "$1 ").trim();
    $("tfaSetup").hidden = false; $("tfaStart").hidden = true; $("tfaCode").focus(); }
  catch (ex) { toast(ex.message); }
});
$("tfaConfirm").addEventListener("click", async () => {
  try { await api("/api/admin/2fa/enable", { method: "POST", body: JSON.stringify({ code: $("tfaCode").value }) });
    toast("2-step login is on"); $("tfaSetup").hidden = true; $("tfaStart").hidden = false; $("tfaCode").value = ""; loadState(); }
  catch (ex) { toast(ex.message, 6000); }
});
$("tfaOffBtn").addEventListener("click", async () => {
  try { await api("/api/admin/2fa/disable", { method: "POST", body: JSON.stringify({ pin: $("tfaPin").value }) });
    $("tfaPin").value = ""; toast("2-step login is off"); loadState(); }
  catch (ex) { toast(ex.message, 5000); }
});
$("virus_scan").addEventListener("change", (e) => saveSettings({ virus_scan: e.target.checked }, e.target.checked ? "Virus scan on" : "Virus scan off"));
$("allow_file_view").addEventListener("change", (e) => saveSettings({ allow_file_view: e.target.checked },
  e.target.checked ? "Customer files can be opened (logged)" : "Customer files can't be opened from the dashboard"));

// ── activity log ──
const ACT = {
  login: "Logged in", login_failed: "Login failed", pin_changed: "PIN changed", "2step_enabled": "2-step login turned on",
  "2step_disabled": "2-step login turned off", order_placed: "Order placed", payment_confirmed: "Payment confirmed",
  print_requested: "Print / reprint pressed", backs_requested: "Backs printed (pages turned)", order_cancelled: "Order cancelled",
  printed: "Printed", print_failed: "Print failed", files_deleted: "Files deleted", file_viewed: "Customer file opened",
  file_view_blocked: "Tried to open a file (blocked)", settings_changed: "Settings changed", app_closed: "App closed",
};
async function loadActivity() {
  try {
    const d = await api("/api/admin/audit?limit=400");
    $("actTable").innerHTML = `<thead><tr><th>When</th><th>Who</th><th>What</th><th>Token</th><th>Details</th><th>From</th></tr></thead><tbody>` +
      d.entries.map((e) => `<tr class="${e.action === "file_viewed" || e.action.endsWith("failed") ? "hl" : ""}">
        <td>${esc(new Date(e.ts * 1000).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }))}</td>
        <td>${esc(e.actor)}</td><td>${esc(ACT[e.action] || e.action)}</td><td>${e.token ? "#" + esc(e.token) : ""}</td>
        <td>${esc(e.detail)}</td><td class="muted">${esc(e.ip)}</td></tr>`).join("") + "</tbody>";
  } catch (ex) { toast(ex.message); }
}
$("actRefresh").addEventListener("click", loadActivity);

// ── subscription (platform) ──
const SUB_STATUS = { trial: ["Free trial", "printed"], active: ["Active", "printed"], bill_due: ["Bill ready", "queued"],
  grace: ["Bill overdue", "awaiting_payment"], suspended: ["Orders paused", "failed"] };
function renderSubscription() {
  const lic = (state && state.licence) || {};
  const [label, cls] = SUB_STATUS[lic.status] || ["Active", "printed"];
  $("subStatus").innerHTML = `<span class="pill ${cls}">${label}</span> <span class="small">${esc(lic.message || "")}</span>`;
  $("subBadge").hidden = !["grace", "suspended", "bill_due"].includes(lic.status);
  const p = lic.plan || {};
  $("subPlan").textContent = !p.plan_type ? "Connects to the QR Print Shop service the first time this PC is online."
    : p.plan_type === "trial" ? `Free trial until ${new Date(p.trial_ends * 1000).toLocaleDateString()}.`
    : p.plan_type === "monthly" ? `Monthly plan: ${rupees(p.monthly_fee_paise)} per month.`
    : p.plan_type === "free" ? "Free plan." :
      `Per-print plan: ${[p.per_side_bw_paise ? rupees(p.per_side_bw_paise) + " per B&W side" : "", p.per_side_color_paise ? rupees(p.per_side_color_paise) + " per colour side" : "",
        p.commission_bp ? (p.commission_bp / 100) + "% of paid sales" : ""].filter(Boolean).join(" + ")}. Billed monthly.`;
  const u = lic.this_month || {};
  $("subUsage").innerHTML = [["Orders this month", u.orders || 0], ["B&W sides", u.bw_sides || 0], ["Colour sides", u.color_sides || 0],
    ["Paid sales", rupees(u.paid_paise || 0)]].map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("");
  $("subSynced").textContent = lic.synced_at ? "Last checked " + new Date(lic.synced_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "Not connected yet";
  $("subUrl").textContent = (state.platform && state.platform.url) || "the QR Print Shop service";
  const bills = lic.bills || [];
  $("subBills").innerHTML = bills.length ? bills.map((b) => `
    <div class="order" style="grid-template-columns:1fr auto;margin-bottom:10px">
      <div><div class="who">${esc(b.period)} · ${rupees(b.amount_paise)}</div>
        <div class="msg">${(b.details && b.details.lines || []).map((l) => esc(l.label)).join(" · ")}</div>
        <div class="msg">Due ${new Date(b.due_at * 1000).toLocaleDateString()} · orders pause after ${new Date(b.pause_at * 1000).toLocaleDateString()} if unpaid</div>
        <div class="btnrow" style="margin-top:8px">${b.invoice_url ? `<a class="btn sm" href="${esc(b.invoice_url)}" target="_blank" rel="noopener">Invoice</a>` : ""}
          ${lic.online_bill_pay ? `<button class="btn sm primary" data-paybill="${esc(b.period)}">Pay ${rupees(b.amount_paise)} online</button>` : ""}</div>
        ${b.claimed ? `<div class="claimed">Payment sent - waiting for confirmation</div>` : `
        <div class="btnrow" style="margin-top:8px"><input id="ref_${esc(b.period)}" placeholder="UPI reference / UTR" style="max-width:220px">
          <button class="btn sm ok" data-claim="${esc(b.period)}">I have paid</button></div>`}</div>
      <div class="qrbox">${b.upi ? `<img src="/api/admin/platform/bill-qr.png?period=${encodeURIComponent(b.period)}&t=${Date.now()}" alt="UPI QR" style="width:150px;height:150px">
        <div class="muted small">Scan with any UPI app</div>` : `<div class="muted small">Ask the QR Print Shop team how to pay.</div>`}</div>
    </div>`).join("") : `<div class="muted">No bills to pay. 🎉</div>`;
  const recent = lic.recent_bills || [];
  $("subRecent").innerHTML = recent.length ? recent.map((r) => `<div class="order" style="grid-template-columns:1fr auto;margin-bottom:8px">
      <div><div class="who">${esc(r.period)} · ${rupees(r.amount_paise)}</div>
        <div class="msg">${r.status === "paid" ? "Paid" + (r.paid_at ? " on " + new Date(r.paid_at * 1000).toLocaleDateString() : "") : r.status === "waived" ? "Waived" : "Unpaid"}</div></div>
      <a class="btn sm" href="${esc(r.invoice_url)}" target="_blank" rel="noopener">${r.status === "paid" ? "Receipt" : "Invoice"}</a></div>`).join("")
    : `<div class="muted">No invoices yet.</div>`;
  renderUpdate();
}
function renderUpdate() {
  const u = (state && state.update) || {}, st = u.status || {};
  const offer = u.offer;
  $("updInfo").innerHTML = `This app: <b>v${esc(state.version)}</b>` + (offer ? ` · <span class="pill awaiting_payment">v${esc(offer.version)} available</span>` +
    (offer.notes ? `<div class="msg" style="margin-top:6px">${esc(offer.notes)}</div>` : "") : ` · <span class="pill printed">up to date</span>`);
  $("updNow").hidden = !(offer && u.can_install) || st.state === "downloading" || st.state === "installing";
  $("updNote").textContent = st.state === "downloading" ? `Downloading… ${st.progress || 0}%`
    : st.state === "installing" ? "Installing - the app closes and opens again in a few seconds."
    : st.state === "error" ? "Update failed: " + st.error
    : offer && !u.can_install ? "Updates install only in the QRPrintShop.exe app."
    : offer && offer.failed_before ? "The last try of this version didn't start, so the old version was put back. Press Update now to try again."
    : offer && offer.auto ? "It installs by itself when no customer is printing or paying." : "";
}
$("updNow").addEventListener("click", async () => {
  if (!confirm("Install the new version now? The app restarts (about 20 seconds). Don't start a print meanwhile.")) return;
  try { await api("/api/admin/update", { method: "POST" }); toast("Downloading the update…", 5000); setTimeout(loadState, 2000); }
  catch (ex) { toast(ex.message, 6000); }
});
// pay a platform bill online (Razorpay checkout of the platform owner)
let rzpScript = null;
function loadRzp() {
  if (window.Razorpay) return Promise.resolve();
  if (!rzpScript) rzpScript = new Promise((res, rej) => { const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js"; s.onload = res; s.onerror = () => { rzpScript = null; rej(new Error("Could not load the payment page. Check internet.")); };
    document.head.appendChild(s); });
  return rzpScript;
}
$("subBills").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-paybill]"); if (!b) return;
  const period = b.dataset.paybill;
  b.disabled = true;
  try {
    const o = await api("/api/admin/platform/bill-order", { method: "POST", body: JSON.stringify({ period }) });
    await loadRzp();
    new window.Razorpay({ key: o.key_id, order_id: o.order_id, amount: o.amount, currency: "INR", name: o.name, description: o.description,
      handler: async (resp) => {
        try { await api("/api/admin/platform/bill-paid", { method: "POST", body: JSON.stringify({ period, ...resp }) });
          toast("Paid. Thank you!", 5000); setTimeout(loadState, 1500); }
        catch (ex) { toast(ex.message, 7000); }
      },
      modal: { ondismiss: () => (b.disabled = false) } }).open();
  } catch (ex) { toast(ex.message, 6000); b.disabled = false; }
});
$("subBills").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-claim]"); if (!b) return;
  const ref = ($("ref_" + b.dataset.claim) || {}).value || "";
  b.disabled = true;
  try { await api("/api/admin/platform/claim", { method: "POST", body: JSON.stringify({ period: b.dataset.claim, ref }) });
    toast("Sent. Orders keep working while it's being confirmed."); setTimeout(loadState, 1500); }
  catch (ex) { toast(ex.message, 6000); b.disabled = false; }
});
$("subSync").addEventListener("click", async (e) => {
  e.target.disabled = true;
  try { const r = await api("/api/admin/platform/sync", { method: "POST" }); toast(r.ok ? "Up to date" : "Could not reach the service: " + r.status, 5000); await loadState(); }
  catch (ex) { toast(ex.message); }
  e.target.disabled = false;
});

// ── orders ──
const STATUS_LABEL = {
  awaiting_payment: "Awaiting payment", waiting_approval: "Waiting for you", waiting_flip: "Turn pages over", queued: "Queued", printing: "Printing",
  printed: "Printed", failed: "Failed", cancelled: "Cancelled", expired: "Expired",
};
function needsAttention(o) {
  return o.status === "waiting_approval" || o.status === "failed" || o.status === "waiting_flip" ||
    (o.status === "awaiting_payment" && (o.pay_method === "counter" || o.customer_claimed_paid));
}

async function loadOrders() {
  let data;
  try { data = await api(`/api/admin/orders?rev=${rev}`); } catch { return; }
  showPrinterProblem(data.printer_problem);
  if (!data.changed) return;
  rev = data.rev;
  ordersCache = data.orders;
  renderStats(data.summary, $("stats"), data.orders);
  renderOrders(data.orders, $("orders"), true);
  const attn = data.orders.filter(needsAttention);
  $("attnBadge").hidden = !attn.length; $("attnBadge").textContent = attn.length;
  document.title = (attn.length ? `(${attn.length}) ` : "") + "Print Shop · Dashboard";
  // alert for new things that need the shopkeeper, and for brand-new orders
  const fresh = data.orders.filter((o) => (needsAttention(o) ? !seenAttention.has(o.id + o.status + o.customer_claimed_paid) : false));
  if (!firstLoad && fresh.length) { beep(); notify(fresh[0]); }
  data.orders.forEach((o) => { if (needsAttention(o)) seenAttention.add(o.id + o.status + o.customer_claimed_paid); });
  firstLoad = false;
}

function renderStats(sm, el, orders) {
  el.innerHTML = [
    ["Orders", sm.orders], ["Printed", sm.printed], ["In progress", sm.pending],
    ["Collected", rupees(sm.collected_paise)], ["B&W / Colour sides", `${sm.bw_pages} / ${sm.color_pages}`],
    ...(sm.unpaid_printed_paise ? [["Printed, unpaid", rupees(sm.unpaid_printed_paise)]] : []),
  ].map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("");
}

function renderOrders(list, el, actions) {
  if (!list.length) { el.innerHTML = `<div class="empty">No orders yet today.<br>Put the QR poster on your counter — orders appear here instantly.</div>`; return; }
  el.innerHTML = list.map((o) => {
    const attn = needsAttention(o);
    const items = o.items.map((i) => {
      const link = o.files_deleted ? esc(i.filename) : `<a href="/api/admin/items/${i.id}/file" target="_blank" rel="noopener">${esc(i.filename)}</a>`;
      return `<div>${i.status === "printed" ? "✅" : i.status === "failed" ? "❌" : "📄"} ${link}
        <span class="muted">· ${i.selected_pages} pg${i.page_range !== "all" ? ` (${esc(i.page_range)})` : ""} · ${i.color_mode === "bw" ? "B&W" : "Colour"}
        · ${i.sides === "one" ? "1-sided" : "2-sided"} · ×${i.copies} · ${esc(i.paper_size)}</span>
        ${i.error ? `<div class="msg bad">${esc(i.error)}</div>` : ""}</div>`;
    }).join("");
    const payTxt = { razorpay: "Online (Razorpay)", upi: "UPI", counter: "Counter", free: "Free" }[o.pay_method] || o.pay_method;
    let btns = "";
    if (actions) {
      if (o.status === "awaiting_payment") btns += `<button class="btn sm ok" data-act="confirm" data-id="${o.id}">Paid ✓ ${o.pay_method === "razorpay" ? "(manual)" : ""}</button>`;
      if (o.status === "waiting_approval") btns += `<button class="btn sm ok" data-act="print" data-id="${o.id}">Print now</button>`;
      if (o.status === "waiting_flip") btns += `<button class="btn sm ok" data-act="flip" data-id="${o.id}">Pages turned → Print backs</button>`;
      if (["printed", "failed", "cancelled", "expired"].includes(o.status) && !o.files_deleted && (o.paid || o.status !== "expired"))
        btns += `<button class="btn sm" data-act="print" data-id="${o.id}">${o.status === "failed" ? "Retry" : "Reprint"}</button>`;
      if (o.status === "printed" && !o.paid && o.amount_paise) btns += `<button class="btn sm ok" data-act="confirm" data-id="${o.id}">Cash received</button>`;
      if (["awaiting_payment", "waiting_approval", "waiting_flip", "queued", "failed"].includes(o.status)) btns += `<button class="btn sm bad" data-act="cancel" data-id="${o.id}">Cancel</button>`;
    }
    return `<div class="order ${attn ? "attn" : ""} ${o.status === "failed" ? "failed" : ""}">
      <div><div class="tok">#${o.token}</div><div class="when">${timeOf(o.created_at)}</div></div>
      <div><div class="who">${esc(o.customer_name || "Customer")} <span class="pill ${o.status}">${STATUS_LABEL[o.status] || o.status}</span></div>
        <div class="items">${items}</div>
        <div class="msg ${o.status === "failed" ? "bad" : ""}">${esc(o.message)}</div>
        ${o.status === "waiting_flip" ? `<div class="flipbox"><b>Front sides are printed.</b><ol>
          <li>Take all printed sheets from the output tray. Keep them in the same order.</li>
          <li>Turn the whole stack over (blank sides now face the way the fronts did).</li>
          <li>Put it back in the paper tray with the same top edge going in first.</li>
          <li>Press <b>Print backs</b>.</li></ol></div>` : ""}
        ${o.customer_claimed_paid && o.status === "awaiting_payment" ? `<div class="claimed">Customer says paid${o.payment_ref ? " · UTR " + esc(o.payment_ref) : ""} — check your UPI app</div>` : ""}
      </div>
      <div class="right"><div class="amt">${rupees(o.amount_paise)}</div>
        <div class="muted small" style="text-align:right">${payTxt} · ${o.paid ? "paid" : "unpaid"}</div>
        <div class="acts">${btns}</div></div>
    </div>`;
  }).join("");
}

$("orders").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-act]"); if (!b) return;
  const o = ordersCache.find((x) => x.id === b.dataset.id);
  if (b.dataset.act === "cancel" && !confirm(`Cancel token #${o ? o.token : ""}?`)) return;
  if (b.dataset.act === "confirm" && o && o.status === "awaiting_payment" &&
      !confirm(`Confirm you received ${rupees(o.amount_paise)} for token #${o.token}? It will print immediately.`)) return;
  b.disabled = true;
  try {
    const path = { confirm: "confirm-payment", print: "print", cancel: "cancel", flip: "flip-done" }[b.dataset.act];
    await api(`/api/admin/orders/${b.dataset.id}/${path}`, { method: "POST", body: JSON.stringify({}) });
    rev = -1; loadOrders();
  } catch (ex) { toast(ex.message, 5000); b.disabled = false; }
});

// ── reports ──
function todayStr() { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); }
$("repDay").value = todayStr();
$("repDay").addEventListener("change", loadReport);
async function loadReport() {
  const day = $("repDay").value || todayStr();
  $("repCsv").href = `/api/admin/report.csv?day=${day}`;
  try {
    const d = await api(`/api/admin/orders?day=${day}`);
    renderStats(d.summary, $("repStats"), d.orders);
    renderOrders(d.orders, $("repOrders"), false);
  } catch (ex) { toast(ex.message); }
}

// ── alerts ──
let audioCtx = null;
function beep() {
  if (!soundOn) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.18].forEach((t, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = i ? 1046 : 784; o.connect(g); g.connect(audioCtx.destination);
      g.gain.setValueAtTime(0.0001, audioCtx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.3, audioCtx.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + t + 0.16);
      o.start(audioCtx.currentTime + t); o.stop(audioCtx.currentTime + t + 0.17);
    });
  } catch {}
}
function notify(o) {
  if (!("Notification" in window)) return;
  const body = `Token #${o.token} · ${STATUS_LABEL[o.status]} · ${rupees(o.amount_paise)}`;
  if (Notification.permission === "granted") new Notification("Print order needs you", { body });
  else if (Notification.permission === "default") Notification.requestPermission();
}
document.addEventListener("click", () => { if (audioCtx && audioCtx.state === "suspended") audioCtx.resume(); }, { once: true });

boot().catch(() => toast("Server not reachable"));
