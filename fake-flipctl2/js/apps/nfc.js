/**
 * NfcScene (Apps > Wireless > NFC): a USB NFC reader (ACS ACR122U) through
 * the server's /api/nfc stream (nfc_ctl.py). Hold a tag on the reader: its
 * type, UID, size and the records on it. Write (middle button) opens a menu
 * of record kinds - text, link, Wi-Fi join, email/phone/SMS/location, a
 * contact card, or an Android app - fills them on the keyboard, then OK to
 * confirm, onto a writable NTAG / Ultralight tag. Save backs the whole tag
 * up as a .bin in media-box/nfc (NTAG / Ultralight, amiibo too). History
 * (right) lists the tags seen. Laid out as a card, like the Passport.
 * Own tags only: no key cracking, no copying of cards.
 */
var NfcScene = (function() {
    var BG = '#ffab3d', BROWN = '#824704', ROW = 11;

    // The kinds of record the Write menu can put on a tag. Each lists the
    // fields to ask for (key, keyboard title); 'auth' fixes a Wi-Fi mode.
    var WRITE_TYPES = [
        { id: 'text',    label: 'Text note',       ask: [['value', 'Text for the tag']] },
        { id: 'url',     label: 'Link / website',  ask: [['value', 'Link (https://...)']] },
        { id: 'wifi',    label: 'Wi-Fi network',   auth: 'wpa2', ask: [['ssid', 'Wi-Fi name (SSID)'], ['password', 'Wi-Fi password']] },
        { id: 'wifi',    label: 'Wi-Fi (open)',    auth: 'open', ask: [['ssid', 'Wi-Fi name (SSID)']] },
        { id: 'email',   label: 'Email address',   ask: [['value', 'Email address']] },
        { id: 'phone',   label: 'Phone number',    ask: [['value', 'Phone number']] },
        { id: 'sms',     label: 'SMS number',      ask: [['value', 'SMS number']] },
        { id: 'geo',     label: 'Location',        ask: [['value', 'Latitude, longitude']] },
        { id: 'contact', label: 'Contact card',    ask: [['name', 'Name'], ['phone', 'Phone number']] },
        { id: 'app',     label: 'Open an app',     ask: [['value', 'Android package name']] }
    ];
    function confirmLine(s) {
        if (s.kind === 'wifi') return 'Wi-Fi: ' + (s.ssid || '(network)');
        if (s.kind === 'contact') return 'Contact: ' + [s.name, s.phone].filter(Boolean).join(' ');
        var pre = { url: 'Link: ', email: 'Email: ', phone: 'Phone: ', sms: 'SMS: ', geo: 'Location: ', app: 'App: ', text: 'Text: ' }[s.kind] || '';
        return pre + (s.value || '');
    }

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

    // 5x7 navigation arrows (from Figma Icons/Navigation/7px_arrow-*), drawn
    // in a theme colour to show the list scrolls further up / down.
    var ARROW_UP   = { w: 5, h: 7, d: [4, 14, 21, 4, 4, 4, 4] };
    var ARROW_DOWN = { w: 5, h: 7, d: [4, 4, 4, 4, 21, 14, 4] };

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
        this._confirm = null;          // a write spec waiting for OK
        this._writing = false;
        this._writeMenu = false;       // choosing the kind of record to write
        this._menuSel = 0;
        this._menuScroll = 0;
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

    // Write opens a menu of record kinds; picking one asks for its fields.
    NfcScene.prototype._startWrite = function() {
        if (this._reader === null) { this._msg = 'Connect the USB NFC reader (ACR122U) first.'; return; }
        if (this._reader === undefined) { this._msg = 'The reader is still starting up...'; return; }
        var t = this._tag;
        if (!t) { this._msg = 'Hold a tag on the reader first.'; return; }
        if (!t.writable) { this._msg = 'This tag cannot be written.'; return; }
        if (typeof TextInputScreen === 'undefined') return;
        this._writeMenu = true;
        this._menuSel = 0;
        this._menuScroll = 0;
        this._msg = '';
    };
    // Ask for each field of the chosen kind in turn, then show the confirm box.
    NfcScene.prototype._chooseWrite = function(type) {
        var self = this, spec = { kind: type.id };
        if (type.auth) spec.auth = type.auth;
        this._writeMenu = false;
        function step(i) {
            if (i >= type.ask.length) {
                if (type.id === 'url' && /^www\./i.test(spec.value || '')) spec.value = 'https://' + spec.value;
                self._confirm = spec;
                repaint();
                return;
            }
            var field = type.ask[i][0], title = type.ask[i][1];
            self.sceneManager.push(new TextInputScreen({
                displayName: 'NFC', title: title, initialText: spec[field] || '',
                onSave: function(text) {
                    spec[field] = String(text || '').trim();
                    setTimeout(function() { step(i + 1); }, 0);   // after this keyboard pops
                }
            }));
        }
        step(0);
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
        if (this._writeMenu) {
            if (action === 'up' || action === 'down') {
                var n = WRITE_TYPES.length;
                this._menuSel = (this._menuSel + (action === 'down' ? 1 : n - 1)) % n;
            } else if (action === 'ok' || action === 'edit') {
                this._chooseWrite(WRITE_TYPES[this._menuSel]);
            } else if (action === 'back' || action === 'esc' || action === 'run') {
                this._writeMenu = false;
            }
            repaint();
            return true;
        }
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

    // Touchscreen: pick a write-menu row, page it with the arrows, confirm a write.
    NfcScene.prototype.handleTap = function(x, y) {
        if (this._writeMenu) {
            var g = this._menuGeom;
            if (g) {
                var maxScroll = Math.max(0, g.n - g.vis);
                if (x >= g.x + g.w) {                       // right gutter: the scroll arrows
                    if (y < g.top + g.vis * g.step / 2) this._menuScroll = Math.max(0, this._menuScroll - 1);
                    else this._menuScroll = Math.min(maxScroll, this._menuScroll + 1);
                    this._menuSel = Math.max(this._menuScroll, Math.min(this._menuScroll + g.vis - 1, this._menuSel));
                    repaint(); return true;
                }
                for (var i = 0; i < g.vis; i++) {           // a menu row
                    var idx = this._menuScroll + i, ry = g.top + i * g.step;
                    if (idx < g.n && x >= g.x && x <= g.x + g.w && y >= ry && y < ry + g.rowH) {
                        this._menuSel = idx; this._chooseWrite(WRITE_TYPES[idx]); return true;
                    }
                }
            }
            return true;
        }
        if (this._confirm) {                                // tap the box to write, outside to cancel
            if (x >= 10 && x <= 246 && y >= 44 && y <= 102) this._write();
            else { this._confirm = null; this._msg = 'Not written.'; repaint(); }
            return true;
        }
        if (this._view === 'read' && !this._writing) { this._startWrite(); return true; }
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

        if (this._writeMenu) {
            var my = UI.drawAppTitle(canvas, ICON, 'Write to the tag', '');
            var nt = WRITE_TYPES.length, vis = 6, mrowH = 14, mstep = 15;
            var mlistX = 4, mlistW = 238, marrowX = 247, mtop = my + 2;
            this._menuGeom = { top: mtop, step: mstep, rowH: mrowH, x: mlistX, w: mlistW, vis: vis, arrowX: marrowX, n: nt };
            if (this._menuSel < this._menuScroll) this._menuScroll = this._menuSel;
            if (this._menuSel >= this._menuScroll + vis) this._menuScroll = this._menuSel - vis + 1;
            for (var mi = 0; mi < vis && this._menuScroll + mi < nt; mi++) {
                var mIdx = this._menuScroll + mi, mty = mtop + mi * mstep, msel = mIdx === this._menuSel;
                UI.selectorRow(canvas, mlistX, mty, mlistW, WRITE_TYPES[mIdx].label, '',
                    { focused: msel, drill: true, h: mrowH });
            }
            // 7px arrows show there are more options above / below.
            var mlistBottom = mtop + (vis - 1) * mstep + mrowH;
            if (this._menuScroll > 0) canvas.drawIcon(ARROW_UP, marrowX, mtop + 4, BROWN);
            if (this._menuScroll + vis < nt) canvas.drawIcon(ARROW_DOWN, marrowX, mlistBottom - 11, BROWN);
            this._writeBtn.text = 'Pick';
            this._writeBtn.disabled = false;
            this._writeBtn.render(canvas);
            this._viewBtn.text = 'Cancel';
            this._viewBtn.render(canvas);
            return;
        }

        // No reader connected: a clear "plug it in" screen (not the card).
        if (this._reader === null) {
            UI.drawAppTitle(canvas, ICON, 'NFC', 'no reader');
            UI.drawConnectNotice(canvas, 'No NFC reader', ['Connect the USB NFC reader (ACR122U).', 'It shows up by itself.']);
            this._viewBtn.text = 'History';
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
            F.draw(ctx, fit(confirmLine(c), 220), bx + 8, by + 21, '#000');
            F.draw(ctx, 'OK writes it, Back cancels.', bx + 8, by + 36, BROWN);
        }

        this._writeBtn.text = 'Write';
        // Left pressable so it can explain what's missing (reader / tag / writable).
        this._writeBtn.disabled = this._writing;
        this._writeBtn.render(canvas);
        this._saveBtn.disabled = !t || !t.pages || this._saving;
        this._saveBtn.render(canvas);
        this._viewBtn.text = 'History';
        this._viewBtn.render(canvas);
    };

    return NfcScene;
})();
