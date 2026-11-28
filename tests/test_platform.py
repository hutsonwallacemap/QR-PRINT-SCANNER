"""Platform (super admin, billing, shop sync). Run: .venv\\Scripts\\python -m pytest"""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from fastapi.testclient import TestClient  # noqa: E402

from cloud import billing  # noqa: E402
from cloud.api import create_app  # noqa: E402
from cloud.db import DB  # noqa: E402

SECRET = "s" * 48
PW = "test-super-password-123"


@pytest.fixture()
def plat(tmp_path, monkeypatch):
    monkeypatch.setenv("SUPERADMIN_PASSWORD", PW)
    db = DB(url="", sqlite_path=tmp_path / "platform.db")
    c = TestClient(create_app(db))
    return c, db


def sync(c, shop_id="ravi-print", secret=SECRET, **kw):
    body = {"shop_id": shop_id, "secret": secret, "name": "Ravi Print", "version": "4.0.0"}
    body.update(kw)
    return c.post("/api/shop/sync", json=body)


def order(oid, ts, status="printed", paid=True, amount=1000, bw=5, color=0):
    return {"order_id": oid, "token": 101, "day": billing.ist(ts).strftime("%Y-%m-%d"), "created_at": ts,
            "status": status, "pay_method": "upi", "paid": paid, "amount_paise": amount,
            "bw_sides": bw, "color_sides": color, "sheets": bw + color, "files": 1}


def login(c):
    assert c.post("/api/super/login", json={"password": PW}).status_code == 200
    return {"X-Admin": "1"}


def test_new_shop_gets_trial_and_permanent_qr(plat):
    c, db = plat
    r = sync(c, target_url="https://a-b.trycloudflare.com")
    assert r.status_code == 200 and r.json()["status"] == "trial" and r.json()["can_take_orders"]
    g = c.get("/s/ravi-print", follow_redirects=False)
    assert g.status_code == 307 and g.headers["location"] == "https://a-b.trycloudflare.com"
    # someone else can't take the ID
    assert sync(c, secret="x" * 48).status_code == 403
    # older shop apps (plain heartbeat) keep working
    assert c.post("/api/registry/heartbeat", json={"shop_id": "ravi-print", "target_url": "https://c-d.trycloudflare.com",
                                                   "secret": SECRET}).status_code == 200
    assert c.get("/s/ravi-print", follow_redirects=False).headers["location"] == "https://c-d.trycloudflare.com"
    assert c.get("/s/nobody-here").status_code == 503


def test_orders_are_upserted(plat):
    c, db = plat
    now = time.time()
    sync(c, orders=[order("o1", now, status="queued", paid=False)])
    sync(c, orders=[order("o1", now, status="printed", paid=True)])
    rows = db.all("SELECT * FROM shop_orders")
    assert len(rows) == 1 and rows[0]["status"] == "printed" and rows[0]["paid"] == 1


def test_per_print_bill_and_pause_after_grace(plat):
    c, db = plat
    sync(c)
    now = time.time()
    db.execute("UPDATE shops SET first_seen=?, trial_ends=?, plan_type='per_print', per_side_bw_paise=20, "
               "per_side_color_paise=50, commission_bp=100 WHERE shop_id='ravi-print'",
               [now - 95 * 86400, now - 70 * 86400])
    last_month = billing.prev_periods(now, now - 40 * 86400)[-1]
    start, end, _ = billing.month_bounds(last_month)
    mid = start + 86400
    sync(c, orders=[order("a", mid, bw=100, color=10, amount=30000),
                    order("b", mid + 60, status="cancelled", bw=50, amount=0, paid=False)])
    bill = db.one("SELECT * FROM bills WHERE shop_id='ravi-print' AND period=?", [last_month])
    # 100 B&W x 20p + 10 colour x 50p + 1% of Rs 300 = 2000 + 500 + 300
    assert bill and bill["amount_paise"] == 2800
    cfg = billing.settings(db)
    shop = db.one("SELECT * FROM shops WHERE shop_id='ravi-print'")
    assert billing.licence(db, shop, cfg, bill["due_at"] - 3600)["status"] == "bill_due"
    assert billing.licence(db, shop, cfg, bill["due_at"] + 3600)["status"] == "grace"
    paused = billing.licence(db, shop, cfg, bill["due_at"] + 8 * 86400)
    assert paused["status"] == "suspended" and paused["can_take_orders"] is False
    assert paused["bills"][0]["upi"] == ""   # no UPI ID set yet


def test_monthly_plan_is_prorated_after_trial(plat):
    c, db = plat
    sync(c)
    now = time.time()
    last_month = billing.prev_periods(now, now - 40 * 86400)[-1]
    start, end, days = billing.month_bounds(last_month)
    db.execute("UPDATE shops SET first_seen=?, trial_ends=?, plan_type='monthly', monthly_fee_paise=49900 "
               "WHERE shop_id='ravi-print'", [start - 20 * 86400, start + 10 * 86400])
    sync(c)
    bill = db.one("SELECT * FROM bills WHERE period=?", [last_month])
    assert bill["amount_paise"] == round(49900 * (days - 10) / days)


