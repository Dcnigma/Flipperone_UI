/**
 * Shared look of the Settings screens (title bar, label and value rows,
 * bars), and the System info screen.
 */
var SettingsUI = (function() {
    var TITLE_H = 16, ROW_H = 12, LABEL = '#824704';

    function repaint() { if (window.requestRender) window.requestRender(); }
    function fit(t, w) {
        var F = HaxrcorpFont16;
        t = String(t === null || t === undefined ? '' : t).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[^\x20-\x7e]/g, '?');
        if (F.textWidth(t) <= w) return t;
        while (t && F.textWidth(t + '..') > w) t = t.slice(0, -1);
        return t + '..';
    }
    function bytes(n) {
        if (n === null || n === undefined) return '-';
        var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
        while (n >= 1000 && i < u.length - 1) { n /= 1024; i++; }
        return (n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)) + ' ' + u[i];
    }
    function duration(s) {
        if (s === null || s === undefined) return '-';
        var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
        return d ? d + 'd ' + h + 'h' : h ? h + 'h ' + m + 'm' : m + ' min';
    }
    /** Amber page, status bar and the grey title bar; returns the first free y. */
    function frame(canvas, icon, title, right) {
        var F = HaxrcorpFont16, y = UI.STATUS_BAR_H;
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, y, canvas.w, TITLE_H, '#C2741A');
        if (icon) canvas.drawSprite(icon, 2, y + 1, '#000');
        Born2bSportyV2Medium.draw(canvas.ctx, title, 18, y + 1, '#000');
        if (right) F.draw(canvas.ctx, right, 252 - F.textWidth(right), y + 2, '#000');
        return y + TITLE_H + 2;
    }
    function text(canvas, t, x, y, color) { HaxrcorpFont16.draw(canvas.ctx, t, x, y, color || '#000'); }
    /** A label in brown and its value in black. */
    function row(canvas, label, value, y, valueX) {
        valueX = valueX || 58;
        text(canvas, label, 5, y, LABEL);
        text(canvas, fit(value, 250 - valueX), valueX, y);
    }
    /** A bar filled for the part 0..1, 6 px high, centred on a text row. */
    function bar(canvas, x, y, w, part) {
        part = Math.max(0, Math.min(1, part || 0));
        canvas.drawFrame(x, y + 3, w, 7, '#000');
        var f = Math.round((w - 2) * part);
        if (f > 0) canvas.drawRect(x + 1, y + 4, f, 5, '#000');
    }
    function get(url) {
        return fetch(url, { cache: 'no-store' }).then(function(r) { return r.json(); });
    }
    function post(url, body) {
        return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
            .then(function(r) { return r.json(); });
    }

    return {
        TITLE_H: TITLE_H, ROW_H: ROW_H, LABEL: LABEL,
        repaint: repaint, fit: fit, bytes: bytes, duration: duration,
        frame: frame, text: text, row: row, bar: bar, get: get, post: post
    };
})();

var SystemInfoScene = (function() {
    var S = SettingsUI;
    var ICON = Icons.fromRows([
        '..............',
        '...#.#.#.#....',
        '..#########...',
        '.##.......##..',
        '..#.#####.#...',
        '.##.#...#.##..',
        '..#.#...#.#...',
        '.##.#...#.##..',
        '..#.#####.#...',
        '.##.......##..',
        '..#########...',
        '...#.#.#.#....',
        '..............',
        '..............'
    ]);

    function SystemInfoScene() {
        this.displayName = 'System info';
        this.breadcrumbTitle = 'System info';
        this._d = null;
        this._error = 'Loading...';
    }
    SystemInfoScene.ICON = ICON;

    SystemInfoScene.prototype.enter = function() {
        var self = this;
        this._load();
        this._timer = setInterval(function() { self._load(); }, 2000);
    };
    SystemInfoScene.prototype.exit = function() { clearInterval(this._timer); };
    SystemInfoScene.prototype._load = function() {
        var self = this;
        S.get('/api/settings/system').then(function(d) { self._d = d; self._error = ''; S.repaint(); },
            function() { self._error = 'No answer from the server'; S.repaint(); });
    };
    SystemInfoScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
    };

    SystemInfoScene.prototype.render = function(canvas) {
        var d = this._d, y = S.frame(canvas, ICON, 'System', d ? d.host : '');
        if (!d) return S.text(canvas, this._error, 6, y + 30);
        var H = S.ROW_H;
        S.row(canvas, 'Device', d.model, y); y += H;
        S.row(canvas, 'System', d.os, y); y += H;
        S.row(canvas, 'Kernel', d.kernel, y); y += H;
        S.row(canvas, 'Running', S.duration(d.uptime), y); y += H;
        S.row(canvas, 'CPU', d.cores + ' cores   ' + d.mhz + ' of ' + d.maxMhz + ' MHz' + (d.temp !== null ? '   ' + Math.round(d.temp) + ' C' : ''), y); y += H;
        S.text(canvas, 'Load', 5, y, S.LABEL);
        S.bar(canvas, 58, y, 70, d.load[0] / d.cores);
        S.text(canvas, d.load.join('  '), 134, y); y += H;
        S.text(canvas, 'Memory', 5, y, S.LABEL);
        S.bar(canvas, 58, y, 70, d.memUsed / d.memTotal);
        S.text(canvas, S.bytes(d.memUsed) + ' of ' + S.bytes(d.memTotal), 134, y); y += H;
        S.row(canvas, 'UI', (d.version || 'unknown') + (d.branch ? '   ' + d.branch : ''), y);
    };

    return SystemInfoScene;
})();
