"use strict";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const rupees = (paise) => "₹" + (paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 });
const STORE_KEY = "qp_current_order";

let shop = null;
let files = [];            // {key, file, name, status:'uploading'|'ready'|'error', upload_id, pages, range, error, progress}
const opts = { color_mode: "bw", sides: "one", copies: 1, paper_size: "A4", orientation: "auto" };
let current = null;        // {id, k}
let order = null;
let pollTimer = null;
let razorpayLoaded = null;
let checkoutRef = null;   // one id per checkout attempt (see placeOrder)
let pollFails = 0;

function toast(msg, ms = 3200) {
  const t = $("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => (t.hidden = true), ms);
}
function showErr(id, msg) { const e = $(id); e.textContent = msg || ""; e.hidden = !msg; }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, { headers: opts.body && !(opts.body instanceof FormData) ? { "Content-Type": "application/json" } : {}, ...opts });
  } catch {
    const err = new Error("Weak internet connection. Retrying…");
    err.network = true;
    throw err;
  }
  let data = null;
  try { data = await res.json(); } catch { /* non-json */ }
  if (!res.ok) {
    const err = new Error((data && (typeof data.detail === "string" ? data.detail : "Please check your choices")) || `Error ${res.status}`);
    err.network = res.status >= 502 && res.status <= 504;   // tunnel / gateway hiccup
    throw err;
  }
  return data;
}

// ── steps ──
const ORDER = ["files", "options", "pay", "status"];
function go(step) {
  for (const s of ORDER) $("v-" + s).hidden = s !== step;
  const idx = ORDER.indexOf(step);
  document.querySelectorAll("#steps li").forEach((li, i) => {
    li.classList.toggle("active", i === idx);
    li.classList.toggle("done", i < idx);
  });
  window.scrollTo({ top: 0 });
  if (step === "options") updateOptionTotals();
  if (step === "pay") loadQuote();
}
document.querySelectorAll("[data-back]").forEach((b) => b.addEventListener("click", () => go(b.dataset.back)));

// ── shop info ──
async function loadShop() {
  shop = await api("/api/shop");
  document.title = `${shop.name} · Scan & Print`;
  $("shopName").textContent = shop.name;
  $("shopSub").textContent = shop.address || "Scan · Pay · Print";
  if (shop.has_logo) { $("logo").src = "/api/logo"; $("logo").hidden = false; }
  $("fileInput").accept = shop.extensions.join(",") + ",image/*,application/pdf";
  $("typesHint").textContent = `PDF, photos${shop.word_supported ? ", Word" : ""}, TXT · up to ${shop.limits.max_file_mb} MB each`;
  const p = shop.prices;
  $("pBw").textContent = `₹${p.bw}/page`;
  $("pColor").textContent = `₹${p.color}/page`;
  if (!shop.caps.color) {
    $("segColor").querySelector('[data-v="color"]').disabled = true;
    $("colorNote").hidden = false;
  }
  $("sidesField").hidden = !shop.caps.duplex;
  $("manualNote").hidden = shop.caps.duplex_mode !== "manual";
  const paper = $("paper");
  paper.innerHTML = shop.caps.papers.map((x) => `<option>${esc(x)}</option>`).join("");
  opts.paper_size = shop.caps.papers[0];
  $("paperField").hidden = shop.caps.papers.length < 2;
  $("copies").max = shop.limits.max_copies;
  $("special").hidden = !(shop.layouts && shop.layouts.a4);
  if (!shop.accepting_orders && !current) {
    $("closed").hidden = false; $("steps").hidden = true; $("v-files").hidden = true;
  }
}

// ── files ──
$("fileInput").addEventListener("change", (e) => { addFiles([...e.target.files]); e.target.value = ""; });
function addFiles(list) {
  showErr("filesErr", "");
  for (const f of list) {
    if (files.length >= shop.limits.max_files) { showErr("filesErr", `Maximum ${shop.limits.max_files} files per order.`); break; }
    const ext = "." + (f.name.split(".").pop() || "").toLowerCase();
    const item = { key: Math.random().toString(36).slice(2), file: f, name: f.name, status: "uploading", range: "", progress: 0 };
    if (!shop.extensions.includes(ext)) { item.status = "error"; item.error = "This file type can't be printed."; }
    else if (f.size > shop.limits.max_file_mb * 1048576) { item.status = "error"; item.error = `Larger than ${shop.limits.max_file_mb} MB.`; }
    files.push(item);
    if (item.status === "uploading") shrinkPhoto(item.file).then((f) => { item.file = f; item.name = f.name; upload(item); });
  }
  renderFiles();
}

// Phone photos are 4-8 MB; over 4G that is the slowest part. Shrink to full A4
// print quality (3508 px = 297 mm at 300 dpi) on the phone before sending.
const PRINT_MAX_PX = 3508;
async function shrinkPhoto(file) {
  try {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 1.2 * 1048576 || !window.createImageBitmap) return file;
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, PRINT_MAX_PX / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const g = canvas.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);   // transparent PNGs print on white anyway
    g.drawImage(bmp, 0, 0, w, h);
    bmp.close && bmp.close();
    const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.9));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.(jpe?g|png|webp)$/i, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;  // any problem: send the original
  }
}

function upload(item, attempt = 1) {
  const MAX = 4;
  const fd = new FormData();
  fd.append("file", item.file, item.name);
  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/uploads");
  xhr.timeout = 180000;
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) { item.progress = e.loaded / e.total; item.note = ""; renderFiles(); } };
  const retry = (why) => {
    if (attempt >= MAX) {
      item.status = "error"; item.error = why + " Tap ✕ and add the file again, or try on the shop Wi-Fi.";
      renderFiles(); return;
    }
    item.progress = 0; item.note = `Weak connection - retrying (${attempt}/${MAX - 1})…`; renderFiles();
    setTimeout(() => upload(item, attempt + 1), [2000, 5000, 10000][attempt - 1] || 10000);
  };
  xhr.onload = () => {
    let data = {};
    try { data = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status === 200) {
      Object.assign(item, { status: "ready", upload_id: data.upload_id, pages: data.pages, name: data.filename,
        warnings: data.warnings || [], note: "" });
      renderFiles();
    } else if (xhr.status >= 502 && xhr.status <= 504 || xhr.status === 0) {
      retry("The shop's connection dropped.");
    } else {
      item.status = "error";
      item.error = (data && typeof data.detail === "string") ? data.detail : "Upload failed. Try again.";
      renderFiles();
    }
  };
  xhr.onerror = () => retry("Network problem.");
  xhr.ontimeout = () => retry("Upload took too long.");
  xhr.send(fd);
}

