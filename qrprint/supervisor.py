"""Watchdog: keeps QR Print Shop running.

Double-clicking QRPrintShop.exe (or Windows auto-start) runs this supervisor. It
starts the real app as a child process ("worker") and:
  * restarts it within seconds if it crashes,
  * restarts it if it stops answering for ~90 s (frozen),
  * stops when the app exits normally (Close button, or "already running").

Why not a Windows service: services run in a separate session that can't see
printers installed for the logged-in user and can't drive Microsoft Word, so
printing would break. Auto-start at login + this watchdog gives the same
"always running" result without those problems.
"""

from __future__ import annotations

import logging
import logging.handlers
import os
import subprocess
import sys
import time
import urllib.request
from typing import List

from .config import DATA_DIR

log = logging.getLogger("qrprint.supervisor")

HEALTH_EVERY = 30        # seconds between health checks
HEALTH_GRACE = 60        # don't check during start-up
HEALTH_FAILS = 3         # consecutive failed checks = frozen


def _setup_log() -> None:
    h = logging.handlers.RotatingFileHandler(DATA_DIR / "watchdog.log", maxBytes=500_000, backupCount=2,
                                             encoding="utf-8")
    h.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
    log.addHandler(h)
    log.setLevel(logging.INFO)


def _worker_cmd(args: List[str]) -> List[str]:
    if getattr(sys, "frozen", False):
        return [sys.executable, *args, "--worker"]
    return [sys.executable, os.path.abspath(sys.argv[0]), *args, "--worker"]


def _tie_to_me(proc: subprocess.Popen):
    """Windows job object: if the watchdog itself is killed, the worker goes too."""
    try:
        import win32api
        import win32con
        import win32job
        job = win32job.CreateJobObject(None, "")
        info = win32job.QueryInformationJobObject(job, win32job.JobObjectExtendedLimitInformation)
        # BREAKAWAY_OK: the app updater must be able to start a helper OUTSIDE this job,
        # or closing the watchdog kills the helper halfway through the update.
        info["BasicLimitInformation"]["LimitFlags"] |= (win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                                                         | win32job.JOB_OBJECT_LIMIT_BREAKAWAY_OK)
        win32job.SetInformationJobObject(job, win32job.JobObjectExtendedLimitInformation, info)
        handle = win32api.OpenProcess(win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE, False, proc.pid)
        win32job.AssignProcessToJobObject(job, handle)
        return job
    except Exception:
        return None


def healthy(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=10) as r:
            return r.status == 200
    except Exception:
        return False


def restart_delay(restarts: int, ran_for: float) -> float:
    """Quick restart normally; back off if it keeps crashing right after start."""
    if ran_for > 120:
        return 3
    return min(60.0, 3.0 * (2 ** min(restarts - 1, 5)))


def supervise(args: List[str], port: int) -> int:
    _setup_log()
    restarts = 0
    first = True
    while True:
        worker_args = list(args)
        if not first and "--no-browser" not in worker_args:
            worker_args.append("--no-browser")     # don't pop a browser on every restart
        env = dict(os.environ, QRPRINT_RESTARTS=str(restarts))
        proc = subprocess.Popen(_worker_cmd(worker_args), env=env,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        job = _tie_to_me(proc)  # noqa: F841  (keep the handle alive)
        started, fails, last_check = time.time(), 0, time.time()
        log.info("Started app (pid %s, restarts so far %s)", proc.pid, restarts)
        code = None
        while code is None:
            time.sleep(2)
            code = proc.poll()
            now = time.time()
            if code is None and now - started > HEALTH_GRACE and now - last_check >= HEALTH_EVERY:
                last_check = now
                fails = 0 if healthy(port) else fails + 1
                if fails >= HEALTH_FAILS:
                    log.warning("App not answering for %ss - restarting it", HEALTH_FAILS * HEALTH_EVERY)
                    proc.kill()
                    proc.wait(15)
                    code = -9
        if code == 0:
            log.info("App closed normally")
            return 0
        restarts += 1
        delay = restart_delay(restarts, time.time() - started)
        log.warning("App stopped unexpectedly (exit %s) - restarting in %.0fs", code, delay)
        first = False
        time.sleep(delay)
