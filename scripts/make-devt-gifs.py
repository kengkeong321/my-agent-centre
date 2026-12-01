"""Builds renderer/assets/devt/*.gif: the five line-art DevT robot GIFs on the chat welcome screen and the
New session panel (app.js, DEVT_GIFS). They replace the Clawd crab GIFs.

Style: thin outline robot in the brand coral (--brand, #d97757) on the dark chat background
(--bg, #1f1f1f). Each frame is drawn as a coverage mask at 4x, scaled down for smooth edges, then
mapped onto a 32-step ramp from the background to coral. Index 0 is transparent, so the GIF sits on
the page background; the edges were blended against that same colour, so no halo shows.

Every GIF is 192x144 and shown at 72 px tall (96x72 CSS px), so all five keep the same footprint.

Run: python scripts/make-devt-gifs.py   (needs Pillow and numpy)
     python scripts/make-devt-gifs.py --preview <dir>   also writes a contact sheet PNG there
"""
import math
import random
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "renderer" / "assets" / "devt"
W, H = 192, 144          # output size
K = 4                    # supersampling factor
STROKE = 3.0             # line width in output pixels
BG = (31, 31, 31)        # --bg
INK = (217, 119, 87)     # --brand
LEVELS = 32              # palette ramp steps, index 0 = transparent background
CX = W / 2


# ───── Drawing helpers ────────────────────────────────────────────────────
def new_layer():
    return Image.new("L", (W * K, H * K), 0)


def merge(base, layer):
    return ImageChops.lighter(base, layer)


def _s(v):
    return v * K


def _pts(points):
    return [(_s(x), _s(y)) for x, y in points]


def line(img, points, width=STROKE, value=255):
    d = ImageDraw.Draw(img)
    pts = _pts(points)
    d.line(pts, fill=value, width=round(_s(width)), joint="curve")
    r = _s(width) / 2
    for x, y in (pts[0], pts[-1]):  # round caps
        d.ellipse((x - r, y - r, x + r, y + r), fill=value)


def rrect(img, box, radius, width=STROKE, value=255, fill=None):
    d = ImageDraw.Draw(img)
    x0, y0, x1, y1 = box
    if fill is not None:
        d.rounded_rectangle((_s(x0), _s(y0), _s(x1), _s(y1)), radius=_s(radius), fill=fill)
    if width:
        d.rounded_rectangle((_s(x0), _s(y0), _s(x1), _s(y1)), radius=_s(radius), outline=value, width=round(_s(width)))


def circle(img, cx, cy, r, width=STROKE, value=255, fill=None):
    d = ImageDraw.Draw(img)
    box = (_s(cx - r), _s(cy - r), _s(cx + r), _s(cy + r))
    if fill is not None:
        d.ellipse(box, fill=fill)
    if width:
        d.ellipse(box, outline=value, width=round(_s(width)))


def arc(img, cx, cy, rx, ry, start, end, width=STROKE, value=255, steps=24):
    pts = [(cx + rx * math.cos(math.radians(a)), cy + ry * math.sin(math.radians(a)))
           for a in [start + (end - start) * i / steps for i in range(steps + 1)]]
    line(img, pts, width, value)


def heart_points(cx, cy, size, steps=48):
    pts = []
    for i in range(steps + 1):
        t = 2 * math.pi * i / steps
        x = 16 * math.sin(t) ** 3
        y = 13 * math.cos(t) - 5 * math.cos(2 * t) - 2 * math.cos(3 * t) - math.cos(4 * t)
        pts.append((cx + x * size / 32, cy - y * size / 32))
    return pts


def heart(img, cx, cy, size, value=255, filled=False, width=STROKE):
    if filled:
        ImageDraw.Draw(img).polygon(_pts(heart_points(cx, cy, size)), fill=value)
    else:
        line(img, heart_points(cx, cy, size), width, value)


def sparkle(img, cx, cy, r, value=255, width=2.2):
    line(img, [(cx - r, cy), (cx + r, cy)], width, value)
    line(img, [(cx, cy - r), (cx, cy + r)], width, value)


