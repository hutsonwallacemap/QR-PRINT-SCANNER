"""Tiny database layer: Postgres in production (DATABASE_URL), SQLite locally.

SQL is written once with '?' placeholders and portable types; this module
converts placeholders for Postgres. Serverless-friendly: one short connection
per request (use Supabase's pooler URL, port 6543).
"""

from __future__ import annotations

import os
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, Iterable, Iterator, List, Optional

SCHEMA = [
    """CREATE TABLE IF NOT EXISTS shops (
        shop_id        TEXT PRIMARY KEY,
        secret_hash    TEXT NOT NULL,
        name           TEXT NOT NULL DEFAULT '',
        phone          TEXT NOT NULL DEFAULT '',
        address        TEXT NOT NULL DEFAULT '',
        target_url     TEXT NOT NULL DEFAULT '',
        url_updated_at DOUBLE PRECISION NOT NULL DEFAULT 0,
        version        TEXT NOT NULL DEFAULT '',
        info           TEXT NOT NULL DEFAULT '{}',
        first_seen     DOUBLE PRECISION NOT NULL,
        last_seen      DOUBLE PRECISION NOT NULL,
        plan_type      TEXT NOT NULL DEFAULT 'trial',
        monthly_fee_paise   BIGINT NOT NULL DEFAULT 0,
        per_side_bw_paise   BIGINT NOT NULL DEFAULT 0,
        per_side_color_paise BIGINT NOT NULL DEFAULT 0,
        commission_bp  BIGINT NOT NULL DEFAULT 0,
        trial_ends     DOUBLE PRECISION NOT NULL DEFAULT 0,
        override       TEXT NOT NULL DEFAULT '',
        notes          TEXT NOT NULL DEFAULT ''
    )""",
    """CREATE TABLE IF NOT EXISTS shop_orders (
        shop_id        TEXT NOT NULL,
        order_id       TEXT NOT NULL,
        token          BIGINT NOT NULL,
        day            TEXT NOT NULL,
        created_at     DOUBLE PRECISION NOT NULL,
        status         TEXT NOT NULL,
        pay_method     TEXT NOT NULL,
        paid           BIGINT NOT NULL,
        amount_paise   BIGINT NOT NULL,
        bw_sides       BIGINT NOT NULL,
        color_sides    BIGINT NOT NULL,
        sheets         BIGINT NOT NULL,
        files          BIGINT NOT NULL,
        two_sided      BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (shop_id, order_id)
    )""",
    "CREATE INDEX IF NOT EXISTS idx_shop_orders_day ON shop_orders(shop_id, day)",
    """CREATE TABLE IF NOT EXISTS bills (
        shop_id        TEXT NOT NULL,
        period         TEXT NOT NULL,
        amount_paise   BIGINT NOT NULL,
        details        TEXT NOT NULL DEFAULT '{}',
        status         TEXT NOT NULL DEFAULT 'due',
        created_at     DOUBLE PRECISION NOT NULL,
        due_at         DOUBLE PRECISION NOT NULL,
        paid_at        DOUBLE PRECISION,
        ref            TEXT NOT NULL DEFAULT '',
        claimed_ref    TEXT NOT NULL DEFAULT '',
        claimed_at     DOUBLE PRECISION,
        PRIMARY KEY (shop_id, period)
    )""",
    """CREATE TABLE IF NOT EXISTS platform_settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS login_attempts (
        ip TEXT NOT NULL,
        at DOUBLE PRECISION NOT NULL
    )""",
]


class DB:
    def __init__(self, url: Optional[str] = None, sqlite_path: Optional[Path] = None):
        self.url = url if url is not None else os.environ.get("DATABASE_URL", "")
        self.postgres = self.url.startswith(("postgres://", "postgresql://"))
        self.sqlite_path = sqlite_path or Path(os.environ.get("PLATFORM_SQLITE", "platform.db"))
        self._lock = threading.RLock()
        self._sqlite: Optional[sqlite3.Connection] = None
        self._ready = False

    # ── connections ──
    @contextmanager
    def conn(self) -> Iterator[Any]:
        if self.postgres:
            with self._lock:
                yield self._pg_conn()
        else:
            with self._lock:
                if self._sqlite is None:
                    self._sqlite = sqlite3.connect(str(self.sqlite_path), check_same_thread=False)
                    self._sqlite.row_factory = sqlite3.Row
                try:
                    yield self._sqlite
                    self._sqlite.commit()
                except Exception:
                    self._sqlite.rollback()
                    raise

    def _pg_conn(self):
        """One autocommit connection per server instance, reopened if it dropped.
        A fresh connection per query would cost ~50-100 ms each on Vercel."""
        import psycopg
        from psycopg.rows import dict_row

        c = getattr(self, "_pg", None)
        if c is None or c.closed or c.broken:
            # prepare_threshold=None: required with Supabase's transaction pooler (port 6543)
            c = psycopg.connect(self.url, row_factory=dict_row, prepare_threshold=None,
                                connect_timeout=8, autocommit=True)
            self._pg = c
        return c

    def _sql(self, sql: str) -> str:
        return sql.replace("?", "%s") if self.postgres else sql

    def ensure_schema(self) -> None:
        if self._ready:
            return

        def run() -> None:
            with self.conn() as c:
                for stmt in SCHEMA:
                    c.execute(stmt)
        self._retry(run)
        self._ready = True

    # ── helpers ──
    def _retry(self, fn):
        """Run fn(); if a Postgres connection went stale while idle, reconnect once."""
        try:
            return fn()
        except Exception as exc:
            if not self.postgres or exc.__class__.__name__ not in ("OperationalError", "InterfaceError"):
                raise
            self._pg = None
            return fn()

    def execute(self, sql: str, params: Iterable[Any] = ()) -> int:
        self.ensure_schema()

        def run() -> int:
            with self.conn() as c:
                cur = c.execute(self._sql(sql), tuple(params))
                return cur.rowcount or 0
        return self._retry(run)

    def executemany(self, sql: str, rows: List[Iterable[Any]]) -> None:
        if not rows:
            return
        self.ensure_schema()
        with self.conn() as c:
            if self.postgres:
                with c.cursor() as cur:
                    cur.executemany(self._sql(sql), [tuple(r) for r in rows])
            else:
                c.executemany(sql, [tuple(r) for r in rows])

    def all(self, sql: str, params: Iterable[Any] = ()) -> List[Dict[str, Any]]:
        self.ensure_schema()

        def run() -> List[Dict[str, Any]]:
            with self.conn() as c:
                cur = c.execute(self._sql(sql), tuple(params))
                return [dict(r) for r in cur.fetchall()]
        return self._retry(run)

    def one(self, sql: str, params: Iterable[Any] = ()) -> Optional[Dict[str, Any]]:
        rows = self.all(sql, params)
        return rows[0] if rows else None

    # ── platform settings (key/value) ──
    def get_setting(self, key: str, default: str = "") -> str:
        row = self.one("SELECT value FROM platform_settings WHERE key=?", [key])
        return row["value"] if row else default

    def set_setting(self, key: str, value: str) -> None:
        self.execute(
            "INSERT INTO platform_settings(key, value) VALUES(?, ?) "
            "ON CONFLICT (key) DO UPDATE SET value=excluded.value",
            [key, value],
        )
