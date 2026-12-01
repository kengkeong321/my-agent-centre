"""Regenerate the NSIS installer art in src-tauri/installer/ from src-tauri/icons/icon.png.

    python scripts/make-installer-art.py

Writes sidebar.bmp (164x314, Welcome and Finish pages) and header.bmp (150x57, every other page),
24-bit, the only bitmap format NSIS MUI2 loads. Colours come from the renderer tokens in
renderer/styles.css (--surface, --bg, --brand). Needs Pillow and the Windows Segoe UI fonts; the
release build does not run this, it uses the committed bitmaps.
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
ICON = ROOT / "src-tauri" / "icons" / "icon.png"
OUT = ROOT / "src-tauri" / "installer"
FONT = Path("C:/Windows/Fonts/seguisb.ttf")  # Segoe UI Semibold

S = 4  # draw at 4x, then downscale once, so edges and text are antialiased
BG_TOP = (0x23, 0x23, 0x23)
BG_BOTTOM = (0x16, 0x16, 0x16)
BRAND = (0xD9, 0x77, 0x57)
INK_DARK = (0xFF, 0xFF, 0xFF)
INK_LIGHT = (0x1F, 0x1F, 0x1F)


def robot(size):
    icon = Image.open(ICON).convert("RGBA")
    icon = icon.crop(icon.getbbox())
    icon.thumbnail((size, size), Image.LANCZOS)
    return icon


def centred_text(draw, cx, y, text, font, fill):
    left, top, right, _ = draw.textbbox((0, 0), text, font=font)
    draw.text((cx - (right - left) / 2 - left, y - top), text, font=font, fill=fill)


def sidebar():
    w, h = 164 * S, 314 * S
    img = Image.new("RGB", (w, h))
    px = ImageDraw.Draw(img)
    for y in range(h):
        t = y / (h - 1)
        px.line([(0, y), (w, y)], fill=tuple(round(a + (b - a) * t) for a, b in zip(BG_TOP, BG_BOTTOM)))

    # Voxel field along the bottom: the robot's own blocks, fading out as they rise.
    layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    vd = ImageDraw.Draw(layer)
    cell, gap = 10 * S, 2 * S
    cols = w // cell + 1
    rows = 9
    for r in range(rows):
        for c in range(cols):
            # Deterministic scatter; denser near the bottom.
            if (c * 7 + r * 13 + (c * r) % 5) % (r + 2) > 1:
                continue
            alpha = round(150 * (1 - r / rows) ** 1.6)
            x0 = c * cell
            y1 = h - r * cell
            vd.rectangle([x0, y1 - cell + gap, x0 + cell - gap, y1], fill=BRAND + (alpha,))
    img.paste(layer, (0, 0), layer)

    bot = robot(112 * S)
    img.paste(bot, ((w - bot.width) // 2, 70 * S), bot)

    draw = ImageDraw.Draw(img)
    centred_text(draw, w / 2, 70 * S + bot.height + 18 * S, "Dev Tool", ImageFont.truetype(str(FONT), 21 * S), INK_DARK)

    # Brand edge where the sidebar meets the white page.
    draw.rectangle([w - 3 * S, 0, w, h], fill=BRAND)
    return img.resize((164, 314), Image.LANCZOS)


def header():
    w, h = 150 * S, 57 * S
    img = Image.new("RGB", (w, h), (0xFF, 0xFF, 0xFF))
    bot = robot(40 * S)
    img.paste(bot, (10 * S, (h - bot.height) // 2), bot)
    draw = ImageDraw.Draw(img)
    font = ImageFont.truetype(str(FONT), 15 * S)
    _, top, _, bottom = draw.textbbox((0, 0), "Dev Tool", font=font)
    draw.text((58 * S, (h - (bottom - top)) / 2 - top), "Dev Tool", font=font, fill=INK_LIGHT)
    return img.resize((150, 57), Image.LANCZOS)


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    sidebar().save(OUT / "sidebar.bmp")
    header().save(OUT / "header.bmp")
    print("wrote", OUT / "sidebar.bmp", "and", OUT / "header.bmp")
