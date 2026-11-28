"""Plans, monthly bills and each shop's licence status."""

from __future__ import annotations

import calendar
import json
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
from urllib.parse import quote

from .db import DB

IST = timezone(timedelta(hours=5, minutes=30))
DAY = 86400

DEFAULTS: Dict[str, str] = {
    "upi_id": "",
    "upi_name": "QR Print Shop",
    "trial_days": "30",
    "default_plan_type": "per_print",       # after the trial
    "default_monthly_fee_paise": "49900",   # Rs 499 / month
    "default_per_side_bw_paise": "20",      # Rs 0.20 per B&W side
    "default_per_side_color_paise": "50",   # Rs 0.50 per colour side
    "default_commission_bp": "0",           # basis points: 100 = 1 % of paid sales
    "bill_due_days": "5",                   # days after month end
    "grace_days": "7",                      # then new orders pause
    "announcement": "",
}

PLAN_TYPES = ("trial", "monthly", "per_print", "free")


def settings(db: DB) -> Dict[str, str]:
    rows = db.all("SELECT key, value FROM platform_settings")
    out = dict(DEFAULTS)
    out.update({r["key"]: r["value"] for r in rows})
    return out


def ist(ts: float) -> datetime:
    return datetime.fromtimestamp(ts, IST)


def month_bounds(period: str) -> tuple:
    y, m = map(int, period.split("-"))
    start = datetime(y, m, 1, tzinfo=IST)
    days = calendar.monthrange(y, m)[1]
    end = start + timedelta(days=days)
    return start.timestamp(), end.timestamp(), days


def period_of(ts: float) -> str:
    return ist(ts).strftime("%Y-%m")


def prev_periods(now: float, since: float, limit: int = 3) -> List[str]:
    """Finished months between `since` and now (most recent `limit`)."""
    out: List[str] = []
    d = ist(now).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    for _ in range(limit):
        d = (d - timedelta(days=1)).replace(day=1)
        start, end, _ = month_bounds(d.strftime("%Y-%m"))
        if end <= since:
            break
        out.append(d.strftime("%Y-%m"))
    return list(reversed(out))


# ── plans ─────────────────────────────────────────────────────────────

def apply_default_plan(db: DB, shop: Dict[str, Any], cfg: Dict[str, str]) -> Dict[str, Any]:
    """When a trial ends, switch the shop to the default plan (once)."""
    if shop["plan_type"] == "trial" and time.time() >= shop["trial_ends"]:
        shop.update(
            plan_type=cfg["default_plan_type"],
            monthly_fee_paise=int(cfg["default_monthly_fee_paise"]),
            per_side_bw_paise=int(cfg["default_per_side_bw_paise"]),
            per_side_color_paise=int(cfg["default_per_side_color_paise"]),
            commission_bp=int(cfg["default_commission_bp"]),
        )
        db.execute(
            "UPDATE shops SET plan_type=?, monthly_fee_paise=?, per_side_bw_paise=?, per_side_color_paise=?, "
            "commission_bp=? WHERE shop_id=?",
            [shop["plan_type"], shop["monthly_fee_paise"], shop["per_side_bw_paise"],
             shop["per_side_color_paise"], shop["commission_bp"], shop["shop_id"]],
        )
    return shop


def usage(db: DB, shop_id: str, start: float, end: float) -> Dict[str, int]:
    row = db.one(
        "SELECT COUNT(*) AS orders, "
        "COALESCE(SUM(CASE WHEN status='printed' THEN bw_sides ELSE 0 END),0) AS bw_sides, "
        "COALESCE(SUM(CASE WHEN status='printed' THEN color_sides ELSE 0 END),0) AS color_sides, "
        "COALESCE(SUM(CASE WHEN status='printed' THEN sheets ELSE 0 END),0) AS sheets, "
        "COALESCE(SUM(CASE WHEN paid=1 THEN amount_paise ELSE 0 END),0) AS paid_paise, "
        "COALESCE(SUM(CASE WHEN status='printed' THEN 1 ELSE 0 END),0) AS printed "
        "FROM shop_orders WHERE shop_id=? AND created_at>=? AND created_at<?",
        [shop_id, start, end],
    ) or {}
    return {k: int(v or 0) for k, v in row.items()}


