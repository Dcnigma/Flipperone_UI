/**
 * RfidScene (Apps > NFC > RFID): a USB 125 kHz EM4100 reader (Velleman K8019)
 * through the server's /api/rfid stream (rfid_ctl.py). Tap a tag: its UID.
 * The reader also keeps its own access list (the cards that work its relay) -
 * the Cards view lists it; Add/Remove puts the tag on or off that list, Clear
 * empties it. History (right) lists the tags seen. Laid out as a card, like
 * NFC. Read-only tags: this reader cannot write data onto a tag.
 */
var RfidScene = (function() {
    var BG = '#ffab3d', BROWN = '#824704', ROW = 11;

    var ICON = Icons.fromRows([
        '..............',
        '..............',
        '.########.....',
        '.#......#..#...',
        '.#.##...#.#.#..',
        '.#.##...#.#.#.#',
        '.#......#.#.#.#',
        '.#......#.#.#.#',
        '.#.####.#.#.#.#',
        '.#......#.#.#.#',
        '.########.#.#.#',
        '...........#.#.',
        '............#..',
        '..............'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }
    function colons(uid) { return String(uid || '').toUpperCase().replace(/(..)(?=.)/g, '$1:'); }
    function dec(uid) {                       // low 32 bits as a decimal (common EM4100 print)
        if (!uid || uid.length < 10) return '';
        return String(parseInt(uid.slice(2), 16) >>> 0);
    }
    function fit(t, w) {
        var F = HaxrcorpFont16;
        t = String(t || '').replace(/[^\x20-\x7e]/g, '?');
        if (F.textWidth(t) <= w) return t;
        while (t && F.textWidth(t + '..') > w) t = t.slice(0, -1);
        return t + '..';
    }
    function ago(ms) {
        var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
        return s < 60 ? 'now' : s < 3600 ? Math.floor(s / 60) + ' min' : s < 86400 ? Math.floor(s / 3600) + ' h' : Math.floor(s / 86400) + ' d';
    }

    function RfidScene(sceneManager) {
        this.sceneManager = sceneManager || null;
        this.displayName = 'RFID';
        this.breadcrumbTitle = 'RFID';
        this._isApp = true;
        this._reader = undefined;      // undefined: starting, null: none, else its name
        this._tag = null;
        this._db = null;               // {master, cards:[uid,..]}  the reader's access list
        this._msg = '';
        this._view = 'read';           // read | cards | history
        this._history = [];
        this._scroll = 0;
        this._tick = 0;
        this._addBtn = new UI.MiddleButton('Add', 1, 48, 4, 'edit');
        this._cardsBtn = new UI.MiddleButton('Cards', 3, 48, 4, 'del');
        this._viewBtn = new UI.RightButton('History', 48, 'run');
    }
    RfidScene.ICON = ICON;

    RfidScene.prototype.enter = function() {
        var self = this;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new RfidScene(sm); });
        }
        if (this._es) return;
        var es = this._es = new EventSource('/api/rfid');
        es.onmessage = function(e) {
            var d;
            try { d = JSON.parse(e.data); } catch (err) { return; }
            if (d.type === 'reader') self._reader = d.name;
            else if (d.type === 'noreader') { self._reader = null; self._tag = null; self._db = null; }
            else if (d.type === 'error') self._msg = d.text;
            else if (d.type === 'tag') {
                // Keep the read on screen until a different card is tapped (the
                // reader sends no removal event); the waves keep animating.
                self._tag = d; self._msg = '';
                if (d.first && typeof Passport !== 'undefined') Passport.deed('RFID tag', self.sceneManager);
            } else if (d.type === 'db') self._db = d;
            else if (d.type === 'added') self._msg = d.ok ? 'Added to the reader.' : 'Could not add it.';
            else if (d.type === 'removed') self._msg = d.ok ? 'Removed from the reader.' : 'Not on the list.';
            else if (d.type === 'cleared') self._msg = 'Access list cleared.';
            repaint();
        };
        this._timer = setInterval(function() { self._tick++; repaint(); }, 400);
    };
    RfidScene.prototype.exit = function() {
        if (this._es) { this._es.close(); this._es = null; }
        clearInterval(this._timer);
    };

    RfidScene.prototype._loadHistory = function() {
        var self = this;
        fetch('/api/rfid/history', { cache: 'no-store' }).then(function(r) { return r.json(); })
            .then(function(h) { self._history = h || []; repaint(); }).catch(function() {});
    };
    RfidScene.prototype._known = function() {
        return !!(this._tag && this._db && this._db.cards.indexOf(this._tag.uid) >= 0);
    };
    RfidScene.prototype._toggle = function() {       // add / remove the current tag
        var self = this, t = this._tag;
        if (this._reader === null) { this._msg = 'Connect the RFID reader first.'; return; }
        if (!t) { this._msg = 'Tap a tag on the reader first.'; return; }
        var url = this._known() ? '/api/rfid/remove' : '/api/rfid/add';
        this._msg = this._known() ? 'Removing...' : 'Adding...';
        fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: t.uid }) })
            .then(function(r) { return r.json(); })
            .then(function(r) { if (!r.success) { self._msg = r.error; repaint(); } }).catch(function() {});
    };
    RfidScene.prototype._clear = function() {
        var self = this;
        this._msg = 'Clearing...';
        fetch('/api/rfid/clear', { method: 'POST' }).then(function(r) { return r.json(); })
            .then(function(r) { if (!r.success) { self._msg = r.error; repaint(); } }).catch(function() {});
    };
    RfidScene.prototype._refreshDb = function() {
        fetch('/api/rfid/db', { method: 'POST' }).catch(function() {});
    };

    RfidScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') {
            if (this._view !== 'read') { this._view = 'read'; repaint(); return true; }
            return 'pop';
        }
        if (this._view === 'cards') {
            var n = this._db ? this._db.cards.length : 0;
            if (action === 'up' || action === 'down') this._scroll = Math.max(0, Math.min(Math.max(0, n - 8), this._scroll + (action === 'down' ? 1 : -1)));
            else if (action === 'del') this._clear();
            else if (action === 'run') { this._view = 'read'; }
            repaint(); return true;
        }
        if (this._view === 'history') {
            if (action === 'up' || action === 'down') this._scroll = Math.max(0, Math.min(Math.max(0, this._history.length - 8), this._scroll + (action === 'down' ? 1 : -1)));
            else if (action === 'run') { this._view = 'read'; }
            repaint(); return true;
        }
        // read view
        if (action === 'edit') this._toggle();
        else if (action === 'del') { this._view = 'cards'; this._scroll = 0; this._refreshDb(); }
        else if (action === 'run') { this._view = 'history'; this._scroll = 0; this._loadHistory(); }
        repaint();
        return true;
    };

    RfidScene.prototype.handleTap = function(x, y) {
        if (this._view === 'read' && y < 130 && this._reader !== null) this._toggle();
        return true;
    };

    // The card graphic: a key fob with waves (they move while waiting).
    function bigCard(canvas, x, y, tick, moving) {
        canvas.drawRoundFrame(x + 8, y + 10, 30, 38, 3, '#000');
        canvas.drawRoundFrame(x + 13, y + 15, 10, 8, 2, BROWN);     // the chip
        for (var i = 0; i < 3; i++) {
            if (moving && tick % 4 < i) continue;
            canvas.drawRoundFrame(x + 20 - i * 2, y + 26 + i * 4, 8 + i * 6, 8 + i * 6, 2, i ? BROWN : '#000');
        }
    }

    RfidScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, B = Born2bSportyV2Medium, self = this;
        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');

        if (this._view === 'cards') {
            var y = UI.drawAppTitle(canvas, ICON, 'Reader access list', this._db ? this._db.cards.length + ' cards' : '');
            var cards = this._db ? this._db.cards : [];
            if (!cards.length) F.draw(ctx, this._reader === null ? 'No reader.' : 'No cards stored.', 6, y + 4, BROWN);
            cards.slice(this._scroll, this._scroll + 8).forEach(function(uid, i) {
                var ry = y + 1 + i * ROW;
                F.draw(ctx, String(self._scroll + i + 1) + '.', 4, ry, BROWN);
                F.draw(ctx, colons(uid), 24, ry, '#000');
                F.draw(ctx, dec(uid), 250 - F.textWidth(dec(uid)), ry, BROWN);
            });
            if (cards.length > 8) new UI.Scrollbar(cards.length - 7, 1, this._scroll).render(canvas, 252, y, 8 * ROW - 2, 1);
            if (this._msg) F.draw(ctx, fit(this._msg, 180), 6, 130, '#000');
            this._cardsBtn.text = 'Clear'; this._cardsBtn.disabled = !cards.length; this._cardsBtn.render(canvas);
            this._viewBtn.text = 'Reader'; this._viewBtn.render(canvas);
            return;
        }

        if (this._view === 'history') {
            var hy = UI.drawAppTitle(canvas, ICON, 'RFID history', this._reader ? '' : 'no reader');
            var h = this._history;
            if (!h.length) F.draw(ctx, 'No tags seen yet.', 6, hy + 4, BROWN);
            h.slice(this._scroll, this._scroll + 8).forEach(function(e, i) {
                var ry = hy + 1 + i * ROW;
                F.draw(ctx, ago(e.at), 4, ry, BROWN);
                F.draw(ctx, colons(e.uid), 40, ry, '#000');
                F.draw(ctx, e.kind || 'EM4100', 250 - F.textWidth(e.kind || 'EM4100'), ry, BROWN);
            });
            if (h.length > 8) new UI.Scrollbar(h.length - 7, 1, this._scroll).render(canvas, 252, hy, 8 * ROW - 2, 1);
            this._viewBtn.text = 'Reader'; this._viewBtn.render(canvas);
            return;
        }

        // No reader connected: a clear "plug it in" screen.
        if (this._reader === null) {
            UI.drawAppTitle(canvas, ICON, 'RFID', 'no reader');
            UI.drawConnectNotice(canvas, 'No RFID reader', ['Connect the USB RFID reader', '(Velleman K8019, 125 kHz).']);
            this._viewBtn.text = 'History'; this._viewBtn.render(canvas);
            return;
        }

        // The card, like the NFC app: graphic left, details right, strip below.
        UI.drawCard(canvas, 2, 15, 253, 129);
        var PX = 16, PY = 21, PW = 60, X = 86, LV = 132, W = 160, t = this._tag;
        canvas.drawRoundFrame(PX, PY, PW, PW, 4, '#000');
        canvas.drawRoundFrame(PX + 1, PY + 1, PW - 2, PW - 2, 3, '#000');
        bigCard(canvas, PX + 2, PY + 2, this._tick, true);   // always scanning

        var rows;
        if (this._reader === undefined) {
            B.draw(ctx, 'Starting...', X, 18, '#000');
            rows = [['', 'Reader warming up.']];
        } else if (!t) {
            B.draw(ctx, 'Tap a tag', X, 18, '#000');
            rows = [['', 'on the reader.'], ['', '125 kHz EM4100'], ['', 'fobs and cards.']];
        } else {
            B.draw(ctx, t.kind || 'EM4100', X, 18, '#000');
            rows = [['UID', colons(t.uid)], ['Dec', dec(t.uid)], ['List', this._known() ? 'on the reader' : 'not stored']];
        }
        rows.forEach(function(r, i) {
            var ry = 34 + i * ROW;
            if (r[0]) F.draw(ctx, r[0], X, ry, BROWN);
            F.draw(ctx, fit(r[1], r[0] ? W - (LV - X) : W), r[0] ? LV : X, ry, r[0] ? '#000' : BROWN);
        });
        if (t) {
            F.draw(ctx, 'Bytes', PX, 86, BROWN);
            F.draw(ctx, String(t.bytes || 5), PX + 36, 86, '#000');
        }
        if (this._msg) F.draw(ctx, fit(this._msg, 226), PX, 97, '#000');
        var strip = 'RFID', SX = PX + B.textWidth(strip) + 8;
        B.draw(ctx, strip, PX, 106, '#000');
        UI.drawCardStrip(canvas, SX, 110, 243 - SX);

        this._addBtn.text = this._known() ? 'Remove' : 'Add';
        this._addBtn.disabled = !t;
        this._addBtn.render(canvas);
        this._cardsBtn.text = 'Cards'; this._cardsBtn.disabled = false; this._cardsBtn.render(canvas);
        this._viewBtn.text = 'History'; this._viewBtn.render(canvas);
    };

    return RfidScene;
})();