function fileIcon(name) {
  const e = name.split(".").pop().toLowerCase();
  return e === "pdf" ? "📕" : ["doc", "docx", "rtf", "odt"].includes(e) ? "📘" : e === "txt" ? "📝" : "🖼️";
}

function renderFiles() {
  const list = $("fileList");
  list.innerHTML = files.map((f) => {
    let meta = "", body = "";
    if (f.status === "uploading") {
      meta = f.note || (f.progress < 1 ? `Uploading ${Math.round(f.progress * 100)}%` : "Checking every page…");
      body = `<div class="bar"><div style="width:${Math.round(f.progress * 100)}%"></div></div>`;
    } else if (f.status === "error") {
      body = `<div class="ferr">${esc(f.error)}</div>`;
    } else {
      meta = `${f.pages} page${f.pages > 1 ? "s" : ""}` + (f.layout ? " · A4, true size" : "");
      if (f.pages > 1 && !f.layout) {
        const custom = f.mode === "custom";
        body = `<div class="pagemode" role="group" aria-label="Pages to print">
            <button type="button" data-mode="all" data-key="${f.key}" class="${custom ? "" : "on"}">All ${f.pages} pages</button>
            <button type="button" data-mode="custom" data-key="${f.key}" class="${custom ? "on" : ""}">Choose pages</button>
          </div>
          <div class="frange" ${custom ? "" : "hidden"}><label for="r_${f.key}">Pages</label>
            <input id="r_${f.key}" data-key="${f.key}" class="rangeIn" placeholder="e.g. 1-3, 5" value="${esc(f.range)}" inputmode="text"></div>`;
      }
    }
    if (f.status === "ready" && f.warnings && f.warnings.length) {
      body += f.warnings.map((w) => `<div class="fwarn">⚠ ${esc(w)}</div>`).join("");
    }
    const thumb = f.status === "ready"
      ? `<button class="thumbbtn" data-view="${f.key}" aria-label="Preview pages of ${esc(f.name)}"><img src="/api/uploads/${f.upload_id}/preview.png" alt="" loading="lazy"><span>Preview</span></button>`
      : fileIcon(f.name);
    return `<div class="file"><div class="thumb">${thumb}</div>
      <div><div class="fname">${esc(f.name)}</div><div class="fmeta">${esc(meta)}</div>${body}</div>
      <button class="x" data-del="${f.key}" aria-label="Remove">✕</button></div>`;
  }).join("");
  list.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => {
    files = files.filter((f) => f.key !== b.dataset.del); renderFiles();
  }));
  list.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => openViewer(b.dataset.view)));
  list.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => {
    const f = files.find((x) => x.key === b.dataset.key); if (!f) return;
    f.mode = b.dataset.mode;
    renderFiles();
    if (f.mode === "custom") { const inp = $("r_" + f.key); if (inp) inp.focus(); }
  }));
  list.querySelectorAll(".rangeIn").forEach((inp) => inp.addEventListener("input", () => {
    const f = files.find((x) => x.key === inp.dataset.key); if (f) f.range = inp.value;
  }));
  const ready = files.filter((f) => f.status === "ready");
  const busy = files.some((f) => f.status === "uploading");
  $("drop").classList.toggle("compact", files.length > 0);
  $("drop").querySelector(".drop-title").textContent = files.length ? "+ Add more files" : "Tap to choose files";
  const btn = $("toOptions");
  btn.disabled = !ready.length || busy;
  btn.textContent = busy ? "Uploading…" : ready.length ? `Continue with ${ready.length} file${ready.length > 1 ? "s" : ""}` : "Continue";
}

// ── ready prints: ID card, passport / stamp photos, document scan ──
// A "source" is one uploaded photo/PDF: {key, name, upload_id, corners, rotate, status, found, error}
const sp = { kind: "", front: null, back: null, pages: [], photos: [], sets: 1, count: 8,
  style: "xerox", place: "top", look: "color", paper: "A4" };
const SP_TITLES = { id_card: "ID card", passport: "Passport size photos", stamp: "Stamp size photos", doc_scan: "Scan a page" };
const SP_TIPS = {
  id_card: "Take the photo from straight above on a dark table. We find the card, straighten it and print it at real card size (85.6×54 mm).",
  passport: "Use a photo with a plain light background, face in the middle. It is cut to 35×45 mm from the centre.",
  stamp: "Use a photo with a plain light background, face in the middle. It is cut to 20×25 mm from the centre.",
  doc_scan: "Take each page from straight above. We cut the page out, straighten it and clean the background like a scanner.",
};

function segButtons(el, values, current, label, onPick) {
  el.innerHTML = values.map((v) => `<button type="button" data-v="${v}" class="${String(v) === String(current) ? "on" : ""}">${label(v)}</button>`).join("");
  el.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    el.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    onPick(isNaN(+b.dataset.v) ? b.dataset.v : +b.dataset.v);
  }));
}
function segStatic(id, onPick) {   // buttons already in the HTML
  $(id).querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    $(id).querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    onPick(b.dataset.v);
  }));
}
function setSeg(id, v) { $(id).querySelectorAll("button").forEach((x) => x.classList.toggle("on", x.dataset.v === String(v))); }

function setPick(id, list, empty) {
  const names = list && list.length ? [...list].map((f) => f.name).join(", ") : "";
  $(id).textContent = names || empty;
  $(id).parentElement.classList.toggle("has", !!names);
}

function layoutPapers() { return (shop.layouts && shop.layouts.papers && shop.layouts.papers.length) ? shop.layouts.papers : ["A4"]; }

function closeSpecial() {
  $("spPanel").hidden = true;
  document.querySelectorAll("[data-sp]").forEach((b) => b.classList.remove("on"));
}

