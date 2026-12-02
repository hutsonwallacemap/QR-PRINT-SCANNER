"""Ready-made print layouts: ID cards (front + back), photo sheets (passport / stamp size)
and scanned documents. Output is a PDF at TRUE size: the printer prints PDFs 1:1 on the
sheet (see printer.place), so a 35x45 mm photo comes out 35x45 mm.

Papers: A4 (portrait) and 4x6 inch photo paper (ID cards portrait, photos landscape)."""

from __future__ import annotations

import io
from dataclasses import dataclass
from typing import List, Optional, Sequence, Tuple

import pymupdf as fitz
from PIL import Image, ImageChops, ImageOps

from . import scan

MM = 72 / 25.4                      # PDF points per millimetre
PAPERS = {"A4": (210.0, 297.0), "4x6": (101.6, 152.4)}
A4_MM = PAPERS["A4"]
CARD_MM = (85.6, 54.0)              # standard ID card (Aadhaar PVC, PAN, voter ID, ...)
CARD_ASPECT = CARD_MM[0] / CARD_MM[1]
PHOTO_MM = {"passport": (35.0, 45.0), "stamp": (20.0, 25.0)}
PHOTO_COUNTS = {
    "A4": {"passport": [4, 6, 8, 12, 16, 24, 30], "stamp": [10, 20, 40, 80]},
    "4x6": {"passport": [2, 4, 6, 8], "stamp": [6, 12, 18]},
}
CARD_STYLES = ("xerox", "side")     # xerox: front above back (like a photocopy); side: side by side, many sets
MAX_CARD_SETS = 5                   # side by side on A4
MAX_XEROX_SETS = {"A4": 2, "4x6": 1}
MAX_PHOTOS_TOTAL = 160              # every photo x its count, all pages together
MAX_SOURCES = 10
RENDER_DPI = 300                    # source pages are drawn at this resolution
CUT_GREY = (0.78, 0.78, 0.78)       # thin cutting guide around each card / photo


class LayoutError(ValueError):
    """Safe to show to the customer."""


@dataclass
class Grid:
    cols: int
    rows: int
    x0: float   # mm, top-left of the first cell
    y0: float
    w: float
    h: float
    gap_x: float
    gap_y: float

    @property
    def per_page(self) -> int:
        return self.cols * self.rows

    def cell(self, i: int) -> Tuple[float, float, float, float]:
        r, c = divmod(i, self.cols)
        x = self.x0 + c * (self.w + self.gap_x)
        y = self.y0 + r * (self.h + self.gap_y)
        return x, y, x + self.w, y + self.h


def _paper(paper: str) -> str:
    if paper not in PAPERS:
        raise LayoutError("Choose A4 or 4×6 paper.")
    return paper


def photo_page(paper: str = "A4") -> Tuple[float, float]:
    """Page size in mm: A4 upright, 4x6 photo paper lying (fits 8 passport photos)."""
    w, h = PAPERS[_paper(paper)]
    return (w, h) if paper == "A4" else (h, w)


