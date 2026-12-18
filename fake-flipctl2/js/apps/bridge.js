/**
 * BridgeScene
 *
 * Passes everything between the two Ethernet ports, so this device can sit
 * between the router and another one. Start and Stop; it stays on after
 * leaving. Traffic shows what the device behind it does.
 */
var BridgeScene = (function() {
    var POLL_MS = 1000, TITLE_H = 16;

    var ICON = Icons.fromRows([
        '..............',
        '..............',
        '.####....####.',
        '.#..#....#..#.',
        '.#..#....#..#.',
        '.####....####.',
        '..##......##..',
        '..##......##..',
        '..##########..',
        '..##########..',
        '......##......',
        '....######....',
        '....######....',
        '..............'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }
    function fit(text, w) {
        var F = HaxrcorpFont16;
        text = String(text).replace(/[^\x20-\x7e]/g, '?');
        if (F.textWidth(text) <= w) return text;
        while (text && F.textWidth(text + '..') > w) text = text.slice(0, -1);
        return text + '..';
    }

    function BridgeScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Network bridge';
        this.breadcrumbTitle = 'Network bridge';
        this._isApp = true;
        this._state = null;
        this._error = 'Starting...';
        this._trafficBtn = new UI.MiddleButton('Traffic', 1, 48, 4, 'edit');
        this._startBtn   = new UI.RightButton('Start', 48, 'run');
        this._portsBtn   = new UI.MiddleButton('Ports', 1, 48, 4, 'edit');
        this._portsBtn.x = 152;
        this._menu = null;          // choosing the two ports
    }
    BridgeScene.ICON = ICON;

    BridgeScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new BridgeScene(sm); });
        }
        this._request('');
        this._timer = setInterval(function() { if (!self._busy) self._request(''); }, POLL_MS);
    };

    BridgeScene.prototype.exit = function() {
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

    BridgeScene.prototype._request = function(what) {
        var self = this;
        this._busy = true;
        fetch('/api/bridge' + what, { method: what ? 'POST' : 'GET', cache: 'no-store' }).then(function(r) {
            return r.json();
        }).then(function(d) {
            self._state = d;
            self._error = null;
            if (d.state === 'loop' && !self._toldLoop && self._active && typeof Dolphin !== 'undefined') {
                self._toldLoop = true;
                Dolphin.say(self.sceneManager, [{ title: 'Whoa, a loop!', text: 'Both cables go to the same network. Move one to your device and I start by myself.' }]);
            }
        }).catch(function() {
            self._error = 'No connection to server';
        }).then(function() {
            self._busy = false;
            if (self._active) repaint();
        });
    };

    function kind(p) { return p.usb ? 'USB' : 'built-in'; }
    /** Every pair of adapters, the chosen one first selected. */
    BridgeScene.prototype._openPorts = function() {
        var self = this, c = this._state.candidates || [], items = [], index = 0;
        var now = (this._state.ports || []).map(function(p) { return p.name; }).join('+');
        for (var i = 0; i < c.length; i++) for (var j = i + 1; j < c.length; j++) (function(a, b) {
            if ([a.name, b.name].join('+') === now) index = items.length;
            items.push([a.name + ' + ' + b.name + '  (' + kind(a) + ', ' + kind(b) + ')', function() {
                fetch('/api/bridge/ports', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ports: [a.name, b.name] }) })
                    .then(function(r) { return r.json(); }).then(function(d) { if (d.error) self._note = d.error; self._request(''); });
            }]);
        })(c[i], c[j]);
        if (!items.length) { this._note = 'Needs two Ethernet adapters'; return; }
        this._menu = { title: 'Bridge between', items: items, index: index };
    };

    BridgeScene.prototype.handleInput = function(action) {
        var s = this._state;
        if (this._menu) {
            var m = this._menu;
            if (action === 'up') m.index = (m.index + m.items.length - 1) % m.items.length;
            else if (action === 'down') m.index = (m.index + 1) % m.items.length;
            else if (action === 'ok' || action === 'run') { this._menu = null; m.items[m.index][1](); }
            else if (action === 'back' || action === 'esc' || action === 'edit') this._menu = null;
            repaint();
            return;
        }
        if (action === 'back' || action === 'esc') return 'pop';
        if (!s) return;
        this._note = '';
        if (action === 'edit' && s.state === 'off') { this._openPorts(); repaint(); return; }
        if (action === 'run') this._request(s.state === 'off' ? '/start' : '/stop');
        if (action === 'edit' && s.state === 'on') {
            TrafficScene.choose('bridge');
            this.sceneManager.push(new TrafficScene(this.sceneManager));
        }
        repaint();
    };

    // Touchscreen: in the ports list a tap picks a pair, outside closes it.
    BridgeScene.prototype.handleTap = function(x, y) {
        if (!this._menu) return true;
        var i = FilesScene.menuAt(this._menu, x, y);
        if (i < 0) { this._menu = null; return true; }
        this._menu.index = i;
        return this.handleInput('ok');
    };

    BridgeScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state;
        var titleY = UI.STATUS_BAR_H, top = titleY + TITLE_H;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y) { text(t, x - F.textWidth(t), y); }
        function middle(t, x, y, c) { text(t, Math.round(x - F.textWidth(t) / 2), y, c); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#D9D9D9');
        canvas.drawSprite(ICON, 2, titleY + 1, '#000');
        Born2bSportyV2Medium.draw(ctx, 'Bridge', 18, titleY + 1, '#000');
        if (this._error || !s) { middle(this._error, canvas.w / 2, 72); return; }

        var on = s.state === 'on', ports = s.ports.slice();
        ports.sort(function(a, b) { return (b.router ? 1 : 0) - (a.router ? 1 : 0); });
        var passing = on && ports.every(function(p) { return p.passing; });
        right({ off: 'Off', on: passing ? 'On' : 'Waiting', loop: 'Stopped', checking: 'Checking...', missing: 'Waiting' }[s.state] || '', 252, titleY + 1);

        // Router - this device - other device
        var y = top + 4;
        [['Router', 4], ['This', 102], ['Device', 200]].forEach(function(b, i) {
            if (i === 1) canvas.drawRoundRect(b[1], y, 52, 17, 3, '#000');
            else canvas.drawRoundFrame(b[1], y, 52, 17, 3, '#000');
            middle(b[0], b[1] + 26, y + 2, i === 1 ? '#ffab3d' : '#000');
        });
        [56, 154].forEach(function(x, i) {
            var p = ports[i];
            for (var j = 0; j < 46; j += p && p.link ? 46 : 6) {
                canvas.drawRect(x + j, y + 8, p && p.link ? 46 : 3, on && p && p.passing ? 3 : 1, '#000');
            }
            if (!p) return;
            middle(p.name, x + 23, y + 18);
            middle(!p.link ? 'no cable' : p.speed >= 1000 ? p.speed / 1000 + ' Gb/s' : p.speed + ' Mb/s', x + 23, y + 30);
        });

        var lines, own = ports.filter(function(p) { return p && p.own; })[0];
        if (this._note) lines = [this._note];
        else if (s.error) lines = ['Failed: ' + s.error];
        else if (s.state === 'missing' || ports.length < 2) lines = ['Needs two Ethernet ports.', 'Plug in the USB Ethernet adapter.'];
        else if (s.state === 'loop') lines = ['Both cables go to the same network!', 'Move one of them to your device.', 'The bridge then starts by itself.'];
        else if (s.state === 'off' && own) lines = [own.name + ' is this device\'s own cable connection.', 'While bridging it uses Wi-Fi. Ports changes it.'];
        else if (s.state === 'off') lines = ['One cable to the router, one to the device.', 'It loses its connection when you stop.'];
        else if (s.state === 'checking') lines = ['Checking the cables first...'];
        else if (!passing) lines = ports.every(function(p) { return p.link; }) ? ['Cable found, starting in a few seconds...'] : ['Plug in both cables.'];
        else if (!s.devices.length) lines = ['Waiting for the device to speak up...'];
        else {
            lines = s.devices.slice(0, 3).map(function(d) { return d.ip + '  ' + (d.maker || d.mac); });
            if (s.devices.length > 3) lines[2] = 'and ' + (s.devices.length - 2) + ' more';
        }
        lines.forEach(function(l, i) { text(fit(l, 244), 6, top + 54 + i * 14); });

        this._startBtn.text = s.state === 'off' ? 'Start' : 'Stop';
        this._startBtn.render(canvas);
        if (on) this._trafficBtn.render(canvas);
        if (s.state === 'off' && (s.candidates || []).length >= 2) this._portsBtn.render(canvas);
        if (this._menu) {
            canvas.drawRect(0, 0, canvas.w, canvas.h, 'rgba(255,255,255,0.75)');
            FilesScene.drawMenu(canvas, this._menu);
        }
    };

    return BridgeScene;
})();
