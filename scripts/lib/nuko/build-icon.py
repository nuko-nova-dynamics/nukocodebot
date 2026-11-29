"""Nuko's icon: a cat whose face is a terminal prompt.

One geometry, drawn twice: as SVG (the master) and as PNGs through Pillow at 4x
then downsampled, so no SVG renderer is needed. Run with:
  uv run --python 3.12 --with pillow python build_icon.py <assets dir> [--inspect]
"""

import struct
import sys
from pathlib import Path

from PIL import Image, ImageDraw

CHARCOAL = "#141216"
CREAM = "#FCF1DC"
AMBER = "#F8B133"

# Geometry on a 1024 canvas, cat head only (fills the canvas with a small margin).
BODY = (64, 190, 960, 992)  # rounded rectangle
BODY_R = 196
EAR_L = [(128, 330), (212, 66), (392, 214)]
EAR_R = [(1024 - x, y) for (x, y) in EAR_L]
EAR_TIP_R = 34
CHEVRON = [(262, 432), (452, 552), (262, 672)]
CHEVRON_W = 70
BAR = (566, 604, 812, 672)
BAR_R = 8
NOSE = [(452, 760), (572, 760), (512, 846)]
NOSE_R = 12


def head_svg() -> str:
    def poly(points):
        return " ".join(f"{x},{y}" for x, y in points)

    cx, cy = CHEVRON[1]
    return f"""  <g>
    <rect x="{BODY[0]}" y="{BODY[1]}" width="{BODY[2] - BODY[0]}" height="{BODY[3] - BODY[1]}" rx="{BODY_R}" fill="{CHARCOAL}"/>
    <polygon points="{poly(EAR_L)}" fill="{CHARCOAL}" stroke="{CHARCOAL}" stroke-width="{EAR_TIP_R * 2}" stroke-linejoin="round"/>
    <polygon points="{poly(EAR_R)}" fill="{CHARCOAL}" stroke="{CHARCOAL}" stroke-width="{EAR_TIP_R * 2}" stroke-linejoin="round"/>
    <polyline points="{poly(CHEVRON)}" fill="none" stroke="{CREAM}" stroke-width="{CHEVRON_W}" stroke-linecap="round" stroke-linejoin="round"/>
    <rect x="{BAR[0]}" y="{BAR[1]}" width="{BAR[2] - BAR[0]}" height="{BAR[3] - BAR[1]}" rx="{BAR_R}" fill="{CREAM}"/>
    <polygon points="{poly(NOSE)}" fill="{AMBER}" stroke="{AMBER}" stroke-width="{NOSE_R * 2}" stroke-linejoin="round"/>
  </g>"""


def _area(points):
    return sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(points, points[1:] + points[:1])) / 2


def _oriented(points, clockwise: bool):
    # SVG's y axis points down, so a positive shoelace area is clockwise on screen.
    return points if (_area(points) > 0) == clockwise else points[::-1]


def _chevron_outline():
    """The stroked chevron as a six-point polygon with mitred joins."""
    (ax, ay), (bx, by), (cx, cy) = CHEVRON
    h = CHEVRON_W / 2

    def normal(px, py, qx, qy):
        dx, dy = qx - px, qy - py
        length = (dx * dx + dy * dy) ** 0.5
        return (-dy / length * h, dx / length * h)

    def meet(p1, d1, p2, d2):
        det = d1[0] * d2[1] - d1[1] * d2[0]
        t = ((p2[0] - p1[0]) * d2[1] - (p2[1] - p1[1]) * d2[0]) / det
        return (p1[0] + d1[0] * t, p1[1] + d1[1] * t)

    n1 = normal(ax, ay, bx, by)
    n2 = normal(bx, by, cx, cy)
    d1 = (bx - ax, by - ay)
    d2 = (cx - bx, cy - by)
    outer = meet((ax + n1[0], ay + n1[1]), d1, (bx + n2[0], by + n2[1]), d2)
    inner = meet((ax - n1[0], ay - n1[1]), d1, (bx - n2[0], by - n2[1]), d2)
    return [
        (ax + n1[0], ay + n1[1]), outer, (cx + n2[0], cy + n2[1]),
        (cx - n2[0], cy - n2[1]), inner, (ax - n1[0], ay - n1[1]),
    ]


def mark_svg() -> str:
    """One path, one color: the head with the face cut out. Used as a template image,
    where only the shape counts, so the face must be holes, not a second color."""

    def ring(points, clockwise):
        pts = _oriented(list(points), clockwise)
        return "M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in pts) + " Z"

    x0, y0, x1, y1 = BODY
    r = BODY_R
    body = (
        f"M{x0 + r} {y0} L{x1 - r} {y0} A{r} {r} 0 0 1 {x1} {y0 + r} L{x1} {y1 - r} "
        f"A{r} {r} 0 0 1 {x1 - r} {y1} L{x0 + r} {y1} A{r} {r} 0 0 1 {x0} {y1 - r} "
        f"L{x0} {y0 + r} A{r} {r} 0 0 1 {x0 + r} {y0} Z"
    )
    bar = [(BAR[0], BAR[1]), (BAR[2], BAR[1]), (BAR[2], BAR[3]), (BAR[0], BAR[3])]
    parts = [
        body,
        ring(EAR_L, True),
        ring(EAR_R, True),
        ring(_chevron_outline(), False),
        ring(bar, False),
        ring(NOSE, False),
    ]
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">'
        f'<path fill-rule="nonzero" d="{" ".join(parts)}"/></svg>\n'
    )


