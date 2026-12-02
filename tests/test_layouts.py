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


# ── xerox style, one side only, 4x6, document scan, corners and filters ─────

def card_photo(angle=12, bg=(120, 110, 100)) -> Image.Image:
    """A phone photo: a card lying turned on a table."""
    img = Image.new("RGB", (1600, 1200), bg)
    card = Image.new("RGB", (856, 540), (230, 235, 245))
    ImageDraw.Draw(card).rectangle((30, 30, 250, 300), fill=(40, 40, 40))
    img.paste(card.rotate(angle, expand=True, fillcolor=bg), (350, 250))
    return img


def jpg(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=92)
    return buf.getvalue()


def test_xerox_style_front_above_back_in_upper_half():
    front, back = Image.new("RGB", (856, 540), (0, 0, 200)), Image.new("RGB", (856, 540), (200, 0, 0))
    pages, _ = placements(layouts.id_card_sheet(front, back, 1, style="xerox", place="top"))
    a, b = sorted(pages[0], key=lambda r: r.y0)
    assert a.width == pytest.approx(85.6 * MM, abs=0.3) and b.height == pytest.approx(54 * MM, abs=0.3)
    assert a.x0 == pytest.approx(b.x0) and a.x0 == pytest.approx((210 - 85.6) / 2 * MM, abs=0.5)   # centred
    assert b.y0 > a.y1 and b.y1 < 148.5 * MM                                   # both in the upper half
    two, _ = placements(layouts.id_card_sheet(front, back, 2, style="xerox"))
    assert len(two[0]) == 4 and max(r.y1 for r in two[0]) < 292 * MM          # 2nd copy in the lower half
    mid, _ = placements(layouts.id_card_sheet(front, None, 1, style="xerox", place="center"))
    r = mid[0][0]
    assert (r.y0 + r.y1) / 2 == pytest.approx(297 / 2 * MM, abs=0.5)           # front only, page centre
    back_only, _ = placements(layouts.id_card_sheet(None, back, 1, style="xerox"))
    assert len(back_only[0]) == 1
    with pytest.raises(layouts.LayoutError):
        layouts.id_card_sheet(front, back, 3, style="xerox")
    with pytest.raises(layouts.LayoutError):
        layouts.id_card_sheet(None, None, 1)


def test_4x6_paper_card_and_photos():
    card = Image.new("RGB", (856, 540), (0, 120, 0))
    pages, sizes = placements(layouts.id_card_sheet(card, card, 1, style="side", paper="4x6"))
    assert sizes[0] == pytest.approx((101.6 * MM, 152.4 * MM), abs=0.5)        # 4x6 always stacks the sides
    assert len(pages[0]) == 2
    assert_inside_4x6 = all(r.x0 > 0 and r.x1 < 101.6 * MM and r.y1 < 152.4 * MM for r in pages[0])
    assert assert_inside_4x6
    assert layouts.max_photos_per_page("passport", "4x6") == 8
    pages, sizes = placements(layouts.photo_sheet([Image.open(io.BytesIO(photo_bytes()))], "passport", 8, paper="4x6"))
    assert sizes[0] == pytest.approx((152.4 * MM, 101.6 * MM), abs=0.5)        # photo paper lying down
    assert len(pages) == 1 and len(pages[0]) == 8
    for r in pages[0]:
        assert r.width == pytest.approx(35 * MM, abs=0.3) and r.height == pytest.approx(45 * MM, abs=0.3)


