/**
 * WardriveScene
 *
 * Wi-Fi networks nearby, logged with GPS positions by the server (see
 * wardrive.js there). OK or Log starts and stops a log; it keeps running
 * after leaving this screen. Map shows the route and where networks were
 * strongest, north up. Wi-Fi picks the adapters to scan with. Up/down scrolls the list, Back leaves.
 */
var WardriveScene = (function() {
    var POLL_MS = 1000;
    var LIST_Y = 57, ROW_H = 13, ROWS = 5;
    var MAP_X = 4, MAP_Y = 57, MAP_W = 248, MAP_H = 71;

    var ADAPTERS = [['both', 'Both'], ['usb', 'USB dongle'], ['builtin', 'Built-in']];

    var ICON = Icons.fromBits({ w: 14, h: 14, d: [
        0x0F, 0xC0, 0x10, 0x20, 0x20, 0x10, 0x23, 0x10, 0x24, 0x90, 0x24, 0x90, 0x23, 0x10,
        0x10, 0x20, 0x10, 0x20, 0x08, 0x40, 0x04, 0x80, 0x04, 0x80, 0x03, 0x00, 0x00, 0x00
    ] });

    function WardriveScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Wardriving';
        this.breadcrumbTitle = 'Wardriving';
        this._isApp  = true;
        this._state  = null;
        this._error  = 'Starting...';
        this._scroll = 0;
        this._mapBtn = new UI.MiddleToggleButton('Map', 1, 48, 4, 'edit', null, false);
        this._logBtn = new UI.MiddleToggleButton('Log', 3, 48, 4, 'del', null, false);
        this._wifiBtn = new UI.RightButton('Wi-Fi', 48, 'run');
        this._pickers = { adapter: { options: [] } };   // see _renderDropdown
        this._dropdownKey = null;
        this._dropdownIndex = 0;
    }
    WardriveScene.ICON = ICON;

    function repaint() { if (window.requestRender) window.requestRender(); }

    WardriveScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new WardriveScene(sm); });
        }
        this._poll();
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };

    WardriveScene.prototype.exit = function() {
        this._active = false;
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

    WardriveScene.prototype._poll = function() {
        if (!this._busy) this._request('/api/wardrive' + (this._mapBtn.toggled ? '?map=1' : ''));
    };
    WardriveScene.prototype._request = function(url, opts) {
        var self = this;
        this._busy = true;
        fetch(url, opts || { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            self._state = d;
            self._error = null;
            self._logBtn.toggled = d.logging;
        }).catch(function() {
            self._error = 'No connection to server';
        }).then(function() {
            self._busy = false;
            if (self._active) repaint();
        });
    };

    WardriveScene.prototype._post = function(what, data) {
        this._request('/api/wardrive/' + what, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
        });
    };

    WardriveScene.prototype.handleInput = function(action) {
        if (this._dropdownKey) {
            var n = ADAPTERS.length;
            if (action === 'down') this._dropdownIndex = (this._dropdownIndex + 1) % n;
            if (action === 'up')   this._dropdownIndex = (this._dropdownIndex - 1 + n) % n;
            if (action === 'ok') this._post('adapter', { adapter: ADAPTERS[this._dropdownIndex][0] });
            if (action === 'ok' || action === 'back' || action === 'esc' || action === 'run') this._dropdownKey = null;
            repaint();
            return;
        }
        if (action === 'run' && this._state) {
            var now = this._state.adapter;
            this._dropdownIndex = ADAPTERS.findIndex(function(a) { return a[0] === now; });
            this._dropdownKey = 'adapter';
        }
        if (action === 'back' || action === 'esc') return 'pop';
        var max = this._state ? Math.max(0, this._state.networks.length - ROWS) : 0;
        if (action === 'up')   this._scroll = Math.max(0, Math.min(max, this._scroll) - 1);
        if (action === 'down') this._scroll = Math.min(max, this._scroll + 1);
        if (action === 'edit') { this._mapBtn.toggle(); this._poll(); }
        if ((action === 'ok' || action === 'del') && this._state) {
            this._post('log', { on: !this._state.logging });
        }
        repaint();
    };

    // Touchscreen: in the adapter dropdown a tap picks an option, outside closes it.
    // Elsewhere a tap does nothing: logging is switched with the Log button only.
    WardriveScene.prototype.handleTap = function(x, y) {
        if (!this._dropdownKey) return true;
        var chipX = 256 - MenuDropdownLine.CHIP_WIDTH - 5, i = Touch.row(y, 61, 14, 0);
        if (x >= chipX && x < chipX + MenuDropdownLine.CHIP_WIDTH && i >= 0 && i < ADAPTERS.length) {
            this._dropdownIndex = i;
            this.handleInput('ok');
        } else this.handleInput('back');
        return true;
    };

    function fit(F, text, w) {
        if (F.textWidth(text) <= w) return text;
        while (text && F.textWidth(text + '..') > w) text = text.slice(0, -1);
        return text + '..';
    }
    function gpsText(g) {
        if (!g.connected) return 'GPS service off';
        if (!g.device) return 'No GPS found';
        if (!g.fix) return 'GPS: no position yet' + (g.inView ? ' (' + g.sats + ' of ' + g.inView + ' sats)' : '');
        return 'GPS ' + g.fix.mode + 'D  ' + g.sats + ' sats'
            + (g.fix.acc === null ? '' : '  ~' + Math.round(g.fix.acc) + 'm');
    }
    function clock(s) {
        function p(n) { return ('0' + n).slice(-2); }
        return (s >= 3600 ? Math.floor(s / 3600) + ':' : '') + p(Math.floor(s / 60) % 60) + ':' + p(s % 60);
    }

    WardriveScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state;
        function text(t, x, y) { F.draw(ctx, t, x, y, '#000'); }
        function right(t, x, y) { text(t, x - F.textWidth(t), y); }
        function centred(t, y) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        // The grey title bar with the log state.
        UI.drawAppTitle(canvas, ICON, 'Wardriving', this._error || !s ? '' : !s.logging ? 'not logging'
            : !s.gps.fix ? 'LOG waits for GPS' : s.gps.fix.good ? 'LOG ' + clock(s.seconds) : 'LOG: better GPS');
        if (this._error || !s) { centred(this._error, 70); return; }

        text(gpsText(s.gps), 4, 30);
        right(s.gps.fix ? Math.round(s.gps.fix.speed * 3.6) + ' km/h' : '', 252, 30);
        text('Seen ' + s.seen + '   Saved ' + s.saved + '   Open ' + s.open, 4, 42);
        canvas.drawHLine(4, 55, 248, '#000');

        if (this._mapBtn.toggled) this._renderMap(canvas, centred);
        else if (s.error) centred(s.error, 80);
        else if (!s.networks.length) centred('Scanning...', 80);
        else {
            var first = Math.min(this._scroll, Math.max(0, s.networks.length - ROWS));
            s.networks.slice(first, first + ROWS).forEach(function(n, i) {
                var y = LIST_Y + i * ROW_H;
                if (n.saved) canvas.drawRect(4, y + 5, 4, 4, '#000');
                text(fit(F, n.ssid || '(hidden)', 130), 12, y);
                text(n.security, 150, y);
                right(String(n.channel), 208, y);
                right(String(n.rssi), 240, y);
            });
        }
        this._mapBtn.render(canvas);
        this._logBtn.render(canvas);
        this._wifiBtn.render(canvas);

        if (this._dropdownKey) {
            this._pickers.adapter.options = ADAPTERS.map(function(a) {
                return a[1] + (a[0] !== 'both' && !s[a[0]] ? ' (not found)' : '');
            });
            this._renderDropdown(canvas, canvas.w - MenuDropdownLine.CHIP_WIDTH - 5, 60, 'Scan with');
        }
    };
    WardriveScene.prototype._renderDropdown = InternetRadioScene.prototype._renderDropdown;

    WardriveScene.prototype._renderMap = function(canvas, centred) {
        var s = this._state, here = s.gps.fix;
        var all = (s.track || []).concat(s.points || [], here ? [here] : []);
        if (!all.length) { centred('No route yet', 72); return; }
        var lat = all.map(function(p) { return p.lat; }), lon = all.map(function(p) { return p.lon; });
        function min(a) { return a.reduce(function(x, y) { return Math.min(x, y); }); }
        function max(a) { return a.reduce(function(x, y) { return Math.max(x, y); }); }
        var midLat = (min(lat) + max(lat)) / 2, midLon = (min(lon) + max(lon)) / 2;
        var my = 111195, mx = my * Math.cos(midLat * Math.PI / 180);   // metres per degree
        // Metres per pixel, never closer than a 100 m wide view.
        var mpp = Math.max((max(lon) - min(lon)) * mx / (MAP_W - 12), (max(lat) - min(lat)) * my / (MAP_H - 12), 100 / MAP_W);
        function xy(p) {
            return [Math.round(MAP_X + MAP_W / 2 + (p.lon - midLon) * mx / mpp),
                    Math.round(MAP_Y + MAP_H / 2 - (p.lat - midLat) * my / mpp)];
        }
        (s.track || []).forEach(function(p) {
            var q = xy(p);
            canvas.drawRect(q[0], q[1], 1, 1, '#824704');
        });
        (s.points || []).forEach(function(p) {
            var q = xy(p);
            canvas.drawRect(q[0] - 1, q[1] - 1, 2, 2, '#000');
        });
        if (here) {
            var h = xy(here);
            canvas.drawRoundFrame(h[0] - 4, h[1] - 4, 9, 9, 3, '#000');
        }
        // Scale bar: the largest round length that fits in 60 pixels.
        var len = 10;
        [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000].forEach(function(m) {
            if (m / mpp <= 60) len = m;
        });
        canvas.drawHLine(MAP_X, MAP_Y + MAP_H - 1, Math.round(len / mpp), '#000');
        HaxrcorpFont16.draw(canvas.ctx, len >= 1000 ? len / 1000 + ' km' : len + ' m', MAP_X, MAP_Y + MAP_H - 15, '#000');
    };

    return WardriveScene;
})();
