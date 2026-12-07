"""Draws the app icon and the tray icons with Pillow.

Run: python scripts/make-icons.py
Writes build/icon.ico, build/icon.png, src/assets/icon.png and src/assets/tray-*.png.
"""
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
ASSETS = ROOT / "src" / "assets"
BUILD.mkdir(exist_ok=True)
ASSETS.mkdir(parents=True, exist_ok=True)

CRUST = (17, 17, 27, 255)
SURFACE0 = (49, 50, 68, 255)
GREEN = (166, 227, 161, 255)
YELLOW = (249, 226, 175, 255)
RED = (243, 139, 168, 255)
TEXT = (205, 214, 244, 255)
OVERLAY = (108, 112, 134, 255)
SS = 4  # supersampling


def arch(d, cx, base, r, w, color, legs=0.55):
    """A tunnel mouth: a half circle on two straight legs, opening down to `base`."""
    top = base - r * legs
    d.arc([cx - r, top - r, cx + r, top + r], 180, 360, fill=color, width=w)
    d.line([(cx - r + w / 2, top), (cx - r + w / 2, base)], fill=color, width=w)
    d.line([(cx + r - w / 2, top), (cx + r - w / 2, base)], fill=color, width=w)


def mark(size, color, bg=True, simple=False, dashes=True):
    S = size * SS
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if bg:
        pad = S * 0.04
        d.rounded_rectangle([pad, pad, S - pad, S - pad], radius=S * 0.22, fill=CRUST, outline=SURFACE0, width=max(SS, int(S * 0.012)))
    inset = 0.17 if bg else 0.04
    span = S * (1 - 2 * inset)
    cx = S / 2
    base = S * (0.71 if bg else 0.86)
    w = max(SS * 2, int(span * (0.085 if not simple else 0.13)))
    arch(d, cx, base, span * 0.46, w, color)
    if not simple:
        arch(d, cx, base, span * 0.25, w, color)
    # Ground line.
    d.line([(cx - span * 0.52, base + w / 2), (cx + span * 0.52, base + w / 2)], fill=color, width=w)
    if dashes and not simple:
        # Light at the far end of the tunnel.
        rr = span * 0.075
        cy = base - span * 0.25 * 0.55 - rr * 0.2
        d.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], fill=TEXT)
    return img.resize((size, size), Image.LANCZOS)


def tray(size, dot):
    S = size * SS
    base = mark(size * SS // SS * 1, TEXT if dot else OVERLAY, bg=False, simple=True, dashes=False)
    img = base.resize((S, S), Image.NEAREST) if False else Image.new("RGBA", (S, S), (0, 0, 0, 0))
    # Draw the simple arch directly at supersampled size for crisp edges.
    d = ImageDraw.Draw(img)
    color = TEXT if dot else OVERLAY
    span = S * 0.92
    cx, b = S * 0.46, S * 0.9
    w = max(SS * 2, int(S * 0.13))
    arch(d, cx, b, span * 0.42, w, color, legs=0.9)
    d.line([(cx - span * 0.48, b), (cx + span * 0.48, b)], fill=color, width=w)
    if dot:
        r = S * 0.24
        x, y = S - r - S * 0.01, S - r - S * 0.01
        d.ellipse([x - r - SS * 2, y - r - SS * 2, x + r + SS * 2, y + r + SS * 2], fill=CRUST)
        d.ellipse([x - r, y - r, x + r, y + r], fill=dot)
    return img.resize((size, size), Image.LANCZOS)


big = mark(1024, GREEN)
big.save(BUILD / "icon.png")
mark(256, GREEN).save(ASSETS / "icon.png")
sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
frames = [mark(s, GREEN, simple=s <= 24) for s in sizes]
frames[-1].save(BUILD / "icon.ico", sizes=[(s, s) for s in sizes], append_images=frames[:-1])

for name, dot in {"idle": None, "up": GREEN, "busy": YELLOW, "failed": RED}.items():
    for scale, suffix in [(1, ""), (1.5, "@1.5x"), (2, "@2x")]:
        tray(int(16 * scale), dot).save(ASSETS / f"tray-{name}{suffix}.png")

# Contact sheet for a quick look.
sheet = Image.new("RGBA", (900, 300), (30, 30, 46, 255))
sheet.paste(mark(256, GREEN), (20, 20), mark(256, GREEN))
x = 300
for s in [16, 24, 32, 48, 64, 128]:
    m = mark(s, GREEN, simple=s <= 24)
    sheet.paste(m, (x, 40), m)
    x += s + 16
x = 300
for name in ["idle", "up", "busy", "failed"]:
    for scale, suffix in [(1, ""), (2, "@2x")]:
        t = Image.open(ASSETS / f"tray-{name}{suffix}.png")
        sheet.paste(t, (x, 200), t)
        x += t.width + 12
    x += 20
sheet.save(BUILD / "icons-preview.png")  # not shipped; delete after looking
print("icons written")
