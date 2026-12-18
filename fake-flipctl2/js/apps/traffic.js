/**
 * TrafficScene
 *
 * Network traffic of this device, and with the bridge on also that of the
 * device behind it. Pages:
 *   graph: speed in the last minute. Left/right picks the adapter.
 *   hosts: who it talks to, most data first. OK shows more about one.
 *   types: what kind of traffic it is.
 * Save writes everything to a file for Wireshark; that goes on after leaving.
 */
var TrafficScene = (function() {
    var POLL_MS = 1000, TITLE_H = 16, LIST_ROWS = 7, LIST_PITCH = 14, POINTS = 60;

    var ICON = Icons.fromRows([
        '..............',
        '...#......##..',
        '..###.....##..',
        '.#####....##..',
        '#######...##..',
        '..###.....##..',
        '..###.....##..',
        '..###.....##..',
        '..###.....##..',
        '..###...#######',
        '..###....#####.',
        '..###.....###..',
        '..###......#...',
        '..............'
    ].map(function(r) { return (r + '..').slice(0, 14); }));

    var chosen = 'all';      // adapter; kept between visits

    function repaint() { if (window.requestRender) window.requestRender(); }
    // The bitmap font has ASCII only.
    function ascii(s) { return String(s).replace(/[^\x20-\x7e]/g, '?'); }
    function fit(text, w) {
        var F = HaxrcorpFont16;
        text = ascii(text);
        if (F.textWidth(text) <= w) return text;
        while (text && F.textWidth(text + '..') > w) text = text.slice(0, -1);
        return text + '..';
    }
    // The end of a name says most: "..video.example.com".
    function fitEnd(text, w) {
        var F = HaxrcorpFont16;
        text = ascii(text);
        if (F.textWidth(text) <= w) return text;
        while (text && F.textWidth('..' + text) > w) text = text.slice(1);
        return '..' + text;
    }
    function bytes(n) {
        if (n < 1000) return n + ' B';
        var units = ['kB', 'MB', 'GB', 'TB'], i = -1;
        do { n /= 1000; i++; } while (n >= 999.5 && i < 3);
        return (n < 10 ? n.toFixed(1) : Math.round(n)) + ' ' + units[i];
    }
    function clock(s) { return Math.floor(s / 60) + ':' + ('0' + s % 60).slice(-2); }
    function sum(list, f) { return list.reduce(function(n, x) { return n + f(x); }, 0); }

    function TrafficScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Network traffic';
        this.breadcrumbTitle = 'Network traffic';
        this._isApp  = true;
        this._page   = 'graph';
        this._state  = null;
        this._error  = 'Starting...';
        this._note   = '';
        this._hosts  = [];
        this._picked = null;     // address
        this._scroll = 0;
        this._hostsBtn = new UI.MiddleToggleButton('Hosts', 1, 48, 4, 'edit', null, false);
        this._typesBtn = new UI.MiddleToggleButton('Types', 3, 48, 4, 'del', null, false);
        this._saveBtn  = new UI.RightButton('Save', 48, 'run');
    }
    TrafficScene.ICON = ICON;
    TrafficScene.choose = function(adapter) { chosen = adapter; };

    TrafficScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new TrafficScene(sm); });
        }
        this._poll();
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };

    TrafficScene.prototype.exit = function() {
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

    TrafficScene.prototype._poll = function() {
        var self = this;
        if (this._busy) return;
        this._busy = true;
        fetch('/api/traffic', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            self._state = d;
            self._error = d.error || (d.adapters ? d.adapters.length ? null : 'No network adapter' : 'Starting...');
            if (d.adapters) self._update();
        }).catch(function() {
            self._error = 'No connection to server';
        }).then(function() {
            self._busy = false;
            if (self._active) repaint();
        });
    };

    // Names of the adapters shown.
    TrafficScene.prototype._adapters = function() {
        var all = this._state.adapters;
        var one = all.filter(function(a) { return a.name === chosen; });
        return one.length ? one : all;
    };
    TrafficScene.prototype._adapterLabel = function() {
        var list = this._adapters();
        if (list.length > 1) return 'All adapters';
        var a = list[0];
        if (a.name === 'bridge') return 'Bridge';
        return (a.wifi ? 'Wi-Fi ' : 'Cable ') + a.name + (a.up ? '' : ' (off)');
    };
    TrafficScene.prototype._update = function() {
        var names = this._adapters().map(function(a) { return a.name; }), byIp = {}, list = this._hosts = [];
        this._state.hosts.forEach(function(h) {
            if (names.indexOf(h.iface) < 0) return;
            var m = byIp[h.ip];
            if (!m) {
                list.push(byIp[h.ip] = Object.assign({}, h, { services: h.services.slice(), programs: h.programs.slice() }));
                return;
            }
            m.rx += h.rx; m.tx += h.tx; m.rate += h.rate; m.age = Math.min(m.age, h.age);
            ['services', 'programs'].forEach(function(k) {
                h[k].forEach(function(x) { if (m[k].indexOf(x) < 0) m[k].push(x); });
            });
        });
        list.sort(function(a, b) { return b.rx + b.tx - a.rx - a.tx; });
    };
    TrafficScene.prototype._index = function() {
        var ip = this._picked;
        return Math.max(0, this._hosts.findIndex(function(h) { return h.ip === ip; }));
    };

    TrafficScene.prototype._save = function() {
        var self = this, on = !this._state.saving;
        fetch('/api/traffic/' + (on ? 'save' : 'stop'), {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ adapters: this._adapters().filter(function(a) { return a.up; }).map(function(a) { return a.port; }) })
        }).then(function(r) { return r.json(); }).then(function(r) {
            self._note = r.success ? '' : r.error;
            self._poll();
        }).catch(function() {});
    };

    TrafficScene.prototype.handleInput = function(action) {
        var page = this._page;
        if (action === 'back' || action === 'esc') {
            if (page === 'graph') return 'pop';
            this._page = page === 'host' ? 'hosts' : 'graph';
        } else if (action === 'edit') this._page = page === 'hosts' || page === 'host' ? 'graph' : 'hosts';
        else if (action === 'del') this._page = page === 'types' ? 'graph' : 'types';
        else if (this._error) return;
        else if (action === 'run') this._save();
        else if ((action === 'left' || action === 'right') && page !== 'host') {
            var all = ['all'].concat(this._state.adapters.map(function(a) { return a.name; }));
            var i = Math.max(0, all.indexOf(chosen)) + (action === 'left' ? -1 : 1);
            chosen = all[(i + all.length) % all.length];
            this._update();
        } else if (page === 'hosts' && this._hosts.length) {
            var at = this._index();
            if (action === 'up') at = Math.max(0, at - 1);
            if (action === 'down') at = Math.min(this._hosts.length - 1, at + 1);
            this._picked = this._hosts[at].ip;
            if (action === 'ok') { this._page = 'host'; this._scroll = 0; }
        } else if (page === 'host') {
            if (action === 'up') this._scroll = Math.max(0, this._scroll - 1);
            if (action === 'down') this._scroll++;       // limited in render
        }
        this._hostsBtn.toggled = this._page === 'hosts' || this._page === 'host';
        this._typesBtn.toggled = this._page === 'types';
        repaint();
    };

    // Touchscreen: tap the adapter name for the previous/next one, tap a host to select it, again to open it.
    TrafficScene.prototype.handleTap = function(x, y) {
        var F = HaxrcorpFont16, titleY = UI.STATUS_BAR_H, top = titleY + TITLE_H, page = this._page;
        if (this._error) return true;
        if (y < top) {
            var w = page === 'host' ? 0 : F.textWidth('< ' + this._adapterLabel() + ' >');
            if (w && x >= 252 - w) this.handleInput(x < 252 - w / 2 ? 'left' : 'right');
            return true;
        }
        var list = this._hosts;
        if (page !== 'hosts' || !list.length) return true;
        var sel = this._index(), first = Math.max(0, Math.min(sel - 3, list.length - LIST_ROWS));
        var i = Touch.row(y, top + 2, LIST_PITCH, first);
        if (i < first || i >= list.length || i >= first + LIST_ROWS) return true;
        if (i !== sel) { this._picked = list[i].ip; return true; }
        this.handleInput('ok');
        return true;
    };

    TrafficScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state, page = this._page;
        var titleY = UI.STATUS_BAR_H, top = titleY + TITLE_H;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function centred(t, y) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#D9D9D9');
        canvas.drawSprite(ICON, 2, titleY + 1, '#000');
        Born2bSportyV2Medium.draw(ctx, page === 'types' ? 'Types' : page === 'graph' ? 'Traffic' : 'Hosts', 18, titleY + 1, '#000');
        if (this._error) centred(this._error, 72);
        else {
            right(page === 'host' ? '' : '< ' + this._adapterLabel() + ' >', 252, titleY + 1);
            if (page === 'graph') this._renderGraph(canvas, text, right, top, s);
            else if (page === 'types') this._renderTypes(canvas, text, right, centred, top, s);
            else if (!this._hosts.length) centred('No traffic yet', 72);
            else if (page === 'hosts') this._renderHosts(canvas, text, right, top);
            else this._renderHost(text, right, top, this._hosts[this._index()]);
            this._saveBtn.text = s.saving ? 'Stop' : 'Save';
            this._saveBtn.render(canvas);
        }
        this._hostsBtn.render(canvas);
        this._typesBtn.render(canvas);
    };

    TrafficScene.prototype._renderGraph = function(canvas, text, right, top, s) {
        var list = this._adapters(), points = [], x0 = 8, base = top + 56, UP = 22, DOWN = 38;
        for (var i = 0; i < POINTS; i++) {
            var p = [0, 0];
            list.forEach(function(a) {
                var h = a.history[a.history.length - POINTS + i];
                if (h) { p[0] += h[0]; p[1] += h[1]; }
            });
            points.push(p);
        }
        var now = points[POINTS - 1];
        text('Down ' + bytes(now[0]) + '/s', 6, top + 1);
        right('Up ' + bytes(now[1]) + '/s', 250, top + 1);
        // Down grows upwards in black, up hangs below the line in brown; own scales.
        function peak(k) { return Math.max.apply(null, points.map(function(p) { return p[k]; }).concat(1000)); }
        var maxDown = peak(0), maxUp = peak(1);
        points.forEach(function(p, i) {
            var d = Math.round(DOWN * p[0] / maxDown), u = Math.round(UP * p[1] / maxUp);
            if (d) canvas.drawRect(x0 + i * 4, base - d, 3, d, '#000');
            if (u) canvas.drawRect(x0 + i * 4, base + 1, 3, u, '#824704');
        });
        canvas.drawHLine(6, base, 244, '#000');
        var y = top + 82, v = s.saved;
        if (this._note) text(this._note, 6, y);
        else if (s.saving) text('Saving ' + clock(v.seconds) + ', ' + bytes(v.bytes), 6, y);
        else if (v) text(v.error || (v.full ? 'File is full: ' : 'Saved: ') + bytes(v.bytes), 6, y);
        else text('Total ' + bytes(sum(list, function(a) { return a.rx; })) + ' down, '
            + bytes(sum(list, function(a) { return a.tx; })) + ' up', 6, y);
        right('Peak ' + bytes(maxDown) + '/s', 250, y);
    };

    TrafficScene.prototype._renderHosts = function(canvas, text, right, top) {
        var list = this._hosts, sel = this._index();
        var first = Math.max(0, Math.min(sel - 3, list.length - LIST_ROWS));
        list.slice(first, first + LIST_ROWS).forEach(function(h, i) {
            var y = top + 2 + i * LIST_PITCH, c = '#000';
            if (first + i === sel) {
                canvas.drawRoundRect(2, y, 252, LIST_PITCH, 3, '#000');
                c = '#ffab3d';
            }
            if (h.rate) canvas.drawRect(6, y + 5, 4, 4, c);     // busy now
            text(fitEnd(h.name || h.ip, 140), 14, y, c);
            text(fit(h.services[0], 44), 160, y, c);
            right(bytes(h.rx + h.tx), 250, y, c);
        });
    };

    TrafficScene.prototype._renderHost = function(text, right, top, h) {
        var lines = [];
        if (h.name) lines.push(fitEnd(h.name, 238));
        lines.push(h.ip);
        lines.push(h.place === 'group' ? 'Message to a group of devices' : h.place === 'local' ? 'On your own network' : 'On the internet');
        lines.push('Received ' + bytes(h.rx) + ', sent ' + bytes(h.tx));
        lines.push(h.rate ? 'Now ' + bytes(h.rate) + '/s' : 'Last active ' + (h.age < 60 ? h.age + ' s' : Math.round(h.age / 60) + ' min') + ' ago');
        if (h.programs.length) lines.push('Program: ' + h.programs.join(', '));
        h.services.forEach(function(x) { lines.push('Type: ' + x); });
        this._scroll = Math.min(this._scroll, Math.max(0, lines.length - LIST_ROWS));
        var from = this._scroll;
        lines.slice(from, from + LIST_ROWS).forEach(function(l, i) { text(fit(l, 240), 6, top + 2 + i * LIST_PITCH); });
        if (from > 0) right('^', 252, top + 2);
        if (from + LIST_ROWS < lines.length) right('v', 252, top + 2 + (LIST_ROWS - 1) * LIST_PITCH);
    };

    TrafficScene.prototype._renderTypes = function(canvas, text, right, centred, top, s) {
        var names = this._adapters().map(function(a) { return a.name; }), byName = {}, list = [];
        s.kinds.forEach(function(k) {
            if (names.indexOf(k.iface) < 0) return;
            if (!byName[k.name]) list.push(byName[k.name] = { name: k.name, bytes: 0, readable: k.readable });
            byName[k.name].bytes += k.bytes;
        });
        var total = sum(list, function(k) { return k.bytes; });
        if (!total) { centred('No traffic yet', 72); return; }
        list.sort(function(a, b) { return b.bytes - a.bytes; });
        list.slice(0, LIST_ROWS - 1).forEach(function(k, i) {
            var y = top + 2 + i * LIST_PITCH;
            text(fit(k.name + (k.readable ? ' *' : ''), 108), 6, y);
            canvas.drawRect(118, y + 4, Math.max(1, Math.round(84 * k.bytes / list[0].bytes)), 7, k.readable ? '#000' : '#824704');
            right(bytes(k.bytes), 250, y);
        });
        text(list.some(function(k) { return k.readable; }) ? '* Not encrypted: others can read it' : 'Nothing unencrypted seen',
            6, top + 2 + (LIST_ROWS - 1) * LIST_PITCH);
    };

    return TrafficScene;
})();