def test_find_card_in_photo_and_straighten():
    from qrprint import scan
    corners = scan.detect_corners(card_photo())
    assert corners is not None
    flat = layouts.prepare_card(card_photo(), corners)
    assert flat.width / flat.height == pytest.approx(85.6 / 54, rel=0.02)
    # the card area, not the table: light card colour near the middle-bottom
    assert sum(flat.getpixel((flat.width // 2, flat.height - 30))) > 600
    assert scan.detect_corners(Image.new("RGB", (800, 600), (200, 200, 200))) is None    # nothing to find
    assert scan.valid_corners([[0, 0], [1, 0], [1, 1]]) is None                          # 3 corners: refused


def test_scan_filters_whiten_shadowed_paper():
    from qrprint import scan
    page = Image.new("RGB", (600, 800), (235, 225, 190))                    # yellowish paper
    d = ImageDraw.Draw(page)
    d.rectangle((0, 0, 300, 800), fill=(150, 140, 120))                     # half in shadow
    d.text((100, 100), "TEXT", fill=(20, 20, 20))
    d.rectangle((400, 400, 460, 420), fill=(20, 20, 20))                    # ink on the bright half
    bw = scan.clean(page, "bw").convert("L")
    assert bw.getpixel((150, 600)) > 230 and bw.getpixel((500, 600)) > 230  # paper white on both halves
    assert bw.getpixel((430, 410)) < 60                                      # ink stays black
    col = scan.clean(page, "color")
    assert min(col.getpixel((500, 600))) > 225                               # yellow tint gone
    assert scan.clean(page, "original").getpixel((150, 600)) == (150, 140, 120)


def test_customer_card_with_corners_xerox_and_document_scan(env):
    c = env["client"]
    photo = upload(c, "card.jpg", jpg(card_photo()))
    found = c.post("/api/layouts/detect", json={"upload_id": photo["upload_id"]}).json()["corners"]
    assert found and len(found) == 4
    r = c.post("/api/layouts", json={"kind": "id_card", "front": photo["upload_id"], "style": "xerox", "place": "top",
                                     "look": "color", "corners": {photo["upload_id"]: found},
                                     "rotation": {photo["upload_id"]: 0}, "sets": 2})
    assert r.status_code == 200, r.text
    assert r.json()["filename"] == "ID card front ×2.pdf" and r.json()["paper"] == "A4"
    back_only = c.post("/api/layouts", json={"kind": "id_card", "back": photo["upload_id"], "style": "xerox"})
    assert back_only.status_code == 200 and "back" in back_only.json()["filename"]

    pages = [upload(c, f"p{i}.jpg", jpg(card_photo(angle=5 * i)))["upload_id"] for i in range(2)]
    r = c.post("/api/layouts", json={"kind": "doc_scan", "uploads": pages, "look": "bw"})
    assert r.status_code == 200, r.text
    assert r.json()["pages"] == 2 and r.json()["filename"].startswith("Scanned document")
    q = c.post("/api/quote", json={"items": [{"upload_id": r.json()["upload_id"], "color_mode": "bw"}]}).json()
    assert q["amount_paise"] == 2 * 200 and q["items"][0]["paper_size"] == "A4"   # normal B&W page price


def test_4x6_needs_the_shop_to_stock_it(env):
    c = env["client"]
    photo = upload(c, "me.jpg", photo_bytes())
    r = c.post("/api/layouts", json={"kind": "passport", "uploads": [photo["upload_id"]], "count": 8, "paper": "4x6"})
    assert r.status_code == 400 and "4x6" in r.json()["detail"]             # shop stocks only A4 by default
    caps = env["orders"].caps_of(env["orders"].active_printer())
    if "4x6" not in caps.get("papers", []):
        pytest.skip("this printer driver has no 4x6 paper")
    env["settings"].update(allowed_paper_sizes=["A4", "4x6"])
    assert "4x6" in c.get("/api/shop").json()["layouts"]["papers"]
    r = c.post("/api/layouts", json={"kind": "passport", "uploads": [photo["upload_id"]], "count": 8, "paper": "4x6"})
    assert r.status_code == 200, r.text
    q = c.post("/api/quote", json={"items": [{"upload_id": r.json()["upload_id"], "paper_size": "A4"}]}).json()
    assert q["items"][0]["paper_size"] == "4x6" and q["items"][0]["orientation"] == "landscape"


def test_printer_finds_4x6_by_size():
    from qrprint import printer
    assert printer.find_custom_papers([9, 260], [(2100, 2970), {"x": 1016, "y": 1524}]) == {"4x6": 260}
    assert printer.find_custom_papers([9, 300], [(2100, 2970), (1524, 1018)]) == {"4x6": 300}   # lying, 0.2 mm off
    assert printer.find_custom_papers([9], [(2100, 2970)]) == {}


def test_clean_colour_keeps_the_photo_on_a_card():
    """Big dark areas (the person's photo) are content, not shadow: they must stay dark."""
    from qrprint import scan
    card = Image.new("RGB", (1011, 638), (228, 232, 240))
    d = ImageDraw.Draw(card)
    d.rectangle((40, 140, 280, 440), fill=(60, 45, 40))
    d.ellipse((90, 180, 230, 340), fill=(190, 150, 120))
    out = scan.clean(card, "color")
    assert max(out.getpixel((60, 420))) < 90            # photo background still dark
    assert out.getpixel((160, 260))[0] > 170             # face keeps its colour
    assert min(out.getpixel((600, 500))) > 245           # card paper white
