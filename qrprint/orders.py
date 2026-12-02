r"""Order lifecycle: upload -> price -> pay -> print -> clean up.

    awaiting_payment --(verified payment / shopkeeper confirms)--> queued
                     \--(auto print off)--> waiting_approval --(shopkeeper)--> queued
    queued -> printing -> printed | failed (shopkeeper can reprint)
    awaiting_payment --(timeout)--> expired      any open state --(shopkeeper)--> cancelled
"""

from __future__ import annotations

import logging
import math
import secrets
import shutil
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import antivirus, documents, layouts, printer, scan, vault
from .config import FILES_DIR, VIRTUAL_PRINT_DIR, MAX_COPIES, MAX_FILE_MB, MAX_FILES_PER_ORDER, PAPER_SIZES, SettingsStore
from .db import Database, today
from .payments import PaymentError, Razorpay, ZohoPay

logger = logging.getLogger("qrprint.orders")

UPLOAD_TTL = 3 * 3600
OPEN_STATUSES = ("awaiting_payment", "waiting_approval", "waiting_flip", "queued", "printing", "failed")


class OrderError(ValueError):
    """Message is safe to show to the customer / shopkeeper."""


@dataclass
class StagedUpload:
    id: str
    filename: str
    folder: Path
    stored_path: Path
    print_path: Path
    pages: int
    kind: str
    created: float
    warnings: List[str] = field(default_factory=list)
    layout: str = ""   # "", "id_card", "passport", "stamp", "doc_scan": a sheet we made
    paper: str = ""    # layouts: the paper they were made for (printed 1:1 on it)
    orient: str = ""   # layouts: "portrait" / "landscape"


def _rupees_to_paise(r: float) -> int:
    return int(round(float(r) * 100))


