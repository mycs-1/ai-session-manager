#!/usr/bin/env python3
"""Build the macOS app icon from Resources/AppIcon-source.jpg.

Detects the non-white artwork, crops a centered square, applies an Apple-style
superellipse mask with 4x supersampling, adds a soft bottom shadow, and emits
AppIcon-1024.png plus AppIcon.icns (via iconutil).
"""

import io
import math
import shutil
import struct
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent
SOURCE = HERE / "Resources" / "AppIcon-source.jpg"
MASTER = HERE / "Resources" / "AppIcon-1024.png"
ICNS = HERE / "Resources" / "AppIcon.icns"

CANVAS = 1024
ART = 824
MARGIN = (CANVAS - ART) // 2
CORNER_EXPONENT = 4.6
EDGE_INSET = 3
SUPERSAMPLE = 4

ICONSET_SIZES = {
    "icon_16x16.png": 16,
    "icon_16x16@2x.png": 32,
    "icon_32x32.png": 32,
    "icon_32x32@2x.png": 64,
    "icon_128x128.png": 128,
    "icon_128x128@2x.png": 256,
    "icon_256x256.png": 256,
    "icon_256x256@2x.png": 512,
    "icon_512x512.png": 512,
    "icon_512x512@2x.png": 1024,
}


def subject_bbox(image: Image.Image) -> tuple[int, int, int, int]:
    """Exact bounding box of any pixel with a channel below 245."""
    rgb = image.convert("RGB")
    width, height = rgb.size
    pixels = rgb.load()
    min_x, min_y, max_x, max_y = width, height, -1, -1
    for y in range(height):
        for x in range(width):
            if min(pixels[x, y]) < 245:
                min_x = min(min_x, x)
                min_y = min(min_y, y)
                max_x = max(max_x, x)
                max_y = max(max_y, y)
    if max_x < 0:
        raise SystemExit("No non-white artwork found in source image")
    return min_x, min_y, max_x, max_y


def superellipse_mask(size: int) -> Image.Image:
    """Anti-aliased Apple-style continuous rounded-square alpha mask."""
    scale = size * SUPERSAMPLE
    mask = Image.new("L", (scale, scale), 0)
    draw = ImageDraw.Draw(mask)
    half = (ART / 2 - EDGE_INSET) * SUPERSAMPLE
    center = scale / 2
    steps = 3600
    points = []
    for i in range(steps):
        angle = 2 * math.pi * i / steps
        cos_a, sin_a = math.cos(angle), math.sin(angle)
        x = half * (abs(cos_a) ** (2 / CORNER_EXPONENT)) * (1 if cos_a >= 0 else -1)
        y = half * (abs(sin_a) ** (2 / CORNER_EXPONENT)) * (1 if sin_a >= 0 else -1)
        points.append((center + x, center + y))
    draw.polygon(points, fill=255)
    return mask.resize((size, size), Image.LANCZOS)


def build_master() -> None:
    source = Image.open(SOURCE).convert("RGB")
    left, top, right, bottom = subject_bbox(source)
    side = max(right - left + 1, bottom - top + 1)
    center_x, center_y = (left + right) / 2, (top + bottom) / 2
    crop_box = (
        round(center_x - side / 2),
        round(center_y - side / 2),
        round(center_x + side / 2),
        round(center_y + side / 2),
    )
    art = source.crop(crop_box).resize((ART, ART), Image.LANCZOS).convert("RGBA")
    art.putalpha(superellipse_mask(ART))

    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))

    # Soft native-looking shadow: the same silhouette, nudged down and blurred.
    shadow = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    shadow.paste((0, 0, 0, 41), (MARGIN, MARGIN + 10), art.getchannel("A"))
    shadow = shadow.filter(ImageFilter.GaussianBlur(16))
    canvas = Image.alpha_composite(canvas, shadow)
    canvas.paste(art, (MARGIN, MARGIN), art)
    canvas.save(MASTER)


def build_icns() -> None:
    iconset = Path(tempfile.mkdtemp(prefix="AppIcon-", suffix=".iconset"))
    try:
        master = Image.open(MASTER).convert("RGBA")
        for name, size in ICONSET_SIZES.items():
            master.resize((size, size), Image.LANCZOS).save(iconset / name)
        try:
            subprocess.run(
                ["/usr/bin/iconutil", "-c", "icns", str(iconset), "-o", str(ICNS)],
                check=True,
                capture_output=True,
            )
        except (subprocess.CalledProcessError, OSError):
            # Some sandboxes deny iconutil's PNG re-encode path; write the container directly.
            write_icns(master)
    finally:
        shutil.rmtree(iconset, ignore_errors=True)


ICNS_CHUNKS = [
    ("icp4", 16, "icon_16x16.png"),
    ("ic11", 32, "icon_16x16@2x.png"),
    ("icp5", 32, "icon_32x32.png"),
    ("ic12", 64, "icon_32x32@2x.png"),
    ("ic07", 128, "icon_128x128.png"),
    ("ic13", 256, "icon_128x128@2x.png"),
    ("ic08", 256, "icon_256x256.png"),
    ("ic14", 512, "icon_256x256@2x.png"),
    ("ic09", 512, "icon_512x512.png"),
    ("ic10", 1024, "icon_512x512@2x.png"),
]


def write_icns(master: Image.Image) -> None:
    """Emit a standard PNG-backed ICNS container (equivalent to iconutil output)."""
    body = bytearray()
    for kind, size, _ in ICNS_CHUNKS:
        buffer = io.BytesIO()
        master.resize((size, size), Image.LANCZOS).save(buffer, format="PNG")
        payload = buffer.getvalue()
        body += kind.encode("ascii") + struct.pack(">I", len(payload) + 8) + payload
    ICNS.write_bytes(b"icns" + struct.pack(">I", len(body) + 8) + bytes(body))


if __name__ == "__main__":
    if not SOURCE.exists():
        raise SystemExit(f"Missing source image: {SOURCE}")
    build_master()
    build_icns()
    print(f"Icon built: {MASTER.name}, {ICNS.name}")
