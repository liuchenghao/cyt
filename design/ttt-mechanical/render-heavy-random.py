from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter
import math
import random

OUT = Path(__file__).resolve().parent
SIZE, SCALE = 1024, 2
rng = random.Random(8673)
canvas = Image.new('RGBA', (SIZE * SCALE, SIZE * SCALE))


def xy(points):
    return [(round(x * SCALE), round(y * SCALE)) for x, y in points]


def line(draw, points, color, width=1):
    draw.line(xy(points), fill=color, width=max(1, round(width * SCALE)), joint='curve')


def ellipse(draw, box, fill, outline=None, width=1):
    draw.ellipse(tuple(round(v * SCALE) for v in box), fill=fill, outline=outline, width=max(1, round(width * SCALE)))


def polygon(draw, points, fill, outline=None, width=1):
    draw.polygon(xy(points), fill=fill)
    if outline:
        line(draw, points + [points[0]], outline, width)


def plate_shape(x, y):
    return [(x + 24, y), (x + 540, y), (x + 564, y + 24),
            (x + 564, y + 134), (x + 368, y + 134), (x + 368, y + 625),
            (x + 344, y + 649), (x + 210, y + 649), (x + 186, y + 625),
            (x + 186, y + 134), (x, y + 134), (x, y + 24)]


def trace(draw, points, color, width=1.4):
    line(draw, points, '#101d22', width + 2.2)
    line(draw, points, color, width)


def circuits(draw, x, y, color):
    # Random return loops join the common rails, rather than isolated motifs.
    rail = y + 114
    trace(draw, [(x + 10, rail), (x + 552, rail)], color, 2.4)
    trace(draw, [(x + 198, rail), (x + 198, y + 633)], color, 2.2)
    trace(draw, [(x + 353, rail), (x + 353, y + 633), (x + 198, y + 633)], color, 2)
    for _ in range(52):
        a = x + rng.randint(15, 501)
        b = min(x + 551, a + rng.randint(16, 101))
        top = y + rng.randint(12, 100)
        c = min(11, (b - a) / 3)
        points = [(a, rail), (a, top + c), (a + c, top),
                  (b - c, top), (b, top + c), (b, rail), (a, rail)]
        trace(draw, points, color, rng.choice([0.85, 1.1, 1.5]))
        if rng.random() < .42:
            ellipse(draw, (a - 2, rail - 2, a + 2, rail + 2), '#dfd2a5')
    for _ in range(69):
        start = y + rng.randint(144, 597)
        bottom = min(y + 628, start + rng.randint(16, 92))
        right = x + rng.randint(222, 348)
        c = min(10, (bottom - start) / 3)
        points = [(x + 198, start), (right - c, start), (right, start + c),
                  (right, bottom - c), (right - c, bottom), (x + 198, bottom), (x + 198, start)]
        trace(draw, points, color, rng.choice([.8, 1.1, 1.4]))
        if rng.random() < .5:
            trace(draw, [(right, start + c), (x + 353, start + c)], color, .9)
    for _ in range(34):
        u = x + rng.randint(22, 536)
        v = y + rng.randint(23, 108)
        ellipse(draw, (u - 2.6, v - 2.6, u + 2.6, v + 2.6), '#3e3020', color, .8)


