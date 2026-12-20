/**
 * SubGhzAlertsScene: pick saved signals (.sub files from Read) to watch
 * for; when one is received again the dolphin says so, in whatever app is
 * open (AlertsWatch below). Receive only. One receiver, shared with
 * Sensors, also with this app closed, as long as something is watched: on
 * the frequencies of all ticked signals, hopping between them when there
 * are more (and 433.92 MHz while Sensors is in use).
 *
 * Up/down picks a file, OK watches it or stops, Clear empties the history.
 */
var SubGhzAlertsScene = (function() {
    var POLL_MS = 2000, BG = '#ffab3d', ROW_H = 13, LIST_Y = 44, ROWS = 6;

    function repaint() { if (window.requestRender) window.requestRender(); }

    function SubGhzAlertsScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Sub-GHz alerts';
        this.breadcrumbTitle = 'Alerts';
        this._isApp  = true;
        this._state  = null;
        this._error  = 'Starting...';
        this._sel    = 0;
        this._busy   = null;     // file being read
        this._note   = null;
        this._noteAt = 0;
        this._watchBtn = new UI.MiddleButton('Watch', 1, 48, 4, 'edit');
        this._clearBtn = new UI.MiddleButton('Clear', 3, 48, 4, 'del');
    }

    SubGhzAlertsScene.prototype.enter = function() {
        var self = this;
        this._poll();
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };
    SubGhzAlertsScene.prototype.exit = function() { clearInterval(this._timer); };

    SubGhzAlertsScene.prototype._poll = function() {
        var self = this;
        fetch('/api/alerts', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(s) {
            self._state = s;
            self._error = null;
            self._sel = Math.min(self._sel, Math.max(0, s.files.length - 1));
            repaint();
        }).catch(function() { self._error = 'No connection to server'; repaint(); });
    };
    SubGhzAlertsScene.prototype._say = function(text) {
        this._note = text;
        this._noteAt = Date.now();
        var self = this;
        setTimeout(function() { repaint(); }, 3100);
        repaint();
    };

    SubGhzAlertsScene.prototype._toggle = function() {
        var self = this, f = this._state && this._state.files[this._sel];
        if (!f || this._busy) return;
        this._busy = f.file;
        fetch('/api/alerts/watch', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file: f.file, on: !f.watched })
        }).then(function(r) { return r.json(); }).then(function(r) {
            self._busy = null;
            if (!r.success) self._say(r.error);
            else self._say(f.watched ? 'No longer watched' : 'Watching: I will tell you when I hear it');
            self._poll();
        }).catch(function() { self._busy = null; self._say('No connection to server'); });
        repaint();
    };

    SubGhzAlertsScene.prototype.handleInput = function(action) {
        var n = this._state ? this._state.files.length : 0;
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'up' && n) this._sel = (this._sel - 1 + n) % n;
        else if (action === 'down' && n) this._sel = (this._sel + 1) % n;
        else if (action === 'ok' || action === 'edit') this._toggle();
        else if (action === 'del') {
            var self = this;
            fetch('/api/alerts/clear', { method: 'POST' }).then(function() { self._say('History cleared'); self._poll(); });
        }
        repaint();
    };

    // Touchscreen: a tap on a row picks it, a tap on the picked row watches it.
    SubGhzAlertsScene.prototype.handleTap = function(x, y) {
        if (!this._state || y < LIST_Y || y >= LIST_Y + ROWS * ROW_H) return true;
        var first = Math.max(0, this._sel - ROWS + 1);
        var i = first + Math.floor((y - LIST_Y) / ROW_H);
        if (i >= this._state.files.length) return true;
        if (i === this._sel) this._toggle();
        else this._sel = i;
        repaint();
        return true;
    };

    function ago(ms) {
        var s = Math.round(ms / 1000);
        if (s < 60) return s + ' s ago';
        if (s < 3600) return Math.floor(s / 60) + ' min ago';
        if (s < 86400) return Math.floor(s / 3600) + ' h ago';
        return Math.floor(s / 86400) + ' d ago';
    }

    SubGhzAlertsScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state, self = this;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function centred(t, y, c) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y, c); }

        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');
        UI.drawAppTitle(canvas, SubGhzScene.ICON, 'Alerts', s && !this._error ? s.files.filter(function(f) { return f.watched; }).length + ' watched' : '');
        if (this._error || !s) { centred(this._error || 'Starting...', 70); return; }

        var watched = s.files.filter(function(f) { return f.watched; }).length;
        var status = !watched ? 'Pick signals to watch for'
                   : s.error ? s.error
                   : s.paused ? 'Paused: Sub-GHz has the module'
                   : s.listening ? (s.listenMhz.length > 1 ? 'Hopping between ' : 'Listening on ')
                     + s.listenMhz.map(function(m) { return +(+m).toFixed(2); }).join(' + ') + ' MHz'
                   : 'Starting the receiver...';
        text(status, 4, 30);

        if (!s.files.length) {
            centred('No saved signals yet', 64);
            centred('Save one in Sub-GHz > Read first', 78);
        }
        var first = Math.max(0, this._sel - ROWS + 1), now = Date.now();
        s.files.slice(first, first + ROWS).forEach(function(f, k) {
            var i = first + k, y = LIST_Y + k * ROW_H, c = '#000';
            if (i === self._sel) {
                canvas.drawRect(0, y, canvas.w, ROW_H, '#000');
                c = BG;
            }
            // A box: filled when watched.
            canvas.drawFrame(4, y + 3, 7, 7, c);
            if (f.watched) canvas.drawRect(6, y + 5, 3, 3, c);
            text(self._busy === f.file ? 'Reading...' : f.file.replace(/\.sub$/, '').slice(0, 26), 15, y, c);
            var info = f.seen ? ago(now - f.seen) + (f.count > 1 ? ' ' + f.count + 'x' : '') : (f.watched ? 'not yet' : '');
            // Ticked, but the receiver is on another frequency now.
            if (f.watched && s.listening && !f.here) info = (+f.mhz).toFixed(2) + ' MHz: other MHz';
            if (info) right(info, 252, y, c);
        });

        if (this._note && Date.now() - this._noteAt < 3000) {
            canvas.drawRect(0, 115, canvas.w, 13, '#000');
            centred(this._note, 115, BG);
        }
        this._watchBtn.text = (s.files[this._sel] && s.files[this._sel].watched) ? 'Stop' : 'Watch';
        this._watchBtn.render(canvas);
        this._clearBtn.render(canvas);
    };

    return SubGhzAlertsScene;
})();