def zee(img, x, y, s, value=255, width=2.4):
    line(img, [(x, y), (x + s, y), (x, y + s), (x + s, y + s)], width, value)


def rotated(layer, angle, px, py):
    """Rotate a layer clockwise by angle degrees around (px, py) in output pixels."""
    return layer.rotate(-angle, resample=Image.BICUBIC, center=(_s(px), _s(py)))


def fade(a):
    return max(0, min(255, round(255 * a)))
# ─────────────────────────────────────────────────────────


# ───── The robot ────────────────────────────────────────────────────
# Output-pixel geometry for a robot standing at x = cx with its feet on y = 132 + dy.
def draw_eyes(img, cx, y, kind, t=0.0):
    for side in (-1, 1):
        ex = cx + side * 14
        if kind == "open":
            rrect(img, (ex - 4, y - 7, ex + 4, y + 7), 4, width=0, fill=255)
        elif kind == "blink":
            line(img, [(ex - 5, y), (ex + 5, y)])
        elif kind == "happy":   # ^ ^
            arc(img, ex, y + 3, 6, 6, 200, 340)
        elif kind == "closed":  # u u, sleeping
            arc(img, ex, y - 2, 6, 5, 20, 160)
        elif kind == "down":    # looking at the keyboard
            rrect(img, (ex - 4, y - 2, ex + 4, y + 8), 4, width=0, fill=255)
        elif kind == "spiral":
            pts = []
            for i in range(60):
                k = i / 59
                a = side * (k * 1.75 * 2 * math.pi + t * 2 * math.pi)
                pts.append((ex + 8 * k * math.cos(a), y + 8 * k * math.sin(a)))
            line(img, pts, width=2.0)
        elif kind == "heart":
            pulse = 1 + 0.18 * abs(math.sin(2 * math.pi * t * 2))
            heart(img, ex, y + 1, 17 * pulse, filled=True)


def draw_head(img, cx, top, eyes, t=0.0, mouth=None, antenna_tilt=0.0):
    rrect(img, (cx - 34, top, cx + 34, top + 44), 12)                # head
    rrect(img, (cx - 41, top + 15, cx - 34, top + 29), 3)            # ears
    rrect(img, (cx + 34, top + 15, cx + 41, top + 29), 3)
    ax = cx + antenna_tilt
    line(img, [(cx, top), (ax, top - 13)])                           # antenna
    circle(img, ax, top - 17.5, 4)
    draw_eyes(img, cx, top + 21, eyes, t)
    if mouth == "smile":
        arc(img, cx, top + 30, 7, 4, 20, 160)
    elif mouth == "open":
        arc(img, cx, top + 30, 7, 6, 0, 180)
        line(img, [(cx - 7, top + 30), (cx + 7, top + 30)], width=2.4)
    elif mouth == "flat":
        line(img, [(cx - 5, top + 33), (cx + 5, top + 33)], width=2.4)


def draw_arm(img, sx, sy, angle, length=22):
    """angle in degrees from straight down; positive swings outward."""
    side = 1 if sx > CX else -1
    a = math.radians(angle)
    hx, hy = sx + side * length * math.sin(a), sy + length * math.cos(a)
    line(img, [(sx, sy), (hx, hy)])
    circle(img, hx, hy, 3.2, width=0, fill=255)


def draw_body(img, cx, dy, arms=(20, 20), legs=True):
    rrect(img, (cx - 26, 82 + dy, cx + 26, 114 + dy), 9)             # body
    circle(img, cx, 98 + dy, 4.5, width=2.4)                          # chest light
    line(img, [(cx, 74 + dy), (cx, 82 + dy)])                         # neck
    draw_arm(img, cx - 26, 89 + dy, arms[0])
    draw_arm(img, cx + 26, 89 + dy, arms[1])
    if legs:
        for side in (-1, 1):
            x = cx + side * 12
            line(img, [(x, 114 + dy), (x, 129 + dy), (x + side * 6, 129 + dy)])


