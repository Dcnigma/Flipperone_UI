/**
 * WofScene
 *
 * Wall of Flippers: Flipper Zeros nearby and seen before, plus Bluetooth
 * spam alerts. Detection is done by the Wall of Flippers project; see
 * wof_scan.py on the server. Scans only while this screen is open.
 *
 * Up/down selects, OK or Details shows more about a Flipper, Alerts lists
 * the attacks seen since the UI started, Back closes those or leaves.
 */
var WofScene = (function() {
    var POLL_MS = 1000, ALERT_MS = 15000;
    var LIST_Y = 46, ROW_H = 13, ROWS = 6, DETAIL_H = 11;
    var SAME_ALERT_MS = 60000;   // a pause shorter than this is one attack
    var COLORS = { W: 'White', B: 'Black', T: 'Transparent', SPF: 'Spoofed?', UNK: 'Unknown' };
    var ATTACKS = [
        [/APPLE/, 'iPhone pop-up spam'], [/ANDROID/, 'Android pop-up spam'],
        [/SAMSUNG/, 'Samsung pop-up spam'], [/WINDOWS/, 'Windows pop-up spam'],
        [/LOVE/, 'Love toy spam'], [/HUMAN/, 'Fake keyboards/remotes']
    ];

    var ICON = Icons.fromRows([
        '..............',
        '.....####.....',
        '...##....##...',
        '..#........##.',
        '.#.....#.....#',
        '.#.....#.....#',
        '#.........###.',
        '#.......##....',
        '#......#.####.',
        '#.......#....#',
        '#........####.',
        '.#......#.....',
        '..######......',
        '..............'
    ]);

    var alerts = [];   // { text, first, last }, newest first; kept between visits

    function WofScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Wall of Flippers';
        this.breadcrumbTitle = 'Wall of Flippers';
        this._isApp   = true;
        this._state   = null;
        this._error   = 'Starting...';
        this._picked  = null;    // key of the selected flipper
        this._detailsBtn = new UI.MiddleToggleButton('Details', 1, 48, 4, 'edit', null, false);
        this._alertsBtn  = new UI.MiddleToggleButton('Alerts', 3, 48, 4, 'del', null, false);
    }
    WofScene.ICON = ICON;

    function repaint() { if (window.requestRender) window.requestRender(); }
    function key(f) { return f.mac + f.name; }

    WofScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new WofScene(sm); });
        }
        this._poll();
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };

    WofScene.prototype.exit = function() {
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

    WofScene.prototype._poll = function() {
        var self = this;
        if (this._busy) return;
        this._busy = true;
        fetch('/api/wof', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            self._state = d;
            self._error = null;
            var text = null;
            if (d.attack) {
                var hit = ATTACKS.filter(function(a) { return a[0].test(d.attack.type); })[0];
                text = (hit ? hit[1] : 'Bluetooth spam');
            } else if (d.spoofing) text = 'Many new Flippers: likely fake';
            else if (d.suspicious) text = 'Suspicious: ' + d.suspicious + ' senders, 1 message';
            if (text) addAlert(text);
        }).catch(function() {
            self._error = 'No connection to server';
        }).then(function() {
            self._busy = false;
            if (self._active) repaint();
        });
    };

    function addAlert(text) {
        var now = Date.now();
        // The number of suspicious senders changes with every scan.
        var kind = text.split(':')[0];
        var same = alerts.filter(function(a) {
            return a.text.split(':')[0] === kind && now - a.last < SAME_ALERT_MS;
        })[0];
        if (same) { same.text = text; same.last = now; }
        else alerts.unshift({ text: text, first: now, last: now });
        alerts.sort(function(a, b) { return b.last - a.last; });
        alerts.length = Math.min(alerts.length, ROWS);
    }

    // Index of the selected flipper; follows it when the order changes.
    WofScene.prototype._index = function() {
        var self = this, i = this._state.flippers.findIndex(function(f) { return key(f) === self._picked; });
        return Math.max(0, i);
    };

    WofScene.prototype.handleInput = function(action) {
        var list = this._state ? this._state.flippers : [];
        var details = this._detailsBtn, log = this._alertsBtn;
        if (action === 'back' || action === 'esc') {
            if (!details.toggled && !log.toggled) return 'pop';
            details.toggled = log.toggled = false;
        } else if (action === 'del') {
            log.toggled = !log.toggled;
            details.toggled = false;
        } else if (log.toggled && action !== 'edit') {
            return;
        } else if (list.length && (action === 'up' || action === 'down')) {
            var i = this._index() + (action === 'up' ? -1 : 1);
            this._picked = key(list[Math.max(0, Math.min(list.length - 1, i))]);
        } else if (list.length && (action === 'ok' || action === 'edit')) {
            this._picked = key(list[this._index()]);
            details.toggled = !details.toggled;
            log.toggled = false;
        }
        repaint();
    };

    // Touchscreen: a tap picks a Flipper, a tap on the picked one shows its details (or closes them).
    WofScene.prototype.handleTap = function(x, y) {
        var list = this._state && !this._error ? this._state.flippers : [];
        if (this._alertsBtn.toggled || !list.length) return true;
        if (this._detailsBtn.toggled) return this.handleInput('ok');
        var sel = this._index(), first = Math.max(0, Math.min(sel - 3, list.length - ROWS));
        var i = Touch.row(y, LIST_Y, ROW_H, first);
        if (i < 0 || i >= list.length || i >= first + ROWS) return true;
        if (i !== sel) { this._picked = key(list[i]); return true; }
        return this.handleInput('ok');
    };

    function ago(s) {
        if (s < 60) return 'now';
        if (s < 3600) return Math.floor(s / 60) + ' min ago';
        if (s < 86400) return Math.floor(s / 3600) + ' h ago';
        var days = Math.floor(s / 86400);
        return days + (days === 1 ? ' day ago' : ' days ago');
    }
    function date(unix) {
        var d = new Date(unix * 1000);
        function p(n) { return ('0' + n).slice(-2); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' '
            + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    WofScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function centred(t, y, c) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y, c); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        // The grey title bar: how many Flippers are here, how many ever.
        var online = s && !this._error ? s.flippers.filter(function(f) { return f.online; }).length : 0;
        UI.drawAppTitle(canvas, ICON, 'Wall of Flippers', s && !this._error ? online + ' here, ' + s.flippers.length + ' seen' : '');
        if (this._error || !s) { centred(this._error, 70); return; }

        var alert = alerts[0];
        if (alert && Date.now() - alert.last < ALERT_MS) {
            canvas.drawRect(0, 30, canvas.w, 14, '#000');
            centred(/spam|Fake/.test(alert.text) ? 'ATTACK: ' + alert.text : alert.text, 30, '#ffab3d');
        } else {
            text(s.error || (s.ready ? 'No Bluetooth attacks' : 'Scanning...'), 4, 30);
            if (s.ready) right(s.devices + ' BLE devices', 252, 30);
            canvas.drawHLine(4, 44, 248, '#000');
        }

        this._renderBody(s, text, right, centred, canvas);
        this._detailsBtn.render(canvas);
        this._alertsBtn.render(canvas);
    };

    WofScene.prototype._renderBody = function(s, text, right, centred, canvas) {
        if (this._alertsBtn.toggled) {
            if (!alerts.length) centred('No attacks seen yet', 80);
            alerts.forEach(function(a, i) {
                var y = LIST_Y + i * ROW_H;
                text(date(a.first / 1000).slice(11), 4, y);
                text(a.text, 38, y);
                var sec = Math.round((a.last - a.first) / 1000);
                right(sec < 60 ? sec + ' s' : Math.round(sec / 60) + ' min', 252, y);
            });
            return;
        }
        if (!s.flippers.length) { centred('No Flippers found yet', 80); return; }
        var sel = this._index(), f = s.flippers[sel];
        if (this._detailsBtn.toggled) {
            [['Name', f.name], ['Color', COLORS[f.color] || f.color], ['Address', f.mac],
             ['Found by', f.detection.toLowerCase()], ['First seen', date(f.first)],
             ['Last seen', date(f.last)], ['Signal', f.rssi + ' dBm' + (f.online ? '' : ' (last time)')]
            ].forEach(function(r, i) {
                text(r[0], 4, LIST_Y + i * DETAIL_H);
                text(r[1], 70, LIST_Y + i * DETAIL_H);
            });
            return;
        }
        var first = Math.max(0, Math.min(sel - 3, s.flippers.length - ROWS));
        s.flippers.slice(first, first + ROWS).forEach(function(f, i) {
            var y = LIST_Y + i * ROW_H, c = '#000';
            if (first + i === sel) {
                canvas.drawRoundRect(2, y, 252, ROW_H, 3, '#000');
                c = '#ffab3d';
            }
            if (f.online) canvas.drawRect(6, y + 5, 4, 4, c);
            text(f.name.slice(0, 15), 14, y, c);
            text(COLORS[f.color] || f.color, 112, y, c);
            right(f.online ? f.rssi + ' dBm' : ago(s.now - f.last), 248, y, c);
        });
    };

    return WofScene;
})();
