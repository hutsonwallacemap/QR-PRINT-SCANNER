"""Platform web app: shop sync + permanent QR + super admin panel.

Environment (set in Vercel -> Settings -> Environment Variables):
  DATABASE_URL         Supabase Postgres pooler URL (port 6543). Without it: local SQLite.
  SUPERADMIN_PASSWORD  password for /super (required to log in)
  SUPERADMIN_SECRET    optional; signs login cookies (defaults to a hash of the password)
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import time
from datetime import timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from qrprint import totp

from . import billing
from .db import DB

STATIC = Path(__file__).resolve().parent.parent / "worker" / "public" / "super-static"   # shared with the Cloudflare version
ONLINE_AFTER = 900          # shop app syncs every 5 min (and at once when its link changes)
SESSION_HOURS = 12
COOKIE = "qp_super"
SHOP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$")
NO_STORE = {"Cache-Control": "no-store"}


def _hash(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()


def _valid_target(url: str) -> bool:
    u = urlparse(url or "")
    return u.scheme == "https" and bool(u.hostname) and not u.username


def _ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    return fwd.split(",")[0].strip() or (request.client.host if request.client else "?")


# ── request bodies ────────────────────────────────────────────────────

class OrderIn(BaseModel):
    order_id: str
    token: int = 0
    day: str = ""
    created_at: float = 0
    status: str = ""
    pay_method: str = ""
    paid: bool = False
    amount_paise: int = 0
    bw_sides: int = 0
    color_sides: int = 0
    sheets: int = 0
    files: int = 0
    two_sided: bool = False


class SyncIn(BaseModel):
    shop_id: str
    secret: str
    target_url: str = ""
    name: str = ""
    phone: str = ""
    address: str = ""
    version: str = ""
    info: Dict[str, Any] = Field(default_factory=dict)
    orders: List[OrderIn] = Field(default_factory=list)


class HeartbeatIn(BaseModel):          # shop apps before the platform update
    shop_id: str
    target_url: str
    secret: str = ""
    shop_name: str = ""


class ClaimIn(BaseModel):
    shop_id: str
    secret: str
    period: str
    ref: str = ""


class LoginIn(BaseModel):
    password: str
    code: str = ""


def create_app(db: Optional[DB] = None) -> FastAPI:
    db = db or DB()
    app = FastAPI(title="QR Print Shop platform", docs_url=None, redoc_url=None)
    app.add_middleware(GZipMiddleware, minimum_size=800)
    app.mount("/super-static", StaticFiles(directory=str(STATIC)), name="super-static")
    app.state.db = db

    # ── shops: identity ──
    def claim_shop(shop_id: str, secret: str) -> Dict[str, Any]:
        sid = re.sub(r"[^a-z0-9-]+", "-", (shop_id or "").strip().lower()).strip("-")[:40]
        if not SHOP_ID_RE.match(sid):
            raise HTTPException(400, "Invalid shop ID (3-40 letters, numbers, hyphens).")
        if len(secret or "") < 16:
            raise HTTPException(400, "Missing shop secret. Please update QR Print Shop.")
        shop = db.one("SELECT * FROM shops WHERE shop_id=?", [sid])
        if shop:
            if not hmac.compare_digest(shop["secret_hash"], _hash(secret)):
                raise HTTPException(403, "This shop ID belongs to another shop. Choose a different shop ID.")
            return shop
        now = time.time()
        cfg = billing.settings(db)
        db.execute(
            "INSERT INTO shops(shop_id, secret_hash, first_seen, last_seen, trial_ends) VALUES(?,?,?,?,?) "
            "ON CONFLICT (shop_id) DO NOTHING",
            [sid, _hash(secret), now, now, now + int(cfg["trial_days"]) * billing.DAY],
        )
        shop = db.one("SELECT * FROM shops WHERE shop_id=?", [sid])
        if not shop or not hmac.compare_digest(shop["secret_hash"], _hash(secret)):
            raise HTTPException(403, "This shop ID belongs to another shop.")
        return shop

    # ── public pages ──
    @app.get("/", response_class=HTMLResponse)
    def home():
        return HTMLResponse(
            "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'>"
            "<title>QR Print Shop</title><body style='font-family:system-ui;padding:40px;text-align:center'>"
            "<h2>QR Print Shop</h2><p>Scan the QR code at your print shop to print from your phone.</p></body>")

    @app.get("/healthz")
    def health():
        return {"ok": True, "role": "registry", "platform": True,
                "storage": "postgres" if db.postgres else "sqlite"}

    @app.get("/s/{shop_id}")
    def go(shop_id: str):
        row = db.one("SELECT target_url, url_updated_at FROM shops WHERE shop_id=?", [shop_id.lower()])
        if row and row["target_url"] and time.time() - row["url_updated_at"] < ONLINE_AFTER:
            return RedirectResponse(row["target_url"], status_code=307, headers=NO_STORE)
        return HTMLResponse(OFFLINE, status_code=503, headers=NO_STORE)

    # ── shop app endpoints ──
    @app.post("/api/registry/heartbeat")
    def heartbeat(body: HeartbeatIn):
        if not _valid_target(body.target_url):
            raise HTTPException(400, "Target must be an https:// address.")
        shop = claim_shop(body.shop_id, body.secret)
        db.execute("UPDATE shops SET target_url=?, url_updated_at=?, last_seen=?, name=CASE WHEN ?<>'' THEN ? ELSE name END "
                   "WHERE shop_id=?", [body.target_url.rstrip("/"), time.time(), time.time(),
                                       body.shop_name[:80], body.shop_name[:80], shop["shop_id"]])
        return {"ok": True}

    @app.post("/api/shop/sync")
    def sync(body: SyncIn):
        shop = claim_shop(body.shop_id, body.secret)
        now = time.time()
        fields = {"name": body.name[:80], "phone": body.phone[:30], "address": body.address[:120],
                  "version": body.version[:20], "info": json.dumps(body.info)[:20000], "last_seen": now}
        sets = ", ".join(f"{k}=?" for k in fields)
        params: List[Any] = list(fields.values())
        if body.target_url and _valid_target(body.target_url):
            sets += ", target_url=?, url_updated_at=?"
            params += [body.target_url.rstrip("/"), now]
        db.execute(f"UPDATE shops SET {sets} WHERE shop_id=?", params + [shop["shop_id"]])
        rows = [[shop["shop_id"], o.order_id[:40], o.token, o.day[:10], o.created_at, o.status[:20],
                 o.pay_method[:20], int(o.paid), max(0, o.amount_paise), max(0, o.bw_sides),
                 max(0, o.color_sides), max(0, o.sheets), max(0, o.files), int(o.two_sided)]
                for o in body.orders[:500]]
        db.executemany(
            "INSERT INTO shop_orders(shop_id, order_id, token, day, created_at, status, pay_method, paid, "
            "amount_paise, bw_sides, color_sides, sheets, files, two_sided) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT (shop_id, order_id) DO UPDATE SET status=excluded.status, paid=excluded.paid, "
            "amount_paise=excluded.amount_paise, bw_sides=excluded.bw_sides, color_sides=excluded.color_sides, "
            "sheets=excluded.sheets, files=excluded.files, two_sided=excluded.two_sided, "
            "pay_method=excluded.pay_method", rows)
        cfg = billing.settings(db)
        shop = db.one("SELECT * FROM shops WHERE shop_id=?", [shop["shop_id"]])
        shop = billing.apply_default_plan(db, shop, cfg)
        billing.ensure_bills(db, shop, cfg, now)
        lic = billing.licence(db, shop, cfg, now)
        lic["received"] = len(rows)
        return JSONResponse(lic, headers=NO_STORE)

    @app.post("/api/shop/claim-paid")
    def claim_paid(body: ClaimIn):
        shop = claim_shop(body.shop_id, body.secret)
        ref = "".join(ch for ch in body.ref if ch.isalnum())[:30] or "claimed"
        n = db.execute("UPDATE bills SET claimed_ref=?, claimed_at=? WHERE shop_id=? AND period=? AND status='due'",
                       [ref, time.time(), shop["shop_id"], body.period])
        if not n:
            raise HTTPException(404, "No unpaid bill for that month.")
        return {"ok": True}

    # ── super admin: auth ──
    def _secret() -> bytes:
        pw = os.environ.get("SUPERADMIN_PASSWORD", "")
        return (os.environ.get("SUPERADMIN_SECRET") or _hash("qp-super:" + pw)).encode()

    def _make_token() -> str:
        exp = int(time.time() + SESSION_HOURS * 3600)
        sig = hmac.new(_secret(), str(exp).encode(), hashlib.sha256).hexdigest()
        return f"{exp}.{sig}"

    def _valid_token(tok: str) -> bool:
        try:
            exp, sig = tok.split(".", 1)
            good = hmac.new(_secret(), exp.encode(), hashlib.sha256).hexdigest()
            return int(exp) > time.time() and hmac.compare_digest(sig, good)
        except Exception:
            return False

    def admin(request: Request) -> None:
        if not os.environ.get("SUPERADMIN_PASSWORD") or not _valid_token(request.cookies.get(COOKIE, "")):
            raise HTTPException(401, "Please log in.")
        if request.method not in ("GET", "HEAD") and request.headers.get("x-admin") != "1":
            raise HTTPException(403, "Missing admin header.")

    @app.get("/super", response_class=HTMLResponse)
    def super_page():
        return FileResponse(STATIC / "super.html", headers={**NO_STORE, "X-Frame-Options": "DENY"})

    @app.get("/api/super/session")
    def session(request: Request):
        return {"logged_in": _valid_token(request.cookies.get(COOKIE, "")),
                "configured": bool(os.environ.get("SUPERADMIN_PASSWORD")),
                "two_step": bool(os.environ.get("SUPERADMIN_TOTP_SECRET", "").strip())}

    @app.get("/api/super/two-step-setup")
    def two_step_setup(request: Request):
        """A fresh secret + QR for the owner to put in Vercel as SUPERADMIN_TOTP_SECRET (not stored here)."""
        admin(request)
        import base64
        import io

        import qrcode
        secret = totp.new_secret()
        buf = io.BytesIO()
        qrcode.make(totp.uri(secret, "Super admin")).save(buf, format="PNG")
        return JSONResponse({"secret": secret, "qr": "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode(),
                             "enabled": bool(os.environ.get("SUPERADMIN_TOTP_SECRET", "").strip())}, headers=NO_STORE)

    @app.post("/api/super/login")
    def login(request: Request, body: LoginIn, response: Response):
        pw = os.environ.get("SUPERADMIN_PASSWORD", "")
        if not pw:
            raise HTTPException(400, "Set SUPERADMIN_PASSWORD in Vercel → Settings → Environment Variables, then redeploy.")
        ip, now = _ip(request), time.time()
        db.execute("DELETE FROM login_attempts WHERE at<?", [now - 3600])
        recent = db.one("SELECT COUNT(*) AS n FROM login_attempts WHERE ip=? AND at>?", [ip, now - 600])
        if recent and int(recent["n"]) >= 6:
            raise HTTPException(429, "Too many wrong attempts. Wait 10 minutes.")
        if not hmac.compare_digest(body.password.encode(), pw.encode()):
            db.execute("INSERT INTO login_attempts(ip, at) VALUES(?,?)", [ip, now])
            raise HTTPException(401, "Wrong password.")
        tfa = os.environ.get("SUPERADMIN_TOTP_SECRET", "").strip()
        if tfa:
            if not body.code:
                raise HTTPException(401, "totp_required")
            if not totp.verify(tfa, body.code):
                db.execute("INSERT INTO login_attempts(ip, at) VALUES(?,?)", [ip, now])
                raise HTTPException(401, "Wrong 6-digit code.")
        response.set_cookie(COOKIE, _make_token(), max_age=SESSION_HOURS * 3600, httponly=True,
                            samesite="strict", secure=request.url.scheme == "https", path="/")
        return {"ok": True}

    @app.post("/api/super/logout")
    def logout(response: Response):
        response.delete_cookie(COOKIE, path="/")
        return {"ok": True}

    # ── super admin: data ──
    def shop_row(shop: Dict[str, Any], cfg: Dict[str, str], now: float) -> Dict[str, Any]:
        lic = billing.licence(db, shop, cfg, now)
        info = json.loads(shop["info"] or "{}")
        return {
            "shop_id": shop["shop_id"], "name": shop["name"], "phone": shop["phone"], "address": shop["address"],
            "version": shop["version"], "first_seen": shop["first_seen"], "last_seen": shop["last_seen"],
            "online": now - shop["last_seen"] < ONLINE_AFTER,
            "mobile_link": bool(shop["target_url"]) and now - shop["url_updated_at"] < ONLINE_AFTER,
            "status": lic["status"], "message": lic["message"], "plan": lic["plan"],
            "this_month": lic["this_month"],
            "unpaid_paise": sum(b["amount_paise"] for b in lic["bills"]),
            "claimed": any(b["claimed"] for b in lic["bills"]),
            "override": shop["override"], "notes": shop["notes"], "info": info,
        }

    def all_shops(now: float) -> List[Dict[str, Any]]:
        cfg = billing.settings(db)
        out = []
        for s in db.all("SELECT * FROM shops ORDER BY last_seen DESC"):
            s = billing.apply_default_plan(db, s, cfg)
            billing.ensure_bills(db, s, cfg, now)
            out.append(shop_row(s, cfg, now))
        return out

    def series(shop_id: Optional[str], days: int, now: float) -> List[Dict[str, Any]]:
        start_day = (billing.ist(now) - timedelta(days=days - 1)).strftime("%Y-%m-%d")
        where, params = "day>=?", [start_day]
        if shop_id:
            where += " AND shop_id=?"
            params.append(shop_id)
        rows = db.all(
            "SELECT day, COUNT(*) AS orders, "
            "COALESCE(SUM(CASE WHEN status='printed' THEN bw_sides+color_sides ELSE 0 END),0) AS sides, "
            "COALESCE(SUM(CASE WHEN paid=1 THEN amount_paise ELSE 0 END),0) AS paid_paise "
            f"FROM shop_orders WHERE {where} GROUP BY day ORDER BY day", params)
        by = {r["day"]: r for r in rows}
        out = []
        for i in range(days):
            d = (billing.ist(now) - timedelta(days=days - 1 - i)).strftime("%Y-%m-%d")
            r = by.get(d, {})
            out.append({"day": d, "orders": int(r.get("orders") or 0), "sides": int(r.get("sides") or 0),
                        "paid_paise": int(r.get("paid_paise") or 0)})
        return out

    @app.get("/api/super/overview")
    def overview(request: Request):
        admin(request)
        now = time.time()
        shops = all_shops(now)
        p_start, p_end, _ = billing.month_bounds(billing.period_of(now))
        today = billing.ist(now).strftime("%Y-%m-%d")

        def totals(where: str, params: List[Any]) -> Dict[str, int]:
            r = db.one("SELECT COUNT(*) AS orders, "
                       "COALESCE(SUM(CASE WHEN status='printed' THEN bw_sides+color_sides ELSE 0 END),0) AS sides, "
                       "COALESCE(SUM(CASE WHEN paid=1 THEN amount_paise ELSE 0 END),0) AS paid_paise "
                       f"FROM shop_orders WHERE {where}", params) or {}
            return {k: int(v or 0) for k, v in r.items()}

        earned = db.one("SELECT COALESCE(SUM(amount_paise),0) AS p FROM bills WHERE status='paid' AND paid_at>=? AND paid_at<?",
                        [p_start, p_end]) or {"p": 0}
        due = db.one("SELECT COALESCE(SUM(amount_paise),0) AS p, COUNT(*) AS n FROM bills WHERE status='due'") or {}
        count = lambda st: sum(1 for s in shops if s["status"] == st)  # noqa: E731
        return JSONResponse({
            "shops": {"total": len(shops), "online": sum(1 for s in shops if s["online"]),
                      "trial": count("trial"), "active": count("active"),
                      "bill_due": count("bill_due") + count("grace"), "suspended": count("suspended")},
            "today": totals("day=?", [today]),
            "month": totals("created_at>=? AND created_at<?", [p_start, p_end]),
            "earned_month_paise": int(earned["p"] or 0),
            "due_paise": int(due.get("p") or 0), "due_bills": int(due.get("n") or 0),
            "claimed": [s for s in shops if s["claimed"]],
            "attention": [s for s in shops if s["status"] in ("grace", "suspended")],
            "series": series(None, 30, now),
        }, headers=NO_STORE)

    @app.get("/api/super/shops")
    def shops(request: Request):
        admin(request)
        return JSONResponse({"shops": all_shops(time.time())}, headers=NO_STORE)

    @app.get("/api/super/shops/{shop_id}")
    def shop_detail(request: Request, shop_id: str):
        admin(request)
        now = time.time()
        s = db.one("SELECT * FROM shops WHERE shop_id=?", [shop_id])
        if not s:
            raise HTTPException(404, "Shop not found")
        cfg = billing.settings(db)
        s = billing.apply_default_plan(db, s, cfg)
        billing.ensure_bills(db, s, cfg, now)
        bills = db.all("SELECT * FROM bills WHERE shop_id=? ORDER BY period DESC", [shop_id])
        for b in bills:
            b["details"] = json.loads(b["details"] or "{}")
        orders = db.all("SELECT * FROM shop_orders WHERE shop_id=? ORDER BY created_at DESC LIMIT 60", [shop_id])
        return JSONResponse({"shop": shop_row(s, cfg, now), "bills": bills, "orders": orders,
                             "series": series(shop_id, 30, now)}, headers=NO_STORE)

    @app.post("/api/super/shops/{shop_id}")
    def shop_update(request: Request, shop_id: str, body: Dict[str, Any]):
        admin(request)
        if not db.one("SELECT 1 AS x FROM shops WHERE shop_id=?", [shop_id]):
            raise HTTPException(404, "Shop not found")
        changes: Dict[str, Any] = {}
        if "plan_type" in body:
            if body["plan_type"] not in billing.PLAN_TYPES:
                raise HTTPException(400, "Unknown plan.")
            changes["plan_type"] = body["plan_type"]
        for k in ("monthly_fee_paise", "per_side_bw_paise", "per_side_color_paise", "commission_bp"):
            if k in body:
                try:
                    changes[k] = max(0, min(int(body[k]), 10_000_000))
                except (TypeError, ValueError):
                    raise HTTPException(400, f"{k} must be a whole number.")
        if "override" in body:
            if body["override"] not in ("", "active", "suspended"):
                raise HTTPException(400, "Unknown override.")
            changes["override"] = body["override"]
        if "notes" in body:
            changes["notes"] = str(body["notes"])[:2000]
        if "trial_days_from_now" in body:
            changes["trial_ends"] = time.time() + max(0, min(int(body["trial_days_from_now"]), 365)) * billing.DAY
            changes["plan_type"] = "trial"
        if changes:
            sets = ", ".join(f"{k}=?" for k in changes)
            db.execute(f"UPDATE shops SET {sets} WHERE shop_id=?", [*changes.values(), shop_id])
        return {"ok": True}

    @app.delete("/api/super/shops/{shop_id}")
    def shop_delete(request: Request, shop_id: str):
        """Remove a shop and its data (e.g. a test install). Its next sync re-registers it as new."""
        admin(request)
        for t in ("shop_orders", "bills", "shops"):
            db.execute(f"DELETE FROM {t} WHERE shop_id=?", [shop_id])
        return {"ok": True}

    @app.get("/api/super/bills")
    def bills(request: Request, status: str = ""):
        admin(request)
        all_shops(time.time())  # make sure finished months are billed
        q, params = "SELECT b.*, s.name FROM bills b JOIN shops s ON s.shop_id=b.shop_id", []
        if status in ("due", "paid", "waived"):
            q += " WHERE b.status=?"
            params.append(status)
        rows = db.all(q + " ORDER BY b.period DESC, b.shop_id", params)
        for b in rows:
            b["details"] = json.loads(b["details"] or "{}")
        return JSONResponse({"bills": rows, "now": time.time(),
                             "grace_days": int(billing.settings(db)["grace_days"])}, headers=NO_STORE)

    @app.post("/api/super/bills/{shop_id}/{period}")
    def bill_action(request: Request, shop_id: str, period: str, body: Dict[str, Any]):
        admin(request)
        action = body.get("action")
        if action == "paid":
            n = db.execute("UPDATE bills SET status='paid', paid_at=?, ref=? WHERE shop_id=? AND period=?",
                           [time.time(), str(body.get("ref", ""))[:60], shop_id, period])
        elif action == "waive":
            n = db.execute("UPDATE bills SET status='waived', paid_at=? WHERE shop_id=? AND period=?",
                           [time.time(), shop_id, period])
        elif action == "reopen":
            n = db.execute("UPDATE bills SET status='due', paid_at=NULL WHERE shop_id=? AND period=?",
                           [shop_id, period])
        else:
            raise HTTPException(400, "Unknown action.")
        if not n:
            raise HTTPException(404, "Bill not found.")
        return {"ok": True}

    @app.get("/api/super/settings")
    def get_settings(request: Request):
        admin(request)
        return billing.settings(db)

    @app.post("/api/super/settings")
    def set_settings(request: Request, body: Dict[str, Any]):
        admin(request)
        for k, v in body.items():
            if k not in billing.DEFAULTS:
                continue
            v = str(v).strip()
            if k.endswith(("_paise", "_bp", "_days")):
                try:
                    v = str(max(0, min(int(float(v)), 10_000_000)))
                except ValueError:
                    raise HTTPException(400, f"{k} must be a number.")
            if k == "default_plan_type" and v not in ("monthly", "per_print", "free"):
                raise HTTPException(400, "Unknown default plan.")
            if k == "upi_id" and v and "@" not in v:
                raise HTTPException(400, "UPI ID looks wrong (e.g. yourname@okaxis).")
            db.set_setting(k, v[:500])
        return billing.settings(db)

    return app


OFFLINE = """<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shop offline</title><meta http-equiv="refresh" content="15"></head>
<body style="font-family:system-ui,sans-serif;background:#f6f7fb;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center">
<div style="max-width:380px;background:#fff;border-radius:18px;padding:32px;box-shadow:0 10px 30px rgba(0,0,0,.08)">
<div style="font-size:44px">&#128424;</div><h2 style="margin:8px 0">The print shop is offline</h2>
<p style="color:#555">The shop's computer is switched off or not connected to the internet. Please ask at the
counter. This page retries by itself.</p></div></body></html>"""
