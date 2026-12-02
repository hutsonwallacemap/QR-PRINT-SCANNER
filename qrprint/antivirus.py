"""Scan uploads with Windows Defender (built into Windows 10/11) before accepting them."""

from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import tempfile
from functools import lru_cache
from pathlib import Path
from typing import Optional

logger = logging.getLogger("qrprint.antivirus")

CLEAN, THREAT, UNAVAILABLE = "clean", "threat", "unavailable"


@lru_cache(maxsize=1)
def scanner() -> Optional[str]:
    """Newest MpCmdRun.exe (the platform folder is updated more often than Program Files)."""
    candidates = []
    platform = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "Microsoft" / "Windows Defender" / "Platform"
    if platform.exists():
        candidates += sorted(platform.glob("*/MpCmdRun.exe"), reverse=True)
    candidates.append(Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Windows Defender" / "MpCmdRun.exe")
    for c in candidates:
        if c.exists():
            return str(c)
    return None


def _run(exe: str, path: Path, timeout: int):
    return subprocess.run([exe, "-Scan", "-ScanType", "3", "-File", str(path), "-DisableRemediation"],
                          capture_output=True, timeout=timeout,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def scan(path: Path, timeout: int = 120) -> str:
    exe = scanner()
    if not exe:
        return UNAVAILABLE
    try:
        r = _run(exe, path, timeout)
        result = verdict(r.returncode, (r.stdout or b"") + (r.stderr or b""), path.name)
        if result == UNAVAILABLE and r.returncode == 2:
            # Some PCs won't let Defender scan the app's own folder (hr 0x80508023);
            # a private copy in TEMP scans normally, so the protection still works.
            tmp_dir = Path(tempfile.mkdtemp(prefix="qrprint_scan_"))
            try:
                copy = tmp_dir / ("upload" + path.suffix.lower())
                shutil.copyfile(path, copy)
                r = _run(exe, copy, timeout)
                result = verdict(r.returncode, (r.stdout or b"") + (r.stderr or b""), path.name)
                if result == CLEAN and not copy.exists():   # Defender removed the copy itself
                    result = THREAT
            finally:
                shutil.rmtree(tmp_dir, ignore_errors=True)
        return result
    except Exception as exc:
        logger.warning("Virus scan could not run: %s", exc)
        return UNAVAILABLE


def verdict(code: int, output: bytes, name: str = "") -> str:
    """MpCmdRun exits with 2 both when it FINDS a threat and when the scan itself FAILS
    (e.g. "CmdTool: Failed with hr = 0x80508023" for a folder Defender won't scan).
    Only a reported threat rejects the file; a failed scan must not block customers."""
    text = output.decode("utf-8", "replace") if isinstance(output, bytes) else str(output)
    found = re.search(r"found\s+(\d+)\s+threat", text, re.IGNORECASE)
    if code == 0 or "found no threats" in text.lower() or (found and int(found.group(1)) == 0):
        return CLEAN
    if found and int(found.group(1)) > 0:
        logger.warning("Windows Defender found a threat in an upload: %s", name)
        return THREAT
    failed = re.search(r"hr\s*=\s*(0x[0-9a-fA-F]+)", text)
    # scan could not run (Defender off, another antivirus, folder not scannable): accept, but say so
    logger.warning("Virus scan could not check %s (exit %s%s); accepted", name, code,
                   f", {failed.group(1)}" if failed else "")
    return UNAVAILABLE
