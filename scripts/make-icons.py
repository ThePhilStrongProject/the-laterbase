"""Draws the PNG app icons to match public/icons/icon.svg. Run: python3 scripts/make-icons.py"""
from PIL import Image, ImageDraw

INK, PAPER, ORANGE = (25, 23, 20), (239, 235, 227), (255, 90, 31)
SCALE = 4  # draw large, then shrink, for smooth edges


def draw(size, maskable=False, rounded=True):
    s = 512 * SCALE
    img = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if rounded and not maskable:
        d.rounded_rectangle([0, 0, s - 1, s - 1], radius=116 * SCALE, fill=INK)
    else:
        d.rectangle([0, 0, s, s], fill=INK)
    # Maskable icons must keep their content inside the middle 80%.
    k = 0.8 if maskable else 1.0
    off = (1 - k) * 256

    def p(x, y):
        return ((off + x * k) * SCALE, (off + y * k) * SCALE)

    def line(points, width, colour):
        pts = [p(*pt) for pt in points]
        w = int(width * k * SCALE)
        d.line(pts, fill=colour, width=w, joint='curve')
        r = w / 2
        for x, y in pts:
            d.ellipse([x - r, y - r, x + r, y + r], fill=colour)

    line([(112, 160), (400, 160)], 36, PAPER)
    line([(112, 248), (232, 248)], 36, PAPER)
    line([(112, 336), (192, 336)], 36, PAPER)
    x0, y0 = p(264, 248)
    x1, y1 = p(424, 408)
    d.rounded_rectangle([x0, y0, x1, y1], radius=40 * k * SCALE, fill=ORANGE)
    line([(304, 330), (334, 360), (386, 296)], 30, INK)
    return img.resize((size, size), Image.LANCZOS)


draw(192).save('public/icons/icon-192.png')
draw(512).save('public/icons/icon-512.png')
draw(512, maskable=True).save('public/icons/icon-maskable-512.png')
# iOS rounds the corners itself and shows transparency as black.
draw(180, rounded=False).save('public/icons/apple-touch-icon.png')
print('Icons written to public/icons/')
