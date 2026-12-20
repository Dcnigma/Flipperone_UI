/**
 * SatellitesScene
 *
 * What the GPS receiver hears. Pages:
 *   sky:      where the satellites are, north up, the edge is the horizon.
 *   signal:   a bar per satellite.
 *   position: where we are.
 * Filled means used for the position.
 */
var SatellitesScene = (function() {
    var POLL_MS = 1000, TITLE_H = 16, PITCH = 14;
    var CX = 60, CY = 80, R = 43;        // sky plot
    var MAX_BARS = 18, STRONG = 50;      // dB at the top of the signal page
    var GOOD = 35;                       // enough to get a position quickly
    var COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

    var ICON = Icons.fromRows([
        '..##..........',
        '.####.........',
        '.#####........',
        '..####........',
        '...##.#.......',
        '.....###......',
        '....####.#....',
        '.....##.#.....',
        '..#....#.##...',
        '..#.....####..',
        '...##...#####.',
        '.#.......####.',
        '..##......##..',
        '....##........'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }
    function clock(s) { return Math.floor(s / 60) + ':' + ('0' + s % 60).slice(-2); }
    function located(s) { return s.el !== null && s.az !== null; }
    function degrees(v, plus, minus) { return Math.abs(v).toFixed(5) + ' ' + (v < 0 ? minus : plus); }

    function SatellitesScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Satellites';
        this.breadcrumbTitle = 'Satellites';
        this._isApp = true;
        this._state = null;
        this._error = 'Starting...';
        this._signalBtn   = new UI.MiddleToggleButton('Signal', 1, 48, 4, 'edit', null, false);
        this._positionBtn = new UI.MiddleToggleButton('Position', 3, 48, 4, 'del', null, false);
    }
    SatellitesScene.ICON = ICON;

    SatellitesScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new SatellitesScene(sm); });
        }
        this._poll();
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };

    SatellitesScene.prototype.exit = function() {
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

    SatellitesScene.prototype._poll = function() {
        var self = this;
        if (this._busy) return;
        this._busy = true;
        fetch('/api/satellites', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            self._state = d;
            self._error = !d.connected ? 'GPS service off' : !d.device ? 'No GPS found' : null;
        }).catch(function() {
            self._error = 'No connection to server';
        }).then(function() {
            self._busy = false;
            if (self._active) repaint();
        });
    };

    SatellitesScene.prototype.handleInput = function(action) {
        var signal = this._signalBtn, position = this._positionBtn;
        if (action === 'back' || action === 'esc') {
            if (!signal.toggled && !position.toggled) return 'pop';
            signal.toggled = position.toggled = false;
        } else if (action === 'edit') {
            signal.toggled = !signal.toggled;
            position.toggled = false;
        } else if (action === 'del') {
            position.toggled = !position.toggled;
            signal.toggled = false;
        }
        repaint();
    };

    SatellitesScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state;
        var titleY = UI.STATUS_BAR_H, top = titleY + TITLE_H;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y) { text(t, x - F.textWidth(t), y); }
        function centred(t, y) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#C2741A');
        canvas.drawSprite(ICON, 2, titleY + 1, '#000');
        Born2bSportyV2Medium.draw(ctx, 'Satellites', 18, titleY + 1, '#000');
        if (this._error || !s) centred(this._error, 72);
        else {
            right(s.fix ? s.fix.mode + 'D position' : s.searching === null ? '' : 'Searching ' + clock(s.searching), 252, titleY + 1);
            if (this._signalBtn.toggled) this._renderSignal(canvas, text, right, centred, top, s);
            else if (this._positionBtn.toggled) this._renderPosition(text, centred, top, s);
            else this._renderSky(canvas, text, top, s);
        }
        this._signalBtn.render(canvas);
        this._positionBtn.render(canvas);
    };

    function circle(canvas, r, color, step) {
        for (var a = 0; a < 360; a += step) {
            canvas.drawPixel(Math.round(CX + r * Math.sin(a * Math.PI / 180)), Math.round(CY - r * Math.cos(a * Math.PI / 180)), color);
        }
    }

    SatellitesScene.prototype._renderSky = function(canvas, text, top, s) {
        circle(canvas, R, '#000', 1);
        circle(canvas, R / 2, '#824704', 8);       // halfway up
        canvas.drawRect(CX, CY, 1, 1, '#824704');  // straight up
        text('N', CX - 2, CY - R + 1); text('S', CX - 2, CY + R - 13);
        text('W', CX - R - 11, CY - 6); text('E', CX + R + 5, CY - 6);

        var known = s.satellites.filter(located), used = s.satellites.filter(function(x) { return x.used; });
        known.forEach(function(x) {
            var r = R * (90 - Math.max(0, x.el)) / 90, a = x.az * Math.PI / 180;
            var px = Math.round(CX + r * Math.sin(a)) - 2, py = Math.round(CY - r * Math.cos(a)) - 2;
            if (x.used) canvas.drawRect(px, py, 5, 5, '#000');
            else {
                canvas.drawRect(px, py, 5, 5, '#ffab3d');
                canvas.drawFrame(px, py, 5, 5, '#000');
            }
        });

        var best = s.satellites.reduce(function(m, x) { return Math.max(m, x.signal); }, 0);
        var lines = ['Used: ' + used.length, 'In view: ' + known.length, 'Best signal: ' + (best ? best + ' dB' : 'none')];
        if (s.fix) {
            lines.push(s.fix.acc === null ? 'Position found' : 'Position within ~' + Math.round(s.fix.acc) + ' m');
        } else if (best >= GOOD) lines.push('Good signal: keep it', 'still for a minute');
        else lines.push('Signal too weak.', 'Try a window or outside.');
        lines.forEach(function(l, i) { text(l, 120, top + 4 + i * PITCH + (i > 2 ? 4 : 0)); });
    };

    SatellitesScene.prototype._renderSignal = function(canvas, text, right, centred, top, s) {
        var list = s.satellites.filter(function(x) { return x.signal > 0; }).sort(function(a, b) {
            return b.used - a.used || located(b) - located(a) || b.signal - a.signal;
        }).slice(0, MAX_BARS);
        if (!list.length) { centred('No signal at all', 72); return; }
        var F = HaxrcorpFont16, base = canvas.h - 33, H = base - top - 14;
        function y(signal) { return base - Math.round(H * Math.min(STRONG, signal) / STRONG); }
        for (var x = 4; x < 250; x += 4) canvas.drawRect(x, y(GOOD), 2, 1, '#824704');
        text('Above the line is good', 4, top + 1);
        right('Best ' + list.reduce(function(m, x) { return Math.max(m, x.signal); }, 0) + ' dB', 252, top + 1);
        list.forEach(function(x, i) {
            var left = 5 + i * 14, h = base - y(x.signal);
            if (x.used) canvas.drawRect(left, base - h, 11, h, '#000');
            else if (located(x)) canvas.drawRect(left, base - h, 11, h, '#824704');
            else canvas.drawFrame(left, base - h, 11, h, '#824704');      // probably noise
            var label = String(x.id);
            text(label, left + Math.floor((11 - F.textWidth(label)) / 2), base + 1);
        });
    };

    SatellitesScene.prototype._renderPosition = function(text, centred, top, s) {
        var f = s.fix;
        if (!f) { centred('No position yet', 66); return; }
        var rows = [['Latitude', degrees(f.lat, 'N', 'S')], ['Longitude', degrees(f.lon, 'E', 'W')],
            ['Height', f.mode < 3 || typeof f.alt !== 'number' ? 'unknown' : Math.round(f.alt) + ' m above sea level'],
            ['Accuracy', f.acc === null ? 'unknown' : 'about ' + Math.round(f.acc) + ' m'],
            // The direction means nothing when standing still.
            ['Speed', (f.speed * 3.6).toFixed(1) + ' km/h' + (f.speed > 0.8 && typeof f.track === 'number'
                ? ', going ' + COMPASS[Math.round(f.track / 45) % 8] : '')],
            ['GPS time', f.time ? f.time.slice(0, 10) + ' ' + f.time.slice(11, 19) + ' UTC' : 'unknown']];
        rows.forEach(function(r, i) {
            text(r[0], 6, top + 3 + i * PITCH);
            text(r[1], 76, top + 3 + i * PITCH);
        });
    };

    return SatellitesScene;
})();
