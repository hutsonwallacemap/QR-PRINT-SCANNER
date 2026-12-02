"""Paths and persistent shop settings (survive restarts)."""

from __future__ import annotations

import json
import os
import secrets
import sys
import threading
from dataclasses import asdict, dataclass, field, fields
from pathlib import Path
from typing import Any, Dict, List

# ── Paths ─────────────────────────────────────────────────────────────

if getattr(sys, "frozen", False):  # PyInstaller one-file build
    APP_DIR = Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
    INSTALL_DIR = Path(sys.executable).parent
else:
    APP_DIR = Path(__file__).resolve().parent.parent
    INSTALL_DIR = APP_DIR

STATIC_DIR = APP_DIR / "static"


def _default_data_dir() -> Path:
    override = os.environ.get("QRPRINT_DATA_DIR")
    if override:
        return Path(override)
    base = os.environ.get("LOCALAPPDATA") or str(Path.home())
    return Path(base) / "QRPrintShop"


DATA_DIR = _default_data_dir()
FILES_DIR = DATA_DIR / "files"
DB_PATH = DATA_DIR / "qrprint.db"
SETTINGS_PATH = DATA_DIR / "settings.json"
LOGO_PATH = DATA_DIR / "logo.png"
LOG_PATH = DATA_DIR / "qrprint.log"

# "Microsoft Print to PDF" / XPS writer would pop up a Save dialog; we save here instead.
VIRTUAL_PRINT_DIR = Path(os.environ.get("QRPRINT_VIRTUAL_DIR") or (Path.home() / "Documents" / "QR Print Shop"))

for _d in (DATA_DIR, FILES_DIR):
    _d.mkdir(parents=True, exist_ok=True)

PORT = int(os.environ.get("QRPRINT_PORT", "8500"))
DEFAULT_REGISTRY_URL = os.environ.get("QRPRINT_REGISTRY_URL", "https://qr-print-platform.qr-print-platform.workers.dev")
# Earlier builds used the Vercel platform. Same database, so shops move over keeping their ID and link.
OLD_REGISTRY_URLS = {"https://qr-print-scanner-alpha.vercel.app"}

# ── Limits ────────────────────────────────────────────────────────────

MAX_FILE_MB = 50
MAX_FILES_PER_ORDER = 15
MAX_PAGES_PER_FILE = 500
MAX_COPIES = 50
PAPER_SIZES = ["A4", "A3", "A5", "Letter", "Legal", "4x6"]


