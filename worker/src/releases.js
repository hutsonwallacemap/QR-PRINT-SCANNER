// Shop-app releases published on GitHub (by the "Build Windows EXE" workflow on a v* tag).
// Read with the public GitHub API, cached in the database for 10 minutes so the
// platform calls GitHub at most a few times an hour.

import { versionLess } from "./billing.js";
import { getSetting, setSetting } from "./db.js";

const CACHE_SECONDS = 600;
const RETRY_SECONDS = 120;
export const DEFAULT_REPO = "hutsonwallacemap/QR-PRINT-SCANNER";
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function releasesRepo(env, cfg = {}) {
  const r = String(cfg.releases_repo || env.RELEASES_REPO || DEFAULT_REPO).trim();
  return REPO_RE.test(r) ? r : DEFAULT_REPO;
}

/** GitHub release list -> [{version, url, zip_url, sha256, notes, published_at, prerelease}], newest first.
 *  A release counts only with a QRPrintShop.exe and its SHA-256 (asset digest or "SHA256:" in the notes). */
export function parseReleases(list) {
  return (Array.isArray(list) ? list : [])
    .filter((r) => r && !r.draft)
    .map((r) => {
      const assets = Array.isArray(r.assets) ? r.assets : [];
      const exe = assets.find((a) => /^QRPrintShop\.exe$/i.test(a.name || ""));
      const zip = assets.find((a) => /\.zip$/i.test(a.name || ""));
      const body = String(r.body || "");
      const inNotes = body.match(/SHA256:\s*([0-9a-f]{64})/i);
      const digest = exe && /^sha256:([0-9a-f]{64})$/i.exec(String(exe.digest || ""));
      return {
        version: String(r.tag_name || "").replace(/^v/i, ""),
        prerelease: Boolean(r.prerelease),
        published_at: r.published_at || "",
        notes: body.replace(/SHA256:\s*[0-9a-f]{64}/i, "").trim().slice(0, 300),
        url: exe ? String(exe.browser_download_url || "") : "",
        zip_url: zip ? String(zip.browser_download_url || "") : "",
        sha256: String((digest && digest[1]) || (inNotes && inNotes[1]) || "").toLowerCase(),
      };
    })
    .filter((r) => /^\d+(\.\d+){1,3}$/.test(r.version) && r.url.startsWith("https://") && r.sha256.length === 64)
    .sort((a, b) => (versionLess(a.version, b.version) ? 1 : versionLess(b.version, a.version) ? -1 : 0));
}

/** release.json (uploaded by the build next to the EXE) -> one release entry, or null. */
export function parseReleaseJson(repo, data) {
  const v = String((data && data.version) || "").replace(/^v/i, "");
  const sha = String((data && data.sha256) || "").toLowerCase();
  if (!/^\d+(\.\d+){1,3}$/.test(v) || !/^[0-9a-f]{64}$/.test(sha)) return null;
  const base = `https://github.com/${repo}/releases/download/v${v}/`;
  return { version: v, prerelease: false, published_at: String(data.published_at || ""),
    notes: (Array.isArray(data.notes) ? data.notes.join(" ") : String(data.notes || "")).trim().slice(0, 300),
    url: base + (data.exe || "QRPrintShop.exe"),
    zip_url: base + (data.zip || "QRPrintShop.zip"), sha256: sha };
}

function merge(...lists) {
  const by = {};
  for (const list of lists) for (const r of list || []) if (r && r.version && !by[r.version]) by[r.version] = r;
  return Object.values(by).sort((a, b) => (versionLess(a.version, b.version) ? 1 : versionLess(b.version, a.version) ? -1 : 0));
}

export async function releases(db, env, now, { force = false, repo } = {}) {
  let cached = {};
  try { cached = JSON.parse((await getSetting(db, "releases_cache", "{}")) || "{}"); } catch { cached = {}; }
  const sameRepo = !repo || cached.repo === repo;
  if (!force && sameRepo && cached.at && now - cached.at < CACHE_SECONDS) return cached.list || [];
  repo = repo || releasesRepo(env);
  const known = sameRepo ? cached.list || [] : [];
  const errors = [];
  // 1) the full list from the GitHub API (often refused from shared Cloudflare addresses: 60 calls/hour per IP)
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=15`, {
      headers: { "User-Agent": "QRPrintShop-platform", Accept: "application/vnd.github+json",
        ...(env.GITHUB_TOKEN ? { Authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) },
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status}`);
    const list = merge(parseReleases(await res.json()), known);
    await setSetting(db, "releases_cache", JSON.stringify({ at: now, repo, list }));
    return list;
  } catch (e) { errors.push(String((e && e.message) || e)); }
  // 2) the newest release's release.json, a plain github.com download (no API limit)
  try {
    const res = await fetch(`https://github.com/${repo}/releases/latest/download/release.json`, {
      headers: { "User-Agent": "QRPrintShop-platform" }, redirect: "follow",
    });
    if (!res.ok) throw new Error(`release.json ${res.status}`);
    const latest = parseReleaseJson(repo, JSON.parse((await res.text()).replace(/^﻿/, "")));
    if (!latest) throw new Error("release.json is not valid");
    const list = merge([latest], known);
    await setSetting(db, "releases_cache", JSON.stringify({ at: now, repo, list }));
    return list;
  } catch (e) { errors.push(String((e && e.message) || e)); }
  console.error("releases:", errors.join("; "));
  // keep what we had; try again in 2 minutes
  await setSetting(db, "releases_cache", JSON.stringify({ ...cached, repo: cached.repo || repo, list: known,
    at: now - CACHE_SECONDS + RETRY_SECONDS, error: errors.join("; ") }));
  return known;
}

export const newest = (list) => (list && list.length ? list[0] : null);