def color_mark_svg() -> str:
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">\n{head_svg()}\n</svg>\n'


def tile_svg(radius: int, inset: int, scale: float) -> str:
    size = 1024 - 2 * inset
    offset = (1024 - 1024 * scale) / 2
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">\n'
        f'  <rect x="{inset}" y="{inset}" width="{size}" height="{size}" rx="{radius}" fill="{CREAM}"/>\n'
        f'  <g transform="translate({offset:.1f} {offset + 10:.1f}) scale({scale})">\n{head_svg()}\n  </g>\n</svg>\n'
    )


def draw_head(scale_px: float, ox: float, oy: float, draw: ImageDraw.ImageDraw, mono: str | None = None):
    def p(pt):
        return (ox + pt[0] * scale_px, oy + pt[1] * scale_px)

    def round_poly(points, r, fill):
        draw.polygon([p(q) for q in points], fill=fill)
        pts = points + [points[0]]
        for a, b in zip(pts, pts[1:]):
            draw.line([p(a), p(b)], fill=fill, width=max(1, round(2 * r * scale_px)))
        for q in points:
            x, y = p(q)
            rr = r * scale_px
            draw.ellipse([x - rr, y - rr, x + rr, y + rr], fill=fill)

    body_fill = mono or CHARCOAL
    face = None if mono else CREAM
    draw.rounded_rectangle([p(BODY[:2]), p(BODY[2:])], radius=BODY_R * scale_px, fill=body_fill)
    round_poly(EAR_L, EAR_TIP_R, body_fill)
    round_poly(EAR_R, EAR_TIP_R, body_fill)
    if mono:
        cut = (0, 0, 0, 0)
        w = max(1, round(CHEVRON_W * scale_px))
        draw.line([p(q) for q in CHEVRON], fill=cut, width=w, joint="curve")
        for q in CHEVRON:
            x, y = p(q)
            draw.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=cut)
        draw.rounded_rectangle([p(BAR[:2]), p(BAR[2:])], radius=BAR_R * scale_px, fill=cut)
        round_poly(NOSE, NOSE_R, cut)
        return
    w = max(1, round(CHEVRON_W * scale_px))
    draw.line([p(q) for q in CHEVRON], fill=face, width=w, joint="curve")
    for q in CHEVRON:
        x, y = p(q)
        draw.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=face)
    draw.rounded_rectangle([p(BAR[:2]), p(BAR[2:])], radius=BAR_R * scale_px, fill=face)
    round_poly(NOSE, NOSE_R, AMBER)


def render(size: int, kind: str) -> Image.Image:
    """kind: 'mark' (head on transparent), 'tile' (rounded cream tile with margin),
    'full' (cream full bleed, no alpha), 'mono' (white silhouette, face cut out)."""
    ss = 4
    big = size * ss
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    unit = big / 1024
    if kind == "mark":
        draw_head(unit, 0, 0, draw)
    elif kind == "mono":
        s = 0.86
        off = (1 - s) / 2 * big
        draw_head(unit * s, off, off, draw, mono="#FFFFFF")
    else:
        inset = 0 if kind == "full" else round(big * 0.098)
        radius = 0 if kind == "full" else round((big - 2 * inset) * 0.2237)
        if kind == "full":
            draw.rectangle([0, 0, big, big], fill=CREAM)
        else:
            draw.rounded_rectangle([inset, inset, big - inset, big - inset], radius=radius, fill=CREAM)
        s = 0.60 if kind == "tile" else 0.70
        off = (1 - s) / 2 * big
        draw_head(unit * s, off, off + big * 0.008, draw)
    out = img.resize((size, size), Image.LANCZOS)
    return out.convert("RGB") if kind == "full" else out


def write_ico(path: Path, sizes: list[int]):
    render(256, "mark").save(path, format="ICO", sizes=[(s, s) for s in sizes])


def main():
    assets = Path(sys.argv[1])
    if "--inspect" in sys.argv:
        for f in sorted(assets.glob("*.png")):
            im = Image.open(f)
            print(f.name, im.size, im.mode)
        data = (assets / "icon.ico").read_bytes()
        n = struct.unpack("<H", data[4:6])[0]
        print("icon.ico sizes", [(data[6 + 16 * i] or 256) for i in range(n)])
        print("mark.svg:", (assets / "mark.svg").read_text()[:200])
        return
    plan = {
        "icon.png": (1024, "tile"),
        "ios.png": (1024, "full"),
        "icon-512.png": (512, "tile"),
        "icon-192.png": (192, "tile"),
        "icon-180.png": (180, "full"),
        "icon-32.png": (32, "mark"),
        "icon-16.png": (16, "mark"),
        "android-mark.png": (None, "mono"),
        "notification.png": (None, "mono"),
    }
    for name, (size, kind) in plan.items():
        target = assets / name
        if size is None:
            size = Image.open(target).size[0]
        render(size, kind).save(target)
        print("wrote", name, size, kind)
    write_ico(assets / "icon.ico", [16, 24, 32, 48, 64, 128, 256])
    (assets / "mark.svg").write_text(mark_svg())
    (assets / "mark-color.svg").write_text(color_mark_svg())
    (assets / "icon.svg").write_text(tile_svg(radius=round(1024 * 0.8 * 0.2237), inset=round(1024 * 0.098), scale=0.60))
    print("wrote icon.ico, mark.svg, icon.svg")


if __name__ == "__main__":
    main()
