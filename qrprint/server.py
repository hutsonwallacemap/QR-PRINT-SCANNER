"""HTTP API + pages."""

from __future__ import annotations

import csv
import html
import secrets
import io
import logging
import os
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

import qrcode
from fastapi import FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import __version__, antivirus, documents, layouts, printer, totp, vault
from .auth import (SESSION_COOKIE, SESSION_TTL, RateLimiter, SessionManager, check_pin, client_ip, hash_pin,
                   is_local_request, require_admin, valid_new_pin)
from .config import (EDITABLE_FIELDS, INSTALL_DIR, LOGO_PATH, MAX_COPIES, MAX_FILE_MB, MAX_FILES_PER_ORDER,
                     PAPER_SIZES, PORT, STATIC_DIR, VIRTUAL_PRINT_DIR, SettingsStore)
from .db import Database, today
from .orders import OrderError, OrderService, public_order
from .payments import PaymentError, Razorpay, ZohoPay, upi_uri, zoho_auth_url, zoho_exchange_code
from .registry import RegistryStore, normalize_shop_id
from .tunnel import PublicTunnelManager

logger = logging.getLogger("qrprint.server")


def local_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"


def png_qr(data: str, box: int = 10) -> bytes:
    qr = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=box, border=2)
    qr.add_data(data)
    qr.make(fit=True)
    buf = io.BytesIO()
    qr.make_image(fill_color="#111827", back_color="white").save(buf, format="PNG")
    return buf.getvalue()


NO_STORE = {"Cache-Control": "no-store"}


class Ctx:
    """Everything the app needs; tests build one with temp folders."""

    def __init__(self, db: Database, settings: SettingsStore, orders: OrderService,
                 tunnel: Optional[PublicTunnelManager] = None, registry: Optional[RegistryStore] = None):
        self.db, self.settings, self.orders = db, settings, orders
        self.tunnel = tunnel or PublicTunnelManager()
        self.registry = registry
        self.sessions = SessionManager()
        self.login_limiter = RateLimiter(6, 300)
        self.upload_limiter = RateLimiter(80, 600)
        self.order_limiter = RateLimiter(20, 600)
        self.registry_status = ""
        self.zoho_oauth_state = ""       # "Connect Zoho": one-time value against forged callbacks
        self.tunnel_allowed = False  # set by run.py when the internet tunnel is started
        self.cloud_status = ""       # last platform sync result: "ok" or an error
        self.pending_totp = ""       # 2-step secret shown during setup, until confirmed
        self.started = time.time()

    def mobile_status(self) -> Dict[str, Any]:
        """Can a customer on 4G/5G reach this shop right now?"""
        s = self.settings.data
        if s.public_url:
            return {"ok": True, "text": f"Working - fixed address {s.public_url}"}
        if not (s.enable_tunnel and self.tunnel_allowed):
            return {"ok": False, "text": "Off - only phones on the shop Wi-Fi can print"}
        t = self.tunnel.status
        if t == "cloudflared_not_installed":
            return {"ok": False, "text": "Not working - cloudflared is not installed (run Install.bat)"}
        if t != "connected":
            return {"ok": False, "text": "Connecting to the internet..." if t in ("starting", "inactive") else f"Not working - {t}"}
        if s.registry_url and s.shop_id:
            if self.registry_status == "ok":
                return {"ok": True, "text": "Working - customers can use Wi-Fi or mobile data"}
            if self.registry_status:
                return {"ok": False, "text": f"Permanent QR not updated: {self.registry_status}"}
            return {"ok": False, "text": "Registering the permanent QR..."}
        return {"ok": True, "text": "Working, but the QR changes after every restart (no registry set)"}

    def customer_url(self) -> str:
        s = self.settings.data
        if s.public_url:
            return s.public_url.rstrip("/")
        # The registry address never changes, so the printed poster keeps working
        # even though the free tunnel gets a new address after every restart.
        if s.registry_url and s.shop_id and s.enable_tunnel and self.tunnel_allowed:
            return f"{s.registry_url.rstrip('/')}/s/{s.shop_id}"
        if self.tunnel.public_url:
            return self.tunnel.public_url
        return f"http://{local_ip()}:{PORT}"


# ── request bodies ────────────────────────────────────────────────────

class ItemReq(BaseModel):
    upload_id: str
    page_range: str = "all"
    color_mode: str = "bw"
    sides: str = "one"
    copies: int = 1
    paper_size: str = "A4"
    orientation: str = "auto"


class LayoutReq(BaseModel):
    kind: str                      # id_card | passport | stamp | doc_scan
    uploads: List[str] = Field(default_factory=list)   # photos / document pages (id_card: [front, back?])
    front: str = ""                # id_card: upload id of the front (optional if back given)
    back: str = ""                 # id_card: upload id of the back (optional)
    count: int = 8                 # photos: how many of each photo
    sets: int = 1                  # id_card: copies of the card on one page
    style: str = "side"            # id_card: xerox (front above back) | side (side by side)
    place: str = "top"             # id_card xerox: top (upper half) | center
    paper: str = "A4"              # A4 | 4x6
    look: str = "original"         # original | color | bw  (scan filter)
    corners: Dict[str, List[List[float]]] = Field(default_factory=dict)   # upload id -> 4 corners (0..1)
    rotation: Dict[str, int] = Field(default_factory=dict)                 # upload id -> 0/90/180/270


class DetectReq(BaseModel):
    upload_id: str


class QuoteReq(BaseModel):
    items: List[ItemReq] = Field(default_factory=list)


class OrderReq(QuoteReq):
    customer_name: str = ""
    pay_method: str = "online"
    client_ref: str = ""


