"""Zoho Payments: a print starts only after the server itself reads a succeeded payment
for the full amount back from Zoho."""

import pytest

from qrprint import payments
from qrprint.payments import ZohoPay

from .test_system import env, upload, wait_status, login  # noqa: F401  (pytest fixture)


class FakeZoho:
    sessions: dict = {}

    def create_session(self, amount_paise, description, reference):
        sid = f"ps_{len(self.sessions) + 1}"
        self.sessions[sid] = {"payments_session_id": sid, "amount": amount_paise / 100, "payments": []}
        return sid

    def find_paid(self, sid, amount_paise):
        # same rule as the real client, on the fake session
        z = ZohoPay("a", "c", "s", "r")
        z.get_session = lambda _sid: self.sessions.get(_sid, {})
        return z.find_paid(sid, amount_paise)

    def pay(self, sid, status="succeeded", amount=None):
        s = self.sessions[sid]
        if amount is not None:
            s["amount"] = amount
        s["payments"].append({"payment_id": f"pay_{sid}", "status": status})


@pytest.fixture()
def zoho(env):
    fake = FakeZoho()
    FakeZoho.sessions = {}
    env["orders"].zoho_factory = lambda s: fake
    env["settings"].update(zoho_account_id="6000001", zoho_api_key="1003.key", zoho_client_id="1000.cid",
                           zoho_client_secret="sec", zoho_refresh_token="1000.rt", counter_payment="off")
    return fake


def order_online(c):
    up = upload(c)
    r = c.post("/api/orders", json={"items": [{"upload_id": up["upload_id"]}], "pay_method": "online"})
    assert r.status_code == 200, r.text
    return r.json()


def test_gateway_choice(env):
    s = env["settings"]
    assert s.data.gateway == ""
    s.update(zoho_account_id="a", zoho_api_key="k", zoho_client_id="c", zoho_client_secret="x", zoho_refresh_token="t")
    assert s.data.gateway == "zoho"
    s.update(razorpay_key_id="rzp_test_1", razorpay_key_secret="y")
    assert s.data.gateway == "razorpay"                      # auto prefers Razorpay
    s.update(online_gateway="zoho")
    assert s.data.gateway == "zoho"
    s.update(zoho_refresh_token="")                          # not connected -> falls back
    assert s.data.gateway == "razorpay"


def test_zoho_paid_only_after_zoho_confirms(env, zoho):
    c = env["client"]
    assert c.get("/api/shop").json()["payments"]["zoho"] is True
    o = order_online(c)
    assert o["status"] == "awaiting_payment" and o["zoho"]["session_id"] == "ps_1"
    assert o["zoho"]["account_id"] == "6000001" and o["zoho"]["api_key"] == "1003.key"
    q = f"/api/orders/{o['id']}/zoho?k={o['access_key']}"

    # the browser claims success, Zoho says nothing yet -> no print
    assert c.post(q, json={"payments_session_id": "ps_1", "payment_id": "x"}).status_code == 400
    # another order's session -> refused
    zoho.pay("ps_1")
    assert c.post(q, json={"payments_session_id": "ps_999"}).status_code == 400
    # the real session, paid -> prints
    r = c.post(q, json={"payment_session_id": "ps_1", "payment_id": "pay_ps_1"})
    assert r.status_code == 200, r.text
    done = wait_status(env, o["id"], {"printed", "queued", "printing"})
    assert done["paid"] == 1 and done["payment_ref"] == "pay_ps_1"


def test_zoho_short_payment_or_failed_status_never_prints(env, zoho):
    c = env["client"]
    o = order_online(c)
    zoho.pay("ps_1", status="failed")
    zoho.pay("ps_1", status="succeeded", amount=0.5)         # paid less than the order
    q = f"/api/orders/{o['id']}/zoho?k={o['access_key']}"
    assert c.post(q, json={"payments_session_id": "ps_1"}).status_code == 400
    assert env["db"].get_order(o["id"])["status"] == "awaiting_payment"


def test_zoho_payment_found_after_customer_closed_page(env, zoho):
    c = env["client"]
    o = order_online(c)
    zoho.pay("ps_1")
    env["orders"].maintenance()                               # background check every few seconds
    assert env["db"].get_order(o["id"])["paid"] == 1


def test_zoho_connect_rejects_forged_callback(env, monkeypatch):
    c = env["client"]
    h = login(c)
    assert c.post("/api/admin/zoho/connect", headers=h).status_code == 400          # fields missing
    env["settings"].update(zoho_account_id="6000001", zoho_client_id="1000.cid", zoho_client_secret="sec")
    r = c.post("/api/admin/zoho/connect", headers=h).json()
    assert r["url"].startswith("https://accounts.zoho.in/oauth/v2/org/auth?")
    assert "soid=zohopay.6000001" in r["url"] and "ZohoPay.payments.CREATE" in r["url"]
    state = r["url"].split("state=")[1].split("&")[0]
    monkeypatch.setattr("qrprint.server.zoho_exchange_code", lambda *a: "1000.refresh")
    bad = c.get("/api/admin/zoho/callback", params={"code": "c1", "state": "forged"})
    assert "not connected" in bad.text and not env["settings"].data.zoho_refresh_token
    c.post("/api/admin/zoho/connect", headers=h)
    state = c.post("/api/admin/zoho/connect", headers=h).json()["url"].split("state=")[1].split("&")[0]
    ok = c.get("/api/admin/zoho/callback", params={"code": "c1", "state": state})
    assert "Zoho connected" in ok.text and env["settings"].data.zoho_refresh_token == "1000.refresh"
    # the refresh token never goes back to the browser
    st = c.get("/api/admin/state", headers=h).json()["settings"]
    assert "zoho_refresh_token" not in st and "zoho_client_secret" not in st and st["zoho_connected"] is True


def test_zoho_client_rules(monkeypatch):
    z = ZohoPay("6000001", "cid", "sec", "rt")
    monkeypatch.setattr(z, "get_session", lambda sid: {"payments_session_id": sid, "amount": "20.00",
                                                       "payments": [{"payment_id": "p1", "status": "succeeded"}]})
    assert z.find_paid("ps_1", 2000) == "p1"
    assert z.find_paid("ps_1", 2001) is None                   # Zoho amount below the order
    monkeypatch.setattr(z, "get_session", lambda sid: {"payments_session_id": sid, "amount": 20,
                                                       "payments": [{"payment_id": "p1", "status": "failed"}]})
    assert z.find_paid("ps_1", 2000) is None
    assert payments.zoho_scopes(True).startswith("ZohoPaySandbox.payments.CREATE")