function openSpecial(kind) {
  Object.assign(sp, { kind, front: null, back: null, pages: [], photos: [] });
  sp.look = kind === "doc_scan" ? "bw" : "color";
  if (!layoutPapers().includes(sp.paper) || kind === "doc_scan") sp.paper = "A4";
  document.querySelectorAll("[data-sp]").forEach((b) => b.classList.toggle("on", b.dataset.sp === kind));
  $("spPanel").hidden = false;
  showErr("spErr", "");
  $("spTitle").textContent = SP_TITLES[kind];
  $("spTip").textContent = SP_TIPS[kind];
  $("spCard").hidden = kind !== "id_card";
  $("spPhotos").hidden = !(kind === "passport" || kind === "stamp");
  $("spDoc").hidden = kind !== "doc_scan";
  $("spLookField").hidden = !(kind === "id_card" || kind === "doc_scan");
  setSeg("spLook", sp.look);
  ["spPhotoIn", "spDocIn"].forEach((id) => { $(id).value = ""; });
  setPick("spPhotoName", null, "Choose photo");
  renderPaper();
  if (kind === "id_card") { renderSides(); renderCardOptions(); }
  if (kind === "doc_scan") renderDocPages();
  if (kind === "passport" || kind === "stamp") renderCounts();
  $("spPanel").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function renderPaper() {
  const papers = sp.kind === "doc_scan" ? ["A4"] : layoutPapers();
  $("spPaperField").hidden = papers.length < 2;
  segButtons($("spPaper"), papers, sp.paper, (v) => (v === "4x6" ? "4×6 photo paper" : v), (v) => {
    sp.paper = v;
    if (sp.kind === "id_card") renderCardOptions();
    if (sp.kind === "passport" || sp.kind === "stamp") renderCounts();
  });
}

function renderCounts() {
  const byPaper = (shop.layouts && shop.layouts.photo_counts_by_paper) || { A4: shop.layouts.photo_counts };
  const counts = (byPaper[sp.paper] || byPaper.A4)[sp.kind] || [8];
  if (!counts.includes(sp.count)) sp.count = counts[Math.min(2, counts.length - 1)];
  segButtons($("spCount"), counts, sp.count, (v) => `${v} pcs`, (v) => (sp.count = v));
}

function renderCardOptions() {
  const four = sp.paper === "4x6";
  if (four) sp.style = "xerox";
  $("spStyle").querySelector('[data-v="side"]').disabled = four;
  setSeg("spStyle", sp.style);
  $("spPlaceField").hidden = sp.style !== "xerox";
  const l = shop.layouts || {};
  const max = sp.style === "side" ? (l.max_card_sets || 5) : ((l.max_xerox_sets || {})[sp.paper] || 1);
  sp.sets = Math.min(Math.max(1, sp.sets), max);
  const label = (v) => sp.style === "xerox" && v === 2 ? "2 (top + bottom)" : String(v);
  segButtons($("spSets"), Array.from({ length: max }, (_, i) => i + 1), sp.sets, label, (v) => {
    sp.sets = v;
    if (sp.style === "xerox" && v > 1) { sp.place = "top"; setSeg("spPlace", "top"); }
  });
}
segStatic("spStyle", (v) => { sp.style = v; renderCardOptions(); });
segStatic("spPlace", (v) => { sp.place = v; if (v === "center") { sp.sets = 1; renderCardOptions(); } });
segStatic("spLook", (v) => (sp.look = v));

// ── one source photo: upload at once, then find the card / page in it ──
async function addSource(file, slot) {
  const src = { key: Math.random().toString(36).slice(2), name: file.name, status: "uploading", rotate: 0, corners: null, found: false };
  if (slot === "front" || slot === "back") sp[slot] = src; else sp.pages.push(src);
  rerenderSources();
  try {
    const up = await uploadRaw(file);
    Object.assign(src, { upload_id: up.upload_id, pages: up.pages, status: "ready" });
    rerenderSources();
    if (/\.pdf$/i.test(up.filename || file.name)) return;   // a PDF is already flat
    const r = await api("/api/layouts/detect", { method: "POST", body: JSON.stringify({ upload_id: up.upload_id }) });
    src.corners = r.corners; src.found = !!r.corners;
  } catch (e) {
    src.status = "error"; src.error = e.message;
  }
  rerenderSources();
}
function rerenderSources() { if (sp.kind === "id_card") renderSides(); if (sp.kind === "doc_scan") renderDocPages(); }

function sourceCard(src, label, slot) {
  if (!src) {
    return `<label class="pick sidepick"><input type="file" data-slot="${slot}" accept="image/*,application/pdf"><span>+ ${label}</span></label>`;
  }
  const img = src.upload_id ? `<img src="/api/uploads/${src.upload_id}/preview.png?size=360" alt="" style="transform:rotate(${src.rotate}deg)">` : `<div class="ph">⏳</div>`;
  const state = src.status === "uploading" ? "Uploading…"
    : src.status === "error" ? `<span class="ferr">${esc(src.error)}</span>`
    : (src.pages > 1 || /\.pdf$/i.test(src.name)) ? "PDF ✓"
    : src.found ? "✓ Found - check corners" : "Set the corners";
  return `<div class="srcbox"><div class="srcimg">${img}</div>
    <div class="srcmeta"><b>${esc(label)}</b><div class="small">${state}</div>
      ${src.status === "ready" ? `<div class="srcacts">
        ${/\.pdf$/i.test(src.name) ? "" : `<button type="button" class="btn sm" data-crop="${slot}">✂️ Corners</button>`}
        <button type="button" class="btn sm" data-rot="${slot}">⟳ Turn</button></div>` : ""}</div>
    <button type="button" class="x" data-rm="${slot}" aria-label="Remove">✕</button></div>`;
}
function srcBySlot(slot) { return slot === "front" || slot === "back" ? sp[slot] : sp.pages[+slot]; }
function wireSources(root) {
  root.querySelectorAll("input[data-slot]").forEach((inp) => inp.addEventListener("change", (e) => {
    const f = e.target.files[0]; if (f) addSource(f, inp.dataset.slot);
  }));
  root.querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", () => {
    const s = b.dataset.rm;
    if (s === "front" || s === "back") sp[s] = null; else sp.pages.splice(+s, 1);
    rerenderSources();
  }));
  root.querySelectorAll("[data-rot]").forEach((b) => b.addEventListener("click", () => {
    const src = srcBySlot(b.dataset.rot); src.rotate = (src.rotate + 90) % 360; rerenderSources();
  }));
  root.querySelectorAll("[data-crop]").forEach((b) => b.addEventListener("click", () => openCropper(srcBySlot(b.dataset.crop))));
}
function renderSides() {
  $("sideFront").innerHTML = sourceCard(sp.front, "Front side", "front");
  $("sideBack").innerHTML = sourceCard(sp.back, "Back side", "back");
  wireSources($("spCard"));
}
function renderDocPages() {
  $("spDocPages").innerHTML = sp.pages.map((p, i) => sourceCard(p, `Page ${i + 1}`, String(i))).join("");
  wireSources($("spDocPages"));
}
$("spDocIn").addEventListener("change", (e) => {
  const room = 10 - sp.pages.length;
  [...e.target.files].slice(0, room).forEach((f) => addSource(f, "page"));
  showErr("spErr", e.target.files.length > room ? "Up to 10 pages at a time." : "");
  e.target.value = "";
});

