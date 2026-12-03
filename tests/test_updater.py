"""Remote updates: only a newer version with an https link and a matching SHA-256 installs."""

import hashlib
from pathlib import Path

import pytest

from qrprint import __version__, updater

from .test_system import env, login, upload  # noqa: F401  (pytest fixture)

GOOD = {"version": "99.0.0", "url": "https://example.com/QRPrintShop.exe", "sha256": "a" * 64, "notes": "New", "auto": True}


def test_versions_and_offer_rules():
    assert updater.version_less("4.0.0", "4.2.0") and updater.version_less("4.9.9", "4.10.0")
    assert not updater.version_less("4.2.0", "4.2.0") and not updater.version_less("5.0", "4.9.9")
    assert updater.available({"update": GOOD})["version"] == "99.0.0"
    assert updater.available({"update": {**GOOD, "version": __version__}}) is None          # not newer
    assert updater.available({"update": {**GOOD, "url": "http://example.com/x.exe"}}) is None  # no plain http
    assert updater.available({"update": {**GOOD, "sha256": "abc"}}) is None                 # no checksum, no install
    assert updater.available({}) is None


def test_swap_script_keeps_backup_and_restarts(tmp_path):
    target = tmp_path / "new final qr scan" / "QRPrintShop (1).exe"
    script = updater.swap_script(tmp_path / "QRPrintShop-99.exe", target, "99.0.0")
    assert f'taskkill /IM "{target.name}" /F' in script
    assert f'copy /Y "{target}" "{target}.bak"' in script
    assert f'start "" /b "{target}"' in script and script.count("start \"\"") == 3   # new, rollback, copy failed; no window
    assert "timeout /t" not in script and "ping -n 31 127.0.0.1" in script               # waits work without a console
    assert "$j.version -eq '99.0.0'" in script and ":rollback" in script
    assert f'copy /Y "{target}.bak" "{target}"' in script and "failed-99.0.0" in script


def test_rolled_back_version_is_not_retried_by_itself(tmp_path, monkeypatch, env):
    monkeypatch.setattr(updater, "UPDATE_DIR", tmp_path)
    monkeypatch.setattr(updater, "can_self_update", lambda: True)
    monkeypatch.setitem(updater.status, "state", "idle")
    started = []
    monkeypatch.setattr(updater, "start", lambda info: started.append(info["version"]))
    env["orders"].licence = {**env["orders"].licence, "update": GOOD}
    updater.failed_marker("99.0.0").write_text("rolled back")
    assert updater.available(env["orders"].licence)["failed_before"] is True
    updater.maybe_auto(env["ctx"])
    assert started == []


def test_wrong_checksum_is_never_installed(tmp_path, monkeypatch):
    monkeypatch.setattr(updater, "can_self_update", lambda: True)
    monkeypatch.setattr(updater, "UPDATE_DIR", tmp_path)
    launched = []
    monkeypatch.setattr(updater.subprocess, "Popen", lambda *a, **k: launched.append(a))

    def fake_download(url, dst):
        Path(dst).write_bytes(b"MZ fake program")
        return hashlib.sha256(b"MZ fake program").hexdigest()

    monkeypatch.setattr(updater, "_download", fake_download)
    updater.install(GOOD)                                   # checksum "aaaa…" doesn't match
    assert updater.status["state"] == "error" and "does not match" in updater.status["error"]
    assert not launched and not list(tmp_path.glob("*.exe"))
    ok = {**GOOD, "sha256": hashlib.sha256(b"MZ fake program").hexdigest()}
    updater.install(ok)
    assert updater.status["state"] == "installing" and len(launched) == 1


def test_update_endpoint_and_auto_waits_for_customers(env, monkeypatch):
    monkeypatch.setitem(updater.status, "state", "idle")    # earlier tests leave "installing"
    c = env["client"]
    h = login(c)
    assert c.post("/api/admin/update", headers=h).status_code == 400              # nothing offered
    env["orders"].licence = {**env["orders"].licence, "update": GOOD}
    st = c.get("/api/admin/state", headers=h).json()["update"]
    assert st["offer"]["version"] == "99.0.0" and st["can_install"] is False       # tests don't run as the EXE
    assert c.post("/api/admin/update", headers=h).status_code == 400

    started = []
    monkeypatch.setattr(updater, "can_self_update", lambda: True)
    monkeypatch.setattr(updater, "start", lambda info: started.append(info["version"]))
    up = upload(c)
    c.post("/api/orders", json={"items": [{"upload_id": up["upload_id"]}], "pay_method": "counter"})
    updater.maybe_auto(env["ctx"])                          # a customer is paying: wait
    assert started == []
    open_states = ["awaiting_payment", "waiting_approval", "queued", "printing", "waiting_flip"]
    for o in env["db"].orders_with_status(open_states):     # the customer leaves
        env["db"].transition(o["id"], open_states, status="cancelled")
    assert env["db"].orders_with_status(open_states) == []
    updater.maybe_auto(env["ctx"])
    assert started == ["99.0.0"]


def test_script_is_written_with_exact_line_ends(tmp_path):
    """write_text turned CR LF into CR CR LF on Windows: cmd then saw a stray character on every line."""
    p = tmp_path / "s.cmd"
    updater.write_script(p, updater.swap_script(tmp_path / "n.exe", tmp_path / "QRPrintShop.exe", "9.9.9"))
    data = p.read_bytes()
    assert b"\r\r\n" not in data and data.count(b"\r\n") > 20
