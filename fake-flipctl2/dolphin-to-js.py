#!/usr/bin/env python3
"""Dolphin pictures exported from the Flipper One Figma file -> js/dolphin_sprites.js

Figma renders transparent parts in its canvas grey (50,50,50). That grey is
flood-filled from the edges and becomes the outside: it gives the silhouette
(drawn first, so the dolphin hides what is under it) and turns white in the
6-bit grey sprite (white = nothing drawn). Usage:

    python3 dolphin-to-js.py <folder with the PNGs> > js/dolphin_sprites.js

PNGs: talk_closed.png, talk_open.png (the advice portrait, 256x144 frames),
hi.png (full screen), wave1.png, wave2.png (148x113).
"""
import sys
from PIL import Image, ImageDraw

BG, OUT = (50, 50, 50), (255, 0, 255)


def cut(path, keep_white=False):
    im = Image.open(path).convert('RGB')
    w, h = im.size
    if not keep_white:
        for x in range(w):
            for y in (0, h - 1):
                if im.getpixel((x, y)) == BG:
                    ImageDraw.floodfill(im, (x, y), OUT, thresh=0)
        for y in range(h):
            for x in (0, w - 1):
                if im.getpixel((x, y)) == BG:
                    ImageDraw.floodfill(im, (x, y), OUT, thresh=0)
    return im


def sprite(im, box, mask=True, top=0):
    """6-bit grey data, and the silhouette as [row, from, to] runs, for the part in box."""
    im = im.crop(box)
    w, h = im.size
    grey, runs = [], []
    for y in range(h):
        start = None
        for x in range(w + 1):
            p = im.getpixel((x, y)) if x < w else OUT
            inside = p != OUT and (y + box[1] >= top)
            if x < w:
                grey.append(63 if not inside else (sum(p) // 3) >> 2)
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
    out = {'w': w, 'h': h, 'x': box[0], 'y': box[1], 'bitsPerPixel': 6, 'grayscale': True}
    return out, data, runs if mask else None


def bbox(im, white_is_empty=False):
    w, h = im.size
    xs, ys = [], []
    for y in range(h):
        for x in range(w):
            p = im.getpixel((x, y))
            if p != OUT and not (white_is_empty and sum(p) >= 760):
                xs.append(x)
                ys.append(y)
    return min(xs), min(ys), max(xs) + 1, max(ys) + 1


def emit(name, s, data, runs):
    print('    %s: {' % name)
    print('        w: %d, h: %d, x: %d, y: %d, bitsPerPixel: 6, grayscale: true,' % (s['w'], s['h'], s['x'], s['y']))
    if runs is not None:
        print('        mask: %s,' % ','.join(str(v) for r in runs for v in r).join(('[', ']')))
    print('        d: [')
    for i in range(0, len(data), 24):
        print('            ' + ','.join('0x%02x' % b for b in data[i:i + 24]) + ',')
    print('        ]')
    print('    },')


def main(folder):
    print('// Made by dolphin-to-js.py from the Flipper One Figma file (Dolphin page). Do not edit.')
    print('// x, y: where the picture sits on the 256x144 screen in the design; mask: [row, from, to, ...]')
    print('var DolphinSprites = {')
    for name in ('talk_closed', 'talk_open'):
        im = cut('%s/%s.png' % (folder, name))
        emit(name, *sprite(im, bbox(im)))
    hi = cut('%s/hi.png' % folder, keep_white=True)
    # Below the status bar (13 px) only; the white page is empty.
    w, h = hi.size
    for y in range(13):
        for x in range(w):
            hi.putpixel((x, y), (255, 255, 255))
    emit('hi', *sprite(hi, bbox(hi, white_is_empty=True), mask=False))
    for name in ('wave1', 'wave2'):
        im = cut('%s/%s.png' % (folder, name))
        emit(name, *sprite(im, bbox(im)))
    print('};')


if __name__ == '__main__':
    main(sys.argv[1])