// ── corner editor ──
const crop = { src: null, img: null, pts: null, drag: -1, box: null };
function openCropper(src) {
  if (!src || !src.upload_id) return;
  crop.src = src;
  crop.pts = (src.corners || [[0.05, 0.05], [0.95, 0.05], [0.95, 0.95], [0.05, 0.95]]).map((p) => [...p]);
  $("cropper").hidden = false; document.body.style.overflow = "hidden";
  crop.img = new Image();
  crop.img.onload = drawCrop;
  crop.img.src = `/api/uploads/${src.upload_id}/preview.png?size=1000`;
}
function closeCropper() { $("cropper").hidden = true; document.body.style.overflow = ""; crop.src = null; }
function drawCrop() {
  const cv = $("cropCanvas"), stage = $("cropStage"), img = crop.img;
  if (!img || !img.naturalWidth) return;
  const dpr = window.devicePixelRatio || 1;
  const sw = stage.clientWidth - 16, sh = stage.clientHeight - 16;
  const scale = Math.min(sw / img.naturalWidth, sh / img.naturalHeight);
  const w = Math.round(img.naturalWidth * scale), h = Math.round(img.naturalHeight * scale);
  cv.style.width = w + "px"; cv.style.height = h + "px";
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  crop.box = { w, h };
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.drawImage(img, 0, 0, w, h);
  const P = crop.pts.map(([x, y]) => [x * w, y * h]);
  g.fillStyle = "rgba(15,23,42,.45)";          // dim everything outside the shape
  g.beginPath(); g.rect(0, 0, w, h); g.moveTo(...P[0]); [P[3], P[2], P[1]].forEach((p) => g.lineTo(...p)); g.closePath(); g.fill("evenodd");
  g.strokeStyle = "#22c55e"; g.lineWidth = 2.5;
  g.beginPath(); g.moveTo(...P[0]); P.slice(1).forEach((p) => g.lineTo(...p)); g.closePath(); g.stroke();
  P.forEach(([x, y]) => {
    g.beginPath(); g.arc(x, y, 13, 0, Math.PI * 2); g.fillStyle = "rgba(34,197,94,.25)"; g.fill();
    g.beginPath(); g.arc(x, y, 6, 0, Math.PI * 2); g.fillStyle = "#fff"; g.fill(); g.strokeStyle = "#16a34a"; g.stroke();
  });
}
function cropPoint(e) {
  const r = $("cropCanvas").getBoundingClientRect();
  return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
}
$("cropCanvas").addEventListener("pointerdown", (e) => {
  if (!crop.box) return;
  const [x, y] = cropPoint(e);
  let best = -1, bd = 1e9;
  crop.pts.forEach(([px, py], i) => {
    const d = Math.hypot((px - x) * crop.box.w, (py - y) * crop.box.h);
    if (d < bd) { bd = d; best = i; }
  });
  if (bd < 48) { crop.drag = best; $("cropCanvas").setPointerCapture(e.pointerId); e.preventDefault(); }
});
$("cropCanvas").addEventListener("pointermove", (e) => {
  if (crop.drag < 0) return;
  crop.pts[crop.drag] = cropPoint(e); drawCrop(); e.preventDefault();
});
["pointerup", "pointercancel"].forEach((ev) => $("cropCanvas").addEventListener(ev, () => (crop.drag = -1)));
window.addEventListener("resize", () => { if (!$("cropper").hidden) drawCrop(); });
$("cropClose").addEventListener("click", closeCropper);
$("cropFull").addEventListener("click", () => { crop.pts = [[0, 0], [1, 0], [1, 1], [0, 1]]; drawCrop(); });
$("cropAuto").addEventListener("click", async () => {
  try {
    const r = await api("/api/layouts/detect", { method: "POST", body: JSON.stringify({ upload_id: crop.src.upload_id }) });
    if (r.corners) { crop.pts = r.corners; drawCrop(); } else toast("Couldn't find it - drag the dots by hand.");
  } catch (e) { toast(e.message); }
});
$("cropDone").addEventListener("click", () => {
  const full = crop.pts.every(([x, y]) => (x < 0.01 || x > 0.99) && (y < 0.01 || y > 0.99));
  crop.src.corners = full ? null : crop.pts; crop.src.found = !full;
  closeCropper(); rerenderSources();
});

// ── photos (passport / stamp) ──
document.querySelectorAll("[data-sp]").forEach((b) => b.addEventListener("click", () => openSpecial(b.dataset.sp)));
$("spClose").addEventListener("click", closeSpecial);
$("spPhotoIn").addEventListener("change", (e) => {
  sp.photos = [...e.target.files].slice(0, 6);
  setPick("spPhotoName", sp.photos, "Choose photo");
  showErr("spErr", e.target.files.length > 6 ? "Only the first 6 photos are used." : "");
});