def test_trial_switches_to_default_plan(plat):
    c, db = plat
    sync(c)
    db.execute("UPDATE shops SET trial_ends=? WHERE shop_id='ravi-print'", [time.time() - 10])
    r = sync(c).json()
    assert r["plan"]["plan_type"] == "per_print" and r["plan"]["per_side_bw_paise"] == 20


def test_super_admin_login_and_controls(plat):
    c, db = plat
    sync(c)
    assert c.get("/api/super/overview").status_code == 401
    assert c.post("/api/super/login", json={"password": "wrong"}).status_code == 401
    h = login(c)
    assert c.post("/api/super/settings", json={"upi_id": "owner@okaxis"}).status_code == 403  # no admin header
    assert c.post("/api/super/settings", json={"upi_id": "owner@okaxis", "grace_days": 3}, headers=h).status_code == 200
    ov = c.get("/api/super/overview").json()
    assert ov["shops"]["total"] == 1 and len(ov["series"]) == 30
    # pause a shop from the panel -> the shop's next sync says stop
    assert c.post("/api/super/shops/ravi-print", json={"override": "suspended"}, headers=h).status_code == 200
    r = sync(c).json()
    assert r["status"] == "suspended" and r["can_take_orders"] is False
    c.post("/api/super/shops/ravi-print", json={"override": ""}, headers=h)
    detail = c.get("/api/super/shops/ravi-print").json()
    assert detail["shop"]["status"] == "trial"


def test_bill_claim_and_mark_paid(plat):
    c, db = plat
    sync(c)
    now = time.time()
    db.execute("INSERT INTO bills(shop_id, period, amount_paise, details, status, created_at, due_at) "
               "VALUES('ravi-print','2026-01',5000,'{}','due',?,?)", [now, now - 86400])
    assert c.post("/api/shop/claim-paid", json={"shop_id": "ravi-print", "secret": SECRET, "period": "2026-01",
                                                "ref": "UTR 1234"}).status_code == 200
    h = login(c)
    b = c.get("/api/super/bills?status=due").json()["bills"][0]
    assert b["claimed_ref"] == "UTR1234"
    assert c.post("/api/super/bills/ravi-print/2026-01", json={"action": "paid"}, headers=h).status_code == 200
    assert sync(c).json()["bills"] == []


def test_login_rate_limited(plat):
    c, db = plat
    codes = [c.post("/api/super/login", json={"password": "nope"}).status_code for _ in range(8)]
    assert codes[-1] == 429


def test_shop_app_syncs_to_platform_without_customer_names(plat, tmp_path, monkeypatch):
    """End to end: a real shop app reports to the platform; names/files never leave the PC."""
    c, db = plat
    os.environ.setdefault("QRPRINT_DATA_DIR", str(tmp_path / "shopdata"))
    import pymupdf as fitz

    from qrprint import auth, cloud
    from qrprint.config import SettingsStore
    from qrprint.db import Database
    from qrprint.orders import OrderService
    from qrprint.server import Ctx, sync_registry
    from qrprint.server import create_app as shop_app

    st = SettingsStore(tmp_path / "s.json")
    st.update(admin_pin_hash=auth.hash_pin("482915"), registry_url="http://platform", shop_name="Sam Printer",
              counter_payment="print_first", shop_id="sam-printer")
    sdb = Database(tmp_path / "shop.db")
    files = tmp_path / "files"
    files.mkdir()
    orders = OrderService(sdb, st, files_dir=files)
    orders.licence = dict(cloud.DEFAULT_LICENCE)
    monkeypatch.setattr(cloud, "save_licence", lambda lic, path=None: None)
    ctx = Ctx(sdb, st, orders)
    shop = TestClient(shop_app(ctx))
    doc = fitz.open()
    doc.new_page()
    pdf = doc.tobytes()
    up = shop.post("/api/uploads", files={"file": ("secret-thesis.pdf", pdf, "application/pdf")}).json()
    r = shop.post("/api/orders", json={"pay_method": "counter", "customer_name": "Priya Sharma",
                                       "items": [{"upload_id": up["upload_id"]}]})
    assert r.status_code == 200, r.text
    sent = []

    def post(base, path, body, timeout=15):
        sent.append(body)
        resp = c.post(path, json=body)
        if resp.status_code >= 400:
            raise RuntimeError(f"HTTP {resp.status_code}")
        return resp.json()

    monkeypatch.setattr(cloud, "_post", post)
    sync_registry(ctx)
    assert ctx.cloud_status == "ok" and orders.licence["status"] == "trial"
    raw = str(sent[0])
    assert "Priya" not in raw and "secret-thesis" not in raw
    assert db.one("SELECT COUNT(*) AS n FROM shop_orders WHERE shop_id='sam-printer'")["n"] == 1
    # cursor: the same order is not resent
    sync_registry(ctx)
    assert sent[1]["orders"] == []
    # platform pauses the shop -> customers can't order
    login(c)
    c.post("/api/super/shops/sam-printer", json={"override": "suspended"}, headers={"X-Admin": "1"})
    sync_registry(ctx)
    assert shop.get("/api/shop").json()["accepting_orders"] is False
    assert shop.post("/api/uploads", files={"file": ("a.pdf", pdf, "application/pdf")}).status_code == 403
    sdb.close()
