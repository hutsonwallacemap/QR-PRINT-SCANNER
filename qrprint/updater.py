"""Remote app updates: the platform says "newest version, download link, SHA-256";
the shop app downloads it, checks the SHA-256, keeps the old EXE as .bak, swaps the
EXE and starts again. Nothing is installed unless the file matches exactly."""

from __future__ import annotations

import hashlib
import logging
import os
import re
import subprocess
import sys
import tempfile
import threading
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional

from . import __version__
from .config import DATA_DIR

logger = logging.getLogger("qrprint.updater")

MAX_BYTES = 400 * 1024 * 1024
UPDATE_DIR = DATA_DIR / "update"
_lock = threading.Lock()
status: Dict[str, Any] = {"state": "idle", "progress": 0, "error": "", "version": ""}


def version_less(a: str, b: str) -> bool:
    pa = [int(x) if x.isdigit() else 0 for x in str(a or "0").split(".")]
    pb = [int(x) if x.isdigit() else 0 for x in str(b or "0").split(".")]
    n = max(len(pa), len(pb))
    return (pa + [0] * (n - len(pa))) < (pb + [0] * (n - len(pb)))


def available(licence: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """The update the platform offers, if it is newer than this app and well-formed."""
    u = (licence or {}).get("update") or {}
    if not u or not version_less(__version__, str(u.get("version", ""))):
        return None
    if not str(u.get("url", "")).startswith("https://") or not re.fullmatch(r"[0-9a-f]{64}", str(u.get("sha256", "")).lower()):
        return None
    return {"version": str(u["version"]), "url": str(u["url"]), "sha256": str(u["sha256"]).lower(),
            "notes": str(u.get("notes", ""))[:300], "auto": bool(u.get("auto"))}


def can_self_update() -> bool:
    return bool(getattr(sys, "frozen", False)) and sys.platform == "win32"


def _download(url: str, dst: Path) -> str:
    from .cloud import PLATFORM_USER_AGENT
    from .net import urlopen
    req = urllib.request.Request(url, headers={"User-Agent": PLATFORM_USER_AGENT})
    h = hashlib.sha256()
    total = 0
    with urlopen(req, timeout=60) as r, open(dst, "wb") as out:
        size = int(r.headers.get("Content-Length") or 0)
        while True:
            chunk = r.read(1024 * 256)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_BYTES:
                raise ValueError("The download is too large.")
            h.update(chunk)
            out.write(chunk)
            if size:
                status["progress"] = int(total * 100 / size)
    return h.hexdigest()


def swap_script(new_exe: Path, target: Path) -> str:
    """A small Windows batch file: stop the app, keep a .bak, copy the new EXE in, start it."""
    image = target.name
    return "\r\n".join([
        "@echo off",
        "timeout /t 3 /nobreak >nul",
        f'taskkill /IM "{image}" /F >nul 2>&1',
        "timeout /t 2 /nobreak >nul",
        f'copy /Y "{target}" "{target}.bak" >nul 2>&1',
        "set n=0",
        ":retry",
        f'copy /Y "{new_exe}" "{target}" >nul 2>&1 && goto ok',
        "set /a n+=1",
        "if %n% geq 30 goto fail",
        "timeout /t 2 /nobreak >nul",
        "goto retry",
        ":ok",
        f'del "{new_exe}" >nul 2>&1',
        f'start "" "{target}"',
        'del "%~f0" & exit',
        ":fail",
        f'start "" "{target}"',
        'del "%~f0" & exit',
        "",
    ])


def install(info: Dict[str, Any]) -> None:
    """Download, check, swap. Runs in a background thread; the app stops when the swap starts."""
    if not can_self_update():
        status.update(state="error", error="Updates install only in the QRPrintShop.exe app.")
        return
    if not _lock.acquire(blocking=False):
        return
    try:
        status.update(state="downloading", progress=0, error="", version=info["version"])
        UPDATE_DIR.mkdir(parents=True, exist_ok=True)
        new_exe = UPDATE_DIR / f"QRPrintShop-{re.sub(r'[^0-9.]', '', info['version'])}.exe"
        digest = _download(info["url"], new_exe)
        if digest != info["sha256"]:
            new_exe.unlink(missing_ok=True)
            raise ValueError("The downloaded file does not match (SHA-256). Not installed.")
        if new_exe.read_bytes()[:2] != b"MZ":
            new_exe.unlink(missing_ok=True)
            raise ValueError("The download is not a Windows program. Not installed.")
        status.update(state="installing", progress=100)
        target = Path(sys.executable)
        script = Path(tempfile.gettempdir()) / "qrprint_update.cmd"
        script.write_text(swap_script(new_exe, target), encoding="utf-8")
        flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) \
            | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        subprocess.Popen(["cmd", "/c", str(script)], creationflags=flags, close_fds=True)
        logger.info("Installing version %s; the app restarts in a few seconds", info["version"])
    except Exception as exc:
        logger.warning("Update failed: %s", exc)
        status.update(state="error", error=str(exc))
    finally:
        _lock.release()


def start(info: Dict[str, Any]) -> None:
    threading.Thread(target=install, args=(info,), daemon=True).start()


def maybe_auto(ctx) -> None:
    """Install by itself when the platform asks for it and nothing is printing or waiting."""
    info = available(getattr(ctx.orders, "licence", {}))
    if not info or not info["auto"] or not can_self_update() or status["state"] in ("downloading", "installing"):
        return
    busy = ctx.db.orders_with_status(["queued", "printing", "waiting_flip", "waiting_approval"])
    import time
    paying = [o for o in ctx.db.orders_with_status(["awaiting_payment"]) if time.time() - o["created_at"] < 600]
    if busy or paying:          # a customer is printing or paying right now: try again at the next sync
        return
    start(info)
