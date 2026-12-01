"""ID card and passport/stamp photo layouts: true sizes, page limits, ordering and price."""

import io

import pymupdf as fitz
import pytest
from PIL import Image, ImageDraw

from qrprint import layouts

from .test_system import env, login, upload  # noqa: F401  (pytest fixture)

MM = layouts.MM


def photo_bytes(w=900, h=1200, color=(200, 60, 60)) -> bytes:
    img = Image.new("RGB", (w, h), color)
    ImageDraw.Draw(img).ellipse((w * 0.3, h * 0.2, w * 0.7, h * 0.6), fill=(250, 220, 190))
    buf = io.BytesIO()
    img.save(buf, "JPEG")
    return buf.getvalue()


def card_on_white_page() -> bytes:
    """A card picture (856x540) sitting in the middle of a white scan."""
    page = Image.new("RGB", (2000, 2600), "white")
    page.paste(Image.new("RGB", (856, 540), (30, 90, 160)), (500, 700))
    buf = io.BytesIO()
    page.save(buf, "PNG")
    return buf.getvalue()


def placements(pdf: bytes):
    doc = fitz.open(stream=pdf, filetype="pdf")
    out = [[fitz.Rect(i["bbox"]) for i in page.get_image_info()] for page in doc]
    sizes = [(page.rect.width, page.rect.height) for page in doc]
    doc.close()
    return out, sizes


def assert_inside_a4(rects, margin_mm=5.0):
    for r in rects:
        assert r.x0 >= margin_mm * MM - 0.5 and r.y0 >= margin_mm * MM - 0.5
        assert r.x1 <= (210 - margin_mm) * MM + 0.5 and r.y1 <= (297 - margin_mm) * MM + 0.5


# ── unit ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize("count", [4, 8, 16, 30])
def test_passport_photos_true_size_on_one_a4(count):
    pdf = layouts.photo_sheet([Image.open(io.BytesIO(photo_bytes()))], "passport", count)
    pages, sizes = placements(pdf)
    assert len(pages) == 1
    assert sizes[0] == pytest.approx((210 * MM, 297 * MM), abs=0.5)
    assert len(pages[0]) == count
    for r in pages[0]:
        assert r.width == pytest.approx(35 * MM, abs=0.3) and r.height == pytest.approx(45 * MM, abs=0.3)
    assert_inside_a4(pages[0])


def test_photo_grid_capacity_and_extra_pages():
    assert layouts.max_photos_per_page("passport") == 30
    assert layouts.max_photos_per_page("stamp") == 80
    two = [Image.open(io.BytesIO(photo_bytes())), Image.open(io.BytesIO(photo_bytes(color=(20, 20, 200))))]
    pages, _ = placements(layouts.photo_sheet(two, "passport", 16))   # 32 photos -> 2 pages
    assert [len(p) for p in pages] == [30, 2]
    pages, _ = placements(layouts.photo_sheet(two[:1], "stamp", 80))
    assert len(pages) == 1 and len(pages[0]) == 80
    r = pages[0][0]
    assert (r.width, r.height) == pytest.approx((20 * MM, 25 * MM), abs=0.3)
    with pytest.raises(layouts.LayoutError):
        layouts.photo_sheet(two, "passport", 100)


@pytest.mark.parametrize("sets", [1, 3, 5])
def test_id_card_front_and_back_true_size(sets):
    front = Image.open(io.BytesIO(card_on_white_page()))
    back = Image.new("RGB", (856, 540), (200, 200, 50))
    pages, _ = placements(layouts.id_card_sheet(front, back, sets))
    assert len(pages) == 1 and len(pages[0]) == 2 * sets
    for r in pages[0]:
        assert r.width == pytest.approx(85.6 * MM, abs=0.3) and r.height == pytest.approx(54 * MM, abs=0.3)
    # each row: front on the left, back on the right, same height
    rows = {}
    for r in pages[0]:
        rows.setdefault(round(r.y0), []).append(r.x0)
    assert len(rows) == sets and all(len(xs) == 2 for xs in rows.values())
    assert_inside_a4(pages[0])
    with pytest.raises(layouts.LayoutError):
        layouts.id_card_sheet(front, back, 6)


def test_card_helpers_trim_and_rotate():
    page = Image.open(io.BytesIO(card_on_white_page()))
    trimmed = layouts.trim_white(page)
    assert trimmed.width < 1000 and trimmed.height < 700           # white scan removed
    upright = Image.new("RGB", (540, 856), (10, 10, 10))
    fitted = layouts.fit_card(upright)
    assert fitted.width > fitted.height                             # turned to landscape
    assert layouts.blank_white(Image.new("RGB", (50, 50), "white"))
    assert not layouts.blank_white(Image.new("RGB", (50, 50), (0, 0, 0)))


# ── through the shop app ──────────────────────────────────────────────

def test_customer_makes_passport_page_and_pays_sheet_price(env):
    c = env["client"]
    shop = c.get("/api/shop").json()
    assert shop["layouts"]["photo_counts"]["passport"][:3] == [4, 6, 8]

    photo = upload(c, "me.jpg", photo_bytes())
    r = c.post("/api/layouts", json={"kind": "passport", "uploads": [photo["upload_id"]], "count": 8})
    assert r.status_code == 200, r.text
    sheet = r.json()
    assert sheet["pages"] == 1 and sheet["layout"] == "passport" and "Passport" in sheet["filename"]
    assert c.get(f"/api/uploads/{sheet['upload_id']}/preview.png").status_code == 200

    item = {"upload_id": sheet["upload_id"], "color_mode": "color", "copies": 2, "paper_size": "A4",
            "sides": "one", "orientation": "landscape"}
    q = c.post("/api/quote", json={"items": [item]}).json()
    assert q["amount_paise"] == 2 * 1000                    # normal colour page price (₹10) x 2 sheets
    assert q["items"][0]["orientation"] == "portrait"        # layouts always print upright, true size

    h = login(c)
    assert c.post("/api/admin/settings", json={"price_photo_sheet": 40}, headers=h).status_code == 200
    q = c.post("/api/quote", json={"items": [item]}).json()
    assert q["amount_paise"] == 2 * 4000                    # shop's own photo-page price


def test_customer_makes_id_card_from_one_two_page_pdf(env):
    c = env["client"]
    doc = fitz.open()
    for colour in ((0, 0, 1), (1, 0, 0)):
        p = doc.new_page(width=595, height=842)
        p.draw_rect(fitz.Rect(150, 300, 393, 453), color=colour, fill=colour)   # a card on each page
    two_pages = upload(c, "pan.pdf", doc.tobytes())
    r = c.post("/api/layouts", json={"kind": "id_card", "uploads": [two_pages["upload_id"]], "sets": 3})
    assert r.status_code == 200, r.text
    assert "front + back" in r.json()["filename"]

    # a blank page is refused with a clear message
    blank = fitz.open()
    blank.new_page()
    b = upload(c, "blank.pdf", blank.tobytes())
    r = c.post("/api/layouts", json={"kind": "id_card", "uploads": [b["upload_id"]], "sets": 1})
    assert r.status_code == 400 and "blank" in r.json()["detail"]
    r = c.post("/api/layouts", json={"kind": "poster", "uploads": [b["upload_id"]]})
    assert r.status_code == 400
