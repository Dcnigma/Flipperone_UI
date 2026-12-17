/**
 * PowerScene (Settings > Battery info)
 *
 * The battery when there is one (gauge or UPS), otherwise the power supply:
 * the 5 V input, the USB ports, and whether the Pi had to slow down since it
 * started. Batteries of connected devices such as the controller below.
 */
var PowerScene = (function() {
    var S = SettingsUI;
    var ICON = Icons.fromRows([
        '..............',
        '....##..##....',
        '....##..##....',
        '..##########..',
        '..##########..',
        '..##########..',
        '...########...',
        '....######....',
        '.....####.....',
        '......##......',
        '......##......',
        '......##......',
        '..............',
        '..............'
    ]);

    function PowerScene() {
        this.displayName = 'Battery info';
        this.breadcrumbTitle = 'Battery info';
        this._battery = null;       // /api/power
        this._info = null;          // /api/settings/power
        this._error = 'Loading...';
    }

    PowerScene.prototype.enter = function() {
        var self = this;
        this._load();
        this._timer = setInterval(function() { self._load(); }, 2000);
    };
    PowerScene.prototype.exit = function() { clearInterval(this._timer); };
    PowerScene.prototype._load = function() {
        var self = this;
        Promise.all([S.get('/api/power'), S.get('/api/settings/power')]).then(function(r) {
            self._battery = r[0]; self._info = r[1]; self._error = ''; S.repaint();
        }, function() { self._error = 'No answer from the server'; S.repaint(); });
    };
    PowerScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
    };

    function time(sec) { return sec === null || sec === undefined || sec < 0 ? null : S.duration(sec); }

    /** Big battery with its charge, at x, y; 44 x 20. */
    function drawBattery(canvas, x, y, pct, charging) {
        canvas.drawFrame(x, y, 40, 20, '#000');
        canvas.drawFrame(x + 1, y + 1, 38, 18, '#000');
        canvas.drawRect(x + 40, y + 6, 3, 8, '#000');
        var f = Math.round(34 * Math.max(0, Math.min(100, pct || 0)) / 100);
        if (f > 0) canvas.drawRect(x + 3, y + 3, f, 14, '#000');
        if (charging) {                     // lightning bolt, cut out of the fill
            var c = f > 16 ? '#ffab3d' : '#000';
            [[22, 4, 2], [20, 6, 3], [18, 8, 6], [20, 10, 3], [19, 12, 2], [18, 14, 1]].forEach(function(p) {
                canvas.drawRect(x + p[0], y + p[1], p[2], 2, c);
            });
        }
    }

    PowerScene.prototype.render = function(canvas) {
        var b = this._battery, info = this._info, H = S.ROW_H;
        var has = b && b.available;
        var y = S.frame(canvas, ICON, 'Power', has ? (b.capacity !== null ? b.capacity + '%' : '') : 'Power supply');
        if (!b || !info) return S.text(canvas, this._error, 6, y + 30);

        if (has) {
            var charging = b.status === 'Charging';
            drawBattery(canvas, 6, y + 1, b.capacity, charging);
            var left = charging ? time(b.timeToFull) : b.status === 'Full' ? null : time(b.timeToEmpty);
            S.text(canvas, (b.status || 'Unknown') + (b.capacity !== null ? '  ' + b.capacity + '%' : ''), 56, y);
            S.text(canvas, left ? left + (charging ? ' until full' : ' left') : b.status === 'Full' ? 'Fully charged' : '', 56, y + H, S.LABEL);
            y += 2 * H + 1;
            var parts = [];
            if (b.voltage !== null) parts.push(b.voltage.toFixed(2) + ' V');
            if (b.current !== null) parts.push(b.current.toFixed(2) + ' A');
            if (b.power !== null) parts.push(b.power.toFixed(1) + ' W');
            if (b.temp !== null) parts.push((b.temp / 10).toFixed(1) + ' C');
            S.row(canvas, 'Battery', parts.join('   ') || '-', y); y += H;
        } else {
            S.row(canvas, 'Source', 'Power supply, no battery', y); y += H;
        }

        var supply = info.supply && info.supply.state;
        S.row(canvas, '5V input', b.lowVoltage === null ? 'unknown' : b.lowVoltage ? 'Too low!' : 'OK', y); y += H;
        S.row(canvas, 'USB ports', supply === 'usb' ? 'Drawing too much!' : 'OK', y); y += H;
        var now = (info.throttled || []).filter(function(t) { return t.when === 'now'; }).map(function(t) { return t.what; });
        var boot = (info.throttled || []).filter(function(t) { return t.when === 'boot'; }).map(function(t) { return t.what; });
        S.row(canvas, 'Right now', info.throttled === null ? 'unknown' : now.length ? now.join(', ') : 'Full speed', y); y += H;
        S.row(canvas, 'Since start', info.throttled === null ? 'unknown' : boot.length ? boot.join(', ') : 'No problems', y); y += H;
        S.row(canvas, 'CPU temp', info.temp === null ? '-' : info.temp.toFixed(1) + ' C', y); y += H;
        (info.devices || []).forEach(function(d) {
            if (y > canvas.h - H) return;
            S.text(canvas, S.fit(d.name, 50), 5, y, S.LABEL);
            if (d.capacity !== null) S.bar(canvas, 58, y, 40, d.capacity / 100);
            S.text(canvas, (d.capacity !== null ? d.capacity + '%  ' : '') + (d.status || ''), 104, y);
            y += H;
        });
        if (!has && y <= canvas.h - H) S.row(canvas, 'Battery', 'none, a UPS is shown here', y);
    };

    return PowerScene;
})();
