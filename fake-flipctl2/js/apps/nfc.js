/**
 * NfcScene (Apps > Wireless > NFC): a USB NFC reader (ACS ACR122U) through
 * the server's /api/nfc stream (nfc_ctl.py). Hold a tag on the reader: its
 * type, UID, size and the records on it (text, link, Wi-Fi). Write (middle
 * button) puts a text or a link on a writable NTAG / Ultralight tag: the
 * keyboard, then OK to confirm. Save backs the whole tag up as a .bin in
 * media-box/nfc (NTAG / Ultralight, amiibo too). History (right) lists the
 * tags seen. Laid out as a card, like the Passport.
 * Own tags only: no key cracking, no copying of cards.
 */
var NfcScene = (function() {
    var BG = '#ffab3d', BROWN = '#824704', ROW = 11;

    var ICON = Icons.fromRows([
        '..............',
        '.#####........',
        '.#...#....#...',
        '.#.#.#..#..#..',
        '.#...#...#..#.',
        '.#.#.#.#..#.#.',
        '.#...#.#..#.#.',
        '.#.#.#.#..#.#.',
        '.#...#...#..#.',
        '.#...#..#..#..',
        '.#####....#...',
        '..............',
        '..............',
        '..............'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }
    function fit(t, w) {
        var F = HaxrcorpFont16;
        t = String(t || '').replace(/[^\x20-\x7e]/g, '?');
        if (F.textWidth(t) <= w) return t;
        while (t && F.textWidth(t + '..') > w) t = t.slice(0, -1);
        return t + '..';
    }
    // amiibo pictures (amber, from the server), loaded once each
    var pics = {};
    function pic(id) {
        if (!pics[id]) {
            pics[id] = new Image();
            pics[id].onload = repaint;
            pics[id].src = '/api/nfc/amiibo/' + id + '.png';
        }
        return pics[id].complete && pics[id].naturalWidth ? pics[id] : null;
    }
    function colons(uid) { return String(uid || '').replace(/(..)(?=.)/g, '$1:'); }
    function ago(ms) {
        var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
        return s < 60 ? 'now' : s < 3600 ? Math.floor(s / 60) + ' min' : s < 86400 ? Math.floor(s / 3600) + ' h' : Math.floor(s / 86400) + ' d';
    }

    function NfcScene(sceneManager) {
        this.sceneManager = sceneManager || null;
        this.displayName = 'NFC';
        this.breadcrumbTitle = 'NFC';
        this._isApp = true;
        this._reader = undefined;      // undefined: starting, null: none, else its name
        this._tag = null;
        this._msg = '';
        this._confirm = null;          // { kind, value } waiting for OK
        this._writing = false;
        this._view = 'read';
        this._history = [];
        this._scroll = 0;
        this._tick = 0;
        this._writeBtn = new UI.MiddleButton('Write', 1, 48, 4, 'edit');
        this._viewBtn = new UI.RightButton('History', 48, 'run');
        this._saveBtn = new UI.MiddleButton('Save', 3, 48, 4, 'del');
        this._saving = false;
    }
    NfcScene.ICON = ICON;

    NfcScene.prototype.enter = function() {
        var self = this;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new NfcScene(sm); });
        }
        if (this._es) return;
        var es = this._es = new EventSource('/api/nfc');
        es.onmessage = function(e) {
            var d;
            try { d = JSON.parse(e.data); } catch (err) { return; }
            if (d.type === 'reader') self._reader = d.name;
            else if (d.type === 'noreader') { self._reader = null; self._tag = null; }
            else if (d.type === 'error') self._msg = d.text;
            else if (d.type === 'tag') {
                self._tag = d;
                if (!self._writing) self._msg = '';
                if (d.first && typeof Passport !== 'undefined') Passport.deed('NFC tag', self.sceneManager);
            } else if (d.type === 'amiibo') {
                if (self._tag && self._tag.uid === d.uid) self._tag.figure = d;
            } else if (d.type === 'removed') { self._tag = null; self._confirm = null; if (!self._writing && !self._saving) self._msg = ''; }
            else if (d.type === 'written') { self._writing = false; self._msg = d.text; }
            else if (d.type === 'saved') {
                self._saving = false;
                self._msg = d.ok ? 'Saved: nfc/' + d.name : d.text;
            }
            repaint();
        };
        this._timer = setInterval(function() { self._tick++; repaint(); }, 400);
    };
    NfcScene.prototype.exit = function() {
        if (this._es) { this._es.close(); this._es = null; }
        clearInterval(this._timer);
    };

    NfcScene.prototype._loadHistory = function() {
        var self = this;
        fetch('/api/nfc/history', { cache: 'no-store' }).then(function(r) { return r.json(); })
            .then(function(h) { self._history = h || []; repaint(); }).catch(function() {});
    };

    NfcScene.prototype._startWrite = function() {
        var self = this, t = this._tag;
        if (!t) { this._msg = 'Hold a tag on the reader first.'; return; }
        if (!t.writable) { this._msg = 'This tag cannot be written.'; return; }
        if (typeof TextInputScreen === 'undefined') return;
        this.sceneManager.push(new TextInputScreen({
            displayName: 'NFC', title: 'Text or link for the tag', initialText: '',
            onSave: function(text) {
                text = String(text || '').trim();
                if (!text) return;
                var url = /^(https?:\/\/|www\.|mailto:|tel:)/i.test(text);
                if (/^www\./i.test(text)) text = 'https://' + text;
                self._confirm = { kind: url ? 'url' : 'text', value: text };
                repaint();
            }
        }));
    };
    NfcScene.prototype._write = function() {
        var self = this, c = this._confirm;
        this._confirm = null;
        this._writing = true;
        this._msg = 'Writing... keep the tag still.';
        fetch('/api/nfc/write', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) })
            .then(function(r) { return r.json(); })
            .then(function(r) { if (!r.success) { self._writing = false; self._msg = r.error; } repaint(); })
            .catch(function() { self._writing = false; self._msg = 'Could not reach the server.'; repaint(); });
    };

    // Save: a dump of every page as a .bin in media-box/nfc (a backup).
    NfcScene.prototype._save = function() {
        var self = this;
        this._saving = true;
        this._msg = 'Reading the whole tag... keep it still.';
        fetch('/api/nfc/dump', { method: 'POST' }).then(function(r) { return r.json(); })
            .then(function(r) { if (!r.success) { self._saving = false; self._msg = r.error; } repaint(); })
            .catch(function() { self._saving = false; self._msg = 'Could not reach the server.'; repaint(); });
    };

    NfcScene.prototype.handleInput = function(action) {
        if (this._confirm) {
            if (action === 'ok' || action === 'run') this._write();
            else if (action === 'back' || action === 'esc') { this._confirm = null; this._msg = 'Not written.'; }
            repaint();
            return true;
        }
        if (action === 'back' || action === 'esc') {
            if (this._view === 'history') { this._view = 'read'; repaint(); return true; }
            return 'pop';
        }
        if (action === 'run') {
            this._view = this._view === 'read' ? 'history' : 'read';
            this._scroll = 0;
            if (this._view === 'history') this._loadHistory();
        } else if (action === 'edit' && this._view === 'read' && !this._writing) {
            this._startWrite();
        } else if (action === 'del' && this._view === 'read' && this._tag && this._tag.pages && !this._saving) {
            this._save();
        } else if (this._view === 'history' && (action === 'up' || action === 'down')) {
            var max = Math.max(0, this._history.length - 8);
            this._scroll = Math.max(0, Math.min(max, this._scroll + (action === 'down' ? 1 : -1)));
        }
        repaint();
        return true;
    };

    // The big picture in the card: a tag with waves (they move while waiting).
    function bigTag(canvas, x, y, tick, moving) {
        canvas.drawRoundFrame(x + 10, y + 8, 26, 40, 3, '#000');
        canvas.drawRect(x + 15, y + 14, 16, 2, '#000');
        canvas.drawRect(x + 15, y + 18, 10, 1, '#000');
        canvas.drawRoundFrame(x + 15, y + 30, 10, 12, 2, BROWN);
        for (var i = 0; i < 3; i++) {
            if (moving && tick % 4 < i) continue;
            var cx = x + 41 + i * 5, h = 10 + i * 7, top = y + 28 - h / 2;
            canvas.drawRect(cx, top + 2, 1, h - 4, '#000');
            canvas.drawRect(cx - 1, top, 1, 2, '#000');
            canvas.drawRect(cx - 1, top + h - 2, 1, 2, '#000');
        }
    }

    NfcScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, B = Born2bSportyV2Medium, t = this._tag;
        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');

        if (this._view === 'history') {
            var right = this._reader === undefined ? '' : this._reader ? 'ACR122U' : 'no reader';
            var y = UI.drawAppTitle(canvas, ICON, 'NFC history', right);
            var h = this._history;
            if (!h.length) F.draw(ctx, 'No tags seen yet.', 6, y + 4, BROWN);
            h.slice(this._scroll, this._scroll + 8).forEach(function(e, i) {
                var ry = y + 1 + i * ROW;
                F.draw(ctx, ago(e.at), 4, ry, BROWN);
                F.draw(ctx, fit(e.kind, 70), 36, ry, '#000');
                F.draw(ctx, fit(e.text || colons(e.uid), 144), 108, ry, e.text ? '#000' : BROWN);
            });
            this._viewBtn.text = 'Reader';
            this._viewBtn.render(canvas);
            return;
        }

        // The card, as the Passport: picture left, details right, strip below.
        UI.drawCard(canvas, 2, 15, 253, 129);
        var PX = 16, PY = 21, PW = 60, X = 86, LV = 126, W = 160;
        canvas.drawRoundFrame(PX, PY, PW, PW, 4, '#000');
        canvas.drawRoundFrame(PX + 1, PY + 1, PW - 2, PW - 2, 3, '#000');
        var fig = t && t.figure, im = t && t.amiibo && fig && fig.image ? pic(t.amiibo) : null;
        if (im) {
            var k = Math.min((PW - 8) / im.width, (PW - 8) / im.height);
            ctx.save(); ctx.imageSmoothingEnabled = false;
            ctx.drawImage(im, PX + (PW - im.width * k) / 2, PY + (PW - im.height * k) / 2, im.width * k, im.height * k);
            ctx.restore();
        } else {
            bigTag(canvas, PX + 2, PY + 2, this._tick, !t);
        }

        var strip = 'NFC', rows = [];
        if (this._reader === null) {
            B.draw(ctx, 'No reader', X, 18, '#000');
            rows = [['', 'Plug in the ACR122U.'], ['', 'It shows up by itself.']];
        } else if (!t) {
            B.draw(ctx, this._reader === undefined ? 'Starting...' : 'Hold a tag', X, 18, '#000');
            rows = [['', 'on the reader.'], ['', 'NTAG, Ultralight,'], ['', 'MIFARE, amiibo...']];
        } else if (t.amiibo) {
            strip = 'AMIIBO';
            B.draw(ctx, fit(fig && fig.name ? fig.name : 'amiibo', W), X, 18, '#000');
            rows = fig && fig.name ? [['Series', fig.series], ['Game', fig.game], ['Figure', t.amiibo]]
                 : [['Figure', t.amiibo], ['', fig ? fig.error || 'Not found' : 'Looking it up...']];
        } else {
            B.draw(ctx, fit(t.kind, W), X, 18, '#000');
            rows = (t.records || []).slice(0, 3).map(function(r) { return [r.kind, r.text]; });
            if (!rows.length) rows = [['', t.note || 'No records on it.']];
        }
        rows.forEach(function(r, i) {
            var ry = 34 + i * ROW;
            if (r[0]) F.draw(ctx, r[0], X, ry, BROWN);
            F.draw(ctx, fit(r[1], r[0] ? W - (LV - X) : W), r[0] ? LV : X, ry, r[0] ? '#000' : BROWN);
        });
        if (t) {
            F.draw(ctx, 'UID', PX, 86, BROWN);
            F.draw(ctx, colons(t.uid), PX + 22, 86, '#000');
            var sz = t.size ? t.size + ' bytes, ' + (t.writable ? 'writable' : 'locked') : '';
            F.draw(ctx, fit(sz, 92), 243 - F.textWidth(fit(sz, 92)), 86, BROWN);
        }
        if (this._msg && !this._confirm) {
            F.draw(ctx, fit(this._msg, 226), PX, 97, '#000');
        }
        var SX = PX + B.textWidth(strip) + 8;
        B.draw(ctx, strip, PX, 106, '#000');
        UI.drawCardStrip(canvas, SX, 110, 243 - SX);

        if (this._confirm) {
            var c = this._confirm, bx = 10, by = 44, bw = 236, bh = 58;
            canvas.drawRect(bx, by, bw, bh, '#000');
            canvas.drawRect(bx + 2, by + 2, bw - 4, bh - 4, BG);
            B.draw(ctx, 'Write to this tag?', bx + 8, by + 4, '#000');
            F.draw(ctx, (c.kind === 'url' ? 'Link: ' : 'Text: ') + fit(c.value, 180), bx + 8, by + 21, '#000');
            F.draw(ctx, 'OK writes it, Back cancels.', bx + 8, by + 36, BROWN);
        }

        this._writeBtn.disabled = !t || !t.writable || this._writing;
        this._writeBtn.render(canvas);
        this._saveBtn.disabled = !t || !t.pages || this._saving;
        this._saveBtn.render(canvas);
        this._viewBtn.text = 'History';
        this._viewBtn.render(canvas);
    };

    return NfcScene;
})();
