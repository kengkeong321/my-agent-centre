"""Builds build/icon.png (512x512 RGBA) from build/icon-source.jpg.

The source is a sticker render: an orange robot with a white sticker outline and a grey drop shadow
on a flat light-grey background. Everything except the robot becomes transparent.

How the robot is separated:
  1. Seed pixels are the saturated orange or the dark parts (eyes, seams).
  2. Flood-fill the non-seed area from the image border. The background, the white outline and the
     shadow are all low-saturation and touch the border, so they are reached. Pixels that are not
     reached are the robot, including enclosed areas.
  3. Edge pixels just outside the robot get a partial alpha from their saturation, and their colour is
     replaced with the average of nearby robot pixels, so no white fringe remains.

Run: python scripts/make-icon.py   (needs Pillow and numpy)
"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "build" / "icon-source.jpg"
OUT = ROOT / "build" / "icon.png"
SIZE = 512
MARGIN = 0.06          # empty border on each side, as a share of SIZE
SAT_SEED = 0.20        # saturation that counts as robot (the pale top face sits near 0.3)
VAL_SEED = 0.15        # brightness below which a pixel counts as robot (the black eyes)
SAT_EDGE_LO = 0.05     # edge alpha ramp: saturation at alpha 0 ...
SAT_EDGE_HI = 0.20     # ... and at alpha 1

img = Image.open(SRC).convert("RGB")
rgb = np.asarray(img).astype(np.float32) / 255.0
mx = rgb.max(axis=2)
mn = rgb.min(axis=2)
sat = np.where(mx > 0, (mx - mn) / np.maximum(mx, 1e-6), 0.0)

seed = (sat > SAT_SEED) | (mx < VAL_SEED)

# Flood-fill the non-seed area from a 1 px frame added around the image.
h, w = seed.shape
canvas = np.zeros((h + 2, w + 2), np.uint8)
canvas[1:-1, 1:-1] = np.where(seed, 255, 0)
mask_img = Image.fromarray(canvas, "L").copy()  # copy: floodfill on a numpy-backed image is a silent no-op
ImageDraw.floodfill(mask_img, (0, 0), 128, thresh=0)
filled = np.asarray(mask_img)[1:-1, 1:-1]
robot = filled != 128
# The 1-2 px gaps between the legs are closed off by the contact shadow, so the fill cannot reach them.
# Near-white pixels never belong to the robot: drop them.
robot &= ~((sat < 0.10) & (mx > 0.75))

# Partial alpha for the ring of pixels just outside the robot.
robot_img = Image.fromarray(np.where(robot, 255, 0).astype(np.uint8), "L")
near = np.asarray(robot_img.filter(ImageFilter.MaxFilter(5))) > 0
ramp = np.clip((sat - SAT_EDGE_LO) / (SAT_EDGE_HI - SAT_EDGE_LO), 0.0, 1.0)
alpha = np.where(robot, 1.0, np.where(near, ramp, 0.0))

# Colour for edge pixels: average colour of robot pixels within a few pixels.
weight = robot.astype(np.float32)
def blur(a, r=3):
    """Box blur of a float array (window 2r+1), via a summed-area table."""
    p = np.pad(a, r + 1, mode="edge").cumsum(0).cumsum(1)
    k = 2 * r + 1
    return (p[k:, k:] - p[:-k, k:] - p[k:, :-k] + p[:-k, :-k])[: a.shape[0], : a.shape[1]]


wsum = blur(weight)
avg = np.stack([blur(rgb[..., c] * weight) for c in range(3)], axis=2) / np.maximum(wsum, 1e-6)[..., None]
edge = (~robot) & (alpha > 0)
rgb = np.where(edge[..., None], avg, rgb)

rgba = np.dstack([rgb, alpha])
cut = Image.fromarray((np.clip(rgba, 0, 1) * 255).round().astype(np.uint8), "RGBA")
cut = cut.crop(cut.getchannel("A").getbbox())

# Centre on a square canvas, then scale with premultiplied alpha so edges stay clean.
inner = round(SIZE * (1 - 2 * MARGIN))
scale = inner / max(cut.size)
cut = cut.convert("RGBa").resize((max(1, round(cut.width * scale)), max(1, round(cut.height * scale))), Image.LANCZOS).convert("RGBA")
out = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
out.paste(cut, ((SIZE - cut.width) // 2, (SIZE - cut.height) // 2))
out.save(OUT, optimize=True)
print(f"wrote {OUT} {OUT.stat().st_size} bytes")