// Upload one source file (not shown in the list); retries on a weak connection.
async function uploadRaw(file) {
  const f = await shrinkPhoto(file);
  for (let attempt = 1; ; attempt++) {
    const fd = new FormData();
    fd.append("file", f, f.name);
    try { return await api("/api/uploads", { method: "POST", body: fd }); }
    catch (e) { if (!e.network || attempt >= 3) throw e; await sleep(2000 * attempt); }
  }
}

const ready = (s) => s && s.status === "ready";
$("spMake").addEventListener("click", async () => {
  showErr("spErr", "");
  const btn = $("spMake");
  if (files.length >= shop.limits.max_files) { showErr("spErr", `Maximum ${shop.limits.max_files} files per order.`); return; }
  const busy = [sp.front, sp.back, ...sp.pages].some((s) => s && s.status === "uploading");
  if (busy) { showErr("spErr", "Please wait - still uploading."); return; }
  let body;
  const corners = {}, rotation = {};
  const note = (s) => { if (ready(s)) { if (s.corners) corners[s.upload_id] = s.corners; if (s.rotate) rotation[s.upload_id] = s.rotate; } };
  if (sp.kind === "id_card") {
    if (!ready(sp.front) && !ready(sp.back)) { showErr("spErr", "Add the front or the back of the card."); return; }
    [sp.front, sp.back].forEach(note);
    body = { kind: "id_card", front: ready(sp.front) ? sp.front.upload_id : "", back: ready(sp.back) ? sp.back.upload_id : "",
      style: sp.style, place: sp.place, sets: sp.sets, look: sp.look, paper: sp.paper, corners, rotation };
  } else if (sp.kind === "doc_scan") {
    const pages = sp.pages.filter(ready);
    if (!pages.length) { showErr("spErr", "Add a photo of the page."); return; }
    pages.forEach(note);
    body = { kind: "doc_scan", uploads: pages.map((p) => p.upload_id), look: sp.look, paper: "A4", corners, rotation };
  } else {
    if (!sp.photos.length) { showErr("spErr", "Choose a photo."); return; }
    body = { kind: sp.kind, uploads: [], count: sp.count, paper: sp.paper };
  }
  btn.disabled = true;
  try {
    if (sp.kind === "passport" || sp.kind === "stamp") {
      for (let i = 0; i < sp.photos.length; i++) {
        btn.textContent = sp.photos.length > 1 ? `Uploading ${i + 1} of ${sp.photos.length}…` : "Uploading…";
        body.uploads.push((await uploadRaw(sp.photos[i])).upload_id);
      }
    }
    btn.textContent = "Making your page…";
    const r = await api("/api/layouts", { method: "POST", body: JSON.stringify(body) });
    files.push({ key: Math.random().toString(36).slice(2), status: "ready", upload_id: r.upload_id, pages: r.pages,
      name: r.filename, warnings: r.warnings || [], range: "", layout: r.layout, paper: r.paper });
    // photos are almost always wanted in colour; a clean B&W scan in B&W
    const wantColor = sp.kind === "passport" || sp.kind === "stamp" || (sp.kind === "id_card" && sp.look !== "bw");
    const target = wantColor && shop.caps.color ? "color" : (sp.look === "bw" ? "bw" : null);
    if (target && opts.color_mode !== target) $("segColor").querySelector(`[data-v="${target}"]`).click();
    closeSpecial();
    renderFiles();
    toast("Page ready - tap Preview to check it.");
  } catch (e) {
    showErr("spErr", e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Make my page";
  }
});

// "All pages" unless the customer picked "Choose pages" and typed something
const rangeOf = (f) => (f.mode === "custom" && f.range.trim()) ? f.range.trim() : "all";

// ── page-by-page preview before paying ──
let viewer = null;
function openViewer(key) {
  const f = files.find((x) => x.key === key); if (!f) return;
  viewer = { f, page: 1 };
  $("viewer").hidden = false; document.body.style.overflow = "hidden";
  showViewerPage();
}
function showViewerPage() {
  const { f, page } = viewer;
  $("vTitle").textContent = f.name;
  $("vPage").textContent = `Page ${page} of ${f.pages}`;
  $("vImg").src = `/api/uploads/${f.upload_id}/preview.png?page=${page}&size=900`;
  $("vPrev").disabled = page <= 1; $("vNext").disabled = page >= f.pages;
}
function closeViewer() { viewer = null; $("viewer").hidden = true; document.body.style.overflow = ""; }
$("vPrev").addEventListener("click", () => { if (viewer && viewer.page > 1) { viewer.page--; showViewerPage(); } });
$("vNext").addEventListener("click", () => { if (viewer && viewer.page < viewer.f.pages) { viewer.page++; showViewerPage(); } });
$("vClose").addEventListener("click", closeViewer);
document.addEventListener("keydown", (e) => {
  if (!viewer) return;
  if (e.key === "Escape") closeViewer();
  if (e.key === "ArrowRight") $("vNext").click();
  if (e.key === "ArrowLeft") $("vPrev").click();
});

// client-side page-range count (server re-checks everything)
function countRange(spec, total) {
  const s = (spec || "").trim().toLowerCase().replace(/\s+/g, "");
  if (!s || s === "all") return total;
  const set = new Set();
  for (const part of s.split(",")) {
    if (!part) continue;
    const m = part.match(/^(\d*)-(\d*)$/);
    if (m) {
      let a = m[1] ? +m[1] : 1, b = m[2] ? +m[2] : total;
      if (a > b) [a, b] = [b, a];
      if (a > total) return null;
      for (let i = Math.max(1, a); i <= Math.min(b, total); i++) set.add(i);
    } else if (/^\d+$/.test(part)) {
      const p = +part; if (p < 1 || p > total) return null; set.add(p);
    } else return null;
  }
  return set.size || null;
}

$("toOptions").addEventListener("click", () => {
  for (const f of files.filter((x) => x.status === "ready")) {
    if (f.mode === "custom" && !f.range.trim()) {
      showErr("filesErr", `${f.name}: type the pages to print (e.g. 1-3, 5) or choose "All pages".`); return;
    }
    if (countRange(rangeOf(f), f.pages) === null) {
      showErr("filesErr", `${f.name}: page range "${f.range}" is not valid. Example: 1-3, 5`); return;
    }
  }
  showErr("filesErr", ""); go("options");
});

// ── options ──
function seg(id, key) {
  $(id).querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    if (b.disabled) return;
    $(id).querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    opts[key] = b.dataset.v; updateOptionTotals();
  }));
}
seg("segColor", "color_mode"); seg("segSides", "sides"); seg("segOrient", "orientation");
$("paper").addEventListener("change", (e) => (opts.paper_size = e.target.value));
function setCopies(n) {
  const max = shop ? shop.limits.max_copies : 50;
  opts.copies = Math.max(1, Math.min(max, parseInt(n, 10) || 1));
  $("copies").value = opts.copies; updateOptionTotals();
}
$("cMinus").addEventListener("click", () => setCopies(opts.copies - 1));
$("cPlus").addEventListener("click", () => setCopies(opts.copies + 1));
$("copies").addEventListener("change", (e) => setCopies(e.target.value));

