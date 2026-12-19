/**
 * HdmiWaitScene: before a system that only shows on HDMI (the TV Media
 * Box, LibreELEC: its kernel has no driver for this device's DSI screen)
 * the Boot menu asks for a TV first.
 *
 *   no HDMI  -> "Plug in HDMI / Waiting for connection" (Figma Desktop
 *               mode v004, left), polling /api/hdmi every second
 *   HDMI     -> the smiling monitor with the title (v004, right), then
 *               onReady() after a moment: the Boot menu starts the system
 *
 * back closes it (the Boot menu stays). Pictures: js/hdmi_sprites.js.
 */
var HdmiWaitScene = (function() {
    var POLL_MS = 1000, SHOW_MS = 1800;

    function HdmiWaitScene(sceneManager, title, onReady) {
        this.sceneManager = sceneManager;
        this._title   = title;
        this._onReady = onReady;
        this._hdmi    = null;      // null until the first answer
        this._since   = 0;         // when HDMI was found
        this._started = false;
        this._error   = '';
    }

    HdmiWaitScene.prototype.enter = function() {
        var self = this;
        this._poll();
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };

    HdmiWaitScene.prototype.exit = function() {
        clearInterval(this._timer);
        clearTimeout(this._go);
        this._timer = this._go = null;
    };

    HdmiWaitScene.prototype._poll = function() {
        var self = this;
        if (this._started) return;
        fetch('/api/hdmi', { cache: 'no-store' })
            .then(function(r) { return r.json(); })
            .then(function(d) {
                if (!self._timer || self._started) return;
                var was = self._hdmi;
                self._hdmi = !!(d && d.connected);
                if (self._hdmi && !was) {
                    self._since = Date.now();
                    clearTimeout(self._go);
                    self._go = setTimeout(function() {
                        if (!self._hdmi || !self._timer) return;
                        self._started = true;
                        clearInterval(self._timer);
                        if (self._onReady) self._onReady(self);
                        if (window.requestRender) window.requestRender();
                    }, SHOW_MS);
                } else if (!self._hdmi) {
                    clearTimeout(self._go);    // unplugged again before it started
                }
                if (window.requestRender) window.requestRender();
            })
            .catch(function() {});
    };

    // Called by the Boot menu when starting failed: wait for a new try.
    HdmiWaitScene.prototype.fail = function(error) {
        this._error = error || 'Could not start';
        this._started = false;
        if (window.requestRender) window.requestRender();
    };

    HdmiWaitScene.prototype.handleInput = function(action) {
        if (action === 'back') return 'pop';
        if ((action === 'ok' || action === 'run') && this._error && this._hdmi) {
            // Try again after an error.
            var self = this;
            this._error = '';
            this._started = true;
            if (this._onReady) this._onReady(this);
            return null;
        }
        return null;
    };

    HdmiWaitScene.prototype.handleTap = function() { return false; };

    HdmiWaitScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, B = Born2bSportyV2Medium;
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        var H = typeof HdmiSprites !== 'undefined' ? HdmiSprites : null;

        if (!this._hdmi) {
            // v004 left: the device with the cable waiting for a plug.
            if (H) canvas.drawSprite(H.plug, H.plug.x, H.plug.y, '#000');
            B.draw(ctx, 'Plug in HDMI', 112, 30, '#000');
            F.draw(ctx, this._hdmi === null ? 'Checking...' : 'Waiting for connection', 112, 45, '#000');
            return;
        }

        // v004 right: the title and the smiling monitor.
        var w = B.textWidth(this._title, 2);
        B.draw(ctx, this._title, Math.round((canvas.w - w) / 2), 17, '#000', 2);
        if (H) canvas.drawSprite(H.tv, H.tv.x, H.tv.y, '#000');
        if (this._error) {
            var e = this._error + ' - ok: try again';
            F.draw(ctx, e, Math.round((canvas.w - F.textWidth(e)) / 2), 131, '#000');
        }
    };

    return HdmiWaitScene;
})();
