"""Payments.

Razorpay  - real, verified online payment (UPI / cards / wallets). The server
            checks Razorpay's HMAC signature and/or asks Razorpay's API, so the
            print starts automatically only when money has actually arrived.
UPI link  - free, no gateway. A plain upi:// link cannot be verified by
            software, so the shopkeeper confirms the payment with one tap.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import urllib.error
import urllib.request
from typing import Any, Dict, Optional
from urllib.parse import quote

logger = logging.getLogger("qrprint.payments")

RAZORPAY_API = "https://api.razorpay.com/v1"


class PaymentError(RuntimeError):
    pass


class Razorpay:
    def __init__(self, key_id: str, key_secret: str, api_base: str = RAZORPAY_API):
        self.key_id = key_id.strip()
        self.key_secret = key_secret.strip()
        self.api_base = api_base

    def _request(self, method: str, path: str, body: Optional[dict] = None) -> Dict[str, Any]:
        auth = base64.b64encode(f"{self.key_id}:{self.key_secret}".encode()).decode()
        req = urllib.request.Request(
            f"{self.api_base}{path}",
            method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Authorization": f"Basic {auth}", "Content-Type": "application/json"},
        )
        try:
            from .net import urlopen
            with urlopen(req, timeout=12) as resp:
                return json.loads(resp.read().decode())
        except urllib.error.HTTPError as exc:
            try:
                detail = json.loads(exc.read().decode()).get("error", {}).get("description", "")
            except Exception:
                detail = ""
            if exc.code == 401:
                raise PaymentError("Razorpay keys are wrong. Check Key ID and Key Secret in Setup.")
            raise PaymentError(f"Razorpay error {exc.code}: {detail or exc.reason}")
        except urllib.error.URLError as exc:
            raise PaymentError(f"Cannot reach Razorpay (check internet): {exc.reason}")

    def create_order(self, amount_paise: int, receipt: str, notes: Dict[str, str]) -> Dict[str, Any]:
        return self._request("POST", "/orders", {
            "amount": int(amount_paise),
            "currency": "INR",
            "receipt": receipt[:40],
            "notes": notes,
        })

    def fetch_order(self, rzp_order_id: str) -> Dict[str, Any]:
        return self._request("GET", f"/orders/{quote(rzp_order_id)}")

    def fetch_order_payments(self, rzp_order_id: str) -> Dict[str, Any]:
        return self._request("GET", f"/orders/{quote(rzp_order_id)}/payments")

    def check_keys(self) -> None:
        self._request("GET", "/orders?count=1")

    def verify_signature(self, rzp_order_id: str, rzp_payment_id: str, signature: str) -> bool:
        expected = hmac.new(
            self.key_secret.encode(), f"{rzp_order_id}|{rzp_payment_id}".encode(), hashlib.sha256
        ).hexdigest()
        return hmac.compare_digest(expected, (signature or "").strip())

    def find_captured_payment(self, rzp_order_id: str, amount_paise: int) -> Optional[str]:
        """Ask Razorpay directly whether this order was paid. Returns payment id or None."""
        payments = self.fetch_order_payments(rzp_order_id).get("items", [])
        for p in payments:
            if p.get("status") == "captured" and int(p.get("amount", 0)) >= amount_paise:
                return p.get("id")
        return None


def upi_uri(upi_id: str, payee: str, amount_paise: int, note: str) -> str:
    return (
        f"upi://pay?pa={quote(upi_id)}&pn={quote(payee or 'Print Shop')}"
        f"&am={amount_paise / 100:.2f}&cu=INR&tn={quote(note[:50])}"
    )


# ── Zoho Payments (India) ─────────────────────────────────────────────
# Server calls use OAuth 2.0 ("Zoho-oauthtoken"); the checkout widget uses the API key.
# A payment counts ONLY when the server reads the payment session back from Zoho and
# it shows a succeeded payment for the full amount - the browser's word is never enough.

ZOHO_ACCOUNTS = "https://accounts.zoho.in"
ZOHO_API = "https://payments.zoho.in/api/v1"
ZOHO_PAID = {"succeeded", "success", "paid", "captured", "completed"}
_zoho_tokens: Dict[tuple, tuple] = {}     # (client_id, refresh_token) -> (access_token, expires_at)


def zoho_scopes(test_mode: bool) -> str:
    pre = "ZohoPaySandbox" if test_mode else "ZohoPay"
    return f"{pre}.payments.CREATE,{pre}.payments.READ"


def zoho_auth_url(client_id: str, account_id: str, redirect_uri: str, state: str, test_mode: bool = False) -> str:
    from urllib.parse import urlencode
    return f"{ZOHO_ACCOUNTS}/oauth/v2/org/auth?" + urlencode({
        "scope": zoho_scopes(test_mode), "client_id": client_id.strip(), "soid": f"zohopay.{account_id.strip()}",
        "response_type": "code", "redirect_uri": redirect_uri, "access_type": "offline", "prompt": "consent",
        "state": state,
    })


def _zoho_token_call(form: Dict[str, str], accounts: str = ZOHO_ACCOUNTS) -> Dict[str, Any]:
    from urllib.parse import urlencode
    req = urllib.request.Request(f"{accounts}/oauth/v2/token", method="POST", data=urlencode(form).encode(),
                                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        from .net import urlopen
        with urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        raise PaymentError(f"Zoho login failed ({exc.code}). Connect Zoho again in Payments.")
    except urllib.error.URLError as exc:
        raise PaymentError(f"Cannot reach Zoho (check internet): {exc.reason}")
    if data.get("error"):
        raise PaymentError(f"Zoho login failed: {data['error']}. Connect Zoho again in Payments.")
    return data


def zoho_exchange_code(client_id: str, client_secret: str, code: str, redirect_uri: str) -> str:
    """One-time 'Connect Zoho': authorization code -> long-lived refresh token."""
    data = _zoho_token_call({"grant_type": "authorization_code", "client_id": client_id.strip(),
                             "client_secret": client_secret.strip(), "code": code, "redirect_uri": redirect_uri})
    token = data.get("refresh_token")
    if not token:
        raise PaymentError("Zoho did not give a refresh token. Try Connect Zoho again.")
    return token


class ZohoPay:
    def __init__(self, account_id: str, client_id: str, client_secret: str, refresh_token: str,
                 api_base: str = ZOHO_API, accounts: str = ZOHO_ACCOUNTS):
        self.account_id = account_id.strip()
        self.client_id = client_id.strip()
        self.client_secret = client_secret.strip()
        self.refresh_token = refresh_token.strip()
        self.api_base, self.accounts = api_base, accounts

    def access_token(self, fresh: bool = False) -> str:
        import time as _t
        key = (self.client_id, self.refresh_token)
        hit = _zoho_tokens.get(key)
        if hit and not fresh and hit[1] > _t.time() + 60:
            return hit[0]
        data = _zoho_token_call({"grant_type": "refresh_token", "client_id": self.client_id,
                                 "client_secret": self.client_secret, "refresh_token": self.refresh_token},
                                self.accounts)
        token = data.get("access_token")
        if not token:
            raise PaymentError("Zoho login failed. Connect Zoho again in Payments.")
        _zoho_tokens[key] = (token, _t.time() + int(data.get("expires_in", 3600)))
        return token

    def _request(self, method: str, path: str, body: Optional[dict] = None, retry: bool = True) -> Dict[str, Any]:
        sep = "&" if "?" in path else "?"
        req = urllib.request.Request(
            f"{self.api_base}{path}{sep}account_id={quote(self.account_id)}", method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Authorization": f"Zoho-oauthtoken {self.access_token()}", "Content-Type": "application/json"},
        )
        try:
            from .net import urlopen
            with urlopen(req, timeout=12) as resp:
                data = json.loads(resp.read().decode())
        except urllib.error.HTTPError as exc:
            if exc.code == 401 and retry:          # token expired early: refresh once
                self.access_token(fresh=True)
                return self._request(method, path, body, retry=False)
            try:
                detail = json.loads(exc.read().decode()).get("message", "")
            except Exception:
                detail = ""
            raise PaymentError(f"Zoho Payments error {exc.code}: {detail or exc.reason}")
        except urllib.error.URLError as exc:
            raise PaymentError(f"Cannot reach Zoho Payments (check internet): {exc.reason}")
        if data.get("code", 0) != 0:
            raise PaymentError(f"Zoho Payments: {data.get('message', 'error')}")
        return data

    def create_session(self, amount_paise: int, description: str, reference: str) -> str:
        data = self._request("POST", "/paymentsessions", {
            "amount": round(int(amount_paise) / 100, 2), "currency": "INR",
            "description": description[:100], "reference_number": reference[:50], "invoice_number": reference[:50],
        })
        sid = (data.get("payments_session") or {}).get("payments_session_id")
        if not sid:
            raise PaymentError("Zoho Payments did not start a payment.")
        return str(sid)

    def get_session(self, session_id: str) -> Dict[str, Any]:
        return self._request("GET", f"/paymentsessions/{quote(session_id)}").get("payments_session") or {}

    def find_paid(self, session_id: str, amount_paise: int) -> Optional[str]:
        """Payment id when Zoho says this session was paid in full, else None."""
        s = self.get_session(session_id)
        if str(s.get("payments_session_id", session_id)) != str(session_id):
            return None
        try:
            if round(float(s.get("amount", 0)) * 100) < int(amount_paise):
                return None
        except (TypeError, ValueError):
            return None
        for p in s.get("payments") or []:
            if str(p.get("status", "")).lower() in ZOHO_PAID and p.get("payment_id"):
                return str(p["payment_id"])
        return None

    def check(self) -> None:
        self.access_token(fresh=True)