class OrderService:
    def __init__(self, db: Database, settings: SettingsStore, files_dir: Path = FILES_DIR):
        self.db = db
        self.settings = settings
        self.files_dir = files_dir
        self._uploads: Dict[str, StagedUpload] = {}
        self._uploads_lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._threads: List[threading.Thread] = []
        self.razorpay_factory = lambda s: Razorpay(s.razorpay_key_id, s.razorpay_key_secret)
        self.zoho_factory = lambda s: ZohoPay(s.zoho_account_id, s.zoho_client_id, s.zoho_client_secret,
                                              s.zoho_refresh_token)
        self.print_output_dir: Optional[Path] = None  # tests: capture virtual-printer output
        self.worker_state = "idle"
        self.printer_problem: Optional[Dict[str, Any]] = None   # set while the queue is held
        from .cloud import load_licence
        self.licence: Dict[str, Any] = load_licence()   # from the platform; fail-open if never synced

    # ── printer selection ─────────────────────────────────────────────
    def active_printer(self) -> str:
        return self.settings.data.printer_name or printer.default_printer()

    def printer_for(self, color: bool) -> str:
        """Colour jobs go to the colour printer when the shop has set one."""
        s = self.settings.data
        if color and s.printer_color and printer.printer_info(s.printer_color):
            return s.printer_color
        return self.active_printer()

    @staticmethod
    def caps_of(name: str) -> Dict[str, Any]:
        info = printer.printer_info(name)
        return dict(info["caps"]) if info else {"color": True, "duplex": False, "papers": ["A4"]}

    def flips_by_hand(self, target: str) -> bool:
        mode = self.settings.data.duplex_mode
        return mode == "manual" or (mode == "auto" and not self.caps_of(target).get("duplex"))

    def printer_caps(self) -> Dict[str, Any]:
        """What customers can choose, across the B&W and colour printers."""
        main, col = self.active_printer(), self.printer_for(True)
        mcaps, ccaps = self.caps_of(main), self.caps_of(col)
        allowed = [p for p in self.settings.data.allowed_paper_sizes if p in PAPER_SIZES]
        papers = [p for p in allowed if p in mcaps.get("papers", allowed) and p in ccaps.get("papers", allowed)]
        mode = self.settings.data.duplex_mode
        by_hand = any(self.flips_by_hand(t) for t in {main, col})
        return {
            "color": bool(ccaps.get("color", True)),
            "papers": papers or ["A4"],
            "duplex": mode != "off",
            "duplex_mode": "none" if mode == "off" else ("manual" if by_hand else "auto"),
            "auto_duplex": not by_hand,
        }

    # ── uploads ───────────────────────────────────────────────────────
    def taking_orders(self) -> bool:
        return bool(self.settings.data.accepting_orders and self.licence.get("can_take_orders", True))

    def paused_message(self) -> str:
        if not self.licence.get("can_take_orders", True):
            return "This shop's online printing is paused right now. Please ask at the counter."
        return "The shop is not taking orders right now. Please ask at the counter."

    def stage_upload(self, filename: str, src_file, max_bytes: int = MAX_FILE_MB * 1024 * 1024) -> StagedUpload:
        name = Path(filename or "document").name.strip() or "document"
        name = "".join(ch for ch in name if ch not in '<>:"/\\|?*\x00')[:120] or "document"
        ext = Path(name).suffix.lower()
        if ext not in documents.ALL_EXT:
            raise OrderError("This file type can't be printed. Use PDF, photos (JPG/PNG), Word or TXT.")
        uid = secrets.token_hex(16)   # 128-bit: unguessable upload IDs
        folder = self.files_dir / uid
        folder.mkdir(parents=True)
        stored = folder / f"original{ext}"
        size = 0
        try:
            with open(stored, "wb") as out:
                while True:
                    chunk = src_file.read(1024 * 1024)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > max_bytes:
                        raise OrderError(f"File is larger than {max_bytes // (1024 * 1024)} MB.")
                    out.write(chunk)
            if size == 0:
                raise OrderError("This file is empty.")
            # 1) virus scan BEFORE anything opens the file (Word, PDF engine)
            if self.settings.data.virus_scan:
                verdict = antivirus.scan(stored)
                if verdict == antivirus.THREAT or not stored.exists():   # Defender may remove it itself
                    raise OrderError("Windows Defender found a virus in this file, so it was not accepted. "
                                     "Please scan your phone or use another copy of the file.")
            # 2) convert + check every page
            print_path = documents.prepare_for_print(stored)
            pages, kind, warnings = documents.inspect(print_path)
            # 3) keep only encrypted copies on disk
            if print_path != stored:
                print_path = vault.encrypt_file(print_path)
            stored = vault.encrypt_file(stored)
            if print_path.suffix != vault.SUFFIX:
                print_path = stored
        except documents.DocumentError as exc:
            shutil.rmtree(folder, ignore_errors=True)
            raise OrderError(str(exc))
        except Exception:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        up = StagedUpload(uid, name, folder, stored, print_path, pages, kind, time.time(), warnings)
        with self._uploads_lock:
            self._uploads[uid] = up
        return up

    def get_upload(self, uid: str) -> Optional[StagedUpload]:
        with self._uploads_lock:
            return self._uploads.get(uid)

    # ── ready-made layouts (ID card, passport / stamp photos, document scan) ──
    def _source_image(self, uid: str, page: int = 0):
        up = self.get_upload(uid)
        if not up:
            raise OrderError("A file expired or was not uploaded. Please add it again.")
        if page >= up.pages:
            raise OrderError(f"{up.filename} has no page {page + 1}.")
        with vault.plain_copy(up.print_path) as plain:
            img = next(documents.render_pages(plain, [page], layouts.RENDER_DPI, False))
        if img is None or layouts.blank_white(img):
            raise OrderError(f"{up.filename}: this page is blank. Please choose the right file.")
        return up, img

    def detect_corners(self, uid: str) -> Optional[List[List[float]]]:
        """Where the card / page is in an uploaded photo (fractions 0..1), or None."""
        _, img = self._source_image(uid, 0)
        found = scan.detect_corners(img)
        return [[round(x, 4), round(y, 4)] for x, y in found] if found else None

    def stage_layout(self, kind: str, upload_ids: Optional[List[str]] = None, count: int = 8, sets: int = 1,
                     front: str = "", back: str = "", style: str = "side", place: str = "top",
                     paper: str = "A4", look: str = "original",
                     corners: Optional[Dict[str, Any]] = None, rotation: Optional[Dict[str, int]] = None) -> StagedUpload:
        """Build a sheet from the customer's uploads and stage it like a normal upload,
        so preview, pricing, payment and printing all work the same way."""
        corners = corners or {}
        rotation = rotation or {}
        ids = [str(u) for u in (upload_ids or []) if u][:layouts.MAX_SOURCES]
        if look not in scan.FILTERS:
            look = "original"
        if paper not in layouts.PAPERS:
            raise OrderError("Choose A4 or 4×6 paper.")
        if paper not in self.printer_caps()["papers"]:
            raise OrderError(f"This shop can't print on {paper} paper right now. Please choose A4.")
        turn = lambda u: int(rotation.get(u, 0) or 0)
        try:
            if kind == "id_card":
                if not front and not back and ids:          # older app: [front, back]
                    front, back = ids[0], ids[1] if len(ids) > 1 else ""
                sides_img = {}
                for side, uid in (("front", front), ("back", back)):
                    if uid:
                        sides_img[side] = layouts.prepare_card(self._source_image(uid, 0)[1], corners.get(uid),
                                                               turn(uid), look)
                if front and not back and self.get_upload(front) and self.get_upload(front).pages > 1:
                    # one PDF with the front on page 1, the back on page 2
                    sides_img["back"] = layouts.prepare_card(self._source_image(front, 1)[1], None, 0, look)
                if not sides_img:
                    raise OrderError("Choose the front or the back of the card.")
                pdf = layouts.id_card_sheet(sides_img.get("front"), sides_img.get("back"), int(sets),
                                            style=style, place=place, paper=paper, prepared=True)
                which = "front + back" if len(sides_img) == 2 else ("front" if "front" in sides_img else "back")
                name = f"ID card {which} ×{int(sets)}.pdf"
            elif kind in layouts.PHOTO_MM:
                photos = [self._source_image(u, 0)[1] for u in ids]
                pdf = layouts.photo_sheet(photos, kind, int(count), paper=paper)
                total = int(count) * len(photos)
                name = f"{'Passport' if kind == 'passport' else 'Stamp size'} photos ×{total}.pdf"
            elif kind == "doc_scan":
                if not ids:
                    raise OrderError("Choose a photo of the page.")
                pages = [layouts.prepare_page(self._source_image(u, 0)[1], corners.get(u), turn(u), look) for u in ids]
                pdf = layouts.document_pages(pages, paper=paper)
                name = f"Scanned document ×{len(pages)} page{'s' if len(pages) > 1 else ''}.pdf"
            else:
                raise OrderError("Unknown layout.")
        except layouts.LayoutError as exc:
            raise OrderError(str(exc))
        uid = secrets.token_hex(16)
        folder = self.files_dir / uid
        folder.mkdir(parents=True)
        try:
            path = folder / "original.pdf"
            path.write_bytes(pdf)
            pages_n, kind_, _ = documents.inspect(path)
            w, h = documents.page_sizes(path, [0])[0]
            path = vault.encrypt_file(path)
        except Exception:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        up = StagedUpload(uid, name, folder, path, path, pages_n, kind_, time.time(), [], layout=kind,
                          paper=paper, orient="landscape" if w > h else "portrait")
        with self._uploads_lock:
            self._uploads[uid] = up
        return up

    def layout_price_paise(self, layout: str) -> int:
        """Fixed price per sheet for a ready-made layout; 0 = normal per-page price."""
        s = self.settings.data
        if layout == "id_card":
            return _rupees_to_paise(s.price_id_card_sheet)
        if layout in layouts.PHOTO_MM:
            return _rupees_to_paise(s.price_photo_sheet)
        return 0

    # ── pricing ───────────────────────────────────────────────────────
    def rate_paise(self, color: bool, duplex: bool) -> int:
        s = self.settings.data
        if color:
            r = s.price_color_duplex if (duplex and s.price_color_duplex > 0) else s.price_color
        else:
            r = s.price_bw_duplex if (duplex and s.price_bw_duplex > 0) else s.price_bw
        return _rupees_to_paise(r)

    def build_items(self, items_req: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        if not items_req:
            raise OrderError("Please add at least one file.")
        if len(items_req) > MAX_FILES_PER_ORDER:
            raise OrderError(f"Maximum {MAX_FILES_PER_ORDER} files per order.")
        caps = self.printer_caps()
        built = []
        for pos, req in enumerate(items_req):
            up = self.get_upload(str(req.get("upload_id", "")))
            if not up:
                raise OrderError("A file expired or was not uploaded. Please add it again.")
            label = f"{up.filename}: "
            color = req.get("color_mode") == "color"
            if color and not caps.get("color", True):
                raise OrderError("This shop's printer prints black & white only.")
            sides = req.get("sides", "one")
            if sides not in ("one", "long", "short"):
                sides = "one"
            if sides != "one" and not caps.get("duplex"):
                raise OrderError("This shop is printing 1-sided only right now.")
            try:
                copies = int(req.get("copies", 1))
            except (TypeError, ValueError):
                copies = 1
            if not 1 <= copies <= MAX_COPIES:
                raise OrderError(f"Copies must be between 1 and {MAX_COPIES}.")
            paper = req.get("paper_size", caps["papers"][0])
            orientation = req.get("orientation", "auto")
            if orientation not in ("auto", "portrait", "landscape"):
                orientation = "auto"
            if up.layout:   # made for one paper at true size: never scale it to another
                paper, orientation = up.paper or "A4", up.orient or "portrait"
                if paper not in caps["papers"]:
                    raise OrderError(f"{up.filename}: this shop can't print on {paper} paper right now.")
                if sides != "one":
                    sides = "one"
            if paper not in caps["papers"]:
                raise OrderError(f"Paper size {paper} is not available here.")
            try:
                rng = documents.normalize_range(str(req.get("page_range", "all")), up.pages)
                selected = len(documents.parse_page_range(rng, up.pages))
            except documents.DocumentError as exc:
                raise OrderError(label + str(exc))
            sides_per_copy = selected
            sheets = (math.ceil(selected / 2) if sides != "one" else selected) * copies
            sheet_price = self.layout_price_paise(up.layout) if up.layout else 0
            amount = sides_per_copy * copies * (sheet_price or self.rate_paise(color, sides != "one"))
            built.append({
                "upload": up, "position": pos, "filename": up.filename,
                "total_pages": up.pages, "page_range": rng, "selected_pages": selected,
                "color_mode": "color" if color else "bw", "sides": sides, "copies": copies,
                "orientation": orientation, "paper_size": paper, "sheets": sheets,
                "amount_paise": amount, "layout": up.layout,
            })
        return built

    def quote(self, items_req: List[Dict[str, Any]]) -> Dict[str, Any]:
        items = self.build_items(items_req)
        subtotal = sum(i["amount_paise"] for i in items)
        total = max(subtotal, _rupees_to_paise(self.settings.data.min_order_amount)) if subtotal else 0
        return {
            "items": [{k: v for k, v in i.items() if k != "upload"} for i in items],
            "subtotal_paise": subtotal,
            "amount_paise": total,
        }

    # ── create ────────────────────────────────────────────────────────
    def payment_options(self) -> Dict[str, bool]:
        s = self.settings.data
        gw = s.gateway
        online = bool(gw) or s.upi_enabled
        counter = s.counter_payment in ("confirm", "print_first")
        if not online and not counter:
            counter = True  # never leave customers with no way to pay
        return {"online": online, "razorpay": gw == "razorpay", "zoho": gw == "zoho",
                "upi": s.upi_enabled and not gw, "counter": counter}

    def create_order(self, items_req: List[Dict[str, Any]], customer_name: str, pay_method: str,
                     client_ref: str = "") -> Dict[str, Any]:
        s = self.settings.data
        client_ref = "".join(ch for ch in (client_ref or "") if ch.isalnum() or ch == "-")[:64]
        if client_ref:
            # Same checkout sent twice (double tap, refresh, weak network retry): same order.
            existing = self.db.order_by_client_ref(client_ref)
            if existing:
                return existing
        if not self.taking_orders():
            raise OrderError(self.paused_message())
        built = self.build_items(items_req)
        subtotal = sum(i["amount_paise"] for i in built)
        amount = max(subtotal, _rupees_to_paise(s.min_order_amount)) if subtotal else 0
        opts = self.payment_options()
        if pay_method not in ("online", "counter"):
            raise OrderError("Please choose how you will pay.")
        if pay_method == "online" and not opts["online"]:
            raise OrderError("Online payment is not set up at this shop. Please choose Pay at Counter.")
        if pay_method == "counter" and not opts["counter"]:
            raise OrderError("Please pay online.")

        order_id = secrets.token_hex(8)
        token = self.db.next_token()
        now = time.time()
        method = "free" if amount == 0 else ((s.gateway or "upi") if pay_method == "online" else "counter")
        order = {
            "id": order_id, "access_key": secrets.token_urlsafe(18), "token": token, "day": today(),
            "customer_name": (customer_name or "").strip()[:60], "status": "awaiting_payment",
            "pay_method": method, "paid": 0, "amount_paise": amount, "printer_name": self.active_printer(),
            "message": "", "created_at": now, "client_ref": client_ref,
        }
        if method == "razorpay":
            try:
                rz = self.razorpay_factory(s).create_order(
                    amount, receipt=f"T{token}-{order_id}", notes={"token": str(token), "order": order_id}
                )
            except PaymentError as exc:
                logger.warning("Razorpay order failed: %s", exc)
                raise OrderError("Online payment is not available right now. Please choose Pay at Counter.")
            order["rzp_order_id"] = rz["id"]
            order["message"] = "Waiting for online payment"
        elif method == "zoho":
            try:   # the gateway's order id lives in rzp_order_id for every gateway
                order["rzp_order_id"] = self.zoho_factory(s).create_session(
                    amount, f"Print token {token}", f"T{token}-{order_id}")
            except PaymentError as exc:
                logger.warning("Zoho Payments session failed: %s", exc)
                raise OrderError("Online payment is not available right now. Please choose Pay at Counter.")
            order["message"] = "Waiting for online payment"
        elif method == "upi":
            order["message"] = "Pay by UPI, then show the payment to the shopkeeper"
        elif method == "counter":
            order["message"] = "Pay at the counter to release your print"

        items_rows = []
        for it in built:
            up: StagedUpload = it["upload"]
            items_rows.append({
                "id": secrets.token_hex(8), "order_id": order_id, "position": it["position"],
                "filename": it["filename"], "stored_path": str(up.stored_path), "print_path": str(up.print_path),
                "total_pages": it["total_pages"], "page_range": it["page_range"],
                "selected_pages": it["selected_pages"], "color_mode": it["color_mode"], "sides": it["sides"],
                "copies": it["copies"], "orientation": it["orientation"], "paper_size": it["paper_size"],
                "sheets": it["sheets"], "amount_paise": it["amount_paise"],
            })
        try:
            self.db.insert_order(order, items_rows)
        except Exception:
            # Lost a race with an identical request: return the order that won.
            existing = self.db.order_by_client_ref(client_ref) if client_ref else None
            if existing:
                return existing
            raise
        self.db.add_audit("customer", "order_placed", order_id,
                          f"token {token}, {len(items_rows)} file(s), {method}, Rs {amount / 100:.2f}")
        with self._uploads_lock:  # files now belong to the order
            for it in built:
                self._uploads.pop(it["upload"].id, None)

        if method == "free":
            self._payment_done(order_id, paid=True, ref="", from_statuses=("awaiting_payment",))
        elif method == "counter" and s.counter_payment == "print_first":
            self._payment_done(order_id, paid=False, ref="", from_statuses=("awaiting_payment",))
        return self.db.get_order(order_id)  # type: ignore[return-value]

    # ── payment events ────────────────────────────────────────────────
    def _payment_done(self, order_id: str, paid: bool, ref: str, from_statuses=("awaiting_payment",),
                      rzp_payment_id: Optional[str] = None) -> bool:
        s = self.settings.data
        now = time.time()
        fields: Dict[str, Any] = {"paid": 1 if paid else 0}
        if paid:
            fields["paid_at"] = now
        if ref:
            fields["payment_ref"] = ref[:60]
        if rzp_payment_id:
            fields["rzp_payment_id"] = rzp_payment_id
        if s.auto_print:
            fields.update(status="queued", message="In the print queue")
        else:
            fields.update(status="waiting_approval", message="Paid - the shopkeeper will start your print")
        if not paid:
            fields["message"] = "Printing now - please pay at the counter" if s.auto_print else \
                "Waiting for the shopkeeper - pay at the counter"
        ok = self.db.transition(order_id, from_statuses, **fields)
        if ok and fields["status"] == "queued":
            self._wake.set()
        return ok

    def verify_razorpay(self, order: Dict[str, Any], rzp_order_id: str, rzp_payment_id: str, signature: str) -> bool:
        if order["pay_method"] != "razorpay" or order["rzp_order_id"] != rzp_order_id:
            return False
        rz = self.razorpay_factory(self.settings.data)
        if not rz.verify_signature(rzp_order_id, rzp_payment_id, signature):
            logger.warning("Bad Razorpay signature for order %s", order["id"])
            return False
        self._payment_done(order["id"], paid=True, ref=rzp_payment_id, rzp_payment_id=rzp_payment_id)
        return True

    def reconcile_online(self, order: Dict[str, Any], force: bool = False) -> bool:
        """Ask the gateway (Razorpay or Zoho) whether an awaiting order was paid."""
        if order["pay_method"] == "zoho":
            return self.reconcile_zoho(order, force)
        return self.reconcile_razorpay(order, force)

    def reconcile_zoho(self, order: Dict[str, Any], force: bool = False) -> bool:
        """Read the payment session back from Zoho: paid only if Zoho says so, for the full amount."""
        if order["status"] != "awaiting_payment" or order["pay_method"] != "zoho" or not order["rzp_order_id"]:
            return False
        now = time.time()
        if not force and order.get("last_checked_at") and now - order["last_checked_at"] < 8:
            return False
        self.db.update_order(order["id"], last_checked_at=now)
        try:
            pid = self.zoho_factory(self.settings.data).find_paid(order["rzp_order_id"], order["amount_paise"])
        except PaymentError as exc:
            logger.info("Zoho Payments check failed for %s: %s", order["id"], exc)
            return False
        if pid:
            return self._payment_done(order["id"], paid=True, ref=pid, rzp_payment_id=pid)
        return False

    def reconcile_razorpay(self, order: Dict[str, Any], force: bool = False) -> bool:
        """Ask Razorpay if an awaiting order was paid (customer may have closed the page)."""
        if order["status"] != "awaiting_payment" or order["pay_method"] != "razorpay" or not order["rzp_order_id"]:
            return False
        now = time.time()
        if not force and order.get("last_checked_at") and now - order["last_checked_at"] < 8:
            return False
        self.db.update_order(order["id"], last_checked_at=now)
        try:
            pid = self.razorpay_factory(self.settings.data).find_captured_payment(
                order["rzp_order_id"], order["amount_paise"])
        except PaymentError as exc:
            logger.info("Razorpay check failed for %s: %s", order["id"], exc)
            return False
        if pid:
            return self._payment_done(order["id"], paid=True, ref=pid, rzp_payment_id=pid)
        return False

    def customer_claims_paid(self, order_id: str, utr: str) -> None:
        utr = "".join(ch for ch in (utr or "") if ch.isalnum())[:30]
        order = self.db.get_order(order_id)
        if not order or order["status"] != "awaiting_payment":
            return
        self.db.update_order(order_id, customer_claimed_paid=1, payment_ref=utr or order["payment_ref"],
                             message="Payment sent - waiting for the shopkeeper to confirm")

    # ── shopkeeper actions ────────────────────────────────────────────
    def admin_confirm_payment(self, order_id: str, ref: str = "") -> None:
        order = self.db.get_order(order_id)
        if not order:
            raise OrderError("Order not found.")
        if order["status"] == "awaiting_payment":
            self._payment_done(order_id, paid=True, ref=ref or order["payment_ref"])
        elif not order["paid"]:
            # print-first counter orders: record the cash afterwards
            self.db.update_order(order_id, paid=1, paid_at=time.time(), payment_ref=ref or order["payment_ref"])

    def admin_print(self, order_id: str) -> None:
        """Approve a held order, or reprint a printed/failed one."""
        order = self.db.get_order(order_id)
        if not order:
            raise OrderError("Order not found.")
        if order["files_deleted"]:
            raise OrderError("Files were already deleted for privacy. Ask the customer to upload again.")
        if order["status"] in ("queued", "printing"):
            raise OrderError("This order is already printing.")
        if order["status"] == "awaiting_payment":
            raise OrderError("Payment not received yet. Use 'Mark paid' first.")
        if order["status"] == "failed":
            for it in order["items"]:  # retry only what did not print
                if it["status"] != "printed":
                    self.db.update_item(it["id"], status="pending", pages_printed=0, error="")
        else:
            self.db.reset_items(order_id)
        self.db.update_order(order_id, status="queued", message="In the print queue",
                             printer_name=self.active_printer(), completed_at=None)
        self._wake.set()

    def admin_flip_done(self, order_id: str) -> None:
        """The shopkeeper put the printed stack back in the tray: print the back sides."""
        if not self.db.transition(order_id, ["waiting_flip"], status="queued", message="Printing the back sides"):
            raise OrderError("This order is not waiting for pages to be turned over.")
        self._wake.set()

    def admin_cancel(self, order_id: str) -> None:
        order = self.db.get_order(order_id)
        if not order:
            raise OrderError("Order not found.")
        if order["status"] == "printing":
            raise OrderError("Can't cancel while printing. Cancel it in the Windows print queue if needed.")
        self.db.update_order(order_id, status="cancelled", message="Cancelled by the shop", completed_at=time.time())

    # ── background work ───────────────────────────────────────────────
    def start(self) -> None:
        vault.sweep_tmp()   # decrypted copies left by a crash or power cut
        # A crash mid-print must not cause a silent duplicate print on restart.
        for o in self.db.orders_with_status(["printing"]):
            self.db.update_order(o["id"], status="failed",
                                 message="Interrupted (PC restarted). Check the paper, then press Reprint.")
        # Ask the printer drivers once now, so the first customer doesn't wait for it.
        threading.Thread(target=printer.list_printers, daemon=True, name="warm-printers").start()
        for target in (self._print_loop, self._maintenance_loop):
            t = threading.Thread(target=target, daemon=True, name=target.__name__)
            t.start()
            self._threads.append(t)

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def printer_problem_for(self, order: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """A printer this order needs that is offline / out of paper / jammed, else None."""
        for target in sorted({self.printer_for(it["color_mode"] == "color") for it in order["items"]
                              if it["status"] != "printed"}):
            info = printer.printer_info(target)
            if info is None:
                return {"name": target, "status": "Not installed on this PC"}
            if not info.get("ok", True):
                return {"name": target, "status": str(info.get("status", "Problem"))}
        return None

    def _print_loop(self) -> None:
        while not self._stop.is_set():
            order = self.db.next_queued()
            if not order:
                self.worker_state = "idle"
                self.printer_problem = None
                self._wake.wait(2)
                self._wake.clear()
                continue
            problem = self.printer_problem_for(order)
            if problem:
                # Don't fail the job: keep it (and everything behind it) safely queued
                # until the shopkeeper fixes the printer, then print automatically.
                if self.printer_problem != problem:
                    self.printer_problem = problem
                    logger.warning("Printer problem, holding queue: %s - %s", problem["name"], problem["status"])
                msg = "Waiting for the printer (" + problem["status"] + ") - your order is safe and prints automatically"
                if order["message"] != msg:
                    self.db.update_order(order["id"], message=msg)
                self.worker_state = f"waiting for printer: {problem['status']}"
                self._wake.wait(5)
                self._wake.clear()
                continue
            self.printer_problem = None
            self.print_order(order)

    def print_order(self, order: Dict[str, Any]) -> None:
        oid = order["id"]
        if not self.db.transition(oid, ["queued"], status="printing", message="Printing..."):
            return
        self.worker_state = f"printing #{order['token']}"
        used = sorted({self.printer_for(it["color_mode"] == "color") for it in order["items"]})
        self.db.update_order(oid, printer_name=" + ".join(used))
        failed = []
        for it in order["items"]:
            if it["status"] == "printed":
                continue
            target = self.printer_for(it["color_mode"] == "color")
            self.db.update_item(it["id"], status="printing", error="")
            try:
                indices = documents.parse_page_range(it["page_range"], it["total_pages"])
                two_sided = it["sides"] != "one"
                manual = two_sided and self.flips_by_hand(target)
                side = None
                if manual:
                    side1, side2 = printer.manual_duplex_sequences(
                        indices, it["copies"], self.settings.data.manual_duplex_reverse)
                    side = 1 if it.get("phase", 0) == 0 else 2
                    indices, copies = (side1 if side == 1 else side2), 1
                else:
                    copies = it["copies"]
                spec = printer.PrintSpec(
                    color=it["color_mode"] == "color", duplex="one" if manual else it["sides"], copies=copies,
                    orientation=it["orientation"], paper_size=it["paper_size"], page_indices=indices,
                )
                out_file = None
                if self.print_output_dir is not None:
                    suffix = f"_side{side}" if side else ""
                    out_file = str(self.print_output_dir / f"{order['token']}_{it['position']}{suffix}.pdf")
                elif printer.asks_for_filename(target):
                    VIRTUAL_PRINT_DIR.mkdir(parents=True, exist_ok=True)
                    stem = "".join(ch if ch.isalnum() or ch in " -_" else "_" for ch in Path(it["filename"]).stem)[:60]
                    ext = ".xps" if "xps" in target.lower() else ".pdf"
                    out_file = str(VIRTUAL_PRINT_DIR / f"Token{order['token']}_{it['position'] + 1}_{stem}{ext}")
                last = [0.0]

                def progress(done: int, total: int, _id=it["id"]) -> None:
                    if time.time() - last[0] > 0.7 or done == total:
                        last[0] = time.time()
                        self.db.update_item(_id, pages_printed=done)
                        self.db.update_order(oid, message=f"Printing {it['filename']} - page {done} of {total}")

                if not indices:  # e.g. 1-page file "2-sided": nothing for side 2
                    self.db.update_item(it["id"], status="printed", phase=0)
                    continue
                with vault.plain_copy(Path(it["print_path"])) as plain:   # readable only while printing
                    sent = printer.print_document(
                        plain, target, spec,
                        job_title=f"Token {order['token']} - {it['filename']}" + (f" (side {side})" if side else ""),
                        output_file=out_file, on_progress=progress,
                    )
                if side == 1 and printer.manual_duplex_sequences(
                        documents.parse_page_range(it["page_range"], it["total_pages"]), it["copies"])[1]:
                    # Fronts done: the shopkeeper turns the stack over, then presses "Print backs".
                    self.db.update_item(it["id"], status="pending", phase=1, pages_printed=sent)
                    self.db.update_order(oid, status="waiting_flip",
                                         message="Front sides printed - the shop is turning the pages for the backs")
                    return
                self.db.update_item(it["id"], status="printed", phase=0)
            except Exception as exc:
                logger.exception("Printing failed for order %s item %s", oid, it["id"])
                msg = str(exc) or exc.__class__.__name__
                if "pywintypes" in repr(type(exc)) or isinstance(exc, OSError) or "StartDoc" in msg:
                    msg = (f"Printer error on {target} ({msg}). Check it is switched on, connected and has paper, "
                           "then press Retry.")
                self.db.update_item(it["id"], status="failed", error=msg[:300])
                failed.append(msg)
        if failed:
            self.db.add_audit("system", "print_failed", oid, "; ".join(failed)[:300])
            self.db.update_order(oid, status="failed", completed_at=time.time(),
                                 message="Print problem - the shopkeeper has been alerted")
        else:
            used = sorted({self.printer_for(it["color_mode"] == "color") for it in order["items"]})
            self.db.add_audit("system", "printed", oid, " + ".join(used))
            self.db.update_order(oid, status="printed", completed_at=time.time(),
                                 message="Printed - collect it at the counter")

    def _maintenance_loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.maintenance()
            except Exception:
                logger.exception("Maintenance error")
            self._stop.wait(10)

    def maintenance(self) -> None:
        s = self.settings.data
        now = time.time()
        # 1) Razorpay: catch payments where the customer closed the page.
        for o in self.db.orders_with_status(["awaiting_payment"]):
            if (o["pay_method"] == "razorpay" and s.razorpay_enabled) or (o["pay_method"] == "zoho" and s.zoho_enabled):
                if o.get("last_checked_at") is None or now - o["last_checked_at"] >= 20:
                    self.reconcile_online(o, force=True)
            # 2) Expire unpaid orders.
            fresh = self.db.get_order(o["id"])
            if fresh and fresh["status"] == "awaiting_payment" and \
                    now - fresh["created_at"] > s.payment_timeout_minutes * 60:
                # Give Razorpay one last check so a late payment is never lost.
                if fresh["pay_method"] in ("razorpay", "zoho") and self.reconcile_online(fresh, force=True):
                    continue
                self.db.transition(o["id"], ["awaiting_payment"], status="expired", completed_at=now,
                                   message="Payment not received in time - order expired")
        # 3) Delete customer files after printing (privacy).
        cutoff = now - s.file_retention_minutes * 60
        for o in self.db.orders_needing_file_cleanup(cutoff):
            for it in self.db.get_items(o["id"]):
                shutil.rmtree(Path(it["stored_path"]).parent, ignore_errors=True)
            self.db.update_order(o["id"], files_deleted=1)
            self.db.add_audit("system", "files_deleted", o["id"], "automatic privacy clean-up")
        # 4) Keep the activity log for 6 months.
        self.db.purge_audit(now - 180 * 86400)
        # 5) Forget uploads that never became orders.
        with self._uploads_lock:
            stale = [u for u in self._uploads.values() if now - u.created > UPLOAD_TTL]
            for u in stale:
                self._uploads.pop(u.id, None)
        for u in stale:
            shutil.rmtree(u.folder, ignore_errors=True)

    def sweep_orphan_files(self) -> None:
        """On startup: delete upload folders that belong to no order (left by a crash)."""
        known = set()
        for o in self.db.list_orders(limit=100000):
            for it in o.get("items", []):
                known.add(Path(it["stored_path"]).parent.name)
        for d in self.files_dir.iterdir():
            if d.is_dir() and d.name not in known:
                shutil.rmtree(d, ignore_errors=True)


def public_order(order: Dict[str, Any]) -> Dict[str, Any]:
    """What the customer is allowed to see about their own order."""
    return {
        "id": order["id"], "token": order["token"], "status": order["status"], "message": order["message"],
        "amount_paise": order["amount_paise"], "pay_method": order["pay_method"], "paid": bool(order["paid"]),
        "customer_claimed_paid": bool(order["customer_claimed_paid"]), "created_at": order["created_at"],
        "items": [{
            "filename": i["filename"], "selected_pages": i["selected_pages"], "page_range": i["page_range"],
            "color_mode": i["color_mode"], "sides": i["sides"], "copies": i["copies"],
            "paper_size": i["paper_size"], "amount_paise": i["amount_paise"], "status": i["status"],
            "pages_printed": i["pages_printed"],
        } for i in order.get("items", [])],
    }