class RzpVerify(BaseModel):
    razorpay_order_id: str
    razorpay_payment_id: str
    razorpay_signature: str


class ZohoVerify(BaseModel):
    payments_session_id: str = ""
    payment_session_id: str = ""     # the widget's spelling
    payment_id: str = ""
    signature: str = ""


class ClaimPaid(BaseModel):
    utr: str = ""


class PinReq(BaseModel):
    pin: str
    code: str = ""


class ChangePin(BaseModel):
    current_pin: str
    new_pin: str


class ConfirmPay(BaseModel):
    ref: str = ""


class Heartbeat(BaseModel):
    shop_id: str
    target_url: str
    secret: str = ""
    shop_name: str = ""


def create_app(ctx: Ctx) -> FastAPI:
    app = FastAPI(title="QR Print Shop", version=__version__, docs_url=None, redoc_url=None)
    app.state.ctx = ctx
    # Compress pages/scripts/JSON: noticeably faster for customers on 4G.
    app.add_middleware(GZipMiddleware, minimum_size=800)
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
    S = ctx.settings
    orders = ctx.orders

    def admin(request: Request) -> None:
        require_admin(request, ctx.sessions)

    def audit(request: Optional[Request], action: str, order_id: str = "", detail: str = "",
              actor: str = "shopkeeper") -> None:
        try:
            ctx.db.add_audit(actor, action, order_id, detail, client_ip(request) if request else "")
        except Exception:
            logger.exception("audit failed")

    @app.exception_handler(OrderError)
    async def _order_error(_: Request, exc: OrderError):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.middleware("http")
    async def security_headers(request: Request, call_next):
        resp = await call_next(request)
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("Referrer-Policy", "same-origin")
        if request.url.path.startswith("/admin"):
            resp.headers["X-Frame-Options"] = "DENY"
        if request.url.path.startswith("/static/"):
            # Ask the server every time (a cheap 304 when unchanged), so after an update no
            # browser mixes the new page with an old cached design or script.
            resp.headers.setdefault("Cache-Control", "no-cache")
        return resp

    # ── pages ──
    def page(name: str) -> FileResponse:
        return FileResponse(STATIC_DIR / name, headers=NO_STORE)

    @app.get("/", response_class=HTMLResponse)
    def customer_page():
        return page("index.html")

    @app.get("/admin", response_class=HTMLResponse)
    def admin_page():
        return page("admin.html")

    @app.get("/poster", response_class=HTMLResponse)
    def poster_page():
        return page("poster.html")

    @app.get("/healthz")
    def health():
        return {"ok": True, "version": __version__}

    # ── public shop info ──
    @app.get("/api/shop")
    def shop_info():
        s = S.data
        caps = orders.printer_caps()
        return JSONResponse({
            "name": s.shop_name, "phone": s.shop_phone, "address": s.shop_address,
            "has_logo": LOGO_PATH.exists(), "accepting_orders": orders.taking_orders(),
            "prices": {"bw": s.price_bw, "color": s.price_color,
                       "bw_duplex": s.price_bw_duplex or s.price_bw,
                       "color_duplex": s.price_color_duplex or s.price_color,
                       "min_order": s.min_order_amount},
            "layouts": {"photo_sheet_price": s.price_photo_sheet, "id_card_price": s.price_id_card_sheet,
                        "photo_counts": layouts.PHOTO_COUNTS["A4"], "photo_counts_by_paper": layouts.PHOTO_COUNTS,
                        "max_card_sets": layouts.MAX_CARD_SETS, "max_xerox_sets": layouts.MAX_XEROX_SETS,
                        "papers": [p for p in layouts.PAPERS if p in caps["papers"]],
                        "a4": "A4" in caps["papers"]},
            "caps": caps, "payments": orders.payment_options(),
            "counter_mode": s.counter_payment,
            "limits": {"max_file_mb": MAX_FILE_MB, "max_files": MAX_FILES_PER_ORDER, "max_copies": MAX_COPIES},
            "extensions": sorted(documents.ALL_EXT),
            "word_supported": documents.office_converter_available(),
        }, headers=NO_STORE)

    @app.get("/api/logo")
    def get_logo():
        if not LOGO_PATH.exists():
            raise HTTPException(404, "No logo")
        return FileResponse(LOGO_PATH, headers={"Cache-Control": "no-cache"})

    @app.get("/api/qr.png")
    def shop_qr():
        return Response(png_qr(ctx.customer_url()), media_type="image/png", headers=NO_STORE)

    # ── customer flow ──
    @app.post("/api/uploads")
    def upload(request: Request, file: UploadFile = File(...)):
        if not orders.taking_orders():
            raise HTTPException(403, orders.paused_message())
        if not ctx.upload_limiter.hit(client_ip(request)):
            raise HTTPException(429, "Too many uploads. Please wait a few minutes.")
        up = orders.stage_upload(file.filename or "document", file.file)
        return {"upload_id": up.id, "filename": up.filename, "pages": up.pages, "kind": up.kind,
                "warnings": up.warnings}

    @app.post("/api/layouts")
    def make_layout(request: Request, body: LayoutReq):
        if not orders.taking_orders():
            raise HTTPException(403, orders.paused_message())
        if not ctx.upload_limiter.hit(client_ip(request)):
            raise HTTPException(429, "Too many uploads. Please wait a few minutes.")
        up = orders.stage_layout(body.kind, body.uploads, count=body.count, sets=body.sets, front=body.front,
                                 back=body.back, style=body.style, place=body.place, paper=body.paper,
                                 look=body.look, corners=body.corners, rotation=body.rotation)
        return {"upload_id": up.id, "filename": up.filename, "pages": up.pages, "kind": up.kind,
                "warnings": up.warnings, "layout": up.layout, "paper": up.paper}

    @app.post("/api/layouts/detect")
    def detect_layout_corners(body: DetectReq):
        """Find the card / page in an uploaded photo, so the customer only checks the corners."""
        return {"corners": orders.detect_corners(body.upload_id)}

    @app.get("/api/uploads/{upload_id}/preview.png")
    def upload_preview(upload_id: str, page: int = 1, size: int = 360):
        up = orders.get_upload(upload_id)
        if not up:
            raise HTTPException(404, "Upload not found")
        try:
            with vault.plain_copy(up.print_path) as plain:
                data = documents.thumbnail_png(plain, max(0, min(page, up.pages) - 1),
                                               max_side=max(120, min(size, 1000)))
        except Exception:
            raise HTTPException(500, "Preview failed")
        return Response(data, media_type="image/png", headers={"Cache-Control": "private, max-age=3600"})

    @app.post("/api/quote")
    def quote(body: QuoteReq):
        return orders.quote([i.model_dump() for i in body.items])

    @app.post("/api/orders")
    def create_order(request: Request, body: OrderReq):
        if not ctx.order_limiter.hit(client_ip(request)):
            raise HTTPException(429, "Too many orders. Please ask at the counter.")
        order = orders.create_order([i.model_dump() for i in body.items], body.customer_name, body.pay_method,
                                    body.client_ref)
        return order_payload(order, include_key=True)

    def load_order(order_id: str, k: str) -> Dict[str, Any]:
        o = ctx.db.get_order(order_id)
        if not o or not k or o["access_key"] != k:
            raise HTTPException(404, "Order not found")
        return o

    def order_payload(o: Dict[str, Any], include_key: bool = False) -> Dict[str, Any]:
        s = S.data
        out = public_order(o)
        if include_key:
            out["access_key"] = o["access_key"]
        if o["status"] in ("queued", "waiting_approval"):
            out["queue_ahead"] = ctx.db.queue_ahead(o)
        if o["status"] == "awaiting_payment":
            if o["pay_method"] == "razorpay":
                out["razorpay"] = {"key_id": s.razorpay_key_id, "order_id": o["rzp_order_id"],
                                   "amount": o["amount_paise"], "name": s.shop_name,
                                   "description": f"Print token #{o['token']}"}
            elif o["pay_method"] == "zoho":
                out["zoho"] = {"account_id": s.zoho_account_id, "api_key": s.zoho_api_key,
                               "session_id": o["rzp_order_id"], "amount": o["amount_paise"],
                               "business": s.shop_name, "description": f"Print token #{o['token']}",
                               "test_mode": s.zoho_test_mode}
            elif o["pay_method"] == "upi":
                out["upi"] = {"uri": upi_uri(s.upi_id, s.upi_payee_name or s.shop_name, o["amount_paise"],
                                             f"Print token {o['token']}"),
                              "upi_id": s.upi_id}
        return out

    @app.get("/api/orders/{order_id}")
    def get_order(order_id: str, k: str = ""):
        o = load_order(order_id, k)
        if o["status"] == "awaiting_payment" and o["pay_method"] in ("razorpay", "zoho"):
            if orders.reconcile_online(o):
                o = ctx.db.get_order(order_id) or o
        return JSONResponse(order_payload(o), headers=NO_STORE)

    @app.post("/api/orders/{order_id}/razorpay")
    def razorpay_callback(order_id: str, body: RzpVerify, k: str = ""):
        o = load_order(order_id, k)
        if o["status"] != "awaiting_payment":
            return order_payload(o)
        if not orders.verify_razorpay(o, body.razorpay_order_id, body.razorpay_payment_id, body.razorpay_signature):
            # Signature failed - still ask Razorpay directly before giving up.
            if not orders.reconcile_razorpay(o, force=True):
                raise HTTPException(400, "Payment could not be verified. If money was deducted, show this "
                                         "screen at the counter.")
        return order_payload(ctx.db.get_order(order_id))  # type: ignore[arg-type]

    @app.post("/api/orders/{order_id}/zoho")
    def zoho_callback(order_id: str, body: ZohoVerify, k: str = ""):
        """The widget says "paid": we believe it only after reading the session back from Zoho."""
        o = load_order(order_id, k)
        if o["status"] != "awaiting_payment":
            return order_payload(o)
        sid = body.payments_session_id or body.payment_session_id
        if o["pay_method"] != "zoho" or (sid and sid != o["rzp_order_id"]) or not orders.reconcile_zoho(o, force=True):
            raise HTTPException(400, "Payment could not be verified yet. If money was deducted, wait a minute "
                                     "or show this screen at the counter.")
        return order_payload(ctx.db.get_order(order_id))  # type: ignore[arg-type]

    @app.post("/api/orders/{order_id}/claim-paid")
    def claim_paid(order_id: str, body: ClaimPaid, k: str = ""):
        load_order(order_id, k)
        orders.customer_claims_paid(order_id, body.utr)
        return order_payload(ctx.db.get_order(order_id))  # type: ignore[arg-type]

    @app.get("/api/orders/{order_id}/upi.png")
    def order_upi_qr(order_id: str, k: str = ""):
        o = load_order(order_id, k)
        s = S.data
        if not s.upi_id:
            raise HTTPException(404, "UPI not configured")
        uri = upi_uri(s.upi_id, s.upi_payee_name or s.shop_name, o["amount_paise"], f"Print token {o['token']}")
        return Response(png_qr(uri, box=8), media_type="image/png", headers=NO_STORE)

    # ── shopkeeper: auth ──
    @app.get("/api/admin/session")
    def admin_session(request: Request):
        return {
            "logged_in": ctx.sessions.valid(request.cookies.get(SESSION_COOKIE)),
            "pin_set": bool(S.data.admin_pin_hash),
            "local": is_local_request(request),
            "shop_name": S.data.shop_name,
        }

    def _start_session(resp: Response) -> None:
        resp.set_cookie(SESSION_COOKIE, ctx.sessions.create(), max_age=SESSION_TTL, httponly=True,
                        samesite="strict", path="/")

    @app.post("/api/admin/setup")
    def admin_setup(request: Request, body: PinReq, response: Response):
        if S.data.admin_pin_hash:
            raise HTTPException(400, "PIN already set.")
        if not is_local_request(request):
            raise HTTPException(403, "First-time setup must be done on the shop computer itself.")
        err = valid_new_pin(body.pin)
        if err:
            raise HTTPException(400, err)
        S.update(admin_pin_hash=hash_pin(body.pin))
        _start_session(response)
        return {"ok": True}

    @app.post("/api/admin/login")
    def admin_login(request: Request, body: PinReq, response: Response):
        ip = client_ip(request)
        if not S.data.admin_pin_hash:
            raise HTTPException(400, "Set up a PIN on the shop computer first.")
        if not ctx.login_limiter.hit(ip):
            raise HTTPException(429, "Too many wrong attempts. Wait 5 minutes.")
        if not check_pin(body.pin, S.data.admin_pin_hash):
            audit(request, "login_failed", detail="wrong PIN")
            raise HTTPException(401, "Wrong PIN.")
        # 2-step login for every device except the shop PC itself (so a lost phone never locks the shop out)
        if S.data.admin_totp_enabled and not is_local_request(request):
            if not body.code:
                raise HTTPException(401, "totp_required")
            if not totp.verify(S.data.admin_totp_secret, body.code):
                audit(request, "login_failed", detail="wrong 2-step code")
                raise HTTPException(401, "Wrong 6-digit code. Use the newest code in your authenticator app.")
        ctx.login_limiter.reset(ip)
        _start_session(response)
        audit(request, "login")
        return {"ok": True}

    @app.post("/api/admin/logout")
    def admin_logout(request: Request, response: Response):
        ctx.sessions.revoke(request.cookies.get(SESSION_COOKIE))
        response.delete_cookie(SESSION_COOKIE, path="/")
        return {"ok": True}

    @app.post("/api/admin/pin")
    def change_pin(request: Request, body: ChangePin, response: Response):
        admin(request)
        if not check_pin(body.current_pin, S.data.admin_pin_hash):
            raise HTTPException(401, "Current PIN is wrong.")
        err = valid_new_pin(body.new_pin)
        if err:
            raise HTTPException(400, err)
        S.update(admin_pin_hash=hash_pin(body.new_pin))
        audit(request, "pin_changed")
        ctx.sessions.revoke_all()
        _start_session(response)
        return {"ok": True}

    # ── shopkeeper: dashboard ──
    @app.get("/api/admin/state")
    def admin_state(request: Request):
        admin(request)
        s = S.data
        printers = printer.list_printers(fresh=True)
        return JSONResponse({
            "version": __version__,
            "settings": s.public_view(),
            "active_printer": orders.active_printer(),
            "color_printer": orders.printer_for(True),
            "printers": printers,
            "caps": orders.printer_caps(),
            "customer_url": ctx.customer_url(),
            "local_url": f"http://{local_ip()}:{PORT}",
            "tunnel": {"status": ctx.tunnel.status, "url": ctx.tunnel.public_url},
            "registry_status": ctx.registry_status,
            "mobile": ctx.mobile_status(),
            "licence": orders.licence,
            "platform": {"url": s.registry_url, "status": ctx.cloud_status},
            "update": {"offer": __import__("qrprint.updater", fromlist=["available"]).available(orders.licence),
                       "status": __import__("qrprint.updater", fromlist=["status"]).status,
                       "can_install": __import__("qrprint.updater", fromlist=["can_self_update"]).can_self_update()},
            "word_supported": documents.office_converter_available(),
            "security": {"totp": S.data.admin_totp_enabled, "virus_scan": S.data.virus_scan,
                         "virus_scanner": bool(antivirus.scanner()), "allow_file_view": S.data.allow_file_view},
            "worker": orders.worker_state,
            "printer_problem": orders.printer_problem,
            "paper_sizes": PAPER_SIZES,
            "autostart": autostart_status(),
        }, headers=NO_STORE)

    @app.get("/api/admin/orders")
    def admin_orders(request: Request, rev: int = -1, day: str = ""):
        admin(request)
        if rev == ctx.db.revision and not day:
            return JSONResponse({"rev": rev, "changed": False, "printer_problem": orders.printer_problem},
                                headers=NO_STORE)
        d = day or today()
        rows = ctx.db.list_orders(limit=300, day=d)
        for o in rows:
            o.pop("access_key", None)
            for it in o["items"]:
                it.pop("stored_path", None)
                it.pop("print_path", None)
        return JSONResponse({"rev": ctx.db.revision, "changed": True, "day": d, "orders": rows,
                             "printer_problem": orders.printer_problem,
                             "summary": ctx.db.day_summary(d)}, headers=NO_STORE)

    @app.post("/api/admin/orders/{order_id}/confirm-payment")
    def admin_confirm(request: Request, order_id: str, body: ConfirmPay):
        admin(request)
        orders.admin_confirm_payment(order_id, body.ref)
        audit(request, "payment_confirmed", order_id, body.ref)
        return {"ok": True}

    @app.post("/api/admin/orders/{order_id}/print")
    def admin_print(request: Request, order_id: str):
        admin(request)
        orders.admin_print(order_id)
        audit(request, "print_requested", order_id)
        return {"ok": True}

    @app.post("/api/admin/orders/{order_id}/flip-done")
    def admin_flip(request: Request, order_id: str):
        admin(request)
        orders.admin_flip_done(order_id)
        audit(request, "backs_requested", order_id)
        return {"ok": True}

    @app.post("/api/admin/orders/{order_id}/cancel")
    def admin_cancel(request: Request, order_id: str):
        admin(request)
        orders.admin_cancel(order_id)
        audit(request, "order_cancelled", order_id)
        return {"ok": True}

    @app.get("/api/admin/items/{item_id}/file")
    def admin_file(request: Request, item_id: str):
        admin(request)
        if not S.data.allow_file_view:
            audit(request, "file_view_blocked", detail=item_id)
            raise HTTPException(403, "Opening customer files is turned off in Security settings.")
        row = ctx.db.get_item(item_id)
        if not row or not Path(row["stored_path"]).exists():
            raise HTTPException(404, "File no longer available (deleted for privacy).")
        audit(request, "file_viewed", row["order_id"], row["filename"])
        import mimetypes
        name = row["filename"]
        media = mimetypes.guess_type(name)[0] or "application/octet-stream"
        safe = "".join(ch if ch.isalnum() or ch in " ._-" else "_" for ch in name)[:120]
        return Response(vault.read_bytes(Path(row["stored_path"])), media_type=media,
                        headers={**NO_STORE, "Content-Disposition": f'inline; filename="{safe}"'})

    @app.post("/api/admin/settings")
    def admin_settings(request: Request, body: Dict[str, Any]):
        admin(request)
        changes: Dict[str, Any] = {}
        for k, v in body.items():
            if k not in EDITABLE_FIELDS:
                continue
            changes[k] = v
        s = S.data
        # validation
        for k in ("price_bw", "price_color", "price_bw_duplex", "price_color_duplex", "min_order_amount",
                  "price_photo_sheet", "price_id_card_sheet"):
            if k in changes:
                try:
                    changes[k] = round(max(0.0, min(float(changes[k]), 10000.0)), 2)
                except (TypeError, ValueError):
                    raise HTTPException(400, f"{k} must be a number.")
        for k in ("auto_print", "accepting_orders", "enable_tunnel", "manual_duplex_reverse", "virus_scan",
                  "allow_file_view"):
            if k in changes:
                changes[k] = bool(changes[k])
        for k in ("shop_name", "shop_phone", "shop_address", "upi_id", "upi_payee_name", "public_url",
                  "registry_url", "razorpay_key_id", "printer_name", "zoho_account_id", "zoho_api_key",
                  "zoho_client_id"):
            if k in changes:
                changes[k] = str(changes[k] or "").strip()[:200]
        if "zoho_client_secret" in changes:
            sec = str(changes["zoho_client_secret"] or "").strip()
            if not sec:  # blank = keep existing
                changes.pop("zoho_client_secret")
            else:
                changes["zoho_client_secret"] = sec[:200]
        if "zoho_test_mode" in changes:
            changes["zoho_test_mode"] = bool(changes["zoho_test_mode"])
        if "online_gateway" in changes and changes["online_gateway"] not in ("auto", "razorpay", "zoho"):
            raise HTTPException(400, "Invalid payment gateway.")
        if "razorpay_key_secret" in changes:
            sec = str(changes["razorpay_key_secret"] or "").strip()
            if not sec:  # blank field in the form = keep existing secret
                changes.pop("razorpay_key_secret")
            else:
                changes["razorpay_key_secret"] = sec
        installed = None
        for k in ("printer_name", "printer_color"):
            if k in changes:
                changes[k] = str(changes[k] or "").strip()[:200]
                if changes[k]:
                    installed = installed or {p["name"] for p in printer.list_printers()}
                    if changes[k] not in installed:
                        raise HTTPException(400, "That printer is not installed on this PC.")
        if "duplex_mode" in changes and changes["duplex_mode"] not in ("auto", "manual", "off"):
            raise HTTPException(400, "Invalid 2-sided setting.")
        if "counter_payment" in changes and changes["counter_payment"] not in ("off", "confirm", "print_first"):
            raise HTTPException(400, "Invalid counter payment mode.")
        if "allowed_paper_sizes" in changes:
            ps = [p for p in changes["allowed_paper_sizes"] if p in PAPER_SIZES]
            if not ps:
                raise HTTPException(400, "Choose at least one paper size.")
            changes["allowed_paper_sizes"] = ps
        if "upi_id" in changes and changes["upi_id"] and "@" not in changes["upi_id"]:
            raise HTTPException(400, "UPI ID looks wrong. It should look like shopname@okaxis.")
        if "shop_id" in changes:
            sid = normalize_shop_id(changes["shop_id"])
            if len(sid) < 3:
                raise HTTPException(400, "Shop ID must be at least 3 letters/numbers.")
            changes["shop_id"] = sid
        for k in ("payment_timeout_minutes", "file_retention_minutes"):
            if k in changes:
                try:
                    changes[k] = max(5, min(int(changes[k]), 24 * 60))
                except (TypeError, ValueError):
                    raise HTTPException(400, f"{k} must be a whole number.")
        if "public_url" in changes and changes["public_url"] and \
                not changes["public_url"].startswith(("http://", "https://")):
            raise HTTPException(400, "Public URL must start with https://")
        S.update(**changes)
        if changes:
            audit(request, "settings_changed", detail=", ".join(sorted(k for k in changes if "secret" not in k)))
        if any(k in changes for k in ("shop_id", "registry_url", "shop_name")):
            ctx.registry_status = ""
            threading.Thread(target=sync_registry, args=(ctx,), daemon=True).start()
        return {"ok": True, "settings": s.public_view()}

    @app.post("/api/admin/shutdown")
    def shutdown(request: Request):
        """Close the app from the dashboard (no Task Manager needed, e.g. before an update)."""
        admin(request)
        logger.info("Closed from the dashboard")
        audit(request, "app_closed")

        def _bye() -> None:
            time.sleep(0.8)  # let this response reach the browser
            try:
                orders.stop()
                ctx.tunnel.stop()
            finally:
                os._exit(0)

        threading.Thread(target=_bye, daemon=True).start()
        return {"ok": True}

    @app.post("/api/admin/2fa/start")
    def twofa_start(request: Request):
        admin(request)
        secret = totp.new_secret()
        ctx.pending_totp = secret
        link = totp.uri(secret, S.data.shop_name or "Print Shop")
        import base64
        return {"secret": secret, "qr": "data:image/png;base64," + base64.b64encode(png_qr(link, box=6)).decode()}

    @app.post("/api/admin/2fa/enable")
    def twofa_enable(request: Request, body: Dict[str, Any]):
        admin(request)
        secret = getattr(ctx, "pending_totp", "")
        if not secret or not totp.verify(secret, str(body.get("code", ""))):
            raise HTTPException(400, "That code didn't match. Type the 6 digits your app shows right now.")
        S.update(admin_totp_secret=secret, admin_totp_enabled=True)
        ctx.pending_totp = ""
        audit(request, "2step_enabled")
        return {"ok": True}

    @app.post("/api/admin/2fa/disable")
    def twofa_disable(request: Request, body: Dict[str, Any]):
        admin(request)
        if not check_pin(str(body.get("pin", "")), S.data.admin_pin_hash):
            raise HTTPException(401, "PIN is wrong.")
        S.update(admin_totp_enabled=False, admin_totp_secret="")
        audit(request, "2step_disabled")
        return {"ok": True}

    @app.get("/api/admin/audit")
    def audit_log(request: Request, limit: int = 300, order_id: str = ""):
        admin(request)
        return JSONResponse({"entries": ctx.db.list_audit(max(1, min(limit, 2000)), order_id)}, headers=NO_STORE)

    @app.post("/api/admin/platform/sync")
    def platform_sync(request: Request):
        admin(request)
        sync_registry(ctx)
        return {"ok": ctx.cloud_status == "ok", "status": ctx.cloud_status, "licence": orders.licence}

    @app.post("/api/admin/platform/claim")
    def platform_claim(request: Request, body: Dict[str, Any]):
        admin(request)
        from . import cloud
        try:
            cloud.claim_paid(ctx, str(body.get("period", "")), str(body.get("ref", "")))
        except Exception as exc:
            raise HTTPException(400, f"Could not send: {exc}")
        threading.Thread(target=sync_registry, args=(ctx,), daemon=True).start()
        return {"ok": True}

    @app.get("/api/admin/platform/bill-qr.png")
    def platform_bill_qr(request: Request, period: str):
        admin(request)
        bill = next((b for b in orders.licence.get("bills", []) if b.get("period") == period and b.get("upi")), None)
        if not bill:
            raise HTTPException(404, "No UPI details for that bill.")
        return Response(png_qr(bill["upi"], box=7), media_type="image/png", headers=NO_STORE)

    @app.post("/api/admin/razorpay-check")
    def razorpay_check(request: Request):
        admin(request)
        s = S.data
        if not s.razorpay_enabled:
            raise HTTPException(400, "Enter both Razorpay Key ID and Key Secret, then Save.")
        try:
            Razorpay(s.razorpay_key_id, s.razorpay_key_secret).check_keys()
        except PaymentError as exc:
            raise HTTPException(400, str(exc))
        mode = "TEST mode (no real money)" if s.razorpay_key_id.startswith("rzp_test") else "LIVE mode"
        return {"ok": True, "message": f"Razorpay keys work - {mode}."}

    def zoho_redirect_uri() -> str:
        return f"http://localhost:{PORT}/api/admin/zoho/callback"

    @app.post("/api/admin/platform/bill-order")
    def platform_bill_order(request: Request, body: Dict[str, Any]):
        admin(request)
        from . import cloud
        try:
            return cloud.bill_order(ctx, str(body.get("period", ""))[:7])
        except RuntimeError as exc:
            raise HTTPException(400, str(exc))

    @app.post("/api/admin/platform/bill-paid")
    def platform_bill_paid(request: Request, body: Dict[str, Any]):
        admin(request)
        from . import cloud
        try:
            r = cloud.bill_paid(ctx, str(body.get("period", ""))[:7], {k: str(body.get(k, ""))[:80] for k in
                                ("razorpay_order_id", "razorpay_payment_id", "razorpay_signature")})
        except RuntimeError as exc:
            raise HTTPException(400, str(exc))
        audit(request, "platform_bill_paid_online", detail=str(body.get("period", ""))[:7])
        threading.Thread(target=sync_registry, args=(ctx,), daemon=True).start()
        return r

    @app.post("/api/admin/update")
    def install_update(request: Request):
        admin(request)
        from . import updater
        info = updater.available(orders.licence)
        if not info:
            raise HTTPException(400, "No newer version is offered right now.")
        if not updater.can_self_update():
            raise HTTPException(400, "Updates install only in the QRPrintShop.exe app.")
        audit(request, "app_update", detail=info["version"])
        updater.start(info)
        return {"ok": True, "version": info["version"]}

    @app.post("/api/admin/zoho/connect")
    def zoho_connect(request: Request):
        """Step 1 of 'Connect Zoho': the Zoho page where the shop owner allows access."""
        admin(request)
        s = S.data
        if not (s.zoho_account_id and s.zoho_client_id and s.zoho_client_secret):
            raise HTTPException(400, "Enter Account ID, Client ID and Client Secret, press Save, then Connect.")
        ctx.zoho_oauth_state = secrets.token_urlsafe(24)
        return {"url": zoho_auth_url(s.zoho_client_id, s.zoho_account_id, zoho_redirect_uri(),
                                     ctx.zoho_oauth_state, s.zoho_test_mode),
                "redirect_uri": zoho_redirect_uri()}

    @app.get("/api/admin/zoho/callback", response_class=HTMLResponse)
    def zoho_oauth_callback(request: Request, code: str = "", state: str = "", error: str = ""):
        """Step 2: Zoho sends the shop owner back here with a one-time code."""
        admin(request)
        def page(msg: str, ok: bool) -> HTMLResponse:
            color = "#16a34a" if ok else "#dc2626"
            return HTMLResponse(f"<!doctype html><meta charset=utf-8><body style='font:16px system-ui;padding:40px'>"
                                f"<h2 style='color:{color}'>{'Zoho connected' if ok else 'Zoho not connected'}</h2>"
                                f"<p>{html.escape(msg)}</p><p><a href='/admin'>Back to the dashboard</a></p>",
                                headers=NO_STORE)
        expected, ctx.zoho_oauth_state = ctx.zoho_oauth_state, ""
        if error or not code:
            return page(error or "Zoho did not send a code.", False)
        if not expected or not secrets.compare_digest(state, expected):
            return page("This link is old or was not started from this dashboard. Press Connect Zoho again.", False)
        s = S.data
        try:
            token = zoho_exchange_code(s.zoho_client_id, s.zoho_client_secret, code, zoho_redirect_uri())
        except PaymentError as exc:
            return page(str(exc), False)
        S.update(zoho_refresh_token=token)
        audit(request, "zoho_connected")
        return page("Customers can now pay online with Zoho Payments.", True)

    @app.post("/api/admin/zoho/disconnect")
    def zoho_disconnect(request: Request):
        admin(request)
        S.update(zoho_refresh_token="")
        audit(request, "zoho_disconnected")
        return {"ok": True}

    @app.post("/api/admin/zoho-check")
    def zoho_check(request: Request):
        admin(request)
        s = S.data
        if not s.zoho_enabled:
            raise HTTPException(400, "Fill in all Zoho fields, Save, and press Connect Zoho first.")
        try:
            ZohoPay(s.zoho_account_id, s.zoho_client_id, s.zoho_client_secret, s.zoho_refresh_token).check()
        except PaymentError as exc:
            raise HTTPException(400, str(exc))
        mode = "SANDBOX (no real money)" if s.zoho_test_mode else "LIVE"
        return {"ok": True, "message": f"Zoho Payments login works - {mode}."}

    @app.post("/api/admin/test-print")
    def test_print(request: Request):
        admin(request)
        target = orders.active_printer()
        if not target:
            raise HTTPException(400, "No printer selected.")
        tmp = orders.files_dir / f"testpage_{int(time.time())}.pdf"
        documents.make_test_page(tmp, S.data.shop_name, target)
        try:
            spec = printer.PrintSpec(color=True, duplex="one", copies=1, orientation="portrait",
                                     paper_size=orders.printer_caps()["papers"][0], page_indices=[0])
            out = None
            if printer.asks_for_filename(target):
                VIRTUAL_PRINT_DIR.mkdir(parents=True, exist_ok=True)
                out = str(VIRTUAL_PRINT_DIR / f"Test page {datetime.now():%Y-%m-%d %H%M%S}.pdf")
            printer.print_document(tmp, target, spec, "QR Print Shop - test page", output_file=out)
        except Exception as exc:
            raise HTTPException(500, f"Test print failed: {exc}")
        finally:
            tmp.unlink(missing_ok=True)
        if out:
            return {"ok": True, "message": f"Test page saved as a file in {VIRTUAL_PRINT_DIR}"}
        return {"ok": True, "message": f"Test page sent to {target}."}

    @app.post("/api/admin/logo")
    async def upload_logo(request: Request, file: UploadFile = File(...)):
        admin(request)
        data = await file.read()
        if not data or len(data) > 3 * 1024 * 1024:
            raise HTTPException(400, "Logo must be an image under 3 MB.")
        try:
            from PIL import Image
            img = Image.open(io.BytesIO(data))
            img.thumbnail((512, 512))
            img.save(LOGO_PATH, "PNG")
        except Exception:
            raise HTTPException(400, "That file is not an image.")
        return {"ok": True}

    @app.delete("/api/admin/logo")
    def delete_logo(request: Request):
        admin(request)
        LOGO_PATH.unlink(missing_ok=True)
        return {"ok": True}

    @app.get("/api/admin/report.csv")
    def report(request: Request, day: str = ""):
        admin(request)
        d = day or today()
        rows = ctx.db.list_orders(limit=100000, day=d)
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["Token", "Time", "Customer", "Status", "Payment", "Paid", "Amount (Rs)", "Reference",
                    "Files", "B&W sides", "Colour sides", "Sheets"])
        for o in reversed(rows):
            bw = sum(i["selected_pages"] * i["copies"] for i in o["items"] if i["color_mode"] == "bw")
            col = sum(i["selected_pages"] * i["copies"] for i in o["items"] if i["color_mode"] == "color")
            w.writerow([o["token"], datetime.fromtimestamp(o["created_at"]).strftime("%H:%M"),
                        o["customer_name"], o["status"], o["pay_method"], "yes" if o["paid"] else "no",
                        f"{o['amount_paise'] / 100:.2f}", o["payment_ref"],
                        " | ".join(i["filename"] for i in o["items"]), bw, col,
                        sum(i["sheets"] for i in o["items"])])
        sm = ctx.db.day_summary(d)
        w.writerow([])
        w.writerow(["Collected (Rs)", f"{sm['collected_paise'] / 100:.2f}", "Online (Rs)",
                    f"{sm['online_paise'] / 100:.2f}", "Printed but unpaid (Rs)",
                    f"{sm['unpaid_printed_paise'] / 100:.2f}"])
        return Response("﻿" + buf.getvalue(), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="print-report-{d}.csv"'})

    def startup_link() -> Optional[Path]:
        appdata = os.environ.get("APPDATA")
        if sys.platform != "win32" or not appdata:
            return None
        return Path(appdata) / "Microsoft/Windows/Start Menu/Programs/Startup/QR Print Shop.lnk"

    def autostart_status() -> Dict[str, bool]:
        lnk = startup_link()
        return {"supported": lnk is not None, "enabled": bool(lnk and lnk.exists())}

    @app.post("/api/admin/autostart")
    def set_autostart(request: Request, enable: bool = True):
        admin(request)
        lnk = startup_link()
        if lnk is None:
            raise HTTPException(400, "Only supported on Windows.")
        if not enable:
            lnk.unlink(missing_ok=True)
            return autostart_status()
        if getattr(sys, "frozen", False):
            target, args = sys.executable, "--no-browser"
        else:
            target = str(INSTALL_DIR / ".venv" / "Scripts" / "pythonw.exe")
            args = f'"{INSTALL_DIR / "run.py"}" --no-browser'
        ps = ("$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK);"
              "$s.TargetPath=$env:TGT;$s.Arguments=$env:ARGS;$s.WorkingDirectory=$env:WD;$s.WindowStyle=7;$s.Save()")
        env = dict(os.environ, LNK=str(lnk), TGT=target, ARGS=args, WD=str(INSTALL_DIR))
        subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
                       check=True, env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return autostart_status()

    # ── permanent QR registry (only on the central server) ──
    if ctx.registry is not None:
        reg = ctx.registry

        @app.post("/api/registry/heartbeat")
        def registry_heartbeat(body: Heartbeat):
            try:
                return {"ok": True, "route": reg.heartbeat(body.shop_id, body.target_url, body.secret,
                                                           body.shop_name)}
            except PermissionError as exc:
                raise HTTPException(403, str(exc))
            except ValueError as exc:
                raise HTTPException(400, str(exc))

        @app.get("/s/{shop_id}")
        def registry_redirect(shop_id: str):
            rec = reg.get(shop_id)
            if rec and rec.get("target_url") and time.time() - rec.get("updated_at", 0) < 180:
                return RedirectResponse(rec["target_url"], status_code=307, headers=NO_STORE)
            return HTMLResponse(OFFLINE_HTML, status_code=503, headers=NO_STORE)

    return app


OFFLINE_HTML = """<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shop offline</title><meta http-equiv="refresh" content="20"></head>
<body style="font-family:system-ui,sans-serif;background:#f6f7fb;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center">
<div style="max-width:380px;background:#fff;border-radius:18px;padding:32px;box-shadow:0 10px 30px rgba(0,0,0,.08)">
<div style="font-size:44px">&#128424;</div><h2 style="margin:8px 0">The print shop is offline</h2>
<p style="color:#555">The shop's computer is switched off or not connected. Please ask at the counter.
This page retries by itself.</p></div></body></html>"""


def dns_ready(url: str, timeout: float = 45) -> bool:
    """Wait until public DNS (Cloudflare + Google) knows the new tunnel name.

    If customers were sent there before the name exists, their mobile
    network's DNS could cache "not found" for minutes.
    """
    import json
    import urllib.request
    from urllib.parse import urlparse

    host = urlparse(url).hostname or ""
    resolvers = ["https://cloudflare-dns.com/dns-query?name={}&type=A", "https://dns.google/resolve?name={}&type=A"]
    end = time.time() + timeout
    while time.time() < end:
        ok = 0
        for r in resolvers:
            try:
                req = urllib.request.Request(r.format(host), headers={"accept": "application/dns-json"})
                from .net import urlopen
                with urlopen(req, timeout=6) as resp:
                    if json.loads(resp.read().decode()).get("Answer"):
                        ok += 1
            except Exception:
                pass
        if ok == len(resolvers):
            return True
        time.sleep(4)
    return False


_sync_lock = threading.Lock()


def sync_registry(ctx: Ctx) -> None:
    """Every minute: report usage to the platform, get licence status, and keep the
    permanent QR pointing at this PC's current tunnel address."""
    from . import cloud

    s = ctx.settings.data
    url = ""
    if ctx.tunnel_allowed and ctx.tunnel.public_url and not s.public_url:
        url = ctx.tunnel.public_url
    with _sync_lock:
        if url and getattr(ctx, "dns_checked_url", None) != url:
            # Give public DNS a short head start so phones don't cache "not found".
            # This must never block the shop: if the DNS services can't be reached
            # from this network (blocked, no answer), send the address anyway.
            if ctx.registry_status != "ok":
                ctx.registry_status = ""
            if not dns_ready(url):
                logger.warning("Could not confirm %s in public DNS within 45 s; updating the QR anyway", url)
            ctx.dns_checked_url = url
        err = cloud.sync(ctx, url)
        ctx.cloud_status = "ok" if not err else err
        if not err:
            from . import updater
            try:
                updater.maybe_auto(ctx)
            except Exception:
                logger.exception("auto update check failed")
        if url:
            ctx.registry_status = "ok" if not err else f"error: {err}"
        if err and err != "not configured":
            logger.warning("Platform sync failed: %s", err)
