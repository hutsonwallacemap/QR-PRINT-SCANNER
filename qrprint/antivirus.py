"""Scan uploads with Windows Defender (built into Windows 10/11) before accepting them."""

from __future__ import annotations

import logging
import os
import subprocess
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


def scan(path: Path, timeout: int = 120) -> str:
    exe = scanner()
    if not exe:
        return UNAVAILABLE
    try:
        r = subprocess.run([exe, "-Scan", "-ScanType", "3", "-File", str(path), "-DisableRemediation"],
                           capture_output=True, timeout=timeout,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except Exception as exc:
        logger.warning("Virus scan could not run: %s", exc)
        return UNAVAILABLE
    if r.returncode == 0:
        return CLEAN
    if r.returncode == 2:
        logger.warning("Windows Defender found a threat in an upload: %s", path.name)
        return THREAT
    # e.g. Defender switched off in favour of another antivirus
    logger.info("Virus scan returned %s; accepting (other antivirus may be active)", r.returncode)
    return UNAVAILABLE
