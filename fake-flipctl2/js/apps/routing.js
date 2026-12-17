/**
 * RoutingScene
 *
 * Every connection with an address, which one the internet goes through, and
 * a check of router, internet and name lookup. Triangle checks again.
 */
var RoutingScene = (function() {
    var POLL_MS = 3000, TITLE_H = 16, ROW_H = 12, VISIBLE = 3;

    var ICON = Icons.fromRows([
        '..............',
        '......##......',
        '.....####.....',
        '......##......',
        '......##......',
        '..#...##...#..',
        '.##########...',
        '..#...##...#..',
        '......##......',
        '......##......',
        '....######....',
        '....#....#....',
        '....######....',
        '..............'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }
    function fit(t, w) {
        var F = HaxrcorpFont16;
        t = String(t).replace(/[^\x20-\x7e]/g, '?');
        if (F.textWidth(t) <= w) return t;
        while (t && F.textWidth(t + '..') > w) t = t.slice(0, -1);
        return t + '..';
    }

    function RoutingScene() {
        this.displayName = 'Routing info';
        this.breadcrumbTitle = 'Routing info';
        this._data = null;
        this._error = 'Loading...';
        this._check = null;
        this._top = 0;
        this._checkBtn = new UI.RightButton('Check', 48, 'run');
    }

    RoutingScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        this._load();
        this._timer = setInterval(function() { self._load(); }, POLL_MS);
        this._runCheck();
    };
    RoutingScene.prototype.exit = function() {
        this._active = false;
        clearInterval(this._timer);
    };

    RoutingScene.prototype._load = function() {
        var self = this;
        fetch('/api/routing', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            self._data = d;
            self._error = null;
        }).catch(function() { self._error = 'No connection to server'; }).then(function() { if (self._active) repaint(); });
    };
    RoutingScene.prototype._runCheck = function() {
        var self = this;
        if (this._check && this._check.busy) return;
        this._check = { busy: true };
        fetch('/api/routing/check', { method: 'POST', cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            self._check = d;
        }).catch(function() { self._check = null; }).then(function() { if (self._active) repaint(); });
    };

    RoutingScene.prototype.handleInput = function(action) {
        var n = this._data ? this._data.connections.length : 0;
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'run') this._runCheck();
        else if (action === 'up') this._top = Math.max(0, this._top - 1);
        else if (action === 'down') this._top = Math.max(0, Math.min(n - VISIBLE, this._top + 1));
        repaint();
    };

    RoutingScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, d = this._data, c = this._check, titleY = UI.STATUS_BAR_H;
        var y = titleY + TITLE_H + 2;
        function text(t, x, yy, color) { F.draw(ctx, t, x, yy, color || '#000'); }
        function right(t, x, yy) { text(t, x - F.textWidth(t), yy); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#D9D9D9');
        canvas.drawSprite(ICON, 2, titleY + 1, '#000');
        Born2bSportyV2Medium.draw(ctx, 'Routing', 18, titleY + 1, '#000');
        var state = !c || c.busy ? 'Checking...' : c.internet !== null ? 'Internet OK' : c.gateway !== null ? 'No internet' : 'No router';
        right(state, 252, titleY + 2);
        if (this._error) { text(this._error, 6, y + 30); return; }

        var list = d.connections;
        if (!list.length) text('Not connected to any network.', 6, y + 2);
        for (var i = 0; i < VISIBLE && this._top + i < list.length; i++) {
            var k = list[this._top + i], ry = y + i * (2 * ROW_H + 2), used = k.internet;
            if (used) canvas.drawRoundRect(1, ry, 248, 2 * ROW_H + 1, 3, '#000');
            var color = used ? '#ffab3d' : '#000';
            var head = k.type + (k.name ? ' ' + k.name : '') + '  ' + k.dev;
            var ip = k.ip || 'no address';
            F.draw(ctx, ip, 245 - F.textWidth(ip), ry, color);
            F.draw(ctx, fit(head, 236 - F.textWidth(ip)), 5, ry, color);
            var sub = k.gateway ? 'router ' + k.gateway + '   priority ' + (k.metric === null ? '-' : k.metric) : 'no router';
            if (used) sub = 'internet  -  ' + sub;
            F.draw(ctx, fit(sub, 238), 5, ry + ROW_H, color);
        }
        if (list.length > VISIBLE) new UI.Scrollbar(list.length - VISIBLE + 1, 1, this._top).render(canvas, 252, y, 3 * (2 * ROW_H + 2) - 2, 1);

        var by = y + VISIBLE * (2 * ROW_H + 2) + 1;
        canvas.drawRect(0, by - 2, canvas.w, 1, '#824704');
        function ms(v) { return v === null ? 'no' : v + ' ms'; }
        var line = c && !c.busy ? 'Router ' + ms(c.gateway) + '   Internet ' + ms(c.internet) + '   Names ' + (c.dns ? 'ok' : 'no') : 'Checking...';
        text(fit(line, 196), 5, by);
        this._checkBtn.render(canvas);
        if (d.dns.length) text(fit('DNS ' + d.dns.slice(0, 2).join('  '), 196), 5, by + ROW_H - 1, '#000');
    };

    return RoutingScene;
})();
