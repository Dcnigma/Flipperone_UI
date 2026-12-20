/**
 * SshScene - the SSH server on or off (main menu > Network > SSH).
 *
 * After the Flipper One Figma frames flipper_ssh_ui_v001..v003: a short
 * ">_ SSH" splash, then the address to log in at (user@ip), the storage bar
 * with read and write speed, and the dolphin with "Connect over SSH". The
 * right button turns the server on or off, also for the next boot. Turning it
 * off while someone is logged in asks first: open sessions stay, new logins
 * are refused.
 */
var SshScene = (function() {
    var S = SettingsUI, POLL_MS = 2000, SPLASH_MS = 700;

    var ICON = Icons.fromRows([
        '..............',
        '..##########..',
        '.#..........#.',
        '.#.#........#.',
        '.#..#.......#.',
        '.#...#......#.',
        '.#..#.......#.',
        '.#.#..####..#.',
        '.#..........#.',
        '..##########..',
        '..............',
        '..............',
        '..............',
        '..............'
    ]);

    function SshScene(sceneManager) {
        this.sceneManager = sceneManager || null;
        this.displayName = 'SSH';
        this.breadcrumbTitle = 'SSH';
        this._isApp = true;
        this._s = null;
        this._error = '';
        this._busy = false;
        this._splash = 0;
        this._timer = null;
        this._helpBtn = new UI.MiddleButton('Help', 1, 48, 4, 'edit');
        this._helpBtn.x = 104;
        this._toggleBtn = new UI.RightButton('Turn on', 48, 'run');
    }
    SshScene.ICON = ICON;
    // Last known state, for the ON / OFF on the Network menu row.
    SshScene.on = null;
    SshScene.refresh = function() {
        S.get('/api/ssh').then(function(d) { SshScene.on = !!d.on; S.repaint(); }).catch(function() {});
    };

    SshScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        if (!this._splash) {
            this._splash = Date.now() + SPLASH_MS;
            setTimeout(S.repaint, SPLASH_MS + 20);
        }
        S.repaint();
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new SshScene(sm); });
        }
        this._poll();
    };
    SshScene.prototype.exit = function() {
        this._active = false;
        clearTimeout(this._timer);
    };

    SshScene.prototype._poll = function() {
        var self = this;
        clearTimeout(this._timer);
        S.get('/api/ssh').then(function(d) {
            var first = !self._s;
            self._s = d;
            SshScene.on = !!d.on;
            self._error = '';
            if (first) self._hello();
        }).catch(function() { self._error = 'No answer from the server'; }).then(function() {
            S.repaint();
            if (self._active) self._timer = setTimeout(function() { self._poll(); }, POLL_MS);
        });
    };

    SshScene.prototype._login = function() {
        var s = this._s, a = s && s.addrs[0];
        if (!a) return null;
        return s.user + '@' + a.ip + (s.port !== 22 ? ' -p ' + s.port : '');
    };

    // The dolphin once (v003), unless tips are off; Help shows it again.
    SshScene.prototype._hello = function() {
        if (localStorage.getItem('ssh.hello') || localStorage.getItem('dolphin.tips') === 'off') return;
        if (!this._s.on || !this._login()) return;
        localStorage.setItem('ssh.hello', '1');
        var self = this;
        setTimeout(function() { if (self._active) self._help(); }, SPLASH_MS + 100);
    };

    SshScene.prototype._help = function() {
        if (typeof Dolphin === 'undefined' || !this._s) return;
        var s = this._s, login = this._login(), text;
        if (!s.installed) text = 'There is no SSH server here. Install it with: sudo apt install openssh-server';
        else if (!login) text = 'There is no network yet. Connect a cable or Wi-Fi and the address shows here.';
        else if (!s.on) text = 'Turn SSH on, then log in with: ssh ' + login;
        else text = 'ssh ' + login + (s.addrs.length > 1 ? '  (or ' + s.addrs[1].ip + ')' : '');
        Dolphin.say(this.sceneManager, [{ title: 'Connect over SSH:', text: text }]);
    };

    SshScene.prototype._toggle = function() {
        var s = this._s, self = this;
        if (!s || this._busy || !s.installed) return;
        if (s.on && s.sessions > 0 && typeof Dolphin !== 'undefined') {
            var n = s.sessions === 1 ? '1 session is' : s.sessions + ' sessions are';
            Dolphin.say(this.sceneManager, [{
                title: 'Turn SSH off?',
                text: n + ' open. They stay connected, but nobody can log in again until SSH is back on.',
                button: 'Turn off'
            }], { onOk: function() { self._set(false); } });
            return;
        }
        this._set(!s.on);
    };

    SshScene.prototype._set = function(on) {
        var self = this;
        this._busy = true;
        S.repaint();
        S.post('/api/ssh', { on: on }).then(function(d) {
            self._s = d;
            SshScene.on = !!d.on;
            self._error = d.error || '';
        }).catch(function() { self._error = 'No answer from the server'; }).then(function() {
            self._busy = false;
            S.repaint();
        });
    };

    SshScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        if (Date.now() < this._splash) { this._splash = 0; S.repaint(); return; }
        if (action === 'run') this._toggle();
        else if (action === 'edit' || action === 'ok') this._help();
        S.repaint();
    };

    // ">_" in a rounded box, size w x h.
    function terminal(canvas, x, y, w, h, t) {
        canvas.drawRoundRect(x, y, w, h, 3, '#000');
        canvas.drawRoundRect(x + t, y + t, w - 2 * t, h - 2 * t, 2, '#ffab3d');
        var u = Math.max(1, Math.round(t * 0.9)), cx = x + Math.round(w * 0.22), cy = y + Math.round(h * 0.28);
        for (var i = 0; i < 4; i++) canvas.drawRect(cx + i * u, cy + i * u, u, u, '#000');
        for (var j = 0; j < 3; j++) canvas.drawRect(cx + (2 - j) * u, cy + (4 + j) * u, u, u, '#000');
        canvas.drawRect(cx + 5 * u, cy + 6 * u, 4 * u, u, '#000');
    }

    function drive(canvas, x, y) {
        canvas.drawRoundFrame(x, y, 13, 13, 2, '#000');
        canvas.drawFrame(x + 3, y + 3, 7, 7, '#000');
        canvas.drawRect(x + 6, y + 6, 1, 1, '#000');
    }

    function gb(n) { return n >= 10 * 1e9 ? Math.round(n / 1e9) : (n / 1e9).toFixed(1); }

    SshScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, B = Born2bSportyV2Medium, GREY = '#6D6D6D', s = this._s;
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');

        // v001: the splash.
        if (Date.now() < this._splash) {
            var w = B.textWidth('SSH', 4);
            var x0 = Math.round((canvas.w - (44 + 8 + w)) / 2);
            terminal(canvas, x0, 52, 44, 40, 3);
            B.draw(ctx, 'SSH', x0 + 52, 40, '#000', 4);
            return;
        }

        // The grey title bar with on/off; the page under it moved down.
        var state = !s ? '' : !s.installed ? 'not installed' : this._busy ? 'switching...' : s.on ? 'on' : 'off';
        UI.drawAppTitle(canvas, ICON, 'SSH', state);
        ctx.save();
        ctx.translate(0, 17);
        this._renderPage(canvas, s);
        ctx.restore();
        if (!s) return;
        this._helpBtn.render(canvas);
        if (s.installed) {
            this._toggleBtn.text = s.on ? 'Turn off' : 'Turn on';
            this._toggleBtn.render(canvas);
        }
    };

    SshScene.prototype._renderPage = function(canvas, s) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, B = Born2bSportyV2Medium, GREY = '#6D6D6D';
        // v002: who to log in as, and where.
        terminal(canvas, 8, 20, 26, 24, 2);
        F.draw(ctx, 'Log in as', 42, 17, GREY);
        if (!s) { F.draw(ctx, this._error || 'Reading...', 42, 30, GREY); return; }
        var login = this._login();
        var big = login || 'no network', col = s.on && login ? '#000' : GREY;
        if (B.textWidth(big) <= 208) B.draw(ctx, big, 42, 26, col);
        else F.draw(ctx, S.fit(big, 208), 42, 28, col);              // long address: the small font
        var info = [];
        if (s.addrs.length > 1) info.push('or ' + s.addrs[1].ip);
        if (s.on) info.push(s.sessions === 1 ? '1 session' : s.sessions + ' sessions');
        if (s.installed) info.push(s.boot ? 'starts at boot' : 'off at boot');
        F.draw(ctx, info.join(' - '), 42, 41, GREY);
        if (this._error) F.draw(ctx, S.fit(this._error, 210), 42, 41, '#000');

        canvas.drawRect(6, 56, 244, 1, '#000');

        // Storage: used of total, and the disks' read and write speed.
        B.draw(ctx, 'Storage', 6, 60, '#000');
        drive(canvas, 6, 78);
        var st = s.storage, bx = 23, bw = 150, by = 77, bh = 15;
        canvas.drawRoundFrame(bx, by, bw, bh, 2, '#000');
        if (st && st.total) {
            var part = st.used / st.total, f = Math.round((bw - 4) * part);
            if (f > 0) canvas.drawRect(bx + 2, by + 2, f, bh - 4, '#000');
            var t = gb(st.used) + '/' + gb(st.total) + 'GB', tw = F.textWidth(t), tx = bx + Math.round((bw - tw) / 2);
            F.draw(ctx, t, tx, by + 3, tx + tw / 2 < bx + 2 + f ? '#ffab3d' : '#000');
        }
        var io = s.io;
        F.draw(ctx, 'R: ' + (io ? S.bytes(io.r) + '/s' : '-'), 179, 74, '#000');
        F.draw(ctx, 'W: ' + (io ? S.bytes(io.w) + '/s' : '-'), 179, 85, '#000');
    };

    return SshScene;
})();
