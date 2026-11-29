"""6-digit codes from an authenticator app (RFC 6238 TOTP, 30-second steps)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
import struct
import time
from typing import Optional
from urllib.parse import quote


def new_secret() -> str:
    return base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def _code(secret: str, counter: int) -> str:
    key = base64.b32decode(secret.upper() + "=" * (-len(secret) % 8))
    digest = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    off = digest[-1] & 0x0F
    value = (struct.unpack(">I", digest[off:off + 4])[0] & 0x7FFFFFFF) % 1_000_000
    return f"{value:06d}"


def now_code(secret: str, at: Optional[float] = None) -> str:
    return _code(secret, int((at or time.time()) // 30))


_last_used: dict = {}


def verify(secret: str, code: str, at: Optional[float] = None, window: int = 1) -> bool:
    """Accept the current code or one step either side (phone clock drift); never the same code twice."""
    code = "".join(ch for ch in (code or "") if ch.isdigit())
    if not secret or len(code) != 6:
        return False
    step = int((at or time.time()) // 30)
    for c in range(step - window, step + window + 1):
        if hmac.compare_digest(_code(secret, c), code):
            if _last_used.get(secret, -1) >= c:
                return False          # replayed code
            _last_used[secret] = c
            return True
    return False


def uri(secret: str, account: str, issuer: str = "QR Print Shop") -> str:
    return f"otpauth://totp/{quote(issuer)}:{quote(account)}?secret={secret}&issuer={quote(issuer)}&digits=6&period=30"