function rate(layout) {
  const p = shop.prices, color = opts.color_mode === "color", duplex = opts.sides !== "one" && !layout;
  return color ? (duplex ? p.color_duplex : p.color) : (duplex ? p.bw_duplex : p.bw);
}
function sheetPrice(f) {
  const l = shop && shop.layouts;
  if (!f.layout || !l) return 0;
  return f.layout === "id_card" ? l.id_card_price : l.photo_sheet_price;
}
function updateOptionTotals() {
  if (!shop) return;
  const ready = files.filter((f) => f.status === "ready");
  const sides = ready.reduce((a, f) => a + (countRange(rangeOf(f), f.pages) || 0), 0) * opts.copies;
  let total = Math.round(ready.reduce((a, f) => {
    const n = (countRange(rangeOf(f), f.pages) || 0) * opts.copies;
    return a + n * (sheetPrice(f) || rate(f.layout));
  }, 0) * 100);
  if (total > 0 && shop.prices.min_order) total = Math.max(total, Math.round(shop.prices.min_order * 100));
  $("optPages").textContent = `${sides} page${sides !== 1 ? "s" : ""} × ₹${rate()}`;
  $("optTotal").textContent = rupees(total);
}

function itemsPayload() {
  return files.filter((f) => f.status === "ready").map((f) => ({
    upload_id: f.upload_id, page_range: rangeOf(f), color_mode: opts.color_mode, sides: opts.sides,
    copies: opts.copies, paper_size: opts.paper_size, orientation: opts.orientation,
  }));
}

$("toPay").addEventListener("click", () => go("pay"));

// ── pay ──
async function loadQuote() {
  showErr("payErr", "");
  $("summary").innerHTML = `<div class="muted">Calculating…</div>`;
  $("payOnline").hidden = $("payCounter").hidden = true;
  try {
    const q = await api("/api/quote", { method: "POST", body: JSON.stringify({ items: itemsPayload() }) });
    $("summary").innerHTML = q.items.map((i) => `
      <div class="sumrow"><div><div>${esc(i.filename)}</div>
        <div class="muted">${i.selected_pages} page${i.selected_pages > 1 ? "s" : ""}${i.page_range !== "all" ? ` (${esc(i.page_range)})` : ""}
        · ${i.color_mode === "bw" ? "B&W" : "Colour"} · ${i.sides === "one" ? "1-sided" : "2-sided"} · ${i.copies} cop${i.copies > 1 ? "ies" : "y"} · ${esc(i.paper_size)}</div></div>
        <strong>${rupees(i.amount_paise)}</strong></div>`).join("");
    $("payTotal").textContent = rupees(q.amount_paise);
    $("minNote").hidden = q.amount_paise === q.subtotal_paise;
    $("minNote").textContent = `Minimum order amount is ${rupees(q.amount_paise)}.`;
    const pay = shop.payments;
    if (q.amount_paise === 0) {
      $("payCounter").hidden = false; $("payCounter").textContent = "Print now";
      $("payCounter").dataset.method = "counter";
      return;
    }
    $("payCounter").dataset.method = "counter";
    $("payOnline").hidden = !pay.online;
    $("payOnline").textContent = (pay.razorpay || pay.zoho) ? `Pay ${rupees(q.amount_paise)} online · UPI / Card` : `Pay ${rupees(q.amount_paise)} by UPI`;
    $("payCounter").hidden = !pay.counter;
    $("payCounter").textContent = shop.counter_mode === "print_first" ? "Print now, pay at counter" : "Pay cash at counter";
    $("payCounter").className = pay.online ? "btn outline block" : "btn primary block";
  } catch (e) {
    $("summary").innerHTML = ""; showErr("payErr", e.message);
  }
}

async function placeOrder(method, btn) {
  showErr("payErr", "");
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = "Please wait…";
  try {
    // Same checkout id on every retry/double tap -> the shop creates ONE order, never two.
    checkoutRef = checkoutRef || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
    const body = JSON.stringify({ items: itemsPayload(), customer_name: $("custName").value.trim(),
      pay_method: method, client_ref: checkoutRef });
    let o;
    for (let attempt = 1; ; attempt++) {
      try { o = await api("/api/orders", { method: "POST", body }); break; }
      catch (e) {
        if (!e.network || attempt >= 4) throw e;
        btn.textContent = `Weak connection - retrying (${attempt}/3)…`;
        await sleep([2000, 4000, 8000][attempt - 1]);
      }
    }
    checkoutRef = null;
    current = { id: o.id, k: o.access_key };
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...current, t: Date.now() }));
    files = []; renderFiles();
    order = o; go("status"); renderStatus();
    startPolling();
    if (o.razorpay) openRazorpay();
    if (o.zoho) openZoho();
  } catch (e) {
    showErr("payErr", e.message);
  } finally { btn.disabled = false; btn.textContent = label; }
}
$("payOnline").addEventListener("click", (e) => placeOrder("online", e.currentTarget));
$("payCounter").addEventListener("click", (e) => placeOrder("counter", e.currentTarget));

