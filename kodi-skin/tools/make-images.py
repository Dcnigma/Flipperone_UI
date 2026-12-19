#!/usr/bin/env python3
"""Draw the Flipper One skin's own images (needs PIL, as on the Pi):

    make-images.py <skin folder>

- media/flipper_logo.png: tools/flipper_logo_white.png in orange (the
  home screen's logo, in place of Kodi's).
- media/icons/sidemenu/youtube.png: play button in a rounded box, white
  on transparent like Estuary's side menu icons (95x95)."""
import os, sys
from PIL import Image, ImageDraw

SKIN = sys.argv[1]
TOP, BOTTOM = (255, 160, 0), (214, 84, 0)       # sampled from the mock-up

def logo():
    """The Flipper logo (tools/flipper_logo_white.png, white on transparent)
    in the mock-up's orange gradient."""
    src = Image.open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                  'flipper_logo_white.png')).convert('RGBA')
    src = src.crop(src.getbbox())
    mask = src.getchannel('A')
    grad = Image.new('RGB', src.size)
    gd = ImageDraw.Draw(grad)
    for y in range(src.size[1]):
        t = y / max(1, src.size[1] - 1)
        gd.line([(0, y), (src.size[0], y)], fill=tuple(round(a + (b - a) * t) for a, b in zip(TOP, BOTTOM)))
    out = grad.convert('RGBA'); out.putalpha(mask)
    out.save(os.path.join(SKIN, 'media', 'flipper_logo.png'))

def youtube():
    S, ss = 95, 8
    img = Image.new('LA', (S * ss, S * ss), (255, 0))
    d = ImageDraw.Draw(img)
    w = 5 * ss                                  # stroke like Estuary's icons
    d.rounded_rectangle([10 * ss, 22 * ss, 85 * ss, 73 * ss], radius=14 * ss, outline=(255, 255), width=w)
    d.polygon([(40 * ss, 35 * ss), (40 * ss, 60 * ss), (61 * ss, 47.5 * ss)], fill=(255, 255))
    img.resize((S, S), Image.LANCZOS).save(os.path.join(SKIN, 'media', 'icons', 'sidemenu', 'youtube.png'))

logo(); youtube()
print('ok')
