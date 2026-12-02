"""Phone-photo clean-up for ready prints: find a card / page in a photo, straighten it
(perspective), and "scan" filters that remove shadows and yellow paper.

Everything here is our own, small numpy code (no OpenCV), so the EXE stays small."""

from __future__ import annotations

from collections import deque
from typing import List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image, ImageFilter, ImageOps

Point = Tuple[float, float]
FILTERS = ("original", "color", "bw")
DETECT_SIDE = 360          # detection works on a small copy (fast, enough for corners)


# ── corners ───────────────────────────────────────────────────────────

def order_corners(pts: Sequence[Point]) -> List[Point]:
    """Any 4 points -> [top-left, top-right, bottom-right, bottom-left]."""
    p = [(float(x), float(y)) for x, y in pts]
    s = [x + y for x, y in p]
    d = [x - y for x, y in p]
    tl, br = p[s.index(min(s))], p[s.index(max(s))]
    tr, bl = p[d.index(max(d))], p[d.index(min(d))]
    return [tl, tr, br, bl]


def valid_corners(corners) -> Optional[List[Point]]:
    """Customer-sent corners (0..1 of the picture) -> ordered list, or None if unusable."""
    try:
        pts = [(min(1.0, max(0.0, float(x))), min(1.0, max(0.0, float(y)))) for x, y in corners]
    except (TypeError, ValueError):
        return None
    if len(pts) != 4:
        return None
    pts = order_corners(pts)
    if _area(pts) < 0.02:          # collapsed: ignore
        return None
    return pts


def _area(pts: Sequence[Point]) -> float:
    a = 0.0
    for i in range(4):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % 4]
        a += x1 * y2 - x2 * y1
    return abs(a) / 2


def detect_corners(img: Image.Image) -> Optional[List[Point]]:
    """Find the card / page in a photo. Returns 4 corners as fractions (0..1) of the
    picture, ordered TL, TR, BR, BL - or None when nothing clear stands out.

    How: the background colour is taken from the picture's edge, every pixel is
    scored by how different it is from that, the largest connected "different"
    region is the object, and its 4 extreme points are the corners."""
    small = ImageOps.exif_transpose(img).convert("RGB")
    small.thumbnail((DETECT_SIDE, DETECT_SIDE))
    small = small.filter(ImageFilter.GaussianBlur(1.2))
    a = np.asarray(small, dtype=np.float32)
    h, w = a.shape[:2]
    if h < 20 or w < 20:
        return None
    border = np.concatenate([a[:3].reshape(-1, 3), a[-3:].reshape(-1, 3), a[:, :3].reshape(-1, 3), a[:, -3:].reshape(-1, 3)])
    bg = np.median(border, axis=0)
    diff = np.sqrt(((a - bg) ** 2).sum(axis=2))
    t = _otsu(diff)
    if t < 18:                     # object hardly differs from the background
        return None
    mask = diff > t
    mask = _close(mask, 3)
    comp = _largest_component(mask)
    if comp is None:
        return None
    ys, xs = comp
    frac = len(xs) / (w * h)
    if frac < 0.08 or frac > 0.97:  # tiny speck, or "everything" (photo already cropped)
        return None
    s, d = xs + ys, xs - ys
    pts = [(xs[s.argmin()], ys[s.argmin()]), (xs[d.argmax()], ys[d.argmax()]),
           (xs[s.argmax()], ys[s.argmax()]), (xs[d.argmin()], ys[d.argmin()])]
    out = [(float(x) / (w - 1), float(y) / (h - 1)) for x, y in pts]
    if _area(out) < 0.06 or _area(out) < 0.55 * frac:   # not a 4-cornered shape
        return None
    return order_corners(out)


def _otsu(v: np.ndarray) -> float:
    hist, edges = np.histogram(v, bins=128)
    p = hist.astype(np.float64) / max(1, hist.sum())
    centers = (edges[:-1] + edges[1:]) / 2
    w0 = np.cumsum(p)
    m0 = np.cumsum(p * centers)
    mt = m0[-1]
    w1 = 1 - w0
    with np.errstate(divide="ignore", invalid="ignore"):
        between = (mt * w0 - m0) ** 2 / (w0 * w1)
    between[~np.isfinite(between)] = 0
    return float(centers[int(between.argmax())])


def _close(mask: np.ndarray, r: int) -> np.ndarray:
    """Fill small holes (text, photo on the card) so the object is one solid region."""
    im = Image.fromarray((mask * 255).astype(np.uint8))
    size = 2 * r + 1
    im = im.filter(ImageFilter.MaxFilter(size)).filter(ImageFilter.MinFilter(size))
    return np.asarray(im) > 127


