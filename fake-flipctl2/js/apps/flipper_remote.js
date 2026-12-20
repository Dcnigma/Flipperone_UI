/**
 * FlipperRemoteScene
 *
 * Live screen of a Flipper Zero on USB at twice its size, controlled with
 * the same buttons: arrows, OK and Back, including long presses. Because
 * Back belongs to the Flipper, L1 (esc) leaves this app. Without a Flipper,
 * Back leaves as usual.
 */
var FlipperRemoteScene = (function() {
    var W = 128, H = 64, SCREEN_Y = 14;
    // Same timing as the Flipper's own buttons.
    var LONG_MS = 300, REPEAT_MS = 150, CHECK_MS = 15;
    var OPPOSITE = { up: 'down', down: 'up', left: 'right', right: 'left' };
    var KEYS = { up: 1, down: 1, left: 1, right: 1, ok: 1, back: 1 };

    var ICON = Icons.fromBits({ w: 14, h: 14, d: [
        0x00, 0x00, 0x00, 0x00, 0x7F, 0xF8, 0x80, 0x04, 0xBE, 0x24, 0xA2, 0x54, 0xA2, 0x8C,
        0xA2, 0x54, 0xBE, 0x24, 0x80, 0x04, 0x7F, 0xF8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
    ] });

    function FlipperRemoteScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Flipper remote';
        this.breadcrumbTitle = 'Flipper remote';
        this._isApp   = true;
        this._name    = '';
        this._live    = false;
        this._flip    = false;
        this._message = 'Connecting...';
        this._held    = {};      // key -> { sent, since, next, long }
        this._queue   = Promise.resolve();
        this._screen  = document.createElement('canvas');
        this._screen.width  = W;
        this._screen.height = H;
    }
    FlipperRemoteScene.ICON = ICON;

    function repaint() { if (window.requestRender) window.requestRender(); }

    FlipperRemoteScene.prototype.enter = function() {
        var self = this;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new FlipperRemoteScene(sm); });
        }
        this._es = new EventSource('/api/flipper/stream');
        this._es.onmessage = function(e) { self._onMessage(JSON.parse(e.data)); };
        this._es.onerror = function() { self._lost('No connection to server'); };
        this._timer = setInterval(function() { self._checkHeld(); }, CHECK_MS);
    };

    FlipperRemoteScene.prototype.exit = function() {
        this._releaseAll();
        if (this._es) { this._es.close(); this._es = null; }
        clearInterval(this._timer);
        var el = document.getElementById('screen');
        if (el && window._lastRenderedScene === this && typeof RunningApps !== 'undefined') {
            var snap = document.createElement('canvas');
            snap.width = el.width;
            snap.height = el.height;
            snap.getContext('2d').drawImage(el, 0, 0);
            RunningApps.setSnapshot(this.displayName, snap);
        }
    };

    FlipperRemoteScene.prototype._lost = function(message) {
        this._live = false;
        this._held = {};
        this._message = message;
        repaint();
    };

    FlipperRemoteScene.prototype._onMessage = function(m) {
        if (m.error) { this._lost(m.error); return; }
        if (m.name) this._name = m.name;
        if (!m.frame) return;
        // 8 rows of 128 bytes; each byte is 8 pixels downwards, top first.
        var bytes = atob(m.frame), ctx = this._screen.getContext('2d');
        var px = ctx.createImageData(W, H);
        for (var y = 0; y < H; y++) {
            for (var x = 0; x < W; x++) {
                if (bytes.charCodeAt((y >> 3) * W + x) >> (y & 7) & 1) {
                    // Left-handed mode turns the picture upside down.
                    var at = m.flip ? (H - 1 - y) * W + (W - 1 - x) : y * W + x;
                    px.data[at * 4 + 3] = 255;
                }
            }
        }
        ctx.putImageData(px, 0, 0);
        this._flip = m.flip;
        this._live = true;
        repaint();
    };

    // One request at a time, so presses cannot overtake each other.
    FlipperRemoteScene.prototype._send = function(events) {
        this._queue = this._queue.then(function() {
            return fetch('/api/flipper/input', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(events)
            });
        }).catch(function() {});
    };

    FlipperRemoteScene.prototype._checkHeld = function() {
        var now = Date.now();
        for (var k in this._held) {
            var h = this._held[k];
            if (!window.input.isHeld(k)) {
                this._send(h.long ? [[h.sent, 'release']] : [[h.sent, 'short'], [h.sent, 'release']]);
                delete this._held[k];
            } else if (now >= h.next) {
                this._send([[h.sent, h.long ? 'repeat' : 'long']]);
                h.long = true;
                h.next = now + REPEAT_MS;
            }
        }
    };
    FlipperRemoteScene.prototype._releaseAll = function() {
        for (var k in this._held) this._send([[this._held[k].sent, 'release']]);
        this._held = {};
    };

    FlipperRemoteScene.prototype.handleInput = function(action) {
        if (action === 'esc' || (action === 'back' && !this._live)) return 'pop';
        // Repeats from holding a button arrive here too; _checkHeld does those.
        if (!this._live || !KEYS[action] || this._held[action]) return;
        var key = this._flip && OPPOSITE[action] || action;
        this._held[action] = { sent: key, long: false, next: Date.now() + LONG_MS };
        this._send([[key, 'press']]);
    };

    // Touchscreen: the Flipper screen is a d-pad, the middle is OK; the top bar closes (render).
    FlipperRemoteScene.prototype.handleTap = function(x, y) {
        var dx = x - W, dy = y - (SCREEN_Y + H);
        if (!this._live) return true;
        this.handleInput(Math.abs(dx) < 48 && Math.abs(dy) < 28 ? 'ok'
            : Math.abs(dx) > Math.abs(dy) * 2 ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'up' : 'down'));
        return true;
    };

    FlipperRemoteScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16;
        function centred(t, y, c) { F.draw(ctx, t, Math.floor((canvas.w - F.textWidth(t)) / 2), y, c); }
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        if (!this._live) {
            // Until the Flipper's screen shows (it then fills the whole page).
            UI.drawAppTitle(canvas, ICON, 'Flipper remote');
            centred(this._message, 62, '#000');
            if (/No Flipper/.test(this._message)) centred('Connect it with a USB data cable', 78, '#000');
            return;
        }
        // The Flipper's screen at double size fills all but the top 14 px:
        // there the grey title bar, in place of the status bar.
        canvas.drawRect(0, 0, canvas.w, SCREEN_Y, '#D9D9D9');
        canvas.drawSprite(ICON, 2, 0, '#000');
        Born2bSportyV2Medium.draw(ctx, 'Flipper remote', 18, 1, '#000');
        var info = this._name + '  L1 = close';
        F.draw(ctx, info, canvas.w - 4 - F.textWidth(info), 1, '#000');
        Touch.add(0, 0, canvas.w, SCREEN_Y, 'esc');   // the status bar would send Back to the Flipper
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(this._screen, 0, SCREEN_Y, W * 2, H * 2);
    };

    return FlipperRemoteScene;
})();
