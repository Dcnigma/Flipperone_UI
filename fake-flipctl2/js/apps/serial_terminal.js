/**
 * SerialTerminalScene
 *
 * Talks to a USB serial device (ESP32, Arduino, GPS, routers' consoles).
 * Port picks the port and speed, OK gives ready-made commands, Send types a
 * line. Firmware backs up an ESP32 and writes the newest Marauder, a .bin or
 * build folder from ~/Firmware (or Firmware on a USB stick), or a backup.
 */
var SerialTerminalScene = (function() {
    var S = SettingsUI, LINE_H = 12, POLL_MS = 400, FW_ROWS = 6;

    var ICON = Icons.fromRows([
        '..............',
        '.############.',
        '.#..........#.',
        '.#.#........#.',
        '.#..#.......#.',
        '.#...#......#.',
        '.#..#.......#.',
        '.#.#..####..#.',
        '.#..........#.',
        '.############.',
        '.....#..#.....',
        '...########...',
        '..............',
        '..............'
    ]);

    // Passive Marauder commands (listening only); others can be typed with Send.
    // v1.1 and later renamed the scans (scanap/scansta became scanall and recon).
    var MARAUDER = ['help', 'info', 'scanall', 'recon wifi', 'recon ble', 'recon status', 'sniffbeacon', 'sniffprobe',
                    'packetcount', 'stopscan', 'list -a', 'list -s', 'list -c', 'clearlist -a', 'settings', 'reboot'];
    var MARAUDER_OLD = ['help', 'info', 'scanap', 'scansta', 'sniffbeacon', 'sniffprobe', 'stopscan', 'list -a', 'list -s', 'clearlist -a', 'settings', 'reboot'];

    function SerialTerminalScene(sceneManager) {
        this.sceneManager = sceneManager || null;
        this.displayName = 'Serial terminal';
        this.breadcrumbTitle = 'Serial terminal';
        this._isApp = true;
        this._s = null;
        this._end = 0;
        this._text = '';
        this._lines = [];
        this._scroll = 0;           // lines up from the bottom; 0 follows new output
        this._menu = null;
        this._msg = '';
        this._last = 'help';        // last typed line
        this._fw = null;            // firmware panel: { index, confirm }
        this._portBtn = new UI.MiddleButton('Port', 1, 48, 4, 'edit');
        this._portBtn.x = 48;
        this._fwBtn = new UI.MiddleButton('Firmware', 1, 48, 4, 'del');
        this._fwBtn.x = 100;
        this._sendBtn = new UI.RightButton('Send', 48, 'run');
    }
    SerialTerminalScene.ICON = ICON;

    SerialTerminalScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        if (this._typing) {
            this._typing = false;
            var next = this._next;
            this._next = null;
            if (next) next();
        }
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new SerialTerminalScene(sm); });
        }
        this._poll();
    };
    SerialTerminalScene.prototype.exit = function() {
        this._active = false;
        clearTimeout(this._timer);
    };

    SerialTerminalScene.prototype._poll = function() {
        var self = this;
        clearTimeout(this._timer);
        S.get('/api/serial?since=' + this._end).then(function(d) {
            if (d.end < self._end) self._text = '';         // server restarted
            if (d.text) self._add(d.text);
            self._end = d.end;
            self._s = d;
            if (!d.port && !d.open && !self._autoOpened) self._autoOpen(d);
            S.repaint();
        }, function() {
            self._msg = 'No connection to server';
            S.repaint();
        }).then(function() {
            if (self._active) self._timer = setTimeout(function() { self._poll(); }, POLL_MS);
        });
    };

    /** With one USB serial port and none open yet: open it at 115200. */
    SerialTerminalScene.prototype._autoOpen = function(d) {
        this._autoOpened = true;
        var usb = d.ports.filter(function(p) { return p.usb; });
        if (usb.length === 1) this._cmd({ cmd: 'open', port: usb[0].port, baud: 115200 });
    };

    SerialTerminalScene.prototype._cmd = function(body) {
        var self = this;
        this._msg = '';
        return S.post('/api/serial', body).then(function(r) {
            if (r.error) self._msg = r.error;
            self._poll();
            return r;
        }, function() { self._msg = 'No answer from the server'; S.repaint(); return {}; });
    };

    // ── Output ──
    SerialTerminalScene.prototype._add = function(t) {
        var before = this._lines.length;
        this._text = (this._text + t).slice(-32000);
        var F = HaxrcorpFont16, lines = [];
        this._text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ')
            .split('\n').forEach(function(l) {
                l = l.replace(/[^\x20-\x7e]/g, '');
                do {
                    var n = l.length;
                    while (n > 1 && F.textWidth(l.slice(0, n)) > 246) n = Math.floor(n * 0.9);
                    lines.push(l.slice(0, n));
                    l = l.slice(n);
                } while (l.length);
            });
        // Marauder's logo is many empty lines; keep at most one in a row.
        this._lines = lines.filter(function(l, i) { return l.trim() || (i && lines[i - 1].trim()); }).slice(-600);
        // Scrolled back: keep the same lines in view while new ones arrive.
        if (this._scroll) this._scroll = Math.min(this._scroll + Math.max(0, this._lines.length - before), Math.max(0, this._lines.length - this._rows()));
    };

    /** The Marauder version the board printed last, if any. */
    SerialTerminalScene.prototype._version = function() {
        var m, re = /Marauder[\s\S]{0,120}?v(\d+\.\d+\.\d+)/g, v = null;
        while ((m = re.exec(this._text))) v = 'v' + m[1];
        return v;
    };

    // ── Menus ──
    SerialTerminalScene.prototype._portMenu = function() {
        var self = this, s = this._s, items = [];
        s.ports.forEach(function(p) {
            items.push([p.port.replace('/dev/', '') + '  ' + (p.name || ''), function() { self._baudMenu(p.port); }]);
        });
        if (s.open) items.push(['Close the port', function() { self._cmd({ cmd: 'close' }); }]);
        if (!items.length) { this._msg = 'No serial device plugged in'; return; }
        this._menu = { title: 'Port', items: items, index: Math.max(0, s.ports.map(function(p) { return p.port; }).indexOf(s.port)) };
    };
    SerialTerminalScene.prototype._baudMenu = function(port) {
        var self = this, s = this._s;
        this._menu = {
            title: 'Speed of ' + port.replace('/dev/', ''),
            items: s.bauds.map(function(b) { return [b + ' baud', function() { self._cmd({ cmd: 'open', port: port, baud: b }); }]; }),
            index: Math.max(0, s.bauds.indexOf(s.baud))
        };
    };
    SerialTerminalScene.prototype._commandMenu = function() {
        var self = this, s = this._s, items = [];
        if (s.open && /Marauder/.test(this._text)) {
            var v = (this._version() || '').match(/^v(\d+)\.(\d+)/);
            var old = v && (+v[1] < 1 || (+v[1] === 1 && +v[2] < 1));
            (old ? MARAUDER_OLD : MARAUDER).forEach(function(c) { items.push([c, function() { self._send(c); }]); });
        } else if (s.open) {
            items.push(['Enter', function() { self._cmd({ cmd: 'send', text: '\n' }); }]);
            items.push(['help', function() { self._send('help'); }]);
        }
        if (s.open) items.push(['Reset the board', function() { self._cmd({ cmd: 'reset' }); }]);
        items.push(['Clear the screen', function() {
            self._text = ''; self._lines = []; self._scroll = 0; self._cmd({ cmd: 'clear' });
        }]);
        this._menu = { title: 'Commands', items: items, index: 0 };
    };
    SerialTerminalScene.prototype._send = function(line) {
        this._last = line;
        this._scroll = 0;
        this._cmd({ cmd: 'send', text: line + '\n' });
    };
    SerialTerminalScene.prototype._type = function() {
        var self = this;
        if (!this._s.open) { this._msg = 'Open a port first'; return; }
        this._typing = true;
        this.sceneManager.push(new TextInputScreen({
            displayName: 'Serial terminal', title: 'Send a line', initialText: this._last,
            onSave: function(text) { self._next = function() { if (String(text || '').length) self._send(String(text)); }; }
        }));
    };

    // ── Firmware ──
    SerialTerminalScene.prototype._fwStart = function() {
        if (!this._s.port) { this._msg = 'Choose a port first'; return; }
        this._fw = { index: 0, top: 0, confirm: false, erase: false };
        this._cmd({ cmd: 'check' });
    };
    SerialTerminalScene.prototype._fwInput = function(action) {
        var job = this._s && this._s.job, fw = this._fw, done = job && job.finished && job.done;
        var builds = job && job.kind === 'check' && done ? done.builds : [];
        if (job && !job.finished) return;       // can't stop a write half way
        if (action === 'back' || action === 'esc') {
            if (fw.confirm) fw.confirm = false;
            else { this._fw = null; this._cmd({ cmd: 'dismiss' }); }
            return;
        }
        if (!builds.length) return;
        if (fw.confirm && action === 'edit') { fw.erase = !fw.erase; return; }
        if (!fw.confirm && action === 'up') fw.index = (fw.index + builds.length - 1) % builds.length;
        if (!fw.confirm && action === 'down') fw.index = (fw.index + 1) % builds.length;
        fw.top = Math.max(Math.min(fw.top, fw.index), fw.index - FW_ROWS + 1);
        if (action === 'ok' || action === 'run') {
            if (!fw.confirm) { fw.confirm = true; fw.erase = false; return; }
            fw.confirm = false;
            this._cmd({ cmd: 'flash', source: builds[fw.index].id, erase: fw.erase });
        }
    };

    // ── Input ──
    SerialTerminalScene.prototype.handleInput = function(action) {
        var s = this._s;
        if (this._menu) {
            var m = this._menu;
            if (action === 'up') m.index = (m.index + m.items.length - 1) % m.items.length;
            else if (action === 'down') m.index = (m.index + 1) % m.items.length;
            else if (action === 'ok' || action === 'run') { this._menu = null; m.items[m.index][1](); }
            else if (action === 'back' || action === 'esc') this._menu = null;
            S.repaint();
            return;
        }
        if (this._fw || (s && s.job)) {
            if (!this._fw) this._fw = { index: 0, top: 0, confirm: false, erase: false };
            this._fwInput(action);
            S.repaint();
            return;
        }
        if (action === 'back' || action === 'esc') return 'pop';
        if (!s) return;
        this._msg = '';
        var page = Math.floor(this._rows() / 2);
        if (action === 'up') this._scroll = Math.min(this._scroll + page, Math.max(0, this._lines.length - this._rows()));
        else if (action === 'down') this._scroll = Math.max(0, this._scroll - page);
        else if (action === 'ok') this._commandMenu();
        else if (action === 'edit') this._portMenu();
        else if (action === 'run') this._type();
        else if (action === 'del') this._fwStart();
        S.repaint();
    };

    // Touchscreen: tap a menu row or a build; a tap on the output opens the commands.
    SerialTerminalScene.prototype.handleTap = function(x, y) {
        if (this._menu) {
            var i = FilesScene.menuAt(this._menu, x, y);
            if (i < 0) { this._menu = null; return true; }
            this._menu.index = i;
            return this.handleInput('ok');
        }
        if (this._fw) {
            var job = this._s && this._s.job, fw = this._fw, b = this._box;
            if (fw.confirm && b) {
                // Outside the box cancels; the erase line toggles; the last line writes.
                if (x < b.x || x > b.x + b.w || y < b.y || y > b.y + b.h) { fw.confirm = false; return true; }
                if (y >= b.eraseY && y < b.eraseY + LINE_H) { fw.erase = !fw.erase; return true; }
                if (y >= b.okY) return this.handleInput('ok');
                return true;
            }
            if (!job || !job.done || !job.done.builds) return false;
            var row = Math.floor((y - this._buildsTop) / LINE_H);
            if (row >= 0 && row < FW_ROWS && fw.top + row < job.done.builds.length) {
                if (fw.top + row !== fw.index) { fw.index = fw.top + row; return true; }
                return this.handleInput('ok');
            }
            return true;
        }
        return false;
    };

    // ── Drawing ──
    SerialTerminalScene.prototype._rows = function() { return 8; };

    SerialTerminalScene.prototype.render = function(canvas) {
        var s = this._s;
        var right = !s ? '' : s.open ? s.port.replace('/dev/', '') + ' ' + s.baud : 'closed';
        var y = S.frame(canvas, ICON, 'Serial', right);
        if (!s) { S.text(canvas, this._msg || 'Loading...', 6, y + 30); return; }
        if (this._fw || s.job) return this._renderFirmware(canvas, y);

        // No serial device plugged in: a clear "connect it" screen.
        if (!s.open && !s.ports.length) {
            UI.drawConnectNotice(canvas, 'No serial device', ['Plug in an ESP32, Arduino', 'or a USB serial cable.']);
            this._portBtn.render(canvas);
            return;
        }
        var rows = this._rows(), lines = this._lines;
        var from = Math.max(0, lines.length - rows - this._scroll);
        if (!lines.length) {
            var hint = s.open ? ['Waiting for the device...', 'OK: commands   Send: type a line'] :
                ['No port open.', 'Port chooses the device and speed.'];
            hint.forEach(function(t, i) { S.text(canvas, t, 6, y + 4 + i * LINE_H, i ? S.LABEL : '#000'); });
        }
        lines.slice(from, from + rows).forEach(function(l, i) { S.text(canvas, l, 4, y + i * LINE_H); });
        if (lines.length > rows) new UI.Scrollbar(lines.length - rows + 1, 1, from).render(canvas, 252, y, rows * LINE_H - 2, 1);
        var msg = this._msg || (s.error && !s.open ? s.error : '');
        if (msg) {
            canvas.drawRect(0, y + rows * LINE_H - 12, canvas.w, 12, '#ffab3d');
            S.text(canvas, S.fit(msg, 240), 6, y + rows * LINE_H - 12, S.LABEL);
        }

        this._portBtn.render(canvas);
        if (s.port) this._fwBtn.render(canvas);
        this._sendBtn.render(canvas);
        if (this._menu) {
            canvas.drawRect(0, 0, canvas.w, canvas.h, 'rgba(255,255,255,0.75)');
            FilesScene.drawMenu(canvas, this._menu);
        }
    };

    SerialTerminalScene.prototype._renderFirmware = function(canvas, y) {
        var job = this._s.job, fw = this._fw || { index: 0, top: 0 }, H = LINE_H;
        this._box = null;
        if (!job) { S.text(canvas, 'Starting...', 6, y); return; }
        if (job.error) {
            S.text(canvas, 'Firmware', 6, y, S.LABEL);
            S.text(canvas, S.fit(job.error, 244), 6, y + H + 2);
            if (job.kind === 'flash') S.text(canvas, 'The board keeps its old firmware if writing', 6, y + 2 * H + 2, S.LABEL),
                S.text(canvas, 'did not start. Back returns.', 6, y + 3 * H + 2, S.LABEL);
            else S.text(canvas, 'Back returns.', 6, y + 2 * H + 2, S.LABEL);
            return;
        }
        if (!job.finished) {
            S.text(canvas, 'Firmware', 6, y, S.LABEL);
            S.text(canvas, S.fit(job.step + '...', 244), 6, y + H + 2);
            if (job.kind === 'flash') {
                S.bar(canvas, 6, y + 2 * H + 4, 210, job.pct / 100);
                S.text(canvas, job.pct + '%', 222, y + 2 * H + 4);
                S.text(canvas, 'Do not unplug the board.', 6, y + 4 * H, S.LABEL);
            }
            return;
        }
        var d = job.done;
        if (job.kind === 'flash') {
            S.text(canvas, S.fit(d.version + ' written.', 244), 6, y);
            S.text(canvas, 'Old firmware saved as', 6, y + H, S.LABEL);
            S.text(canvas, S.fit(d.backup.split('/').pop(), 244), 6, y + 2 * H);
            S.text(canvas, 'Back returns to the terminal.', 6, y + 4 * H, S.LABEL);
            return;
        }
        var now = this._version();
        S.text(canvas, S.fit(d.chip + (d.flash ? ', ' + d.flash + ' MB' : '') + '   now: ' + (now ? 'Marauder ' + now : 'unknown'), 244), 6, y, S.LABEL);
        y += H + 2;
        this._buildsTop = y;
        var list = d.builds;
        if (!list.length) {
            S.text(canvas, d.latest ? 'No firmware for this chip yet.' : 'Offline: no Marauder download.', 6, y);
        }
        list.slice(fw.top, fw.top + FW_ROWS).forEach(function(b, i) {
            var on = fw.top + i === fw.index;
            if (on) canvas.drawRoundRect(3, y + i * H, 246, H, 2, '#000');
            S.text(canvas, S.fit(b.name, 238), 7, y + i * H, on ? '#ffab3d' : '#000');
        });
        if (list.length > FW_ROWS) new UI.Scrollbar(list.length - FW_ROWS + 1, 1, fw.top).render(canvas, 252, y, FW_ROWS * H - 2, 1);
        else S.text(canvas, 'Own firmware: .bin files or build folders', 6, y + Math.max(list.length, 1) * H + 4, S.LABEL),
            S.text(canvas, 'in ' + (d.folder || '~/Firmware') + ' or Firmware on a USB stick.', 6, y + Math.max(list.length, 1) * H + 4 + H, S.LABEL);
        if (list.length) {
            this._sendBtn.text = 'Write';
            this._sendBtn.render(canvas);
            this._sendBtn.text = 'Send';
        }
        if (fw.confirm && list[fw.index]) {
            canvas.drawRect(0, 0, canvas.w, canvas.h, 'rgba(255,255,255,0.75)');
            var bw = 232, bh = 58, bx = (canvas.w - bw) / 2, by = 38;
            canvas.drawRoundRect(bx, by, bw, bh, 4, '#000');
            canvas.drawRoundRect(bx + 1, by + 1, bw - 2, bh - 2, 3, '#ffab3d');
            S.text(canvas, S.fit('Write ' + list[fw.index].name.replace(/ \(.*\)$/, '') + '?', bw - 14), bx + 8, by + 4);
            S.text(canvas, 'The old firmware is saved first.', bx + 8, by + 4 + H);
            canvas.drawFrame(bx + 8, by + 7 + 2 * H, 7, 7, '#000');
            if (fw.erase) canvas.drawRect(bx + 10, by + 9 + 2 * H, 3, 3, '#000');
            S.text(canvas, 'Erase everything first (Square)', bx + 19, by + 4 + 2 * H);
            S.text(canvas, 'OK writes, Back cancels', bx + 8, by + 4 + 3 * H, S.LABEL);
            this._box = { x: bx, y: by, w: bw, h: bh, eraseY: by + 4 + 2 * H, okY: by + 4 + 3 * H };
        }
    };

    return SerialTerminalScene;
})();
