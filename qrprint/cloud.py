"""Shop side of the platform: report usage every 5 minutes, receive licence status.

What is sent: shop name/phone/address, app version, printer names + status,
price and payment-mode summary, and per-order NUMBERS (token, time, status,
pages, amount, paid). Customer names and files never leave the shop PC.

If the platform can't be reached, the shop keeps working with its last known
status (an outage on the platform side must never stop a shop).
"""

from __future__ import annotations

import json
import logging
import time
from pathlib import Path
from typing import Any, Dict, Optional

from . import __version__, printer
from .config import DATA_DIR
from .net import urlopen

logger = logging.getLogger("qrprint.cloud")

LICENCE_PATH = DATA_DIR / "licence.json"
# Cloudflare blocks the default "Python-urllib" User-Agent (error 1010, shows as HTTP 403).
PLATFORM_USER_AGENT = f"QRPrintShop/{__version__}"
DEFAULT_LICENCE: Dict[str, Any] = {"status": "active", "can_take_orders": True, "message": "", "bills": [],
                                   "plan": {}, "this_month": {}, "announcement": "", "synced_at": 0}


def load_licence(path: Path = LICENCE_PATH) -> Dict[str, Any]:
    try:
        return {**DEFAULT_LICENCE, **json.loads(path.read_text(encoding="utf-8"))}
    except Exception:
        return dict(DEFAULT_LICENCE)


def save_licence(lic: Dict[str, Any], path: Path = LICENCE_PATH) -> None:
    try:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(lic), encoding="utf-8")
        tmp.replace(path)
    except Exception:
        logger.debug("Could not save licence", exc_info=True)


def _post(base: str, path: str, body: Dict[str, Any], timeout: float = 15) -> Dict[str, Any]:
    import urllib.error
    import urllib.request

    req = urllib.request.Request(f"{base.rstrip('/')}{path}", method="POST", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", "User-Agent": PLATFORM_USER_AGENT})
    try:
        with urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as exc:
        try:
            detail = json.loads(exc.read().decode()).get("detail", "")
        except Exception:
            detail = ""
        raise RuntimeError(f"HTTP {exc.code}{': ' + detail if detail else ''}") from None


def build_payload(ctx, target_url: str = "") -> Dict[str, Any]:
    s = ctx.settings.data
    orders = ctx.db.usage_since(s.cloud_cursor)
    main, col = ctx.orders.active_printer(), ctx.orders.printer_for(True)
    printers = []
    for p in printer.list_printers():
        role = "main" if p["name"] == main else ("colour" if p["name"] == col else "")
        if role or not p.get("virtual"):
            printers.append({"name": p["name"], "status": p["status"], "ok": p["ok"], "role": role,
                             "color": p["caps"].get("color"), "duplex": p["caps"].get("duplex")})
    return {
        "shop_id": s.shop_id, "secret": s.registry_secret, "target_url": target_url,
        "name": s.shop_name, "phone": s.shop_phone, "address": s.shop_address, "version": __version__,
        "info": {
            "printers": printers[:10],
            "settings": {"price_bw": s.price_bw, "price_color": s.price_color, "razorpay": s.razorpay_enabled,
                         "zoho": s.zoho_enabled,
                         "upi": s.upi_enabled, "counter": s.counter_payment, "duplex_mode": s.duplex_mode,
                         "accepting_orders": s.accepting_orders, "auto_print": s.auto_print,
                         "two_step": s.admin_totp_enabled, "virus_scan": s.virus_scan},
            "printer_problem": ctx.orders.printer_problem,
            "restarts": int(__import__("os").environ.get("QRPRINT_RESTARTS", "0") or 0),
        },
        "orders": [{k: o[k] for k in ("order_id", "token", "day", "created_at", "status", "pay_method", "paid",
                                       "amount_paise", "bw_sides", "color_sides", "sheets", "files", "two_sided")}
                   | {"paid": bool(o["paid"]), "two_sided": bool(o["two_sided"])} for o in orders],
        "_cursor": max([o["updated_at"] for o in orders], default=s.cloud_cursor),
    }


def sync(ctx, target_url: str = "") -> Optional[str]:
    """One sync. Returns None on success, else an error message (shop keeps working)."""
    s = ctx.settings.data
    if not (s.registry_url and s.shop_id and s.registry_secret):
        return "not configured"
    payload = build_payload(ctx, target_url)
    cursor = payload.pop("_cursor")
    try:
        lic = _post(s.registry_url, "/api/shop/sync", payload)
    except RuntimeError as exc:
        if str(exc).startswith("HTTP 404"):   # platform not updated yet: plain QR heartbeat
            from .registry import send_heartbeat
            if target_url:
                err = send_heartbeat(s.registry_url, s.shop_id, target_url, s.registry_secret, s.shop_name)
                return err or None
            return None
        return str(exc)
    except Exception as exc:
        return str(exc) or exc.__class__.__name__
    if cursor > s.cloud_cursor:
        ctx.settings.update(cloud_cursor=cursor)
    lic["synced_at"] = time.time()
    lic.pop("received", None)
    ctx.orders.licence = {**DEFAULT_LICENCE, **lic}
    save_licence(ctx.orders.licence)
    return None


def bill_order(ctx, period: str) -> Dict[str, Any]:
    """Start paying a platform bill online (the platform owner's Razorpay)."""
    s = ctx.settings.data
    return _post(s.registry_url, "/api/shop/bill-order",
                 {"shop_id": s.shop_id, "secret": s.registry_secret, "period": period})


def bill_paid(ctx, period: str, rz: Dict[str, str]) -> Dict[str, Any]:
    s = ctx.settings.data
    return _post(s.registry_url, "/api/shop/bill-paid",
                 {"shop_id": s.shop_id, "secret": s.registry_secret, "period": period,
                  "razorpay_order_id": rz.get("razorpay_order_id", ""),
                  "razorpay_payment_id": rz.get("razorpay_payment_id", ""),
                  "razorpay_signature": rz.get("razorpay_signature", "")})


def claim_paid(ctx, period: str, ref: str) -> None:
    s = ctx.settings.data
    _post(s.registry_url, "/api/shop/claim-paid",
          {"shop_id": s.shop_id, "secret": s.registry_secret, "period": period, "ref": ref})
