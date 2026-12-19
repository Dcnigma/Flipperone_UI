#!/usr/bin/env python3
"""The "Desktop mode" screens (Flipper One Figma, v004: "Plug in Display
Port" and the smiling monitor) -> js/hdmi_sprites.js

The picture is a screenshot of the Figma section at about 2.3x, so each
screen is sampled back to 256x144. The text is left out (the UI draws its
own, in its own fonts); the pictures are 6-bit grey, darkness measured
against the orange background, so they shade the UI's own amber.
Usage:

    python3 hdmi-to-js.py <screenshot.png> > js/hdmi_sprites.js
"""
import sys
from PIL import Image

PLUG_SCREEN = (35, 115, 623, 445)      # v004 left screen in the screenshot
TV_SCREEN = (676, 115, 1263, 445)      # v004 right screen
PLUG = (0, 14, 256, 144)               # device and cable, below the status bar
PLUG_TEXT = (106, 26, 256, 68)         # "Plug in Display Port" + "Waiting..."
TV = (60, 48, 196, 144)                # the monitor with the face


def screen(im, box):
    x0, y0, x1, y1 = box
    sx, sy = (x1 - x0) / 256, (y1 - y0) / 144
    out = Image.new('RGB', (256, 144))
    for j in range(144):
        for i in range(256):
            out.putpixel((i, j), im.getpixel((int(x0 + (i + .5) * sx), int(y0 + (j + .5) * sy))))
    return out


def lum(p):
    return 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2]


def encode(im, box, blank=None):
    """6-bit grey: 63 = background (not drawn), 0 = black."""
    bg = lum(im.getpixel((box[2] - 2, box[3] - 2)))
    crop = im.crop(box)
    w, h = crop.size
    grey = []
    for y in range(h):
        for x in range(w):
            gx, gy = x + box[0], y + box[1]
            if blank and blank[0] <= gx < blank[2] and blank[1] <= gy < blank[3]:
                grey.append(63)
                continue
            g = int(63 * min(1.0, lum(crop.getpixel((x, y))) / bg))
            grey.append(63 if g >= 59 else g)          # sampling noise near the background
    data = []
    for y in range(h):
        row = grey[y * w:(y + 1) * w] + [63] * 3
        for x in range(0, w, 4):
            a, b, c, d = row[x:x + 4]
            data += [(a << 2 | b >> 4) & 255, ((b & 15) << 4 | c >> 2) & 255, ((c & 3) << 6 | d) & 255]
    return {'w': w, 'h': h, 'x': box[0], 'y': box[1]}, data


def emit(name, s, data):
    print('    %s: {' % name)
    print('        w: %d, h: %d, x: %d, y: %d, bitsPerPixel: 6, grayscale: true,' % (s['w'], s['h'], s['x'], s['y']))
    print('        d: [')
    for i in range(0, len(data), 24):
        print('            ' + ','.join(str(v) for v in data[i:i + 24]) + ',')
    print('        ]')
    print('    },')


def main():
    im = Image.open(sys.argv[1]).convert('RGB')
    print('// Made by hdmi-to-js.py from the Flipper One Figma file (Desktop mode, v004). Do not edit.')
    print('// x, y: where the picture sits on the 256x144 screen.')
    print('var HdmiSprites = {')
    emit('plug', *encode(screen(im, PLUG_SCREEN), PLUG, PLUG_TEXT))
    emit('tv', *encode(screen(im, TV_SCREEN), TV))
    print('};')


if __name__ == '__main__':
    main()