def gear(cx, cy, radius, teeth, wear):
    phase = rng.random() * math.tau
    points = []
    for k in range(teeth * 4):
        angle = phase + k * math.tau / (teeth * 4)
        r = radius if k % 4 in (0, 1) else radius * .86
        points.append((cx + math.cos(angle) * r, cy + math.sin(angle) * r))
    shadow = Image.new('RGBA', canvas.size)
    polygon(ImageDraw.Draw(shadow), [(x + 9, y + 20) for x, y in points], (0, 0, 0, 220))
    canvas.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(7 * SCALE)))
    draw = ImageDraw.Draw(canvas)
    depth = max(11, int(radius * .20))
    for z in range(depth, 0, -1):
        polygon(draw, [(x + z * .32, y + z) for x, y in points],
                (91 + z * 2, 63 + z, 29 + z // 2, 255))
    face = Image.new('RGBA', canvas.size)
    fd = ImageDraw.Draw(face)
    for yy in range(round((cy - radius) * SCALE), round((cy + radius) * SCALE) + 1):
        t = (yy / SCALE - cy + radius) / (2 * radius)
        fd.line((0, yy, SIZE * SCALE, yy), fill=(int(231 - 94 * t), int(190 - 94 * t), int(115 - 66 * t), 255))
    mask = Image.new('L', canvas.size)
    polygon(ImageDraw.Draw(mask), points, 255)
    face.putalpha(mask)
    canvas.alpha_composite(face)
    draw = ImageDraw.Draw(canvas)
    # Light-facing bevels and dark opposite bevels give the teeth physical depth.
    for a, b in zip(points, points[1:] + points[:1]):
        midy = (a[1] + b[1]) / 2
        line(draw, [a, b], '#f5d99e' if midy < cy else '#715025', 2)
    ellipse(draw, (cx - radius * .72, cy - radius * .72, cx + radius * .72, cy + radius * .72), '#6e502a', '#f0cd87', 2.2)
    ellipse(draw, (cx - radius * .62, cy - radius * .62, cx + radius * .62, cy + radius * .62), '#101b22', '#986e33', 3)
    spoke_count = rng.choice([5, 6, 7])
    for k in range(spoke_count):
        a = phase + k * math.tau / spoke_count
        v = [(cx + math.cos(a) * radius * .17, cy + math.sin(a) * radius * .17),
             (cx + math.cos(a) * radius * .65, cy + math.sin(a) * radius * .65)]
        line(draw, [(x + 2, y + 3) for x, y in v], '#6d4d26', radius * .15)
        line(draw, v, '#c39b56', radius * .13)
        line(draw, [(x - 1.5, y - 1.5) for x, y in v], '#ebcd8a', 1.8)
    ellipse(draw, (cx - radius * .25, cy - radius * .25, cx + radius * .25, cy + radius * .25), '#b58e4a', '#ffe3ac', 2)
    ellipse(draw, (cx - radius * .14, cy - radius * .14, cx + radius * .14, cy + radius * .14), '#18242b', '#7f5b29', 2)
    ellipse(draw, (cx - radius * .08, cy - radius * .08, cx + radius * .08, cy + radius * .08), '#73828b', '#c3cccf', 1)
    for _ in range(wear * 14):
        a = rng.random() * math.tau
        r = rng.uniform(.74, .87) * radius
        xx, yy = cx + math.cos(a) * r, cy + math.sin(a) * r
        line(draw, [(xx, yy), (xx + rng.randint(4, 11), yy - 2)], '#f3ddb6', .8)


d = ImageDraw.Draw(canvas)
d.rounded_rectangle((64, 64, 1984, 1984), radius=370, fill='#0b1016', outline='#34414b', width=10)
for _ in range(1800):
    xx, yy = rng.randint(64, 960), rng.randint(64, 960)
    line(d, [(xx, yy), (xx + rng.randint(1, 8), yy)], (82, 98, 107, 28), .6)
chassis_mask = Image.new('L', canvas.size)
ImageDraw.Draw(chassis_mask).rounded_rectangle((64, 64, 1984, 1984), radius=370, fill=255)
canvas.putalpha(chassis_mask)

# Independently composed layouts prevent the repeated pair of top gears.
layouts = [
    [(48, 57, 76), (290, 26, 38), (470, 76, 57), (258, 230, 74), (331, 342, 54), (252, 476, 83)],
    [(21, 105, 43), (170, 37, 68), (510, 98, 36), (302, 201, 61), (247, 335, 77), (335, 460, 48), (272, 573, 40)],
    [(78, 88, 67), (319, 63, 30), (500, 41, 91), (243, 219, 77), (346, 305, 43), (278, 422, 87), (353, 517, 40), (242, 586, 53)],
]
for i in range(3):
    x, y, wear = 130 + i * 76, 165 + i * 90, 2 - i
    points = plate_shape(x, y)
    shadow = Image.new('RGBA', canvas.size)
    polygon(ImageDraw.Draw(shadow), [(a + 15, b + 27) for a, b in points], (0, 0, 0, 230))
    canvas.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(12 * SCALE)))
    d = ImageDraw.Draw(canvas)
    for depth in range(24, 0, -1):
        polygon(d, [(a + depth * .55, b + depth) for a, b in points], (25 + depth, 31 + depth, 37 + depth, 255))
    plate = Image.new('RGBA', canvas.size)
    pd = ImageDraw.Draw(plate)
    base = [66, 104, 163][i]
    for yy in range(y * SCALE, (y + 650) * SCALE):
        v = int(base * (1 - .35 * (yy / SCALE - y) / 650))
        pd.line((0, yy, SIZE * SCALE, yy), fill=(v, v + 5, v + 9, 255))
    for _ in range(1300):
        a, b = rng.randint(x, x + 564), rng.randint(y, y + 649)
        line(pd, [(a, b), (a + rng.randint(6, 55), b)], (218, 227, 230, rng.randint(8, 24)), .55)
    circuits(pd, x, y, ['#a18450', '#c3a269', '#e0bd7d'][i])
    for _ in range(wear * 155):
        a, b, length = rng.randint(x, x + 564), rng.randint(y, y + 649), rng.randint(7, 44)
        line(pd, [(a, b), (a + length, b - 5)], '#131b20', rng.choice([.8, 1.2, 1.8]))
        line(pd, [(a, b + 1.5), (a + length, b - 3.5)], '#bbc2c2', .6)
    line(pd, points + [points[0]], '#19262d', 8)
    line(pd, [(x + 25, y + 4), (x + 539, y + 4), (x + 559, y + 25)], ['#828d91', '#b8c1c4', '#edf1ee'][i], 4)
    for a, b in [(x + 26, y + 113), (x + 540, y + 112), (x + 214, y + 620), (x + 344, y + 620)]:
        ellipse(pd, (a - 5, b - 5, a + 5, b + 5), '#263039', '#aeb8bd', 1.3)
        line(pd, [(a - 2, b + 2), (a + 2, b - 2)], '#0b1319', 1)
    mask = Image.new('L', canvas.size)
    polygon(ImageDraw.Draw(mask), points, 255)
    plate.putalpha(mask)
    canvas.alpha_composite(plate)
    for a, b, r in layouts[i]:
        gear(x + a + rng.randint(-5, 5), y + b + rng.randint(-5, 5), r, max(12, round(r / 3.6)), wear)

