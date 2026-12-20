/**
 * Sub-GHz: a CC1101 433 MHz module on the Pi's SPI bus (pi4 README),
 * receive only. Two screens, like the Flipper Zero's Sub-GHz app:
 *
 * SubGhzAnalyzerScene: the frequency analyzer. The server sweeps the
 *   Flipper Zero's frequency list (GET /api/subghz/stream?mode=analyzer)
 *   and closes in on the strongest signal. Big readout of what is sending
 *   now, a bar per frequency, the last frequencies found. Read opens Read
 *   on the frequency shown; Hold freezes the picture.
 *
 * SubGhzReadScene: listens on one frequency (?mode=read&mhz=...) and lists
 *   what rtl_433 decoded from each burst: a known device with its values, or
 *   an unknown remote with its bit code. Left/right changes the frequency,
 *   up/down picks a signal, OK or Details shows all of it, Clear empties
 *   the list. In Details, Save asks for a name (on-screen keyboard) and
 *   keeps the signal as a Flipper Zero .sub file (RAW) in media-box/subghz
 *   (POST /api/subghz/save); once saved the button renames it instead.
 *
 * SubGhzScene.menu(sm): the Sub-GHz menu with both.
 */
var SubGhzScene = (function() {
    var BG = '#ffab3d';
    var ICON = Icons.fromRows([
        '..............',
        '.#..........#.',
        '#..#......#..#',
        '#.#..#..#..#.#',
        '#.#.#....#.#.#',
        '#.#.#.##.#.#.#',
        '#.#..#..#..#.#',
        '#..#..##..#..#',
        '.#....##....#.',
        '......##......',
        '......##......',
        '......##......',
        '.....####.....',
        '..............'
    ]);
    var READ_FREQS = [315.00, 418.00, 433.42, 433.92, 434.42, 868.35];
    // Read's last choice after the fixed ones: hop between the ticked
    // frequencies (HopScene), kept in localStorage.
    var HOP = 'hop', HOP_KEY = 'flipper.subghz.hop';
    function hopList() {
        var l;
        try { l = JSON.parse(localStorage.getItem(HOP_KEY)); } catch (e) {}
        l = (Array.isArray(l) ? l : [315, 433.92]).filter(function(m) { return READ_FREQS.indexOf(m) >= 0; });
        return l.length ? l : [433.92];
    }
    function setHopList(l) { try { localStorage.setItem(HOP_KEY, JSON.stringify(l)); } catch (e) {} }
    function hopText() { return 'Hop ' + hopList().map(function(m) { return +m.toFixed(2); }).join('+'); }
    var MIN_DB = -95, MAX_DB = -30;

    function repaint() { if (window.requestRender) window.requestRender(); }
    function level(db) { return Math.max(0, Math.min(1, (db - MIN_DB) / (MAX_DB - MIN_DB))); }
    function mhzText(m) { return m.toFixed(2) + ' MHz'; }

    function F() { return HaxrcorpFont16; }
    function helpers(canvas) {
        var ctx = canvas.ctx, f = F();
        return {
            text: function(t, x, y, c) { f.draw(ctx, t, x, y, c || '#000'); },
            right: function(t, x, y, c) { f.draw(ctx, t, x - f.textWidth(t), y, c || '#000'); },
            centred: function(t, y, c) { f.draw(ctx, t, Math.floor((canvas.w - f.textWidth(t)) / 2), y, c || '#000'); },
            big: function(t, y) {
                var b = Born2bSportyV2Medium;
                b.draw(ctx, t, Math.floor((canvas.w - b.textWidth(t)) / 2), y, '#000');
            }
        };
    }

    // An SSE stream from the server; onData gets each parsed JSON line.
    function openStream(scene, url, onData) {
        scene._es = new EventSource(url);
        scene._es.onmessage = function(e) {
            var d;
            try { d = JSON.parse(e.data); } catch (err) { return; }
            if (d.type === 'error') scene._message = d.text;
            onData(d);
            repaint();
        };
        scene._es.onerror = function() { scene._message = 'No connection to server'; repaint(); };
    }
    function closeStream(scene) {
        if (scene._es) { scene._es.close(); scene._es = null; }
    }
    function snapshot(scene) {
        var el = document.getElementById('screen');
        if (el && window._lastRenderedScene === scene && typeof RunningApps !== 'undefined') {
            var snap = document.createElement('canvas');
            snap.width = el.width;
            snap.height = el.height;
            snap.getContext('2d').drawImage(el, 0, 0);
            RunningApps.setSnapshot(scene.displayName, snap);
        }
    }

    // ── Frequency analyzer ──────────────────────────────────────────
    var HOLD_MS = 3000;    // keep showing a frequency this long after it stopped
    var BAR_Y = 74, BAR_H = 28, BAR_X = 4;

    function SubGhzAnalyzerScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Frequency analyzer';
        this.breadcrumbTitle = 'Frequency analyzer';
        this._isApp   = true;
        this._message = 'Starting...';
        this._freqs   = null;
        this._sweep   = null;
        this._peak    = null;     // { mhz, rssi, at }
        this._history = [];       // last frequencies found, newest first
        this._readBtn = new UI.MiddleToggleButton('Read', 1, 48, 4, 'edit', null, false);
        this._holdBtn = new UI.MiddleToggleButton('Hold', 3, 48, 4, 'del', null, false);
    }

    SubGhzAnalyzerScene.prototype.enter = function() {
        var self = this;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new SubGhzAnalyzerScene(sm); });
        }
        openStream(this, '/api/subghz/stream?mode=analyzer', function(d) {
            if (d.type === 'ready') { self._freqs = d.freqs; self._message = null; }
            if (d.type !== 'sweep' || self._holdBtn.toggled) return;
            self._sweep = d;
            if (d.peak) {
                self._peak = { mhz: d.peak.mhz, rssi: d.peak.rssi, at: Date.now() };
                var h = self._history;
                // A strong signal close by also shows a little off its
                // frequency: within 0.3 MHz of the last one it is the same.
                if (!h.length || Math.abs(h[0].mhz - d.peak.mhz) > 0.3) {
                    h.unshift({ mhz: d.peak.mhz, rssi: d.peak.rssi });
                    if (h.length > 4) h.pop();
                } else {
                    h[0].rssi = Math.max(h[0].rssi, d.peak.rssi);
                }
            }
        });
        this._timer = setInterval(repaint, 500);
    };
    SubGhzAnalyzerScene.prototype.exit = function() {
        closeStream(this);
        clearInterval(this._timer);
        snapshot(this);
    };

    SubGhzAnalyzerScene.prototype._current = function() {
        return this._peak && (this._holdBtn.toggled || Date.now() - this._peak.at < HOLD_MS) ? this._peak : null;
    };

    SubGhzAnalyzerScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'del') this._holdBtn.toggle();
        if (action === 'edit' || action === 'ok') {
            var p = this._current() || this._history[0];
            if (p) this.sceneManager.push(new SubGhzReadScene(this.sceneManager, p.mhz));
        }
        repaint();
    };
    SubGhzAnalyzerScene.prototype.handleTap = function() { return true; };

    SubGhzAnalyzerScene.prototype.render = function(canvas) {
        var h = helpers(canvas), i;
        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');
        UI.drawAppTitle(canvas, ICON, 'Frequency analyzer', this._holdBtn.toggled ? 'HOLD' : '');
        if (this._message || !this._sweep) { h.centred(this._message || 'Starting...', 70); return; }

        var cur = this._current();
        h.big(cur ? cur.mhz.toFixed(2) + ' MHz' : '---.-- MHz', 32);
        h.centred(cur ? cur.rssi + ' dBm' : 'Press a remote close by', 46);

        // RSSI of the current signal as a bar.
        canvas.drawRoundFrame(4, 60, 248, 9, 2, '#000');
        if (cur) canvas.drawRect(6, 62, Math.round(244 * level(cur.rssi)), 5, '#000');

        // One bar per frequency, 433 MHz band marked underneath.
        var s = this._sweep.rssi, n = s.length, w = Math.floor(248 / n);
        for (i = 0; i < n; i++) {
            var bh = Math.round(level(s[i]) * BAR_H);
            var hot = cur && Math.abs(this._freqs[i] - cur.mhz) < 0.4;
            if (bh) canvas.drawRect(BAR_X + i * w, BAR_Y + BAR_H - bh, w - 1, bh, hot ? '#613708' : '#000');
        }
        canvas.drawHLine(BAR_X, BAR_Y + BAR_H, n * w, '#000');
        var a = this._freqs.indexOf(433.075), b = this._freqs.indexOf(434.775);
        if (a >= 0 && b >= 0) {
            canvas.drawHLine(BAR_X + a * w, BAR_Y + BAR_H + 2, (b - a + 1) * w, '#000');
            h.text('433', BAR_X + a * w + 4, BAR_Y + BAR_H + 3);
        }
        h.text('300', BAR_X, BAR_Y + BAR_H + 3);
        h.right('928', BAR_X + n * w, BAR_Y + BAR_H + 3);

        // Last frequencies found.
        h.text(this._history.length ? 'Last: ' + this._history.map(function(p) { return p.mhz.toFixed(2); }).join('  ') : '', 4, 117);

        this._readBtn.render(canvas);
        this._holdBtn.render(canvas);
    };

    // ── Hop frequencies: which ones Read's Hopping goes through ────────
    function HopScene(sceneManager) {
        this.sceneManager    = sceneManager;
        this.displayName     = 'Hop frequencies';
        this.breadcrumbTitle = 'Hopping';
        this._isApp = true;
        this._sel   = 0;
        this._list  = hopList();
    }
    HopScene.prototype.enter = function() {};
    HopScene.prototype.exit = function() {};
    HopScene.prototype.handleInput = function(action) {
        var n = READ_FREQS.length;
        if (action === 'back' || action === 'esc' || action === 'edit') {
            setHopList(this._list);
            return 'pop';
        }
        if (action === 'up') this._sel = (this._sel - 1 + n) % n;
        if (action === 'down') this._sel = (this._sel + 1) % n;
        if (action === 'ok') {
            var m = READ_FREQS[this._sel], i = this._list.indexOf(m);
            if (i >= 0 && this._list.length > 1) this._list.splice(i, 1);
            else if (i < 0) this._list.push(m);
            this._list.sort(function(a, b) { return a - b; });
        }
        repaint();
    };
    HopScene.prototype.handleTap = function(x, y) {
        var i = Math.floor((y - 27) / 13);
        if (i < 0 || i >= READ_FREQS.length) return true;
        if (i === this._sel) return this.handleInput('ok');
        this._sel = i;
        return true;
    };
    HopScene.prototype.render = function(canvas) {
        var h = helpers(canvas), self = this;
        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');
        UI.drawAppTitle(canvas, ICON, 'Hopping', 'OK ticks');
        READ_FREQS.forEach(function(m, i) {
            var y = 31 + i * 13, c = '#000';
            if (i === self._sel) { canvas.drawRect(0, y, canvas.w, 13, '#000'); c = BG; }
            canvas.drawFrame(4, y + 3, 7, 7, c);
            if (self._list.indexOf(m) >= 0) canvas.drawRect(6, y + 5, 3, 3, c);
            h.text(mhzText(m), 15, y, c);
            if (m > 779) h.right('needs an 868 MHz antenna', 252, y, c);
        });
        h.text('Fewer is better: each one gets less time', 4, 112, '#613708');
    };

    // ── Read ────────────────────────────────────────────────────────
    var LIST_Y = 45, ROW_H = 14, ROWS = 6, DETAIL_H = 12;
    var signals = [];    // newest first; kept while the UI runs

    function SubGhzReadScene(sceneManager, mhz) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Sub-GHz read';
        this.breadcrumbTitle = 'Read';
        this._isApp   = true;
        this._message = 'Starting...';
        this._mhz     = mhz || 433.92;
        this._level   = null;
        this._sel     = 0;
        this._detailsBtn = new UI.MiddleToggleButton('Details', 1, 48, 4, 'edit', null, false);
        this._clearBtn   = new UI.MiddleButton('Clear', 3, 48, 4, 'del');
        this._saveBtn    = new UI.MiddleButton('Save', 3, 48, 4, 'del');
        this._renameBtn  = new UI.MiddleButton('Rename', 3, 48, 4, 'del');
        this._note       = null;    // { text, at }: "Saved as ..." for a moment
    }

    SubGhzReadScene.prototype.enter = function() {
        if (typeof RunningApps !== 'undefined') {
            var mhz = this._mhz;
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new SubGhzReadScene(sm, mhz); });
        }
        this._listen();
        this._timer = setInterval(repaint, 1000);
    };
    SubGhzReadScene.prototype.exit = function() {
        closeStream(this);
        clearInterval(this._timer);
        snapshot(this);
    };
    SubGhzReadScene.prototype._listen = function() {
        var self = this;
        closeStream(this);
        this._message = 'Starting...';
        this._level = null;
        var mhz = this._mhz === HOP ? hopList().join(',') : this._mhz;
        openStream(this, '/api/subghz/stream?mode=read&mhz=' + mhz, function(d) {
            if (d.type === 'ready') self._message = null;
            if (d.type === 'level') self._level = d;
            if (d.type === 'signal') {
                d.at = Date.now();
                signals.unshift(d);
                if (signals.length > 50) signals.pop();
                self._sel = 0;
            }
        });
    };

    // Name and a short summary of a decoded signal.
    function title(s) {
        if (s.decoded) return s.decoded.model || 'Device';
        return 'Unknown ' + (s.bits || '?') + ' bit';
    }
    function summary(s) {
        var d = s.decoded;
        if (!d) return s.code ? '0x' + s.code + (s.repeats > 1 ? ' x' + s.repeats : '') : '';
        if (d.repeats) return 'x' + d.repeats;
        var parts = [];
        if (d.temperature_C !== undefined) parts.push(d.temperature_C + ' C');
        if (d.humidity !== undefined) parts.push(d.humidity + '%');
        if (d.button !== undefined) parts.push('btn ' + d.button);
        if (!parts.length && d.id !== undefined) parts.push('id ' + d.id);
        if (!parts.length && d.code !== undefined) parts.push(String(d.code));
        return parts.join(' ');
    }
    function details(s) {
        var rows = [['Time', s.time], ['Frequency', mhzText(s.mhz)], ['Signal', s.rssi + ' dBm']];
        if (s.decoded) {
            Object.keys(s.decoded).forEach(function(k) {
                if (k === 'time' || k === 'mic') return;
                var v = s.decoded[k];
                rows.push([k.replace(/_/g, ' '), typeof v === 'object' ? JSON.stringify(v) : String(v)]);
            });
        } else {
            if (s.code) rows.push(['Code', '0x' + s.code + ' (' + s.bits + ' bit)']);
            if (s.repeats > 1) rows.push(['Repeats', s.repeats + 'x the same']);
            if (s.timing && s.timing.s) rows.push(['Timing', s.timing.s + ' / ' + s.timing.l + ' us']);
            if (s.modulation) rows.push(['Type', s.modulation]);
            rows.push(['Pulses', String(s.pulses)]);
        }
        return rows;
    }

    function suggestedName(s) {
        var d = new Date(), p = function(n) { return ('0' + n).slice(-2); };
        var model = String(s.decoded ? s.decoded.model : 'Unknown').replace(/[^A-Za-z0-9-]+/g, '_').slice(0, 24);
        return model + '_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
             + '-' + (s.time || '').replace(/:/g, '').slice(0, 4);
    }

    // Save asks for a name first; a saved signal is renamed instead.
    SubGhzReadScene.prototype._save = function(s) {
        var self = this;
        if (typeof TextInputScreen === 'undefined') return this._send(s, null);
        var old = s.saved ? s.saved.replace(/\.sub$/, '') : null;
        this.sceneManager.push(new TextInputScreen({
            displayName: s.saved ? 'Rename signal' : 'Save signal',
            title: s.saved ? 'New name' : 'Name for the .sub file',
            initialText: old || suggestedName(s),
            onSave: function(text) {
                var name = String(text == null ? '' : text).trim();
                if (!name || name === old) return;
                self._send(s, name);
            }
        }));
    };
    SubGhzReadScene.prototype._send = function(s, name) {
        var self = this;
        this._note = { text: s.saved ? 'Renaming...' : 'Saving...', at: Date.now() };
        var req = s.saved
            ? { url: '/api/subghz/rename', body: { from: s.saved, to: name } }
            : { url: '/api/subghz/save', body: { mhz: s.mhz, raw: s.raw, name: name,
                                                 model: s.decoded ? s.decoded.model : 'Unknown' } };
        fetch(req.url, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(req.body)
        }).then(function(r) { return r.json(); }).then(function(r) {
            if (r.success) s.saved = r.name;
            self._note = { text: r.success ? 'Saved as ' + r.name : (r.error || 'Could not save'), at: Date.now() };
            repaint();
        }).catch(function() {
            self._note = { text: 'Could not save', at: Date.now() };
            repaint();
        });
    };

    SubGhzReadScene.prototype.handleInput = function(action) {
        var det = this._detailsBtn;
        if (action === 'back' || action === 'esc') {
            if (!det.toggled) return 'pop';
            det.toggled = false;
        } else if (action === 'del' && det.toggled) {
            if (signals[this._sel]) this._save(signals[this._sel]);
        } else if (action === 'del' && !det.toggled) {
            signals.length = 0;
            this._sel = 0;
        } else if (!det.toggled && action === 'right' && this._mhz === HOP) {
            // Right again on Hopping: choose what it hops between.
            this.sceneManager.push(new HopScene(this.sceneManager));
            return true;
        } else if (!det.toggled && (action === 'left' || action === 'right')) {
            var choices = READ_FREQS.concat([HOP]);
            var i = choices.indexOf(this._mhz);
            if (i < 0) i = choices.indexOf(433.92);
            i = Math.max(0, Math.min(choices.length - 1, i + (action === 'left' ? -1 : 1)));
            if (choices[i] !== this._mhz) { this._mhz = choices[i]; this._listen(); }
        } else if (!det.toggled && (action === 'up' || action === 'down') && signals.length) {
            this._sel = Math.max(0, Math.min(signals.length - 1, this._sel + (action === 'up' ? -1 : 1)));
        } else if ((action === 'ok' || action === 'edit') && signals.length) {
            det.toggled = !det.toggled;
        }
        repaint();
    };

    // Touchscreen: a tap picks a signal, a tap on the picked one opens its details.
    SubGhzReadScene.prototype.handleTap = function(x, y) {
        if (this._detailsBtn.toggled) return this.handleInput('ok');
        if (!signals.length) return true;
        var first = Math.max(0, Math.min(this._sel - 3, signals.length - ROWS));
        var i = Touch.row(y, LIST_Y, ROW_H, first);
        if (i < 0 || i >= signals.length || i >= first + ROWS) return true;
        if (i !== this._sel) { this._sel = i; return true; }
        return this.handleInput('ok');
    };

    SubGhzReadScene.prototype.render = function(canvas) {
        var h = helpers(canvas), self = this;
        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');
        // Title: frequency with arrows.
        var hop = this._mhz === HOP;
        UI.drawAppTitle(canvas, ICON, 'Read', '< ' + (hop ? hopText() : mhzText(this._mhz)) + ' >');
        if (this._message) { h.centred(this._message, 70); return; }

        // The live level (hopping: of the frequency it is on right now), the floor marked.
        var lv = this._level, BX = 104, BW = 148;
        h.text(lv ? lv.rssi + ' dBm' + (hop && lv.mhz ? ' ' + lv.mhz : '') : '', 4, 30);
        canvas.drawRoundFrame(BX, 32, BW, 9, 2, '#000');
        if (lv) {
            canvas.drawRect(BX + 2, 34, Math.round((BW - 4) * level(lv.rssi)), 5, '#000');
            var fx = BX + 2 + Math.round((BW - 4) * level(lv.floor + 10));
            canvas.drawVLine(fx, 30, 13, '#613708');
        }

        if (this._detailsBtn.toggled && signals[this._sel]) {
            var sig = signals[this._sel];
            var rows = details(sig);
            if (sig.saved) rows.unshift(['Saved', sig.saved]);
            rows.slice(0, 7).forEach(function(r, i) {
                h.text(r[0], 4, LIST_Y + i * DETAIL_H);
                h.text(String(r[1]).slice(0, 28), 80, LIST_Y + i * DETAIL_H);
            });
        } else if (!signals.length) {
            h.centred('Listening... press a remote', 70);
            h.centred(this._mhz === HOP ? 'Right again: choose frequencies' : 'Left/right: other frequency', 86);
        } else {
            var first = Math.max(0, Math.min(this._sel - 3, signals.length - ROWS));
            signals.slice(first, first + ROWS).forEach(function(s, i) {
                var y = LIST_Y + i * ROW_H, c = '#000';
                if (first + i === self._sel) {
                    canvas.drawRoundRect(2, y, 252, ROW_H, 3, '#000');
                    c = BG;
                }
                h.text(s.time.slice(0, 5), 6, y, c);
                h.text(title(s).slice(0, 18), 40, y, c);
                h.right(summary(s).slice(0, 16), 248, y, c);
            });
        }
        if (this._note && Date.now() - this._note.at < 3000) {
            canvas.drawRect(0, 115, canvas.w, 13, '#000');
            h.centred(this._note.text.slice(0, 40), 115, BG);
        }
        this._detailsBtn.render(canvas);
        var sel = signals[this._sel];
        (this._detailsBtn.toggled ? (sel && sel.saved ? this._renameBtn : this._saveBtn) : this._clearBtn).render(canvas);
    };

    // ── The Sub-GHz menu ────────────────────────────────────────────
    var api = {
        ICON: ICON,
        Analyzer: SubGhzAnalyzerScene,
        Read: SubGhzReadScene,
        menu: function(sm) {
            var m = new SubMenuScene(sm, 'Sub-GHz', ['Read', 'Remote', 'Frequency analyzer', 'Waterfall 433 MHz', 'Alerts', 'Signal test', 'Chat'], {
                'Read':               function() { return new SubGhzReadScene(sm, 433.92); },
                'Waterfall 433 MHz':  function() { return new SubGhzWaterfallScene(sm); },
                'Alerts':             function() { return new SubGhzAlertsScene(sm); },
                'Remote':             function() { return new SubGhzRemoteScene(sm); },
                'Signal test':        function() { return new SubGhzSignalTestScene(sm); },
                'Chat':               function() { return new SubGhzChatScene(sm); },
                'Frequency analyzer': function() { return new SubGhzAnalyzerScene(sm); }
            });
            m.items.forEach(function(item) { item.icon = ICON; });
            return m;
        }
    };
    return api;
})();