// ── razorpay ──
function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve();
  if (razorpayLoaded) return razorpayLoaded;
  razorpayLoaded = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = resolve;
    s.onerror = () => { razorpayLoaded = null; reject(new Error("Could not load payment page. Check internet.")); };
    document.head.appendChild(s);
  });
  return razorpayLoaded;
}
async function openRazorpay() {
  if (!order || !order.razorpay) return;
  const btn = $("rzpOpen");
  btn.disabled = true;
  try { await loadRazorpay(); } catch (e) { toast(e.message); btn.disabled = false; return; }
  btn.disabled = false;
  const r = order.razorpay;
  const rz = new window.Razorpay({
    key: r.key_id, amount: r.amount, currency: "INR", order_id: r.order_id, name: r.name, description: r.description,
    theme: { color: "#2563eb" },
    handler: async (resp) => {
      $("statusLine").textContent = "Confirming payment…";
      try {
        order = await api(`/api/orders/${current.id}/razorpay?k=${encodeURIComponent(current.k)}`, {
          method: "POST", body: JSON.stringify(resp) });
        renderStatus();
      } catch (e) { toast(e.message, 6000); poll(); }
    },
    modal: { ondismiss: () => poll() },
  });
  rz.on("payment.failed", (resp) => toast("Payment failed: " + ((resp.error && resp.error.description) || "try again"), 6000));
  rz.open();
}
$("rzpOpen").addEventListener("click", openRazorpay);

// ── Zoho Payments ──
let zohoLoaded = null;
function loadZoho() {
  if (window.ZPayments) return Promise.resolve();
  if (zohoLoaded) return zohoLoaded;
  zohoLoaded = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://static.zohocdn.com/zpay/zpay-js/v1/zpayments.js";
    s.onload = resolve;
    s.onerror = () => { zohoLoaded = null; reject(new Error("Could not load payment page. Check internet.")); };
    document.head.appendChild(s);
  });
  return zohoLoaded;
}
async function openZoho() {
  if (!order || !order.zoho) return;
  const btn = $("zohoOpen");
  btn.disabled = true;
  let widget = null;
  try {
    await loadZoho();
    const z = order.zoho;
    const other = { api_key: z.api_key };
    if (z.test_mode) other.is_test_mode = true;
    widget = new window.ZPayments({ account_id: z.account_id, domain: "IN", otherOptions: other });
    const data = await widget.requestPaymentMethod({
      amount: (z.amount / 100).toFixed(2), currency_code: "INR", currency_symbol: "₹",
      payments_session_id: z.session_id, business: z.business, description: z.description,
    });
    $("statusLine").textContent = "Confirming payment…";
    try {   // the shop asks Zoho itself before printing
      order = await api(`/api/orders/${current.id}/zoho?k=${encodeURIComponent(current.k)}`, {
        method: "POST", body: JSON.stringify({ payments_session_id: z.session_id,
          payment_id: (data && data.payment_id) || "", signature: (data && data.signature) || "" }) });
      renderStatus();
    } catch (e) { toast(e.message, 6000); poll(); }
  } catch (err) {
    if (!err || err.code !== "widget_closed") toast("Payment did not complete: " + ((err && (err.message || err.code)) || "try again"), 6000);
    poll();
  } finally {
    try { widget && widget.close(); } catch {}
    btn.disabled = false;
  }
}
$("zohoOpen").addEventListener("click", openZoho);

// ── UPI ──
$("claimPaid").addEventListener("click", async () => {
  const btn = $("claimPaid"); btn.disabled = true;
  try {
    order = await api(`/api/orders/${current.id}/claim-paid?k=${encodeURIComponent(current.k)}`, {
      method: "POST", body: JSON.stringify({ utr: $("utr").value }) });
    renderStatus();
  } catch (e) { toast(e.message); } finally { btn.disabled = false; }
});

// ── UPI apps ──
// A plain upi:// link opens whatever app the phone set as default (often WhatsApp).
// On Android an intent link with a package opens that exact app; iPhone uses each app's own scheme.
const UPI_APPS = [
  { name: "Google Pay", pkg: "com.google.android.apps.nbu.paisa.user", ios: "gpay://upi/pay" },
  { name: "PhonePe", pkg: "com.phonepe.app", ios: "phonepe://pay" },
  { name: "Paytm", pkg: "net.one97.paytm", ios: "paytmmp://pay" },
  { name: "BHIM", pkg: "in.org.npci.upiapp", ios: "bhim://upi/pay" },
  { name: "YONO SBI", pkg: "com.sbi.lotusintouch" },
  { name: "Amazon Pay", pkg: "in.amazon.mShop.android.shopping" },
  { name: "CRED", pkg: "com.dreamplug.androidapp", ios: "credpay://upi/pay" },
  { name: "WhatsApp", pkg: "com.whatsapp" },
  { name: "iMobile", sub: "ICICI", pkg: "com.csam.icici.bank.imobile" },
  { name: "HDFC Bank", pkg: "com.snapwork.hdfc" },
  { name: "Axis", pkg: "com.axis.mobile" },
  { name: "Kotak", pkg: "com.msf.kbank.mobile" },
];
const IS_ANDROID = /android/i.test(navigator.userAgent);
const IS_IOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
let upiRenderedFor = "";

function renderUpiApps(uri) {
  if (upiRenderedFor === uri) return;
  upiRenderedFor = uri;
  const query = uri.split("?")[1] || "";
  const back = encodeURIComponent(location.href.split("#")[0] + "#upi-app-missing");
  let html = "";
  if (IS_ANDROID) {
    html = UPI_APPS.map((a) =>
      `<a href="intent://pay?${query}#Intent;scheme=upi;package=${a.pkg};S.browser_fallback_url=${back};end">${esc(a.name)}${a.sub ? `<small>${esc(a.sub)}</small>` : ""}</a>`).join("");
    html += `<a class="any" href="intent://pay?${query}#Intent;scheme=upi;end">Any UPI app (bank apps, others)</a>`;
  } else if (IS_IOS) {
    html = UPI_APPS.filter((a) => a.ios).map((a) => `<a href="${a.ios}?${query}">${esc(a.name)}</a>`).join("");
    html += `<a class="any" href="${esc(uri)}">Any UPI app</a>`;
  }
  $("upiApps").innerHTML = html;
  $("upiApps").previousElementSibling.hidden = !html;  // "Tap the app you use" label
  $("upiTip").hidden = !IS_ANDROID;
}
function checkUpiMissing() {
  if (location.hash === "#upi-app-missing") {
    toast("That app isn't on this phone. Tap another app, or scan the QR below.", 5000);
    history.replaceState(null, "", location.pathname + location.search);
  }
}
window.addEventListener("hashchange", checkUpiMissing);

