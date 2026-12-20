/**
 * WifiMonitorScene
 *
 * Wi-Fi monitor. Pages:
 *   networks: strongest first, with the number of devices seen.
 *   details:  one network and its devices. Stay keeps listening on its channel.
 *   channels: how many networks use each channel, and the best 2.4 GHz one.
 *   alerts:   attacks seen.
 * Listens only while this screen is open (wifi_monitor.js on the server).
 */
var WifiMonitorScene = (function() {
    var POLL_MS = 1000, TITLE_H = 16, LIST_ROWS = 7, LIST_PITCH = 14;
    var GONE_S = 45, GONE_SCAN_S = 75;   // the built-in Wi-Fi scans every 30 s
    var ALERT_S = 15;
    var MAX_5GHZ = 6;                    // 5 GHz channels that fit next to the 13

    var ICON = Icons.fromRows([
        '..............',
        '....######....',
        '..##......##..',
        '.#...####...#.',
        '#..##....##..#',
        '..#...##...#..',
        '.....#..#.....',
        '......##......',
        '......##......',
        '.....#..#.....',
        '.....#..#.....',
        '....#....#....',
        '....######....',
        '...#......#...'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }
    // The bitmap font has ASCII only.
    function ascii(s) { return String(s).replace(/[\u2018\u2019]/g, "'").replace(/[^\x20-\x7e]/g, '?'); }
    function fit(text, w) {
        var F = HaxrcorpFont16;
        text = ascii(text);
        if (F.textWidth(text) <= w) return text;
        while (text && F.textWidth(text + '..') > w) text = text.slice(0, -1);
        return text + '..';
    }
    function name(n) { return n.ssid || 'Hidden network'; }
    function level(rssi) { return Math.max(0, Math.min(1, (rssi + 95) / 55)); }
    function here(n) { return n.age < (n.clients ? GONE_S : GONE_SCAN_S); }
    function ago(s) { return s < 10 ? 'now' : s < 60 ? Math.round(s) + ' s ago' : Math.round(s / 60) + ' min ago'; }
    function devices(n) { return n.clients ? n.clients.length : n.stations; }
    function clock(unix) {
        var d = new Date(unix * 1000);
        function p(x) { return ('0' + x).slice(-2); }
        return p(d.getDate()) + '/' + p(d.getMonth() + 1) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function WifiMonitorScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Wi-Fi monitor';
        this.breadcrumbTitle = 'Wi-Fi monitor';
        this._isApp  = true;
        this._page   = 'networks';
        this._state  = null;
        this._error  = 'Starting...';
        this._list   = [];
        this._order  = [];       // addresses in the order shown
        this._picked = null;     // address
        this._scroll = 0;
        this._stay   = 0;        // channel to keep listening on, 0 = all
        this._channelsBtn = new UI.MiddleToggleButton('Channels', 1, 48, 4, 'edit', null, false);
        this._alertsBtn   = new UI.MiddleToggleButton('Alerts', 3, 48, 4, 'del', null, false);
        this._stayBtn     = new UI.RightButton('Stay', 48, 'run');
    }
    WifiMonitorScene.ICON = ICON;

    WifiMonitorScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new WifiMonitorScene(sm); });
        }
        this._poll();
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };

    WifiMonitorScene.prototype.exit = function() {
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

    WifiMonitorScene.prototype._poll = function() {
        var self = this;
        if (this._busy) return;
        this._busy = true;
        fetch('/api/wifimon' + (this._stay ? '?stay=' + this._stay : ''), { cache: 'no-store' }).then(function(r) {
            return r.json();
        }).then(function(d) {
            self._state = d;
            self._error = null;
            // Steps of 8 dB, and the old order within a step: else rows keep swapping.
            var old = self._order;
            function rank(n) { return here(n) ? Math.round(n.rssi / 8) : -100; }
            function place(n) { var i = old.indexOf(n.mac); return i < 0 ? old.length : i; }
            self._list = d.networks.sort(function(a, b) { return rank(b) - rank(a) || place(a) - place(b); });
            self._order = self._list.map(function(n) { return n.mac; });
        }).catch(function() {
            self._error = 'No connection to server';
        }).then(function() {
            self._busy = false;
            if (self._active) repaint();
        });
    };

    WifiMonitorScene.prototype._index = function() { return Math.max(0, this._order.indexOf(this._picked)); };
    WifiMonitorScene.prototype._canStay = function() {
        var n = this._list[this._index()];
        return this._page === 'details' && this._state.monitor && n && n.channel <= 13;
    };

    WifiMonitorScene.prototype.handleInput = function(action) {
        var page = this._page, list = this._list;
        if (action === 'back' || action === 'esc') {
            if (page === 'networks') return 'pop';
            this._page = 'networks';
            this._stay = 0;
        } else if (action === 'edit' || action === 'del') {
            var to = action === 'edit' ? 'channels' : 'alerts';
            this._page = page === to ? 'networks' : to;
            this._stay = 0;
        } else if (page === 'networks' && list.length) {
            var i = this._index();
            if (action === 'up') i = Math.max(0, i - 1);
            else if (action === 'down') i = Math.min(list.length - 1, i + 1);
            else if (action !== 'ok') return;
            this._picked = list[i].mac;
            if (action === 'ok') { this._page = 'details'; this._scroll = 0; }
        } else if (page === 'details' || page === 'alerts') {
            if (action === 'up') this._scroll = Math.max(0, this._scroll - 1);
            else if (action === 'down') this._scroll++;      // limited in render
            else if (action === 'run' && this._canStay()) {
                this._stay = this._stay ? 0 : list[this._index()].channel;
                this._poll();
            }
        }
        if (action === 'del') this._scroll = 0;
        this._channelsBtn.toggled = this._page === 'channels';
        this._alertsBtn.toggled = this._page === 'alerts';
        repaint();
    };

    // Touchscreen: tap a network to select it, tap it again to open it.
    WifiMonitorScene.prototype.handleTap = function(x, y) {
        var list = this._list, top = UI.STATUS_BAR_H + TITLE_H + 2;
        if (this._page !== 'networks' || this._error || !list.length) return true;
        var sel = this._index(), first = Math.max(0, Math.min(sel - 3, list.length - LIST_ROWS));
        var i = Touch.row(y, top, LIST_PITCH, first);
        if (i < first || i >= list.length || i >= first + LIST_ROWS) return true;
        if (i !== sel) { this._picked = list[i].mac; return true; }
        this.handleInput('ok');
        return true;
    };

    WifiMonitorScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state, page = this._page, list = this._list;
        var titleY = UI.STATUS_BAR_H, top = titleY + TITLE_H;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function centred(t, y, c) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y, c); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        var alert = s && s.alerts[0];
        var alarm = alert && s.now - alert.last < ALERT_S;
        var net = list[this._index()];
        if (alarm) {
            canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#000');
            centred(fit(alert.text, 244), titleY + 1, '#ffab3d');
        } else {
            canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#C2741A');
            canvas.drawSprite(ICON, 2, titleY + 1, '#000');
            var head = page === 'channels' ? 'Channels' : page === 'alerts' ? 'Alerts'
                : page === 'details' && net ? ascii(name(net))
                : list.length ? 'Wi-Fi: ' + list.length + (list.length === 1 ? ' network' : ' networks') : 'Wi-Fi monitor';
            while (head && Born2bSportyV2Medium.textWidth(head) > 184) head = head.slice(0, -1);
            Born2bSportyV2Medium.draw(ctx, head, 18, titleY + 1, '#000');
            if (s && s.monitor) right((s.stay ? 'On ch ' : 'ch ') + s.channel, 252, titleY + 1);
        }

        if (this._error) centred(this._error, 72);
        else if (page === 'alerts') this._renderAlerts(text, right, centred, top, s);
        else if (!list.length) centred(s.error || 'Listening...', 72);
        else if (page === 'channels') this._renderChannels(canvas, text, right, centred, top, s);
        else if (page === 'details') this._renderDetails(text, right, top, net);
        else this._renderNetworks(canvas, text, right, top, s);

        this._channelsBtn.render(canvas);
        this._alertsBtn.render(canvas);
        if (s && this._canStay()) {
            this._stayBtn.text = this._stay ? 'Hop' : 'Stay';
            this._stayBtn.render(canvas);
        }
    };

    WifiMonitorScene.prototype._renderNetworks = function(canvas, text, right, top, s) {
        var list = this._list, sel = this._index();
        var first = Math.max(0, Math.min(sel - 3, list.length - LIST_ROWS));
        list.slice(first, first + LIST_ROWS).forEach(function(n, i) {
            var y = top + 2 + i * LIST_PITCH, c = '#000';
            if (first + i === sel) {
                canvas.drawRoundRect(2, y, 252, LIST_PITCH, 3, '#000');
                c = '#ffab3d';
            }
            for (var b = 0; b < 4; b++) {
                var on = here(n) && level(n.rssi) > b / 4, h = 2 + b * 2;
                canvas.drawRect(6 + b * 3, y + 11 - (on ? h : 1), 2, on ? h : 1, c);
            }
            text(fit(name(n), 106), 22, y, c);
            text('ch ' + n.channel, 132, y, c);
            text(n.security, 168, y, c);
            var d = devices(n);
            right(d ? d + ' dev' : '', 250, y, c);
        });
    };

    WifiMonitorScene.prototype._renderDetails = function(text, right, top, n) {
        var lines = [[(n.channel <= 14 ? '2.4 GHz' : '5 GHz') + ', channel ' + n.channel + ', ' + n.security,
                      here(n) ? n.rssi + ' dBm' : ago(n.age)],
                     [(n.maker ? n.maker + ' ' : 'Address ') + n.mac.toUpperCase(), '']];
        if (n.load !== null && n.load !== undefined) lines.push(['Channel in use: ' + n.load + '% of the time', '']);
        if (!n.clients) {
            lines.push([n.stations === null || n.stations === undefined ? 'Number of devices: unknown' : 'Devices connected: ' + n.stations, '']);
            lines.push([n.channel > 14 ? 'Device list: only on 2.4 GHz' : 'No device list for this network', '']);
        } else if (!n.clients.length) lines.push(['No devices seen yet', '']);
        else {
            lines.push(['Devices seen: ' + n.clients.length, '']);
            n.clients.forEach(function(c) {
                lines.push(['  ' + (c.maker || (c.private ? 'Private address' : 'Unknown')) + ' ' + c.mac.slice(-8).toUpperCase(),
                    (c.rssi === null ? '' : c.rssi + ' dBm, ') + ago(c.age)]);
            });
        }
        this._scroll = Math.min(this._scroll, Math.max(0, lines.length - LIST_ROWS));
        var from = this._scroll, F = HaxrcorpFont16;
        lines.slice(from, from + LIST_ROWS).forEach(function(l, i) {
            var y = top + 2 + i * LIST_PITCH;
            text(fit(l[0], 230 - (l[1] ? F.textWidth(l[1]) + 6 : 0)), 6, y);
            right(l[1], 240, y);
        });
        if (from > 0) right('^', 252, top + 2);
        if (from + LIST_ROWS < lines.length) right('v', 252, top + 2 + (LIST_ROWS - 1) * LIST_PITCH);
    };

    WifiMonitorScene.prototype._renderChannels = function(canvas, text, right, centred, top, s) {
        var count = {}, best = null, bestScore = Infinity;
        var now = this._list.filter(here);
        now.forEach(function(n) { count[n.channel] = (count[n.channel] || 0) + 1; });
        // Networks closer than 5 channels disturb each other; strong ones most.
        [1, 6, 11].forEach(function(ch) {
            var score = 0;
            now.forEach(function(n) {
                var away = Math.abs(n.channel - ch);
                if (n.channel <= 14 && away < 5) score += level(n.rssi) * (1 - away / 5);
            });
            if (score < bestScore) { best = ch; bestScore = score; }
        });
        var high = Object.keys(count).map(Number).filter(function(c) { return c > 14; })
            .sort(function(a, b) { return count[b] - count[a]; }).slice(0, MAX_5GHZ).sort(function(a, b) { return a - b; });
        var most = Math.max.apply(null, Object.keys(count).map(function(c) { return count[c]; }).concat(4));

        text('Best 2.4 GHz channel: ' + best, 6, top + 1);
        right('Networks per channel', 250, top + 1);
        var base = canvas.h - 33, H = 46;
        function bar(x, w, ch) {
            var n = count[ch] || 0, h = Math.round(H * n / most), label = String(ch), F = HaxrcorpFont16;
            if (ch === s.channel) canvas.drawRect(x, base + 13, w, 1, '#000');    // listening here now
            canvas.drawRect(x, base - Math.max(1, h), w, Math.max(1, h), ch === best ? '#000' : '#824704');
            if (n) text(String(n), x + Math.floor((w - F.textWidth(String(n))) / 2), base - h - 13);
            text(label, x + Math.floor((w - F.textWidth(label)) / 2), base + 1);
        }
        for (var ch = 1; ch <= 13; ch++) bar(5 + (ch - 1) * 11, 9, ch);
        if (high.length) canvas.drawRect(149, top + 16, 1, base - top - 4, '#c48021');
        high.forEach(function(c, i) { bar(154 + i * 17, 15, c); });
    };

    WifiMonitorScene.prototype._renderAlerts = function(text, right, centred, top, s) {
        var list = s.alerts;
        if (!list.length) centred(s.monitor ? 'No attacks seen' : s.starting ? 'Starting...' : 'No monitor adapter connected', 58);
        this._scroll = Math.min(this._scroll, Math.max(0, list.length - LIST_ROWS + 1));
        list.slice(this._scroll, this._scroll + LIST_ROWS - 1).forEach(function(a, i) {
            var y = top + 2 + i * LIST_PITCH, sec = Math.round(a.last - a.first);
            text(clock(a.first), 6, y);
            text(fit(a.text, 136), 70, y);
            right(sec < 60 ? Math.max(1, sec) + ' s' : Math.round(sec / 60) + ' min', 250, y);
        });
        text(s.monitor ? 'Attacks can be seen on 2.4 GHz only' : 'Plug in the Wi-Fi dongle to see attacks', 6,
            top + 2 + (LIST_ROWS - 1) * LIST_PITCH);
    };

    return WifiMonitorScene;
})();
