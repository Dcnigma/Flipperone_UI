#!/usr/bin/env python3
"""Remote for YouTube TV on the TV (the TV Media Box app's D-pad).

Started by server.js next to the YouTube browser. Reads one key name per
line on stdin (up, down, left, right, ok, back, playpause) and presses it
in the YouTube page over the browser's DevTools port, so the YouTube
window needs no focus: the Flipper UI keeps the controller.

    youtube-remote.py <devtools port>"""
import json, sys, time, urllib.request
import websocket

PORT = int(sys.argv[1])
KEYS = {   # name: (key, code, Windows key code)
    'up':        ('ArrowUp', 'ArrowUp', 38),
    'down':      ('ArrowDown', 'ArrowDown', 40),
    'left':      ('ArrowLeft', 'ArrowLeft', 37),
    'right':     ('ArrowRight', 'ArrowRight', 39),
    'ok':        ('Enter', 'Enter', 13),
    'back':      ('Escape', 'Escape', 27),
    'playpause': ('MediaPlayPause', 'MediaPlayPause', 179),
}
# The Pi decodes YouTube's video in software: 1440p VP9/AV1 takes over two
# cores and everything lags, 1080p H.264 still stutters. Offer YouTube only
# H.264 (as the h264ify extension does) up to 720p, and a 720p screen. Runs in the page before
# YouTube's own scripts.
LIGHT_VIDEO = r'''(function () {
  var MAXH = 720;
  var orig = MediaSource.isTypeSupported.bind(MediaSource);
  MediaSource.isTypeSupported = function (t) {
    if (/vp0?9|av01|vp8/i.test(t)) return false;
    var h = /height=(\d+)/.exec(t), w = /width=(\d+)/.exec(t);
    if (h && +h[1] > MAXH) return false;
    if (w && +w[1] > MAXH * 16 / 9) return false;
    return orig(t);
  };
  try {
    Object.defineProperty(screen, 'width', { get: function () { return 1280; } });
    Object.defineProperty(screen, 'height', { get: function () { return 720; } });
  } catch (e) {}
})();'''

ws = None
seq = 0

def connect():
    global ws
    for _ in range(60):
        try:
            tabs = json.load(urllib.request.urlopen('http://127.0.0.1:%d/json' % PORT, timeout=2))
            pages = [t for t in tabs if t.get('type') == 'page' and 'youtube.com' in t.get('url', '')]
            if pages:
                ws = websocket.create_connection(pages[0]['webSocketDebuggerUrl'],
                                                 timeout=5, suppress_origin=True)
                return True
        except Exception:
            pass
        time.sleep(0.5)
    return False

def send(method, params):
    global seq
    seq += 1
    ws.send(json.dumps({'id': seq, 'method': method, 'params': params}))
    while True:                       # wait for our answer, skip events
        r = json.loads(ws.recv())
        if r.get('id') == seq:
            return r

def press(name):
    key, code, vk = KEYS[name]
    base = {'key': key, 'code': code, 'windowsVirtualKeyCode': vk, 'nativeVirtualKeyCode': vk}
    send('Input.dispatchKeyEvent', dict(base, type='rawKeyDown'))
    send('Input.dispatchKeyEvent', dict(base, type='keyUp'))

def setup():
    """Lighter video in this page from now on: add the script, reload once."""
    if connect():
        try:
            send('Page.enable', {})
            send('Page.addScriptToEvaluateOnNewDocument', {'source': LIGHT_VIDEO})
            send('Runtime.evaluate', {'expression': LIGHT_VIDEO})   # this page too
            send('Page.reload', {'ignoreCache': False})
        except Exception:
            pass

setup()
for line in sys.stdin:
    name = line.strip()
    if name not in KEYS:
        continue
    for attempt in (1, 2):            # reconnect once if the page changed
        try:
            if ws is None and not connect():
                break
            press(name)
            break
        except Exception:
            try: ws.close()
            except Exception: pass
            ws = None