@dataclass
class Settings:
    # Shop identity
    shop_name: str = "Print Shop"
    shop_phone: str = ""
    shop_address: str = ""

    # Printing
    printer_name: str = ""             # empty = Windows default printer
    auto_print: bool = True            # print as soon as payment is confirmed
    accepting_orders: bool = True
    allowed_paper_sizes: List[str] = field(default_factory=lambda: ["A4"])
    printer_color: str = ""            # optional 2nd printer for colour jobs ("" = same printer)
    # 2-sided: "auto" = printer flips if it can, otherwise the shopkeeper turns the stack by hand;
    #          "manual" = always by hand (for printers that wrongly claim 2-sided); "off" = 1-sided only
    duplex_mode: str = "auto"
    manual_duplex_reverse: bool = False   # turn on if backs come out in the wrong order

    # Prices in rupees per printed side
    price_bw: float = 2.0
    price_color: float = 10.0
    price_bw_duplex: float = 0.0       # 0 = same as single-sided rate
    price_color_duplex: float = 0.0
    min_order_amount: float = 0.0
    price_photo_sheet: float = 0.0     # passport / stamp photo page; 0 = normal page price
    price_id_card_sheet: float = 0.0   # ID card front+back page; 0 = normal page price

    # Payments
    razorpay_key_id: str = ""
    razorpay_key_secret: str = ""
    # Zoho Payments (India): API key for the checkout widget + OAuth for the server checks
    zoho_account_id: str = ""
    zoho_api_key: str = ""
    zoho_client_id: str = ""
    zoho_client_secret: str = ""
    zoho_refresh_token: str = ""       # from "Connect Zoho" (one time)
    zoho_test_mode: bool = False       # Zoho sandbox (no real money)
    online_gateway: str = "auto"       # auto | razorpay | zoho  (auto: Razorpay if set up, else Zoho)
    upi_id: str = ""
    upi_payee_name: str = ""
    # counter payment: "off" | "confirm" (shopkeeper releases) | "print_first"
    counter_payment: str = "confirm"
    payment_timeout_minutes: int = 30

    # Privacy & security
    file_retention_minutes: int = 60
    virus_scan: bool = True            # Windows Defender scan of every upload
    allow_file_view: bool = True       # shopkeeper may open customer files from the dashboard (logged)
    admin_totp_secret: str = ""        # 2-step login (authenticator app)
    admin_totp_enabled: bool = False

    # Public access
    public_url: str = ""               # fixed URL (own domain / named tunnel). Empty = auto
    enable_tunnel: bool = True
    shop_id: str = ""
    # Permanent QR service (forwards <registry>/s/<shop_id> to this PC's current tunnel).
    registry_url: str = DEFAULT_REGISTRY_URL
    registry_secret: str = ""
    cloud_cursor: float = 0.0          # last order change already reported to the platform

    # Security
    admin_pin_hash: str = ""
    session_secret: str = ""

    # ── helpers ──
    @property
    def razorpay_enabled(self) -> bool:
        return bool(self.razorpay_key_id and self.razorpay_key_secret)

    @property
    def zoho_enabled(self) -> bool:
        return bool(self.zoho_account_id and self.zoho_api_key and self.zoho_client_id
                    and self.zoho_client_secret and self.zoho_refresh_token)

    @property
    def gateway(self) -> str:
        """The online payment gateway customers get: "razorpay", "zoho" or "" (none)."""
        want = self.online_gateway
        if want == "zoho" and self.zoho_enabled:
            return "zoho"
        if want in ("razorpay", "auto") and self.razorpay_enabled:
            return "razorpay"
        if self.zoho_enabled:
            return "zoho"
        return "razorpay" if self.razorpay_enabled else ""

    @property
    def upi_enabled(self) -> bool:
        return bool(self.upi_id)

    def public_view(self) -> Dict[str, Any]:
        """Settings safe to send to the logged-in admin page (no secrets)."""
        d = asdict(self)
        for k in ("razorpay_key_secret", "admin_pin_hash", "session_secret", "registry_secret", "admin_totp_secret",
                  "zoho_client_secret", "zoho_refresh_token"):
            d.pop(k, None)
        d["razorpay_secret_set"] = bool(self.razorpay_key_secret)
        d["zoho_secret_set"] = bool(self.zoho_client_secret)
        d["zoho_connected"] = bool(self.zoho_refresh_token)
        d["gateway_active"] = self.gateway
        return d


SECRET_FIELDS = {"admin_pin_hash", "session_secret", "registry_secret", "cloud_cursor", "zoho_refresh_token",
                 "admin_totp_secret", "admin_totp_enabled"}
EDITABLE_FIELDS = {f.name for f in fields(Settings)} - SECRET_FIELDS


class SettingsStore:
    def __init__(self, path: Path = SETTINGS_PATH):
        self.path = path
        self._lock = threading.RLock()
        self.data = self._load()

    def _load(self) -> Settings:
        s = Settings()
        if self.path.exists():
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
                for f in fields(Settings):
                    if f.name in raw:
                        setattr(s, f.name, raw[f.name])
            except Exception:
                # Keep a copy of the unreadable file instead of silently losing it.
                self.path.replace(self.path.with_suffix(".corrupt.json"))
        changed = False
        if str(s.registry_url or "").rstrip("/") in OLD_REGISTRY_URLS:
            s.registry_url = DEFAULT_REGISTRY_URL
            changed = True
        if not s.session_secret:
            s.session_secret = secrets.token_hex(32)
            changed = True
        if not s.registry_secret:
            s.registry_secret = secrets.token_hex(24)
            changed = True
        if not s.shop_id:
            s.shop_id = "shop-" + secrets.token_hex(3)
            changed = True
        self.data = s
        if changed or not self.path.exists():
            self.save()
        return s

    def save(self) -> None:
        with self._lock:
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(asdict(self.data), indent=2), encoding="utf-8")
            os.replace(tmp, self.path)

    def update(self, **changes: Any) -> Settings:
        with self._lock:
            for k, v in changes.items():
                setattr(self.data, k, v)
            self.save()
            return self.data