def robot(cx=CX, dy=0.0, eyes="open", arms=(20, 20), head_angle=0.0, mouth=None, t=0.0, antenna_tilt=0.0):
    img = new_layer()
    draw_body(img, cx, dy, arms)
    head = new_layer()
    draw_head(head, cx, 30 + dy, eyes, t, mouth, antenna_tilt)
    if head_angle:
        head = rotated(head, head_angle, cx, 76 + dy)
    return merge(img, head)
# ─────────────────────────────────────────────────────────


# ───── The five moods ────────────────────────────────────────────────────
def celebrate(n=24):
    rnd = random.Random(7)
    bits = [(rnd.choice((-1, 1)) * rnd.uniform(0.45, 1.0), rnd.uniform(0.5, 1.0), rnd.choice("+o-"), rnd.uniform(0, 1))
            for _ in range(10)]
    frames = []
    for i in range(n):
        t = i / n
        dy = -7 * max(0.0, math.sin(2 * math.pi * t))
        wave = 14 * math.sin(4 * math.pi * t)
        img = robot(dy=dy, eyes="happy", mouth="open", arms=(150 + wave, 150 - wave), t=t)
        fx = new_layer()
        for vx, speed, kind, phase in bits:
            p = (t + phase) % 1.0
            x = CX + vx * (20 + 64 * p)      # starts beside the antenna, never on the head
            y = 18 - 40 * speed * p + 60 * p * p
            v = fade(1 - p)
            if kind == "+":
                sparkle(fx, x, y, 3.5, v)
            elif kind == "o":
                circle(fx, x, y, 2.6, width=2, value=v)
            else:
                line(fx, [(x - 3, y + 2), (x + 3, y - 2)], 2.2, v)
        frames.append(merge(img, fx))
    return frames, 50


def sleep(n=40):
    frames = []
    for i in range(n):
        t = i / n
        breathe = 1.6 * math.sin(2 * math.pi * t)
        img = robot(dy=breathe * 0.5, eyes="closed", mouth="flat", arms=(10, 10),
                    head_angle=-7 + breathe * 0.6, antenna_tilt=-5, t=t)
        fx = new_layer()
        for k in range(3):
            p = (t + k / 3) % 1.0
            s = 5 + 8 * p
            x = CX + 34 + 42 * p + 3 * math.sin(2 * math.pi * p)
            y = 30 - 28 * p
            a = min(1.0, p * 4) * (1 - p) ** 0.7
            zee(fx, x, y, s, fade(a))
        frames.append(merge(img, fx))
    return frames, 80


def dizzy(n=24):
    frames = []
    for i in range(n):
        t = i / n
        wobble = 11 * math.sin(2 * math.pi * t)
        img = robot(cx=CX + 2 * math.sin(2 * math.pi * t), eyes="spiral", mouth="flat", arms=(28 - wobble, 28 + wobble),
                    head_angle=wobble, t=t, antenna_tilt=-wobble * 0.4)
        fx = new_layer()
        for k in range(3):
            a = 2 * math.pi * (t + k / 3)
            x, y = CX + 34 * math.cos(a), 11 + 6 * math.sin(a)
            v = fade(0.45 + 0.55 * (math.sin(a) + 1) / 2)   # the front of the orbit is brighter
            sparkle(fx, x, y, 4.5, v)
        frames.append(merge(img, fx))
    return frames, 60


def love(n=24):
    frames = []
    for i in range(n):
        t = i / n
        sway = 3 * math.sin(2 * math.pi * t)
        img = robot(eyes="heart", mouth="smile", arms=(14, 14), head_angle=sway, t=t, antenna_tilt=sway)
        fx = new_layer()
        for k, side in enumerate((1, -1)):
            p = (t + k / 2) % 1.0
            x = CX + side * (46 + 6 * math.sin(2 * math.pi * p))
            y = 64 - 52 * p
            a = min(1.0, p * 5) * (1 - p)
            heart(fx, x, y, 14 + 6 * p, fade(a), width=2.4)
        frames.append(merge(img, fx))
    return frames, 70


