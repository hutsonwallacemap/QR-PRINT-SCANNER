"""Reliability, privacy and security hardening."""

from __future__ import annotations

import io
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from tests.test_system import PIN, env, login, make_pdf, upload, wait_status  # noqa: F401  (fixture)
from qrprint import antivirus, documents, totp, vault
from qrprint.supervisor import restart_delay


# ── reliability ───────────────────────────────────────────────────────

def test_printer_problem_holds_queue_then_prints(env, monkeypatch):
    c, orders = env["client"], env["orders"]
    env["settings"].update(counter_payment="print_first")
    problem = {"name": "EPSON L130 Series", "status": "Out of paper"}
    monkeypatch.setattr(orders, "printer_problem_for", lambda o: problem)
    up = upload(c)
    o = c.post("/api/orders", json={"pay_method": "counter", "items": [{"upload_id": up["upload_id"]}]}).json()
    time.sleep(3)
    held = env["db"].get_order(o["id"])
    assert held["status"] == "queued" and "Out of paper" in held["message"]   # waiting, NOT failed
    h = login(c)
    assert c.get("/api/admin/orders?rev=-1").json()["printer_problem"]["status"] == "Out of paper"
    monkeypatch.setattr(orders, "printer_problem_for", lambda o: None)        # paper loaded
    orders._wake.set()
    assert wait_status(env, o["id"], ["printed", "failed"])["status"] == "printed"


def test_double_tap_pay_makes_one_order(env):
    c = env["client"]
    up = upload(c)
    body = {"pay_method": "counter", "items": [{"upload_id": up["upload_id"]}], "client_ref": "tap-123"}
    a = c.post("/api/orders", json=body).json()
    b = c.post("/api/orders", json=body).json()
    assert a["id"] == b["id"] and a["token"] == b["token"]
    assert len(env["db"].list_orders()) == 1


def test_watchdog_backs_off_only_on_crash_loops():
    assert restart_delay(1, ran_for=3600) == 3       # crashed after running a while: restart fast
    assert restart_delay(1, ran_for=5) == 3
    assert restart_delay(4, ran_for=5) == 24         # keeps crashing at start: slow down
    assert restart_delay(10, ran_for=5) == 60


# ── documents ─────────────────────────────────────────────────────────

def test_whole_pdf_checked_and_size_warning(tmp_path):
    import pymupdf as fitz
    d = fitz.open()
    d.new_page(width=595, height=842)
    d.new_page(width=612, height=792)        # Letter
    p = tmp_path / "mixed.pdf"
    d.save(str(p))
    pages, kind, warnings = documents.inspect(p)
    assert pages == 2 and "Letter" in warnings[0]


def test_low_resolution_photo_warning(env):
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", (400, 300), "red").save(buf, "JPEG")
    r = env["client"].post("/api/uploads", files={"file": ("tiny.jpg", buf.getvalue(), "image/jpeg")}).json()
    assert any("Low-resolution" in w for w in r["warnings"])


# ── privacy & security ────────────────────────────────────────────────

def test_files_are_encrypted_on_disk(env):
    c = env["client"]
    secret_text = b"AADHAAR 1234 5678 9012"
    # plain text: if it were stored unencrypted, these exact bytes would be on disk
    up = upload(c, "aadhaar.txt", secret_text + b"\nName: Test Customer\n")
    stored = list((env["orders"].files_dir / up["upload_id"]).iterdir())
    assert stored and all(f.suffix == ".enc" for f in stored)
    for f in stored:
        raw = f.read_bytes()
        assert raw.startswith(vault.MAGIC) and secret_text not in raw
    # still previews and prints fine (decrypted only for that moment)
    assert c.get(f"/api/uploads/{up['upload_id']}/preview.png").status_code == 200
    assert not list(vault.TMP_DIR.glob("*")) if vault.TMP_DIR.exists() else True


def test_virus_is_refused(env, monkeypatch):
    monkeypatch.setattr(antivirus, "scan", lambda path, timeout=120: antivirus.THREAT)
    r = env["client"].post("/api/uploads", files={"file": ("invoice.pdf", make_pdf(1), "application/pdf")})
    assert r.status_code == 400 and "virus" in r.json()["detail"]
    assert not any(env["orders"].files_dir.iterdir())            # nothing kept


def test_activity_log_and_file_view_control(env):
    c = env["client"]
    env["settings"].update(counter_payment="print_first")
    up = upload(c)
    o = c.post("/api/orders", json={"pay_method": "counter", "items": [{"upload_id": up["upload_id"]}]}).json()
    wait_status(env, o["id"], ["printed"])
    c.post("/api/admin/login", json={"pin": "000000"})               # wrong PIN -> logged
    h = login(c)
    item = env["db"].get_items(o["id"])[0]
    assert c.get(f"/api/admin/items/{item['id']}/file").status_code == 200
    c.post("/api/admin/settings", json={"allow_file_view": False}, headers=h)
    assert c.get(f"/api/admin/items/{item['id']}/file").status_code == 403
    actions = [e["action"] for e in c.get("/api/admin/audit").json()["entries"]]
    for a in ("order_placed", "printed", "login_failed", "login", "file_viewed", "settings_changed", "file_view_blocked"):
        assert a in actions, a


def test_totp_matches_rfc6238_and_blocks_replay():
    secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"         # RFC 6238 test key "12345678901234567890"
    assert totp.now_code(secret, at=59) == "287082"
    assert totp.now_code(secret, at=1111111109) == "081804"
    s2 = totp.new_secret()
    code = totp.now_code(s2)
    assert totp.verify(s2, code) and not totp.verify(s2, code)   # same code can't be used twice


def test_two_step_login_for_other_devices(env):
    c = env["client"]
    h = login(c)
    secret = c.post("/api/admin/2fa/start", headers=h).json()["secret"]
    assert c.post("/api/admin/2fa/enable", json={"code": "000000"}, headers=h).status_code == 400
    assert c.post("/api/admin/2fa/enable", json={"code": totp.now_code(secret)}, headers=h).status_code == 200
    c.cookies.clear()
    r = c.post("/api/admin/login", json={"pin": PIN})          # test client = another device
    assert r.status_code == 401 and r.json()["detail"] == "totp_required"
    assert c.post("/api/admin/login", json={"pin": PIN, "code": "123456"}).status_code == 401
    assert c.post("/api/admin/login", json={"pin": PIN, "code": totp.now_code(secret, time.time() + 30)}).status_code == 200


def test_super_admin_two_step(tmp_path, monkeypatch):
    from cloud.api import create_app
    from cloud.db import DB
    secret = totp.new_secret()
    monkeypatch.setenv("SUPERADMIN_PASSWORD", "pw-123456789012")
    monkeypatch.setenv("SUPERADMIN_TOTP_SECRET", secret)
    c = TestClient(create_app(DB(url="", sqlite_path=tmp_path / "p.db")))
    r = c.post("/api/super/login", json={"password": "pw-123456789012"})
    assert r.status_code == 401 and r.json()["detail"] == "totp_required"
    assert c.post("/api/super/login", json={"password": "pw-123456789012",
                                            "code": totp.now_code(secret)}).status_code == 200
