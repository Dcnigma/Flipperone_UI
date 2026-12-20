/**
 * RouterScene
 *
 * The Router boot profile: shares this device's internet over its own Wi-Fi
 * access point and chosen Ethernet ports (say the TV on the USB adapter), with
 * Pi-hole and Unbound for names. Started from the Boot Menu, not from the apps.
 *
 * Three pages, left/right or a tap on the tabs: Router (state, Wi-Fi name and
 * password, Setup), Devices (who is connected) and Pi-hole (today's numbers,
 * Pause). Back asks to stop the router and returns to the Boot Menu.
 */
var RouterScene = (function() {
    var POLL_MS = 1000, TITLE_H = 16, PAGES = ['Router', 'Devices', 'Pi-hole'];
    var LABEL = '#824704';

    var ICON = Icons.fromRows([
        '..............',
        '..#........#..',
        '.#..#....#..#.',
        '#..#..##..#..#',
        '#..#..##..#..#',
        '.#..#.##.#..#.',
        '..#...##...#..',
        '......##......',
        '......##......',
        '##############',
        '#............#',
        '#.#.#.#....#.#',
        '#............#',
        '##############'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }
    function fit(text, w) {
        var F = HaxrcorpFont16;
        text = String(text).replace(/[^\x20-\x7e]/g, '?');
        if (F.textWidth(text) <= w) return text;
        while (text && F.textWidth(text + '..') > w) text = text.slice(0, -1);
        return text + '..';
    }
    function post(url, body, cb) {
        fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
            .then(function(r) { return r.json(); }).then(cb, function() { cb({ note: 'No connection to server' }); });
    }
    function number(n) { return String(n || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
    function speed(p) { return !p.link ? 'no cable' : p.speed >= 1000 ? p.speed / 1000 + ' Gb/s' : p.speed + ' Mb/s'; }

    function RouterScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Router';
        this.breadcrumbTitle = 'Router';
        this._page   = 0;
        this._state  = null;
        this._hole   = null;
        this._error  = 'Starting...';
        this._note   = '';
        this._menu   = null;        // Setup, Pause or Stop choices
        this._scroll = 0;           // Devices page
        this._startBtn = new UI.RightButton('Stop', 48, 'run');
        this._setupBtn = new UI.MiddleButton('Setup', 1, 48, 4, 'edit');
    }
    RouterScene.ICON = ICON;

    RouterScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        // The profile was chosen: start sharing (nothing happens when it already runs).
        if (!this._started) {
            this._started = true;
            this._request('/start');
        } else this._request('');
        this._poll = setInterval(function() {
            if (!self._busy) self._request('');
            if (self._page === 2 && !self._holeBusy) self._askHole();
        }, POLL_MS);
        this._askHole();
    };

    RouterScene.prototype.exit = function() {
        this._active = false;
        clearInterval(this._poll);
    };

    RouterScene.prototype._request = function(what) {
        var self = this;
        this._busy = true;
        fetch('/api/router' + what, { method: what ? 'POST' : 'GET', cache: 'no-store' }).then(function(r) {
            return r.json();
        }).then(function(d) {
            self._state = d;
            self._error = null;
            if (what && d.error) self._note = d.error;
            var we = d.wifi && d.wifi.error;
            if (we && we !== self._toldWifi && self._active && typeof Dolphin !== 'undefined') {
                self._toldWifi = we;
                Dolphin.say(self.sceneManager, /country/.test(we)
                    ? [{ title: 'Wi-Fi country', text: '5 GHz needs to know where we are. Setup > Country, like BE or NL.' }]
                    : [{ title: 'Wi-Fi trouble', text: we + '. The cables still work.' }]);
            }
        }).catch(function() {
            self._error = 'No connection to server';
        }).then(function() {
            self._busy = false;
            if (self._active) repaint();
        });
    };
    RouterScene.prototype._askHole = function() {
        var self = this;
        this._holeBusy = true;
        fetch('/api/pihole', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            self._hole = d;
            self._holeAt = Date.now();
        }, function() {}).then(function() {
            self._holeBusy = false;
            if (self._active) repaint();
        });
    };

    // ── Setup ──
    RouterScene.prototype._change = function(body) {
        var self = this;
        post('/api/router/settings', body, function(d) {
            if (d.note) self._note = d.note;
            if (d.settings) self._state = d;
            if (self._menu && self._menu.setup) self._openSetup(self._menu.index);
            repaint();
        });
    };
    RouterScene.prototype._type = function(title, value, key) {
        var self = this;
        this._menu = null;
        this.sceneManager.push(new TextInputScreen({
            displayName: 'Router', title: title, initialText: value,
            onSave: function(text) { var b = {}; b[key] = String(text || ''); self._change(b); }
        }));
    };
    RouterScene.prototype._openSetup = function(index) {
        var self = this, s = this._state && this._state.settings;
        if (!s) return;
        var items = [
            ['Wi-Fi name: ' + s.ssid, function() { self._type('Wi-Fi name', s.ssid, 'ssid'); }],
            ['Password: ' + (s.password || '(on the device)'), function() { self._type('Wi-Fi password, 8+ letters', s.password || '', 'password'); }],
            ['Wi-Fi: ' + (s.wifi ? 'On' : 'Off'), function() { self._change({ wifi: !s.wifi }); return true; }],
            ['Country: ' + (s.country || 'not set'), function() { self._type('Wi-Fi country, like BE', s.country, 'country'); }]
        ];
        (this._state.candidates || []).forEach(function(p) {
            var on = s.ports.indexOf(p.name) >= 0;
            if (p.own && !on) return;                   // this device's own connection
            items.push([p.name + ' (' + (p.usb ? 'USB' : 'built-in') + '): ' + (on ? 'shared' : 'not used'), function() {
                self._change({ ports: on ? s.ports.filter(function(n) { return n !== p.name; }) : s.ports.concat([p.name]) });
                return true;
            }]);
        });
        this._menu = { title: 'Router setup', items: items, index: Math.min(index || 0, items.length - 1), setup: true };
    };
    RouterScene.prototype._openPause = function() {
        var self = this;
        function pause(sec) { return function() { post('/api/pihole/pause', { seconds: sec }, function(d) { if (d.error) self._note = d.error; self._askHole(); }); }; }
        this._menu = { title: 'Pause blocking', index: 0, items: [
            ['5 minutes', pause(300)], ['30 minutes', pause(1800)], ['1 hour', pause(3600)], ['Until resumed', pause(0)]
        ] };
    };
    RouterScene.prototype._openStop = function() {
        var self = this;
        this._menu = { title: 'Stop the router?', index: 0, items: [
            ['Stop and go back', function() { self._request('/stop'); self._leave = true; }],
            ['Keep it running', function() {}]
        ] };
    };

    // ── Input ──
    RouterScene.prototype.handleInput = function(action) {
        var s = this._state;
        if (this._menu) {
            var m = this._menu;
            if (action === 'up') m.index = (m.index + m.items.length - 1) % m.items.length;
            else if (action === 'down') m.index = (m.index + 1) % m.items.length;
            else if (action === 'ok' || action === 'run') {
                var keep = m.items[m.index][1]();            // toggles keep Setup open
                if (!keep && this._menu === m) this._menu = null;
                if (this._leave) { this._leave = false; repaint(); return 'pop'; }
            }
            else if (action === 'back' || action === 'esc' || (m.setup && action === 'edit')) this._menu = null;
            repaint();
            return;
        }
        this._note = '';
        if (action === 'back' || action === 'esc') {
            if (!s || s.state === 'off') return 'pop';
            this._openStop();
        } else if (action === 'left' || action === 'right') {
            this._page = (this._page + (action === 'left' ? PAGES.length - 1 : 1)) % PAGES.length;
            this._scroll = 0;
            if (this._page === 2) this._askHole();
        } else if (this._page === 1 && (action === 'up' || action === 'down')) {
            var n = s && s.clients ? s.clients.length : 0;
            this._scroll = Math.max(0, Math.min(Math.max(0, n - 6), this._scroll + (action === 'up' ? -1 : 1)));
        } else if (action === 'run' && this._page === 2) {
            var h = this._hole;
            if (h && h.running) {
                if (h.blocking === 'disabled') post('/api/pihole/pause', { seconds: null }, this._askHole.bind(this));
                else this._openPause();
            }
        } else if (action === 'run' && s) {
            this._request(s.state === 'off' ? '/start' : '/stop');
        } else if (action === 'edit' && this._page === 0) {
            this._openSetup(0);
        }
        repaint();
    };

    RouterScene.prototype.handleTap = function(x, y) {
        if (this._menu) {
            var i = FilesScene.menuAt(this._menu, x, y);
            if (i < 0) { this._menu = null; repaint(); return true; }
            this._menu.index = i;
            return this.handleInput('ok');
        }
        var top = UI.STATUS_BAR_H;
        if (y >= top && y < top + TITLE_H && x >= 18 && x < 18 + 3 * 52) {
            this._page = Math.floor((x - 18) / 52);
            this._scroll = 0;
            if (this._page === 2) this._askHole();
            repaint();
            return true;
        }
        return true;
    };

    // ── Drawing ──
    RouterScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state, self = this;
        var titleY = UI.STATUS_BAR_H, top = titleY + TITLE_H;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function middle(t, x, y, c) { text(t, Math.round(x - F.textWidth(t) / 2), y, c); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#C2741A');
        canvas.drawSprite(ICON, 2, titleY + 1, '#000');
        PAGES.forEach(function(name, i) {
            var x = 18 + i * 52;
            if (i === self._page) {
                canvas.drawRoundRect(x, titleY + 1, 50, TITLE_H - 2, 3, '#000');
                middle(name, x + 25, titleY + 1, '#C2741A');
            } else middle(name, x + 25, titleY + 1);
        });
        if (s) right({ off: 'Off', starting: 'Starting', on: 'On', failed: 'Failed' }[s.state] || '', 252, titleY + 1);
        if (this._error || !s) { middle(this._error, canvas.w / 2, 72); return; }

        if (this._page === 0) this._renderRouter(canvas, text, middle);
        else if (this._page === 1) this._renderDevices(canvas, text, right);
        else this._renderHole(canvas, text, right, middle);

        if (this._page !== 2 || (this._hole && this._hole.running)) {
            this._startBtn.text = this._page === 2 ? (this._hole.blocking === 'disabled' ? 'Resume' : 'Pause') : s.state === 'off' ? 'Start' : 'Stop';
            this._startBtn.render(canvas);
        }
        if (this._page === 0) this._setupBtn.render(canvas);
        if (this._menu) {
            canvas.drawRect(0, 0, canvas.w, canvas.h, 'rgba(255,255,255,0.75)');
            FilesScene.drawMenu(canvas, this._menu);
        }
    };

    // Internet - this device - its own network
    RouterScene.prototype._renderRouter = function(canvas, text, middle) {
        var s = this._state, on = s.state === 'on', w = s.wifi || {}, set = s.settings, top = UI.STATUS_BAR_H + TITLE_H;
        var y = top + 4;
        [['Internet', 4], ['This', 102], ['Devices', 200]].forEach(function(b, i) {
            if (i === 1) canvas.drawRoundRect(b[1], y, 52, 17, 3, '#000');
            else canvas.drawRoundFrame(b[1], y, 52, 17, 3, '#000');
            middle(b[0], b[1] + 26, y + 2, i === 1 ? '#ffab3d' : '#000');
        });
        var lanUp = on && (w.running || (s.ports || []).some(function(p) { return p.link; }));
        [[56, on && s.uplink], [154, lanUp]].forEach(function(l) {
            for (var j = 0; j < 46; j += l[1] ? 46 : 6) canvas.drawRect(l[0] + j, y + 8, l[1] ? 46 : 3, l[1] ? 3 : 1, '#000');
        });
        middle(on ? s.uplink || 'none' : '', 79, y + 18);
        var lan = [];
        if (set.wifi) lan.push('Wi-Fi');
        (on ? s.ports : set.ports.map(function(n) { return { name: n }; })).forEach(function(p) { lan.push(p.name); });
        middle(fit(lan.join('+') || 'nothing', 60), 177, y + 18);
        if (on) middle((s.clients || []).filter(function(c) { return c.online; }).length + ' on', 226, y + 18);

        var lines;
        if (this._note) lines = [this._note];
        else if (s.state === 'failed' || (s.state === 'off' && s.error && s.error !== 'Router stopped')) lines = ['Failed: ' + (s.error || '?'), 'Start tries again.'];
        else if (s.state === 'off') lines = ['Off. Start shares this device\'s internet', 'with Wi-Fi "' + set.ssid + '" and ' + (set.ports.join(', ') || 'no cable') + '.'];
        else if (s.state === 'starting') lines = ['Starting...'];
        else {
            lines = [];
            if (set.wifi) {
                if (w.error) lines.push('Wi-Fi: ' + w.error);
                else lines.push('Wi-Fi "' + set.ssid + '"' + (w.channel ? '  ' + w.band + ', ch ' + w.channel : '') + (w.running ? '' : '  starting...'));
                if (!w.error) lines.push('Password: ' + (set.password || 'see this device'));
            }
            (s.ports || []).forEach(function(p) { lines.push(p.name + ': ' + speed(p)); });
            lines.push('Names: ' + (s.dns === 'Pi-hole' ? 'Pi-hole + Unbound' : s.dns) + (s.iperf ? '   iperf3 on ' + s.address : ''));
        }
        lines.slice(0, 4).forEach(function(l, i) { text(fit(l, 244), 6, top + 34 + i * 13); });
    };

    RouterScene.prototype._renderDevices = function(canvas, text, right) {
        var s = this._state, top = UI.STATUS_BAR_H + TITLE_H, list = s.clients || [];
        if (s.state !== 'on') { text('The router is off.', 6, top + 6); return; }
        if (!list.length) { text('No devices yet.', 6, top + 6); text('Join Wi-Fi "' + s.settings.ssid + '" or plug in a cable.', 6, top + 20, LABEL); return; }
        list.slice(this._scroll, this._scroll + 6).forEach(function(c, i) {
            var y = top + 3 + i * 14, colour = c.online ? '#000' : LABEL;
            text(fit(c.name || c.maker || c.mac, 108), 6, y, colour);
            text(c.ip || '', 118, y, colour);
            right(c.online ? c.via : 'gone', 250, y, colour);
        });
        if (list.length > 6) right((this._scroll + 1) + '-' + Math.min(list.length, this._scroll + 6) + ' of ' + list.length, 200, top + 87, LABEL);
    };

    RouterScene.prototype._renderHole = function(canvas, text, right, middle) {
        var h = this._hole, top = UI.STATUS_BAR_H + TITLE_H;
        if (!h) { text('Asking Pi-hole...', 6, top + 6); return; }
        if (!h.installed) { text('Pi-hole is not installed.', 6, top + 6); text('Names come from Unbound or dnsmasq.', 6, top + 20, LABEL); return; }
        if (!h.running) { text('Pi-hole is not running.', 6, top + 6); text('sudo systemctl start pihole-FTL', 6, top + 20, LABEL); return; }
        if (h.error) { text('Pi-hole: ' + h.error, 6, top + 6); return; }
        var timer = h.timer ? Math.max(0, Math.round(h.timer - (Date.now() - this._holeAt) / 1000)) : 0;
        var status = h.blocking === 'disabled' ? (timer ? 'Paused ' + Math.floor(timer / 60) + ':' + ('0' + timer % 60).slice(-2) : 'Paused') : 'Blocking';
        [['Queries', number(h.queries)], ['Blocked', number(h.blocked)], ['Blocked %', h.percent + '%']].forEach(function(t, i) {
            var x = 4 + i * 84;
            canvas.drawRoundFrame(x, top + 3, 80, 30, 3, '#000');
            middle(t[0], x + 40, top + 4, LABEL);
            Born2bSportyV2Medium.draw(canvas.ctx, t[1], Math.round(x + 40 - Born2bSportyV2Medium.textWidth(t[1]) / 2), top + 17, '#000');
        });
        text(status + '  -  ' + number(h.listed) + ' domains on the lists', 6, top + 37);
        var lines = (h.top || []).slice(0, 3).map(function(d) { return [d.domain, number(d.count)]; });
        if (!lines.length) lines = [['Nothing blocked yet today.', '']];
        lines.forEach(function(l, i) {
            text(fit(l[0], 200), 6, top + 52 + i * 13, LABEL);
            right(l[1], 250, top + 52 + i * 13, LABEL);
        });
        if (h.admin) text(fit('Admin: ' + h.admin, 196), 6, top + 91, LABEL);
    };

    return RouterScene;
})();
