"""Developer platform server: http://localhost:8701/super  (local SQLite in .devdata).

Dev-only super admin password: dev-super-482915
Production password is set in Vercel as SUPERADMIN_PASSWORD - never this one.
"""

import os
from pathlib import Path

here = Path(__file__).resolve().parent
(here / ".devdata").mkdir(exist_ok=True)
os.environ.setdefault("PLATFORM_SQLITE", str(here / ".devdata" / "platform.db"))
os.environ.setdefault("SUPERADMIN_PASSWORD", "dev-super-482915")
os.environ.pop("DATABASE_URL", None)

import uvicorn  # noqa: E402

uvicorn.run("app:app", host="127.0.0.1", port=8701, log_level="warning")
