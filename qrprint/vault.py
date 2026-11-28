"""Customer files are stored encrypted (AES-256-GCM).

The key is random per installation and saved protected by Windows DPAPI, so it
only unlocks for this Windows user on this PC. If the laptop or its disk is
stolen, files waiting to print can't be read. Files are decrypted only for the
few seconds needed to preview or print them, into a private temp folder that is
emptied right after (and swept on every start).
"""

from __future__ import annotations

import contextlib
import os
import secrets
import shutil
import threading
from pathlib import Path
from typing import Iterator, Optional

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .config import DATA_DIR

MAGIC = b"QPV1"
SUFFIX = ".enc"
KEY_PATH = DATA_DIR / "files.key"
TMP_DIR = DATA_DIR / "tmp"

_key: Optional[bytes] = None
_lock = threading.Lock()


def _protect(data: bytes) -> bytes:
    try:
        import win32crypt
        return b"DPAPI" + win32crypt.CryptProtectData(data, "QRPrintShop file key", None, None, None, 0)
    except ImportError:          # non-Windows development machine
        return b"RAW__" + data


def _unprotect(blob: bytes) -> bytes:
    if blob.startswith(b"DPAPI"):
        import win32crypt
        return win32crypt.CryptUnprotectData(blob[5:], None, None, None, 0)[1]
    return blob[5:]


def key(path: Path = KEY_PATH) -> bytes:
    global _key
    with _lock:
        if _key is None:
            if path.exists():
                _key = _unprotect(path.read_bytes())
            else:
                _key = AESGCM.generate_key(bit_length=256)
                tmp = path.with_suffix(".tmp")
                tmp.write_bytes(_protect(_key))
                os.replace(tmp, path)
        return _key


def is_encrypted(path: Path) -> bool:
    return str(path).endswith(SUFFIX)


def encrypt_file(path: Path) -> Path:
    """Encrypt in place: returns <name>.enc and removes the readable file."""
    data = path.read_bytes()
    nonce = secrets.token_bytes(12)
    out = Path(str(path) + SUFFIX)
    out.write_bytes(MAGIC + nonce + AESGCM(key()).encrypt(nonce, data, MAGIC))
    path.unlink()
    return out


def read_bytes(path: Path) -> bytes:
    """File contents, decrypted if needed (older orders were stored plain)."""
    blob = Path(path).read_bytes()
    if not is_encrypted(Path(path)):
        return blob
    if not blob.startswith(MAGIC):
        raise ValueError("Not a QR Print Shop encrypted file")
    return AESGCM(key()).decrypt(blob[4:16], blob[16:], MAGIC)


@contextlib.contextmanager
def plain_copy(path: Path) -> Iterator[Path]:
    """A short-lived readable copy for printing / previewing; deleted afterwards."""
    path = Path(path)
    if not is_encrypted(path):
        yield path
        return
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    real_suffix = Path(path.name[: -len(SUFFIX)]).suffix
    tmp = TMP_DIR / f"{secrets.token_hex(12)}{real_suffix}"
    try:
        tmp.write_bytes(read_bytes(path))
        yield tmp
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass  # still open by a viewer/driver: swept on next start


def sweep_tmp() -> None:
    shutil.rmtree(TMP_DIR, ignore_errors=True)