def charge_for(shop: Dict[str, Any], period: str, db: DB) -> Optional[Dict[str, Any]]:
    """What the shop owes for a finished month. None = nothing to bill."""
    start, end, days = month_bounds(period)
    start = max(start, shop["trial_ends"] or 0)   # trial days are free
    if start >= end or shop["plan_type"] in ("trial", "free"):
        return None
    u = usage(db, shop["shop_id"], start, end)
    lines = []
    if shop["plan_type"] == "monthly":
        active_days = max(0, round((end - start) / DAY))
        fee = round(shop["monthly_fee_paise"] * min(active_days, days) / days)
        lines.append({"label": f"Monthly plan ({active_days}/{days} days)", "paise": fee})
    else:
        if shop["per_side_bw_paise"]:
            lines.append({"label": f"{u['bw_sides']} B&W sides × ₹{shop['per_side_bw_paise'] / 100:g}",
                          "paise": u["bw_sides"] * shop["per_side_bw_paise"]})
        if shop["per_side_color_paise"]:
            lines.append({"label": f"{u['color_sides']} colour sides × ₹{shop['per_side_color_paise'] / 100:g}",
                          "paise": u["color_sides"] * shop["per_side_color_paise"]})
        if shop["commission_bp"]:
            lines.append({"label": f"{shop['commission_bp'] / 100:g}% of ₹{u['paid_paise'] / 100:,.0f} paid sales",
                          "paise": round(u["paid_paise"] * shop["commission_bp"] / 10000)})
    total = sum(l["paise"] for l in lines)
    if total <= 0:
        return None
    return {"amount_paise": total, "lines": lines, "usage": u, "plan_type": shop["plan_type"]}


def ensure_bills(db: DB, shop: Dict[str, Any], cfg: Dict[str, str], now: Optional[float] = None) -> None:
    """Create any missing bills for finished months (idempotent)."""
    now = now or time.time()
    for period in prev_periods(now, shop["first_seen"]):
        if db.one("SELECT 1 AS x FROM bills WHERE shop_id=? AND period=?", [shop["shop_id"], period]):
            continue
        charge = charge_for(shop, period, db)
        if not charge:
            continue
        _, end, _ = month_bounds(period)
        db.execute(
            "INSERT INTO bills(shop_id, period, amount_paise, details, status, created_at, due_at) "
            "VALUES(?,?,?,?,?,?,?) ON CONFLICT (shop_id, period) DO NOTHING",
            [shop["shop_id"], period, charge["amount_paise"], json.dumps(charge), "due", now,
             end + int(cfg["bill_due_days"]) * DAY],
        )


def upi_uri(cfg: Dict[str, str], amount_paise: int, note: str) -> str:
    if not cfg["upi_id"]:
        return ""
    return (f"upi://pay?pa={quote(cfg['upi_id'])}&pn={quote(cfg['upi_name'] or 'QR Print Shop')}"
            f"&am={amount_paise / 100:.2f}&cu=INR&tn={quote(note[:50])}")


# ── licence ───────────────────────────────────────────────────────────

def licence(db: DB, shop: Dict[str, Any], cfg: Dict[str, str], now: Optional[float] = None) -> Dict[str, Any]:
    """What the shop app should do: keep working, show a banner, or pause new orders."""
    now = now or time.time()
    grace = int(cfg["grace_days"]) * DAY
    unpaid = db.all("SELECT * FROM bills WHERE shop_id=? AND status='due' ORDER BY period", [shop["shop_id"]])
    bills = [{
        "period": b["period"], "amount_paise": b["amount_paise"], "due_at": b["due_at"],
        "pause_at": b["due_at"] + grace, "claimed": bool(b["claimed_ref"]),
        "upi": upi_uri(cfg, b["amount_paise"], f"QRPrint {shop['shop_id']} {b['period']}"),
        "details": json.loads(b["details"] or "{}"),
    } for b in unpaid]
    start, end, _ = month_bounds(period_of(now))
    out: Dict[str, Any] = {
        "plan": {k: shop[k] for k in ("plan_type", "monthly_fee_paise", "per_side_bw_paise",
                                      "per_side_color_paise", "commission_bp", "trial_ends")},
        "this_month": usage(db, shop["shop_id"], start, end),   # real usage; bills skip trial days separately
        "bills": bills, "upi_id": cfg["upi_id"], "announcement": cfg["announcement"],
    }

    def done(status: str, can: bool, msg: str) -> Dict[str, Any]:
        out.update(status=status, can_take_orders=can, message=msg)
        return out

    if shop["override"] == "suspended":
        return done("suspended", False, "Paused by the QR Print Shop team. Please contact support.")
    if shop["override"] == "active":
        return done("active", True, "")
    oldest = bills[0] if bills else None
    if oldest and now >= oldest["pause_at"]:
        return done("suspended", False,
                    f"Bill for {oldest['period']} (₹{oldest['amount_paise'] / 100:,.2f}) is unpaid. "
                    "New orders are paused until it is paid.")
    if oldest and now >= oldest["due_at"]:
        days = max(1, int((oldest["pause_at"] - now) // DAY) + 1)
        return done("grace", True,
                    f"Bill for {oldest['period']} is overdue. Pay within {days} day(s) or new orders will pause.")
    if oldest:
        return done("bill_due", True, f"Bill for {oldest['period']} is ready: ₹{oldest['amount_paise'] / 100:,.2f}.")
    if shop["plan_type"] == "trial" and now < shop["trial_ends"]:
        days = int((shop["trial_ends"] - now) // DAY) + 1
        return done("trial", True, f"Free trial: {days} day(s) left.")
    return done("active", True, "")