# Several closed cable bridges link the shared rails across the stacked plates.
d = ImageDraw.Draw(canvas)
for i, positions in enumerate([[363, 398], [170, 393, 433]]):
    x, y = 130 + i * 76, 165 + i * 90
    for off in positions:
        route = [(x + off, y + 114), (x + off, y + 140), (x + off + 18, y + 158),
                 (x + off + 60, y + 158), (x + off + 76, y + 174), (x + off + 76, y + 204),
                 (x + off + 62, y + 204), (x + off + 62, y + 181), (x + off + 42, y + 161),
                 (x + off - 10, y + 161), (x + off - 10, y + 114), (x + off, y + 114)]
        trace(d, route, '#d2b077', 1.5)

result = canvas.resize((SIZE, SIZE), Image.Resampling.LANCZOS)
result.save(OUT / 'TTT-heavy-brass-circuits.png', optimize=True)
result.save(OUT / 'TTT-heavy-brass-circuits.icns')
result.save(OUT / 'TTT-heavy-brass-circuits.ico', sizes=[(16, 16), (32, 32), (48, 48), (128, 128), (256, 256)])
for size in [64, 128, 256, 512]:
    result.resize((size, size), Image.Resampling.LANCZOS).save(OUT / f'TTT-heavy-brass-circuits-{size}.png', optimize=True)
assert result.size == (1024, 1024)
assert result.getpixel((0, 0))[3] == 0
print(OUT / 'TTT-heavy-brass-circuits.png')