def _largest_component(mask: np.ndarray):
    h, w = mask.shape
    seen = np.zeros_like(mask, dtype=bool)
    best = None
    best_n = 0
    for y0, x0 in zip(*np.nonzero(mask)):
        if seen[y0, x0]:
            continue
        q = deque([(y0, x0)])
        seen[y0, x0] = True
        ys, xs = [], []
        while q:
            y, x = q.popleft()
            ys.append(y)
            xs.append(x)
            for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True
                    q.append((ny, nx))
        if len(xs) > best_n:
            best_n, best = len(xs), (np.array(ys), np.array(xs))
            if best_n > 0.5 * h * w:
                break
    return best


# ── straighten ────────────────────────────────────────────────────────

def _solve(a: List[List[float]], b: List[float]) -> List[float]:
    m = np.array(a, dtype=np.float64)
    return list(np.linalg.solve(m, np.array(b, dtype=np.float64)))


def _perspective_coeffs(dst: Sequence[Point], src: Sequence[Point]) -> List[float]:
    """PIL PERSPECTIVE data: maps each OUTPUT point (dst) to its INPUT point (src)."""
    rows, rhs = [], []
    for (x, y), (u, v) in zip(dst, src):
        rows.append([x, y, 1, 0, 0, 0, -u * x, -u * y])
        rhs.append(u)
        rows.append([0, 0, 0, x, y, 1, -v * x, -v * y])
        rhs.append(v)
    return _solve(rows, rhs)


def straighten(img: Image.Image, corners: Sequence[Point], aspect: Optional[float] = None,
               max_side: int = 2400) -> Image.Image:
    """Cut the 4-cornered area out of the photo and make it a flat rectangle.
    aspect = width/height of the result (a card is fixed); None = keep the photo's own."""
    img = img.convert("RGB")
    W, H = img.size
    pts = [(x * (W - 1), y * (H - 1)) for x, y in order_corners(corners)]
    tl, tr, br, bl = pts
    dist = lambda p, q: ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2) ** 0.5
    width = max(dist(tl, tr), dist(bl, br))
    height = max(dist(tl, bl), dist(tr, br))
    if aspect is None:
        aspect = width / max(height, 1)
    out_w = max(width, height * aspect)
    out_w = min(out_w, max_side, max_side * aspect)
    out_h = out_w / aspect
    out_w, out_h = max(8, round(out_w)), max(8, round(out_h))
    dst = [(0, 0), (out_w - 1, 0), (out_w - 1, out_h - 1), (0, out_h - 1)]
    coeffs = _perspective_coeffs(dst, pts)
    return img.transform((out_w, out_h), Image.Transform.PERSPECTIVE, coeffs, Image.Resampling.BICUBIC)


def rotate(img: Image.Image, degrees: int) -> Image.Image:
    """Turn clockwise by 0 / 90 / 180 / 270."""
    d = int(degrees) % 360
    return img.rotate(-d, expand=True) if d in (90, 180, 270) else img


# ── "scan" filters ────────────────────────────────────────────────────

def _background(grey: np.ndarray) -> np.ndarray:
    """Slowly changing light (shadows, yellow paper) under the content."""
    h, w = grey.shape
    im = Image.fromarray(np.clip(grey, 0, 255).astype(np.uint8))
    scale = 64 / max(w, h)
    sw, sh = max(8, round(w * scale)), max(8, round(h * scale))
    small = im.resize((sw, sh), Image.Resampling.BILINEAR)
    # The window must be wider than any printed thing (a card's photo, a table, a stamp)
    # so those are never mistaken for "shadow"; real shadows are bigger and stay.
    k = max(3, round(0.4 * min(sw, sh)) | 1)
    small = small.filter(ImageFilter.MaxFilter(k)).filter(ImageFilter.GaussianBlur(k / 2))
    bg = np.asarray(small.resize((w, h), Image.Resampling.BILINEAR), dtype=np.float32)
    return np.maximum(bg, 40.0)


def clean(img: Image.Image, mode: str) -> Image.Image:
    """original: as is. color: white paper, no shadows, colours kept.
    bw: crisp black text on white, shadow-free (like a photocopy)."""
    if mode not in FILTERS or mode == "original":
        return img.convert("RGB")
    rgb = np.asarray(img.convert("RGB"), dtype=np.float32)
    grey = rgb @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
    bg = _background(grey)
    if mode == "color":
        # each colour channel against its own background: paper turns white, not just brighter
        bgs = np.stack([_background(rgb[..., i]) for i in range(3)], axis=2)
        out = rgb / bgs * 255.0
        out = (out - 20.0) * (255.0 / 235.0)          # a little more contrast
        return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8), "RGB")
    norm = grey / bg * 255.0
    lo, hi = 140.0, 215.0                             # below = ink, above = paper
    out = (norm - lo) * (255.0 / (hi - lo))
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8), "L").convert("RGB")