/**
 * AlertsWatch: in the background of the whole UI, asks the server every
 * few seconds whether a watched signal was received, and has the dolphin
 * say so on top of whatever is open. Old events at page load are skipped.
 */
var AlertsWatch = (function() {
    var POLL_MS = 2000, lastId = null, sm = null, shown = null;

    // One signal: its name and strength; again: how often; more: each with its count.
    function text(sh) {
        if (sh.order.length === 1) {
            var name = sh.order[0], n = sh.counts[name];
            return n === 1
                ? name + ' was just received' + (sh.rssi !== undefined && sh.rssi !== null ? ' (' + Math.round(sh.rssi) + ' dBm).' : '.')
                : name + ' was received ' + n + 'x, the last one just now.';
        }
        return 'Just received: ' + sh.order.map(function(nm) { return nm + ' ' + sh.counts[nm] + 'x'; }).join(', ') + '.';
    }

    // The scene manager: remembered from its first push (main.js keeps it private).
    var push = SceneManager.prototype.push;
    SceneManager.prototype.push = function() {
        sm = this;
        return push.apply(this, arguments);
    };

    function poll() {
        fetch('/api/alerts/events?since=' + (lastId === null ? 0 : lastId), { cache: 'no-store' })
            .then(function(r) { return r.json(); }).then(function(d) {
                if (lastId === null) { lastId = d.lastId; return; }
                lastId = d.lastId;
                if (!d.events.length || !sm || typeof Dolphin === 'undefined') return;
                // Still showing our message: count up in it instead of a new one.
                if (!shown || sm.current() !== shown.scene) shown = { scene: null, counts: {}, order: [], rssi: null };
                d.events.forEach(function(e) {
                    var name = e.name.replace(/_/g, ' ');
                    if (!shown.counts[name]) { shown.counts[name] = 0; shown.order.push(name); }
                    shown.counts[name]++;
                    shown.rssi = e.rssi;
                });
                var page = { title: 'I heard it!', text: text(shown), button: 'OK' };
                if (shown.scene) {
                    shown.scene._pages[0] = page;
                    shown.scene._pageAt = Date.now();      // says it again
                    if (window.requestRender) window.requestRender();
                } else {
                    Dolphin.say(sm, [page]);
                    if (sm.current() instanceof Dolphin.Scene) shown.scene = sm.current();
                }
            }).catch(function() {});
    }
    setInterval(poll, POLL_MS);
    poll();
    return { poll: poll };
})();
