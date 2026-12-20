/**
 * SubGhzRemoteScene: send a saved signal (.sub from Read) once, like the
 * Flipper Zero's Send: for your own fan, doorbell or LED strip. The server
 * sends only in the EU 433 MHz band (433.05-434.79 MHz, about 3 mW), AM
 * only and at most 5 s; other files are listed with the reason.
 *
 * Up/down picks a signal, OK (or Send, or a tap on the picked row) sends
 * it. Sending pauses Sensors and Alerts for a moment.
 */
var SubGhzRemoteScene = (function() {
    var BG = '#ffab3d', ROW_H = 13, LIST_Y = 44, ROWS = 6;

    function repaint() { if (window.requestRender) window.requestRender(); }

    function SubGhzRemoteScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Sub-GHz remote';
        this.breadcrumbTitle = 'Remote';
        this._isApp   = true;
        this._files   = null;
        this._error   = 'Starting...';
        this._sel     = 0;
        this._sending = null;     // file being sent
        this._note    = null;
        this._noteAt  = 0;
        this._sendBtn = new UI.MiddleButton('Send', 1, 48, 4, 'edit');
    }

    SubGhzRemoteScene.prototype.enter = function() { this._load(); };
    SubGhzRemoteScene.prototype.exit = function() {};

    SubGhzRemoteScene.prototype._load = function() {
        var self = this;
        fetch('/api/subghz/files', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(l) {
            self._files = l;
            self._error = null;
            self._sel = Math.min(self._sel, Math.max(0, l.length - 1));
            repaint();
        }).catch(function() { self._error = 'No connection to server'; repaint(); });
    };
    SubGhzRemoteScene.prototype._say = function(text) {
        this._note = text;
        this._noteAt = Date.now();
        setTimeout(repaint, 3100);
        repaint();
    };

    SubGhzRemoteScene.prototype._send = function() {
        var self = this, f = this._files && this._files[this._sel];
        if (!f || this._sending) return;
        if (!f.ok) { this._say(f.why === 'Not allowed here' ? 'Sending on ' + f.mhz + ' MHz is not allowed in the EU' : f.why); return; }
        this._sending = f.file;
        repaint();
        fetch('/api/subghz/send', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file: f.file })
        }).then(function(r) { return r.json(); }).then(function(r) {
            self._sending = null;
            self._say(r.success ? 'Sent (' + r.ms + ' ms)' : r.error);
        }).catch(function() { self._sending = null; self._say('No connection to server'); });
    };

    SubGhzRemoteScene.prototype.handleInput = function(action) {
        var n = this._files ? this._files.length : 0;
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'up' && n) this._sel = (this._sel - 1 + n) % n;
        else if (action === 'down' && n) this._sel = (this._sel + 1) % n;
        else if (action === 'ok' || action === 'edit') this._send();
        repaint();
    };

    // Touchscreen: a tap picks a row, a tap on the picked row sends it.
    SubGhzRemoteScene.prototype.handleTap = function(x, y) {
        if (!this._files || y < LIST_Y || y >= LIST_Y + ROWS * ROW_H) return true;
        var first = Math.max(0, this._sel - ROWS + 1);
        var i = first + Math.floor((y - LIST_Y) / ROW_H);
        if (i >= this._files.length) return true;
        if (i === this._sel) this._send();
        else this._sel = i;
        repaint();
        return true;
    };

    SubGhzRemoteScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, self = this, l = this._files;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function centred(t, y, c) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y, c); }

        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');
        UI.drawAppTitle(canvas, SubGhzScene.ICON, 'Remote', this._sending ? 'Sending...' : '');
        if (this._error || !l) { centred(this._error || 'Starting...', 70); return; }

        text('Send to your own devices only', 4, 30, '#613708');
        if (!l.length) {
            centred('No saved signals yet', 64);
            centred('Save one in Sub-GHz > Read first', 78);
        }
        var first = Math.max(0, this._sel - ROWS + 1);
        l.slice(first, first + ROWS).forEach(function(f, k) {
            var i = first + k, y = LIST_Y + k * ROW_H, c = f.ok ? '#000' : '#824704';
            if (i === self._sel) {
                canvas.drawRect(0, y, canvas.w, ROW_H, '#000');
                c = f.ok ? BG : '#c98a3e';
            }
            var name = f.file.replace(/\.sub$/, '');
            text((self._sending === f.file ? '> ' : '') + name.slice(0, 24), 4, y, c);
            right(f.ok ? (+f.mhz).toFixed(2) + ' MHz' : (f.mhz ? (+f.mhz).toFixed(0) + ' MHz: ' : '') + f.why, 252, y, c);
        });

        if (this._note && Date.now() - this._noteAt < 3000) {
            canvas.drawRect(0, 115, canvas.w, 13, '#000');
            centred(this._note, 115, BG);
        }
        this._sendBtn.disabled = !!this._sending;
        this._sendBtn.render(canvas);
    };

    return SubGhzRemoteScene;
})();
