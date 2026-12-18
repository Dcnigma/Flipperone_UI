#!/usr/bin/env python3
"""The dolphin in a glass jar (Flipper One Figma, "Home screen" section,
linux_desktop_v002 mockup, node 7172:260536) -> js/jar_sprites.js

That mockup is a picture of three screens at about 2.23x, so the first screen
is sampled back to 256x144 here. In it the jar sits at the same place as in
the 1:1 frame "Linux home screen idea" (102,52 to 142,132). The dolphin is
cut out on its own so the home screen can let it float. Usage:

    python3 jar-to-js.py <mockup.png> > js/jar_sprites.js
"""
import sys
from PIL import Image, ImageDraw

SCREEN = (22, 83, 593, 406)          # first screen inside the mockup picture
JAR = (99, 50, 145, 134)             # jar box on the 256x144 screen
FISH = (104, 74, 142, 114)           # the dolphin, inside the jar
OUT = (255, 0, 255)


def screen(path):
    im = Image.open(path).convert('RGB')
    x0, y0, x1, y1 = SCREEN
    sx, sy = (x1 - x0) / 256, (y1 - y0) / 144
    out = Image.new('RGB', (256, 144))
    for j in range(144):
        for i in range(256):
            out.putpixel((i, j), im.getpixel((int(x0 + (i + .5) * sx), int(y0 + (j + .5) * sy))))
    return out


def light(p):
    return sum(p) >= 690


def encode(im, box, mask):
    """6-bit grey (white = nothing drawn) and, if mask, the silhouette as [row, from, to] runs."""
    im = im.crop(box)
    w, h = im.size
    if mask:
        # Light pixels reachable from the edges are outside the dolphin.
        for x in range(w):
            for y in range(h):
                if (x in (0, w - 1) or y in (0, h - 1)) and light(im.getpixel((x, y))) and im.getpixel((x, y)) != OUT:
                    ImageDraw.floodfill(im, (x, y), OUT, thresh=60)
    grey, runs = [], []
    for y in range(h):
        start = None
        for x in range(w + 1):
            p = im.getpixel((x, y)) if x < w else OUT
            inside = p != OUT
            if x < w:
                g = 63 if not inside else (sum(p) // 3) >> 2
                grey.append(63 if g >= 60 else g)          # sampling noise near white
            if inside and start is None:
                start = x
            elif not inside and start is not None:
                runs.append([y, start, x])
                start = None
    data = []
    for y in range(h):
        row = grey[y * w:(y + 1) * w] + [63] * 3
        for x in range(0, w, 4):
            a, b, c, d = row[x:x + 4]
            data += [(a << 2 | b >> 4) & 255, ((b & 15) << 4 | c >> 2) & 255, ((c & 3) << 6 | d) & 255]
    return {'w': w, 'h': h, 'x': box[0], 'y': box[1]}, data, runs if mask else None


def emit(name, s, data, runs):
    print('    %s: {' % name)
    print('        w: %d, h: %d, x: %d, y: %d, bitsPerPixel: 6, grayscale: true,' % (s['w'], s['h'], s['x'], s['y']))
    if runs is not None:
        print('        mask: [%s],' % ','.join(str(v) for r in runs for v in r))
    print('        d: [')
    for i in range(0, len(data), 24):
        print('            ' + ','.join(str(v) for v in data[i:i + 24]) + ',')
    print('        ]')
    print('    },')


def main():
    im = screen(sys.argv[1])
    fish = encode(im, FISH, True)
    empty = im.copy()
    ImageDraw.Draw(empty).rectangle((FISH[0], FISH[1], FISH[2] - 1, FISH[3] - 1), fill=(255, 255, 255))
    print('// Made by jar-to-js.py from the Flipper One Figma file (Home screen). Do not edit.')
    print('// x, y: where the picture sits on the 256x144 screen; mask: [row, from, to, ...]')
    print('var JarSprites = {')
    emit('jar', *encode(empty, JAR, False))
    emit('dolphin', *fish)
    print('};')


main()