def laptop(n=24):
    frames = []
    for i in range(n):
        t = i / n
        look = 3 * math.sin(2 * math.pi * t)
        eyes = "blink" if i in (17, 18) else "down"
        img = new_layer()
        head = new_layer()
        draw_head(head, CX + look * 0.5, 34, eyes, t, None)
        img = merge(img, head)
        line(img, [(CX, 78), (CX, 86)])                                   # neck
        rrect(img, (CX - 26, 86, CX + 26, 118), 9)                        # body, mostly behind the lid
        # Laptop lid seen from behind: erase what it covers, then outline it.
        rrect(img, (CX - 44, 96, CX + 44, 130), 6, width=0, fill=0)
        rrect(img, (CX - 44, 96, CX + 44, 130), 6)
        line(img, [(CX - 56, 133), (CX + 56, 133)])                       # base
        line(img, [(CX - 8, 109), (CX - 13, 113), (CX - 8, 117)], 2.4)    # </> on the lid
        line(img, [(CX + 8, 109), (CX + 13, 113), (CX + 8, 117)], 2.4)
        line(img, [(CX + 3, 107), (CX - 3, 119)], 2.4)
        # Hands tapping on the keyboard edge, one after the other.
        for side, phase in ((-1, 0.0), (1, 0.5)):
            tap = max(0.0, math.sin(2 * math.pi * (4 * t + phase)))
            circle(img, CX + side * 26, 92 - 4 * tap, 4, width=0, fill=255)
        frames.append(img)
    return frames, 70


MOODS = {"celebrate": celebrate, "sleep": sleep, "dizzy": dizzy, "heart": love, "laptop": laptop}
# ─────────────────────────────────────────────────────────


# ───── Output ────────────────────────────────────────────────────
def palette():
    pal = []
    for i in range(LEVELS):
        a = i / (LEVELS - 1)
        pal += [round(BG[c] + (INK[c] - BG[c]) * a) for c in range(3)]
    return pal + [0] * (768 - len(pal))


def to_gif_frame(mask):
    small = mask.resize((W, H), Image.LANCZOS)
    idx = small.point(lambda v: round(v / 255 * (LEVELS - 1)))
    frame = idx.convert("P")
    frame.putpalette(palette())
    return frame


def to_rgb(mask, scale=1):
    small = mask.resize((W // scale, H // scale), Image.LANCZOS)
    return Image.composite(Image.new("RGB", small.size, INK), Image.new("RGB", small.size, BG), small)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    preview_dir = Path(sys.argv[sys.argv.index("--preview") + 1]) if "--preview" in sys.argv else None
    sheet_rows = []
    for name, make in MOODS.items():
        masks, ms = make()
        frames = [to_gif_frame(m) for m in masks]
        path = OUT / f"{name}.gif"
        frames[0].save(path, save_all=True, append_images=frames[1:], duration=ms, loop=0,
                       disposal=2, transparency=0, optimize=False)
        print(f"{path.relative_to(ROOT)}  {len(frames)} frames x {ms} ms  {path.stat().st_size // 1024} KB")
        if preview_dir:
            picks = [masks[round(j * (len(masks) - 1) / 4)] for j in range(5)]
            sheet_rows.append([to_rgb(m, 2) for m in picks])
    if preview_dir:
        preview_dir.mkdir(parents=True, exist_ok=True)
        cw, ch = W // 2, H // 2
        sheet = Image.new("RGB", (cw * 5 + 8 * 6, ch * len(sheet_rows) + 8 * (len(sheet_rows) + 1)), BG)
        for r, row in enumerate(sheet_rows):
            for c, im in enumerate(row):
                sheet.paste(im, (8 + c * (cw + 8), 8 + r * (ch + 8)))
        sheet = sheet.resize((sheet.width * 2, sheet.height * 2), Image.NEAREST)
        sheet.save(preview_dir / "devt-gifs-sheet.png")
        print(f"preview: {preview_dir / 'devt-gifs-sheet.png'}")


if __name__ == "__main__":
    main()
# ─────────────────────────────────────────────────────────