def photo_grid(size: str, paper: str = "A4", gap: float = 2.0) -> Grid:
    w, h = PHOTO_MM[size]
    pw, ph = photo_page(paper)
    margin = 8.0 if paper == "A4" else 3.0
    cols = int((pw - 2 * margin + gap) // (w + gap))
    rows = int((ph - 2 * margin + gap) // (h + gap))
    used_w, used_h = cols * w + (cols - 1) * gap, rows * h + (rows - 1) * gap
    return Grid(cols, rows, (pw - used_w) / 2, (ph - used_h) / 2, w, h, gap, gap)


def card_grid(rows: int) -> Grid:
    """Side by side on A4: front left, back right, up to 5 rows."""
    w, h = CARD_MM
    gap_x, gap_y = 5.0, (4.0 if rows <= 4 else 2.0)
    used_w = 2 * w + gap_x
    return Grid(2, MAX_CARD_SETS, (A4_MM[0] - used_w) / 2, 10.0, w, h, gap_x, gap_y)


def xerox_cells(faces: int, sets: int, place: str, paper: str) -> List[Tuple[float, float, float, float]]:
    """Photocopy style: the card's sides one under the other, centred left-right.
    A4: set 1 in the upper half (or page centre), set 2 in the lower half."""
    pw, ph = PAPERS[paper]
    w, h = CARD_MM
    gap = 10.0 if paper == "A4" else 8.0
    block = faces * h + (faces - 1) * gap
    x = (pw - w) / 2
    if place == "center" and sets == 1:
        tops = [(ph - block) / 2]
    else:
        first = 20.0 if paper == "A4" else 12.0
        tops = [first + i * (ph / 2) for i in range(sets)]
    cells = []
    for top in tops:
        for f in range(faces):
            y = top + f * (h + gap)
            cells.append((x, y, x + w, y + h))
    return cells


# ── image helpers ─────────────────────────────────────────────────────

def trim_white(img: Image.Image, threshold: int = 242) -> Image.Image:
    """Cut away plain white/near-white margins (a card on a scanned page or PDF)."""
    grey = img.convert("L")
    mask = grey.point(lambda v: 255 if v < threshold else 0)
    box = mask.getbbox()
    if not box:
        return img
    l, t, r, b = box
    if (r - l) * (b - t) < 0.04 * img.width * img.height:   # almost empty: leave it
        return img
    pad = round(0.01 * max(r - l, b - t))
    return img.crop((max(0, l - pad), max(0, t - pad), min(img.width, r + pad), min(img.height, b + pad)))


def cover(img: Image.Image, aspect: float) -> Image.Image:
    """Centre-crop to width/height = aspect (photos: fill the whole cell)."""
    w, h = img.size
    if w / h > aspect:
        nw = round(h * aspect)
        x = (w - nw) // 2
        return img.crop((x, 0, x + nw, h))
    nh = round(w / aspect)
    y = (h - nh) // 2
    return img.crop((0, y, w, y + nh))


def fit_card(img: Image.Image) -> Image.Image:
    """Card picture -> landscape card shape. Close to the card shape: fill it exactly;
    otherwise keep everything visible on a white card."""
    img = trim_white(img)
    if img.height > img.width * 1.05:      # photographed / saved upright
        img = img.rotate(90, expand=True)
    if abs(img.width / img.height - CARD_ASPECT) / CARD_ASPECT <= 0.10:
        return img
    tw, th = (img.width, round(img.width / CARD_ASPECT)) if img.width / img.height > CARD_ASPECT \
        else (round(img.height * CARD_ASPECT), img.height)
    canvas = Image.new("RGB", (tw, th), "white")
    canvas.paste(img, ((tw - img.width) // 2, (th - img.height) // 2))
    return canvas


def prepare_card(img: Image.Image, corners=None, rotation: int = 0, look: str = "original") -> Image.Image:
    """One side of a card, ready to place: cut out by its corners (or white border
    trimmed), turned, and cleaned with the chosen scan filter."""
    pts = scan.valid_corners(corners) if corners else None
    if pts:
        card = scan.rotate(scan.straighten(img, pts), rotation)
        if card.height > card.width * 1.05:   # straightened upright: lay it down
            card = card.rotate(90, expand=True)
        card = card.resize((max(8, round(card.height * CARD_ASPECT)), card.height), Image.Resampling.LANCZOS) \
            if abs(card.width / card.height - CARD_ASPECT) / CARD_ASPECT > 0.02 else card
    else:
        card = fit_card(scan.rotate(img, rotation))
    return scan.clean(card, look)


def prepare_page(img: Image.Image, corners=None, rotation: int = 0, look: str = "original") -> Image.Image:
    """A photographed document page: cut out by its corners, turned, cleaned."""
    pts = scan.valid_corners(corners) if corners else None
    page = scan.straighten(img, pts) if pts else img.convert("RGB")
    return scan.clean(scan.rotate(page, rotation), look)


def _jpeg(img: Image.Image, w_mm: float, h_mm: float, dpi: int = 450) -> bytes:
    """Resize to the printed size (dpi) and encode; keeps the PDF small and sharp."""
    px = (max(1, round(w_mm / 25.4 * dpi)), max(1, round(h_mm / 25.4 * dpi)))
    img = img.convert("RGB")
    if img.size != px:
        img = img.resize(px, Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=92, optimize=True)
    return buf.getvalue()


def _place(page, rect_mm: Tuple[float, float, float, float], data: bytes, guide: bool = True) -> None:
    rect = fitz.Rect(*(v * MM for v in rect_mm))
    page.insert_image(rect, stream=data)
    if guide:
        page.draw_rect(rect, color=CUT_GREY, width=0.3)


def _new_page(doc: fitz.Document, w_mm: float, h_mm: float):
    return doc.new_page(width=w_mm * MM, height=h_mm * MM)


def _finish(doc: fitz.Document) -> bytes:
    out = doc.tobytes(garbage=3, deflate=True)
    doc.close()
    return out


# ── layouts ───────────────────────────────────────────────────────────

def id_card_sheet(front: Optional[Image.Image], back: Optional[Image.Image], sets: int,
                  style: str = "side", place: str = "top", paper: str = "A4", prepared: bool = False) -> bytes:
    """The card's sides, `sets` times. prepared=False: images are raw card pictures
    (white border trimmed, laid down); True: already prepared with prepare_card."""
    paper = _paper(paper)
    if style not in CARD_STYLES:
        raise LayoutError("Unknown card layout.")
    if paper == "4x6":
        style = "xerox"                  # two cards side by side don't fit on 4x6
    sides = [s for s in (front, back) if s is not None]
    if not sides:
        raise LayoutError("Add the front or the back of the card.")
    limit = MAX_CARD_SETS if style == "side" else MAX_XEROX_SETS[paper]
    if not 1 <= sets <= limit:
        raise LayoutError(f"Choose 1 to {limit} card{'s' if limit > 1 else ''} per page.")
    faces = [_jpeg(s if prepared else fit_card(s), *CARD_MM) for s in sides]
    if style == "side":
        cells_data = faces * sets
        grid = card_grid(-(-len(cells_data) // 2))
        rects = [grid.cell(i) for i in range(len(cells_data))]
    else:
        rects = xerox_cells(len(faces), sets, place, paper)
        cells_data = faces * sets
    doc = fitz.open()
    page = _new_page(doc, *PAPERS[paper])
    for rect, data in zip(rects, cells_data):
        _place(page, rect, data)
    return _finish(doc)


def photo_sheet(photos: Sequence[Image.Image], size: str, count_each: int, paper: str = "A4") -> bytes:
    """Every photo `count_each` times, cropped to passport/stamp size; more pages if needed."""
    paper = _paper(paper)
    if size not in PHOTO_MM:
        raise LayoutError("Unknown photo size.")
    if not photos:
        raise LayoutError("Please add a photo.")
    if count_each < 1 or count_each * len(photos) > MAX_PHOTOS_TOTAL:
        raise LayoutError(f"Too many photos. Maximum {MAX_PHOTOS_TOTAL} in one order.")
    w, h = PHOTO_MM[size]
    grid = photo_grid(size, paper)
    cells: List[bytes] = []
    for p in photos:
        data = _jpeg(cover(ImageOps.exif_transpose(p), w / h), w, h)
        cells.extend([data] * count_each)
    doc = fitz.open()
    page = None
    for i, data in enumerate(cells):
        slot = i % grid.per_page
        if slot == 0:
            page = _new_page(doc, *photo_page(paper))
        _place(page, grid.cell(slot), data)
    return _finish(doc)


def document_pages(pages: Sequence[Image.Image], paper: str = "A4", margin: float = 6.0) -> bytes:
    """Scanned pages: each picture as large as fits on its own A4, centred."""
    paper = _paper(paper)
    if not pages:
        raise LayoutError("Please add a photo of the page.")
    pw, ph = PAPERS[paper]
    doc = fitz.open()
    for img in pages:
        page = _new_page(doc, pw, ph)
        aw, ah = pw - 2 * margin, ph - 2 * margin
        scale = min(aw / img.width, ah / img.height)
        w, h = img.width * scale, img.height * scale
        x, y = (pw - w) / 2, (ph - h) / 2
        _place(page, (x, y, x + w, y + h), _jpeg(img, w, h, dpi=300), guide=False)
    return _finish(doc)


def max_photos_per_page(size: str, paper: str = "A4") -> int:
    return photo_grid(size, paper).per_page


def blank_white(img: Image.Image) -> bool:
    """True when a picture has nothing on it (a blank page picked by mistake)."""
    grey = img.convert("L")
    return ImageChops.invert(grey).getbbox() is None or grey.getextrema()[0] > 245
