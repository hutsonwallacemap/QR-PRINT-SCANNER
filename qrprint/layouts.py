"""Ready-made print layouts: ID cards (front + back on one A4) and photo sheets
(passport / stamp size). Output is an A4 PDF at TRUE size: the printer prints PDFs
1:1 on the sheet (see printer.place), so a 35x45 mm photo comes out 35x45 mm."""

from __future__ import annotations

import io
from dataclasses import dataclass
from typing import List, Optional, Sequence, Tuple

import pymupdf as fitz
from PIL import Image, ImageChops, ImageOps

MM = 72 / 25.4                      # PDF points per millimetre
A4_MM = (210.0, 297.0)
CARD_MM = (85.6, 54.0)              # standard ID card (Aadhaar PVC, PAN, voter ID, ...)
PHOTO_MM = {"passport": (35.0, 45.0), "stamp": (20.0, 25.0)}
PHOTO_COUNTS = {"passport": [4, 6, 8, 12, 16, 24, 30], "stamp": [10, 20, 40, 80]}
MAX_CARD_SETS = 5                   # front+back pairs on one A4
MAX_PHOTOS_TOTAL = 160              # every photo x its count, all pages together
MAX_SOURCES = 6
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


def photo_grid(size: str, margin: float = 8.0, gap: float = 2.0) -> Grid:
    w, h = PHOTO_MM[size]
    pw, ph = A4_MM
    cols = int((pw - 2 * margin + gap) // (w + gap))
    rows = int((ph - 2 * margin + gap) // (h + gap))
    used_w, used_h = cols * w + (cols - 1) * gap, rows * h + (rows - 1) * gap
    return Grid(cols, rows, (pw - used_w) / 2, (ph - used_h) / 2, w, h, gap, gap)


def card_grid(rows: int) -> Grid:
    w, h = CARD_MM
    gap_x, gap_y = 5.0, (4.0 if rows <= 4 else 2.0)
    used_w = 2 * w + gap_x
    return Grid(2, MAX_CARD_SETS, (A4_MM[0] - used_w) / 2, 10.0, w, h, gap_x, gap_y)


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
    aspect = CARD_MM[0] / CARD_MM[1]
    if abs(img.width / img.height - aspect) / aspect <= 0.10:
        return img
    tw, th = (img.width, round(img.width / aspect)) if img.width / img.height > aspect \
        else (round(img.height * aspect), img.height)
    canvas = Image.new("RGB", (tw, th), "white")
    canvas.paste(img, ((tw - img.width) // 2, (th - img.height) // 2))
    return canvas


def _jpeg(img: Image.Image, w_mm: float, h_mm: float, dpi: int = 450) -> bytes:
    """Resize to the printed size (dpi) and encode; keeps the PDF small and sharp."""
    px = (max(1, round(w_mm / 25.4 * dpi)), max(1, round(h_mm / 25.4 * dpi)))
    img = img.convert("RGB")
    if img.size != px:
        img = img.resize(px, Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=92, optimize=True)
    return buf.getvalue()


def _place(page, rect_mm: Tuple[float, float, float, float], data: bytes) -> None:
    rect = fitz.Rect(*(v * MM for v in rect_mm))
    page.insert_image(rect, stream=data)
    page.draw_rect(rect, color=CUT_GREY, width=0.3)


def _new_pdf() -> fitz.Document:
    return fitz.open()


def _a4(doc: fitz.Document):
    return doc.new_page(width=A4_MM[0] * MM, height=A4_MM[1] * MM)


# ── layouts ───────────────────────────────────────────────────────────

def id_card_sheet(front: Image.Image, back: Optional[Image.Image], sets: int) -> bytes:
    """`sets` copies of the card, front and back side by side, on one A4."""
    if not 1 <= sets <= MAX_CARD_SETS:
        raise LayoutError(f"Choose 1 to {MAX_CARD_SETS} cards per page.")
    faces = [_jpeg(fit_card(front), *CARD_MM)]
    if back is not None:
        faces.append(_jpeg(fit_card(back), *CARD_MM))
    cells = faces * sets
    rows = -(-len(cells) // 2)
    grid = card_grid(rows)
    doc = _new_pdf()
    page = _a4(doc)
    for i, data in enumerate(cells):
        _place(page, grid.cell(i), data)
    out = doc.tobytes(garbage=3, deflate=True)
    doc.close()
    return out


def photo_sheet(photos: Sequence[Image.Image], size: str, count_each: int) -> bytes:
    """Every photo `count_each` times, cropped to passport/stamp size; more pages if needed."""
    if size not in PHOTO_MM:
        raise LayoutError("Unknown photo size.")
    if not photos:
        raise LayoutError("Please add a photo.")
    if count_each < 1 or count_each * len(photos) > MAX_PHOTOS_TOTAL:
        raise LayoutError(f"Too many photos. Maximum {MAX_PHOTOS_TOTAL} in one order.")
    w, h = PHOTO_MM[size]
    grid = photo_grid(size)
    cells: List[bytes] = []
    for p in photos:
        data = _jpeg(cover(ImageOps.exif_transpose(p), w / h), w, h)
        cells.extend([data] * count_each)
    doc = _new_pdf()
    page = None
    for i, data in enumerate(cells):
        slot = i % grid.per_page
        if slot == 0:
            page = _a4(doc)
        _place(page, grid.cell(slot), data)
    out = doc.tobytes(garbage=3, deflate=True)
    doc.close()
    return out


def max_photos_per_page(size: str) -> int:
    return photo_grid(size).per_page


def blank_white(img: Image.Image) -> bool:
    """True when a picture has nothing on it (a blank page picked by mistake)."""
    grey = img.convert("L")
    return ImageChops.invert(grey).getbbox() is None or grey.getextrema()[0] > 245