// ── ready alert: phone may be in a pocket ──
let lastStatus = null;
function readyAlert(token) {
  try { navigator.vibrate && navigator.vibrate([250, 120, 250, 120, 400]); } catch {}
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.2, 0.4].forEach((t, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = [660, 880, 1100][i]; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.3, ctx.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.18);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.2);
    });
  } catch {}
  toast(`Token #${token} is ready - collect it at the counter`, 8000);
}

// ── status ──
const FINAL = ["printed", "cancelled", "expired"];
function renderStatus() {
  if (!order) return;
  const o = order;
  $("token").textContent = "#" + o.token;
  const ahead = o.queue_ahead;
  $("statusLine").textContent = (o.message || "") +
    (ahead ? ` · ${ahead} order${ahead > 1 ? "s" : ""} ahead of you` : "");
  if (shop && shop.phone) {
    $("helpLine").hidden = false;
    $("shopTel").textContent = shop.phone;
    $("shopTel").href = "tel:" + shop.phone.replace(/[^\d+]/g, "");
  }
  if (lastStatus && lastStatus !== "printed" && o.status === "printed") readyAlert(o.token);
  lastStatus = o.status;
  const st = o.status;
  const paidish = o.paid || ["queued", "printing", "printed", "waiting_approval", "waiting_flip"].includes(st);
  const marks = {
    paid: st === "awaiting_payment" ? "now" : paidish ? "done" : "",
    queued: st === "queued" || st === "waiting_approval" ? "now" : ["printing", "printed", "waiting_flip"].includes(st) ? "done" : "",
    printing: st === "printing" || st === "waiting_flip" ? "now" : st === "printed" ? "done" : st === "failed" ? "fail" : "",
    printed: st === "printed" ? "done" : "",
  };
  $("timeline").querySelectorAll("li").forEach((li) => { li.className = marks[li.dataset.t] || ""; });
  $("timeline").querySelector('[data-t="paid"]').textContent = o.pay_method === "counter" && !o.paid ? "Counter" : "Payment";

  const total = o.items.reduce((a, i) => a + i.selected_pages * i.copies, 0);
  const done = o.items.reduce((a, i) => a + (i.status === "printed" ? i.selected_pages * i.copies : i.pages_printed), 0);
  $("progressWrap").hidden = !(st === "printing" || st === "printed" || st === "waiting_flip");
  $("progressBar").style.width = (total ? Math.min(100, (done / total) * 100) : 0) + "%";

  const awaiting = st === "awaiting_payment";
  $("payBox").hidden = !awaiting;
  $("rzpBox").hidden = !(awaiting && o.razorpay);
  $("zohoBox").hidden = !(awaiting && o.zoho);
  $("upiBox").hidden = !(awaiting && o.upi);
  $("counterBox").hidden = !(awaiting && o.pay_method === "counter");
  $("payAmt").textContent = rupees(o.amount_paise);
  $("cAmt").textContent = rupees(o.amount_paise); $("cTok").textContent = "#" + o.token;
  if (awaiting && o.upi) {
    renderUpiApps(o.upi.uri);
    $("upiId").textContent = o.upi.upi_id;
    const src = `/api/orders/${o.id}/upi.png?k=${encodeURIComponent(current.k)}`;
    if ($("upiQr").getAttribute("src") !== src) $("upiQr").src = src;
    $("claimNote").hidden = !o.customer_claimed_paid;
    $("claimPaid").textContent = o.customer_claimed_paid ? "Payment sent ✓" : "I have paid";
  }
  $("statusItems").innerHTML = o.items.map((i) => `
    <div class="sumrow"><div><div>${esc(i.filename)}</div>
      <div class="muted">${i.selected_pages} pg · ${i.color_mode === "bw" ? "B&W" : "Colour"} · ${i.sides === "one" ? "1-sided" : "2-sided"} · ×${i.copies}</div></div>
      <span class="pill ${i.status === "printed" ? "printed" : i.status === "failed" ? "failed" : i.status === "printing" ? "printing" : "queued"}">${
        i.status === "printed" ? "Printed" : i.status === "failed" ? "Problem" : i.status === "printing" ? "Printing" : "Waiting"}</span></div>`).join("");
  if (st === "printed") { document.title = `✅ Token #${o.token} ready`; }
  if (FINAL.includes(st)) stopPolling();
}

async function poll() {
  if (!current) return;
  try {
    order = await api(`/api/orders/${current.id}?k=${encodeURIComponent(current.k)}`);
    pollFails = 0; $("netBanner").hidden = true;
    renderStatus();
  } catch (e) {
    if (/not found/i.test(e.message)) { forget(); return; }
    if (++pollFails >= 2) $("netBanner").hidden = false;
  }
}
function startPolling() { stopPolling(); pollTimer = setInterval(poll, 2500); }
function stopPolling() { if (pollTimer) clearInterval(pollTimer); pollTimer = null; }
function forget() { stopPolling(); current = null; order = null; localStorage.removeItem(STORE_KEY); }

$("newOrder").addEventListener("click", () => {
  if (order && !FINAL.includes(order.status) && order.status !== "failed") {
    if (!confirm(`Token #${order.token} is not finished yet. Start a new order anyway? (This one continues.)`)) return;
  }
  forget(); go("files");
  if (shop && !shop.accepting_orders) location.reload();
});
document.addEventListener("visibilitychange", () => { if (!document.hidden && current) poll(); });

// ── boot ──
(async function boot() {
  checkUpiMissing();
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (saved && Date.now() - saved.t < 12 * 3600 * 1000) current = { id: saved.id, k: saved.k };
  } catch {}
  try { await loadShop(); } catch { toast("Can't reach the shop. Check you're on the shop's Wi-Fi.", 8000); return; }
  if (current) {
    await poll();
    if (order && !FINAL.includes(order.status)) { go("status"); startPolling(); return; }
    if (order && order.status === "printed" && Date.now() - order.created_at * 1000 < 3600 * 1000) { go("status"); return; }
    forget();
  }
  renderFiles();
})();
