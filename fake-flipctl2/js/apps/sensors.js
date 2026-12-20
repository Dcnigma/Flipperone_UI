/**
 * SensorsScene: weather stations, thermometers and other 433 MHz sensors
 * nearby, decoded by rtl_433 from the CC1101 (sensors.js on the server),
 * receive only. A tile per sensor: its name, temperature, humidity and
 * when it was last heard. OK opens a sensor: a 24 h graph of temperature
 * (line) and humidity (dots) and all it sends.
 *
 * List: arrows pick a tile, OK opens it, Name gives it a name (on-screen
 * keyboard), Always keeps listening in the background with the app closed.
 * Sensor: Name, Forget (press twice), Back to the list.
 */
var SensorsScene = (function() {
    var POLL_MS = 2000, BG = '#ffab3d';
    var TILE_W = 125, TILE_H = 47, TILE_X = [2, 129], TILE_Y = [31, 80], PER_PAGE = 4;
    var GRAPH_X = 4, GRAPH_Y = 34, GRAPH_W = 248, GRAPH_H = 40;

    var ICON = Icons.fromRows([
        '......##......',
        '.....#..#.....',
        '.....#..#..##.',
        '.....#..#.....',
        '.....#..#..#..',
        '.....#..#.....',
        '.....#.##..##.',
        '.....#.##.....',
        '....#.###.#...',
        '...#.#####.#..',
        '...#.#####.#..',
        '...#..###..#..',
        '....#.....#...',
        '.....#####....'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }

    function SensorsScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Sensors';
        this.breadcrumbTitle = 'Sensors';
        this._isApp  = true;
        this._state  = null;
        this._error  = 'Starting...';
        this._picked = null;      // key of the selected sensor
        this._open   = false;     // showing one sensor
        this._forgetAt = 0;       // first Forget press
        this._nameBtn   = new UI.MiddleButton('Name', 1, 48, 4, 'edit');
        this._alwaysBtn = new UI.MiddleToggleButton('Always', 3, 48, 4, 'del', null, false);
        this._forgetBtn = new UI.MiddleButton('Forget', 3, 48, 4, 'del');
    }
    SensorsScene.ICON = ICON;

    SensorsScene.prototype.enter = function() {
        var self = this;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new SensorsScene(sm); });
        }
        this._poll();
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };
    SensorsScene.prototype.exit = function() {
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
    SensorsScene.prototype._poll = function() {
        var self = this;
        fetch('/api/sensors', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(s) {
            self._state = s;
            self._error = null;
            self._alwaysBtn.toggled = !!s.background;
            if (!self._picked && s.sensors.length) self._picked = s.sensors[0].key;
            repaint();
        }).catch(function() { self._error = 'No connection to server'; repaint(); });
    };
    SensorsScene.prototype._post = function(what, body) {
        var self = this;
        return fetch('/api/sensors/' + what, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        }).then(function() { self._poll(); });
    };

    SensorsScene.prototype._list = function() { return this._state ? this._state.sensors : []; };
    SensorsScene.prototype._index = function() {
        var self = this, i = this._list().findIndex(function(s) { return s.key === self._picked; });
        return Math.max(0, i);
    };
    SensorsScene.prototype._current = function() { return this._list()[this._index()] || null; };

    function label(s) { return s.name || s.model.replace(/-/g, ' ') + (s.channel !== undefined ? ' ' + s.channel : ''); }

    SensorsScene.prototype._rename = function() {
        var self = this, s = this._current();
        if (!s || typeof TextInputScreen === 'undefined') return;
        this.sceneManager.push(new TextInputScreen({
            displayName: 'Sensor name', title: 'Name for this sensor',
            initialText: s.name || '',
            onSave: function(text) { self._post('name', { key: s.key, name: String(text || '') }); }
        }));
    };

    SensorsScene.prototype.handleInput = function(action) {
        var list = this._list();
        if (action === 'back' || action === 'esc') {
            if (!this._open) return 'pop';
            this._open = false;
        } else if (action === 'edit') {
            this._rename();
        } else if (action === 'del' && !this._open) {
            this._alwaysBtn.toggle();
            this._post('background', { on: this._alwaysBtn.toggled });
        } else if (action === 'del' && this._open) {
            var s = this._current();
            if (s && Date.now() - this._forgetAt < 3000) {
                this._forgetAt = 0;
                this._open = false;
                this._picked = null;
                this._post('forget', { key: s.key });
            } else {
                this._forgetAt = Date.now();
            }
        } else if (action === 'ok' && list.length) {
            this._open = !this._open;
        } else if (!this._open && list.length) {
            var i = this._index();
            if (action === 'left') i -= 1;
            if (action === 'right') i += 1;
            if (action === 'up') i -= 2;
            if (action === 'down') i += 2;
            this._picked = list[Math.max(0, Math.min(list.length - 1, i))].key;
        }
        repaint();
    };

    // Touchscreen: a tap picks a tile, a tap on the picked tile opens it; a tap on a sensor goes back.
    SensorsScene.prototype.handleTap = function(x, y) {
        if (this._open) return this.handleInput('back');
        var list = this._list(), first = Math.floor(this._index() / PER_PAGE) * PER_PAGE;
        for (var k = 0; k < PER_PAGE; k++) {
            var tx = TILE_X[k % 2], ty = TILE_Y[Math.floor(k / 2)];
            if (x >= tx && x < tx + TILE_W && y >= ty && y < ty + TILE_H && list[first + k]) {
                if (list[first + k].key === this._picked) return this.handleInput('ok');
                this._picked = list[first + k].key;
                return true;
            }
        }
        return true;
    };

    function ago(ms) {
        var s = Math.round(ms / 1000);
        if (s < 60) return s + ' s ago';
        if (s < 3600) return Math.floor(s / 60) + ' min ago';
        if (s < 86400) return Math.floor(s / 3600) + ' h ago';
        return Math.floor(s / 86400) + ' d ago';
    }
    function deg(canvas, x, y, c) {      // a small degree sign
        canvas.drawPixel(x + 1, y, c); canvas.drawPixel(x, y + 1, c);
        canvas.drawPixel(x + 2, y + 1, c); canvas.drawPixel(x + 1, y + 2, c);
    }
    function num(v, d) { return (Math.round(v * Math.pow(10, d)) / Math.pow(10, d)).toFixed(d); }

    SensorsScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state, self = this;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function centred(t, y, c) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y, c); }

        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');
        if (this._error || !s) {
            UI.drawAppTitle(canvas, ICON, 'Sensors');
            centred(this._error || 'Starting...', 70);
            return;
        }

        if (this._open && this._current()) { this._renderSensor(canvas, this._current(), s.now, text, right); return; }

        var sel = this._index(), first = Math.floor(sel / PER_PAGE) * PER_PAGE;
        var status = s.error ? 'error' : s.paused ? 'paused' : s.listening ? s.mhz.join(' + ') + ' MHz' : '';
        if (s.sensors.length > PER_PAGE) status += '  ' + (Math.floor(sel / PER_PAGE) + 1) + '/' + Math.ceil(s.sensors.length / PER_PAGE);
        UI.drawAppTitle(canvas, ICON, 'Sensors', status);

        if (s.error || s.paused || !s.sensors.length) {
            centred(s.error ? s.error : s.paused ? 'Paused: Sub-GHz has the module' : 'Sensors show up when they send', 62);
            if (!s.error && !s.paused) centred('most send every 30-60 seconds', 78);
        }
        if (s.sensors.length && !(s.error || s.paused)) {
            s.sensors.slice(first, first + PER_PAGE).forEach(function(z, k) {
                var x = TILE_X[k % 2], y = TILE_Y[Math.floor(k / 2)], c = '#000';
                if (first + k === sel) {
                    canvas.drawRoundRect(x, y, TILE_W, TILE_H, 3, '#000');
                    c = BG;
                } else {
                    canvas.drawRoundFrame(x, y, TILE_W, TILE_H, 3, '#000');
                }
                text(label(z).slice(0, 19), x + 4, y + 1, c);
                var v = z.values || {};
                if (v.temperature_C !== undefined) {
                    var t = num(v.temperature_C, 1);
                    Born2bSportyV2Medium.draw(ctx, t, x + 4, y + 14, c);
                    var tw = Born2bSportyV2Medium.textWidth(t);
                    deg(canvas, x + 6 + tw, y + 17, c);
                    text('C', x + 10 + tw, y + 16, c);
                } else {
                    var other = Object.keys(v).filter(function(f) { return f !== 'battery_ok'; })[0];
                    if (other) text(other.replace(/_/g, ' ') + ' ' + v[other], x + 4, y + 17, c);
                }
                if (v.humidity !== undefined) right(v.humidity + '%', x + TILE_W - 5, y + 17, c);
                text(ago(s.now - z.last), x + 4, y + 33, c);
                if (v.battery_ok === 0) right('LOW BAT', x + TILE_W - 5, y + 33, c);
            });
        }
        this._nameBtn.render(canvas);
        this._alwaysBtn.render(canvas);
    };

    SensorsScene.prototype._renderSensor = function(canvas, z, now, text, right) {
        var v = z.values || {}, ctx = canvas.ctx;
        var head = [];
        if (v.temperature_C !== undefined) head.push(num(v.temperature_C, 1) + ' C');
        if (v.humidity !== undefined) head.push(v.humidity + '%');
        UI.drawAppTitle(canvas, ICON, label(z).slice(0, 18), head.join('  '));

        // 24 h graph: temperature as a line, humidity as dots (0-100 %).
        canvas.drawRoundFrame(GRAPH_X - 2, GRAPH_Y - 3, GRAPH_W + 4, GRAPH_H + 6, 2, '#000');
        var h = z.history || [], t0 = now - 24 * 3600 * 1000;
        var temps = h.filter(function(p) { return p[1] !== null; }).map(function(p) { return p[1]; });
        function px(t) { return GRAPH_X + Math.round((t - t0) / (24 * 3600 * 1000) * (GRAPH_W - 1)); }
        if (temps.length) {
            var lo = Math.min.apply(null, temps), hi = Math.max.apply(null, temps);
            if (hi - lo < 2) { lo -= 1; hi += 1; }
            var py = function(t) { return GRAPH_Y + GRAPH_H - 1 - Math.round((t - lo) / (hi - lo) * (GRAPH_H - 1)); };
            var prev = null;
            h.forEach(function(p) {
                if (p[2] !== null) canvas.drawPixel(px(p[0]), GRAPH_Y + GRAPH_H - 1 - Math.round(p[2] / 100 * (GRAPH_H - 1)), '#824704');
                if (p[1] === null) { prev = null; return; }
                var cur = [px(p[0]), py(p[1])];
                // A gap of more than 30 min: the sensor was not heard, no line.
                if (prev && p[0] - prev[2] <= 30 * 60 * 1000) canvas.drawLine(prev[0], prev[1], cur[0], cur[1], '#000');
                else canvas.drawPixel(cur[0], cur[1], '#000');
                prev = [cur[0], cur[1], p[0]];
            });
            text(num(hi, 1), GRAPH_X + 2, GRAPH_Y - 2);
            text(num(lo, 1), GRAPH_X + 2, GRAPH_Y + GRAPH_H - 12);
        } else {
            text('No temperature history yet', GRAPH_X + 50, GRAPH_Y + 20);
        }
        text('-24 h', GRAPH_X, GRAPH_Y + GRAPH_H + 3);
        right('now', GRAPH_X + GRAPH_W, GRAPH_Y + GRAPH_H + 3);

        var rows = [z.model + (z.id !== undefined ? '  id ' + z.id : '') + (z.channel !== undefined ? '  ch ' + z.channel : ''),
                    'Heard ' + ago(now - z.last) + ', ' + z.count + 'x  ' + (z.rssi !== undefined ? z.rssi + ' dBm' : '')];
        var extra = Object.keys(v).filter(function(f) { return f !== 'temperature_C' && f !== 'humidity'; })
            .map(function(f) { return f === 'battery_ok' ? 'battery ' + (v[f] ? 'ok' : 'LOW') : f.replace(/_/g, ' ') + ' ' + v[f]; });
        if (extra.length) rows.push(extra.join('  '));
        rows.forEach(function(r, i) { text(r.slice(0, 44), 4, 89 + i * 11); });

        if (Date.now() - this._forgetAt < 3000) {
            canvas.drawRect(0, 115, canvas.w, 13, '#000');
            var msg = 'Press Forget again to remove it';
            text(msg, Math.floor((canvas.w - HaxrcorpFont16.textWidth(msg)) / 2), 115, BG);
        }
        this._nameBtn.render(canvas);
        this._forgetBtn.render(canvas);
    };

    return SensorsScene;
})();
