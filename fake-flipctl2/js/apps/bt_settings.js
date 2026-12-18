/**
 * BtSettingsScene (Settings > Bluetooth)
 *
 * Devices to use: speakers, mice, keyboards, controllers. They stay
 * connected after this screen closes, also in Kodi and on the Kali desktop.
 *   Square    search for new devices / stop
 *   Triangle  pair, connect or disconnect the selected device (OK too)
 *   Share     forget a paired device
 */
var BtSettingsScene = (function() {
    var S = SettingsUI, ROW = 13, VISIBLE = 6, POLL_MS = 1000;

    var ICON = Icons.fromRows([
        '......#.......',
        '......##......',
        '......#.#.....',
        '..#...#..#....',
        '...#..#..#....',
        '....#.#.#.....',
        '.....###......',
        '....#.#.#.....',
        '...#..#..#....',
        '..#...#..#....',
        '......#.#.....',
        '......##......',
        '......#.......',
        '..............'
    ]);
    // 9 x 9 pictures per kind of device.
    var KIND = {
        audio: ['....#....', '...##....', '.###.#...', '.#.#..#..', '.#.#..#..', '.#.#..#..', '.###.#...', '...##....', '....#....'],
        mouse: ['...###...', '..#.#.#..', '..#.#.#..', '..#####..', '..#...#..', '..#...#..', '..#...#..', '...###...', '.........'],
        keyboard: ['.........', '#########', '#.#.#.#.#', '#########', '#.#.#.#.#', '#########', '#..###..#', '#########', '.........'],
        gamepad: ['.........', '..#####..', '.#.....#.', '#.#...#.#', '###.#.#.#', '#.#.....#', '#..###..#', '.##...##.', '.........'],
        phone: ['.#####...', '.#...#...', '.#...#...', '.#...#...', '.#...#...', '.#...#...', '.#.#.#...', '.#####...', '.........'],
        computer: ['#######..', '#.....#..', '#.....#..', '#.....#..', '#######..', '...#.....', '.#####...', '.........', '.........'],
        other: ['...#.....', '...##....', '.#.#.#...', '..###....', '...#.....', '..###....', '.#.#.#...', '...##....', '...#.....']
    };
    var KIND_ICON = {};
    Object.keys(KIND).forEach(function(k) { KIND_ICON[k] = Icons.fromRows(KIND[k].map(function(r) { return (r + '..............').slice(0, 14); })); });

    function BtSettingsScene() {
        this.displayName = 'Bluetooth';
        this.breadcrumbTitle = 'Bluetooth';
        this._s = null;
        this._error = 'Loading...';
        this._index = 0;
        this._top = 0;
        this._msg = '';
        this._confirm = null;          // device to forget
        this._searchBtn = new UI.MiddleButton('Search', 1, 48, 4, 'edit');
        this._searchBtn.x = 152;
        this._forgetBtn = new UI.MiddleButton('Forget', 1, 48, 4, 'del');
        this._forgetBtn.x = 100;
        this._actBtn = new UI.RightButton('Connect', 48, 'run');
    }
    BtSettingsScene.ICON = ICON;

    BtSettingsScene.prototype.enter = function() {
        var self = this;
        this._load();
        this._timer = setInterval(function() { self._load(); }, POLL_MS);
    };
    BtSettingsScene.prototype.exit = function() { clearInterval(this._timer); };

    BtSettingsScene.prototype._load = function() {
        var self = this;
        S.get('/api/bt/devices').then(function(s) {
            var sel = self._rows()[self._index];
            self._s = s;
            self._error = '';
            // Keep the same row selected when the list changes.
            var rows = self._rows(), keep = -1;
            if (sel) keep = rows.findIndex(function(r) { return r.type === sel.type && (!sel.dev || r.dev && r.dev.address === sel.dev.address); });
            self._index = keep >= 0 ? keep : Math.min(self._index, rows.length - 1);
            if (rows[self._index] && rows[self._index].type === 'header') self._move(1);
            self._scroll();
            S.repaint();
        }, function() { self._error = 'No answer from the server'; S.repaint(); });
    };
    BtSettingsScene.prototype._send = function(cmd) {
        var self = this;
        this._msg = '';
        S.post('/api/bt/devices', cmd).then(function(r) {
            if (r.error) self._msg = r.error;
            self._load();
        }, function() { self._msg = 'No answer from the server'; S.repaint(); });
    };

    /** The list: on/off, my devices, then devices found nearby. */
    BtSettingsScene.prototype._rows = function() {
        var s = this._s, rows = [{ type: 'power' }];
        if (!s || !s.powered) return rows;
        var mine = s.devices.filter(function(d) { return d.paired; });
        var near = s.devices.filter(function(d) { return !d.paired; });
        rows.push({ type: 'header', text: 'My devices' });
        if (!mine.length) rows.push({ type: 'header', text: '  none yet, Square searches', dim: true });
        mine.forEach(function(d) { rows.push({ type: 'dev', dev: d }); });
        if (s.searching || near.length) {
            rows.push({ type: 'header', text: s.searching ? 'Nearby  (searching...)' : 'Nearby' });
            if (!near.length) rows.push({ type: 'header', text: '  put the device in pairing mode', dim: true });
            near.forEach(function(d) { rows.push({ type: 'dev', dev: d }); });
        }
        return rows;
    };
    BtSettingsScene.prototype._move = function(dir) {
        var rows = this._rows(), n = rows.length, i = this._index;
        for (var k = 0; k < n; k++) {
            i = (i + dir + n) % n;
            if (rows[i].type !== 'header') { this._index = i; return; }
        }
    };
    BtSettingsScene.prototype._scroll = function() {
        var n = this._rows().length;
        if (this._index < this._top) this._top = this._index;
        if (this._index >= this._top + VISIBLE) this._top = this._index - VISIBLE + 1;
        // Show the header above the first row when going up.
        if (this._index === 1 || this._index === 2) this._top = Math.min(this._top, 0);
        this._top = Math.max(0, Math.min(this._top, n - VISIBLE));
    };

    /** What Triangle does for a row: [label, command] or null. */
    BtSettingsScene.prototype._action = function(row) {
        var s = this._s;
        if (!row || !s) return null;
        if (row.type === 'power') return [s.powered ? 'Turn off' : 'Turn on', { cmd: 'power', on: !s.powered }];
        if (row.type !== 'dev') return null;
        var d = row.dev;
        if (s.busy && s.busy.address === d.address) return null;
        if (!d.paired) return ['Pair', { cmd: 'pair', address: d.address }];
        return d.connected ? ['Discon.', { cmd: 'disconnect', address: d.address }] : ['Connect', { cmd: 'connect', address: d.address }];
    };

    BtSettingsScene.prototype.handleInput = function(action) {
        var s = this._s, row = this._rows()[this._index];
        if (this._confirm) {
            if (action === 'ok' || action === 'run' || action === 'del') this._send({ cmd: 'forget', address: this._confirm.address });
            this._confirm = null;
            return;
        }
        if (action === 'back' || action === 'esc') return 'pop';
        if (!s) return;
        if (action === 'up' || action === 'down') {
            this._move(action === 'down' ? 1 : -1);
            this._msg = '';
            this._scroll();
        } else if (action === 'run' || action === 'ok') {
            var a = this._action(row);
            if (a) this._send(a[1]);
        } else if (action === 'edit' && s.powered) {
            this._send({ cmd: 'search', on: !s.searching });
        } else if (action === 'del' && row && row.type === 'dev' && row.dev.paired) {
            this._confirm = row.dev;
        }
    };
    // Touchscreen: tap a row to select it, tap it again for its action.
    BtSettingsScene.prototype.handleTap = function(x, y) {
        if (this._confirm) { this._confirm = null; return true; }
        var top = UI.STATUS_BAR_H + S.TITLE_H + 2, rows = this._rows();
        var i = Touch.row(y, top, ROW, this._top);
        if (i < 0 || i >= rows.length || i >= this._top + VISIBLE || rows[i].type === 'header') return true;
        if (i !== this._index) { this._index = i; this._msg = ''; return true; }
        return this.handleInput('run');
    };

    function bars(canvas, x, y, rssi, color) {
        var n = rssi === null ? 0 : rssi > -60 ? 4 : rssi > -70 ? 3 : rssi > -80 ? 2 : 1;
        for (var i = 0; i < 4; i++) {
            var h = 2 + i * 2;
            if (i < n) canvas.drawRect(x + i * 3, y + 9 - h, 2, h, color);
            else canvas.drawRect(x + i * 3, y + 8, 2, 1, color);
        }
    }

    BtSettingsScene.prototype.render = function(canvas) {
        var s = this._s, F = HaxrcorpFont16, ctx = canvas.ctx;
        var connected = s ? s.devices.filter(function(d) { return d.connected; }).length : 0;
        var right = !s ? '' : !s.adapter ? 'No adapter' : !s.powered ? 'Off' : s.searching ? 'Searching...' : connected ? connected + ' connected' : 'On';
        var y = S.frame(canvas, ICON, 'Bluetooth', right);
        if (!s || s.loading) return S.text(canvas, this._error || 'Starting...', 6, y + 30);

        var rows = this._rows();
        for (var i = 0; i < VISIBLE && this._top + i < rows.length; i++) {
            var k = this._top + i, r = rows[k], ry = y + i * ROW, sel = k === this._index;
            var color = sel ? '#ffab3d' : '#000';
            if (sel) canvas.drawRoundRect(1, ry - 1, 248, ROW, 3, '#000');
            if (r.type === 'header') {
                F.draw(ctx, r.text, 5, ry, r.dim ? S.LABEL : '#824704');
                if (!r.dim) canvas.drawRect(5 + F.textWidth(r.text) + 4, ry + 6, 240 - F.textWidth(r.text) - 4, 1, '#824704');
            } else if (r.type === 'power') {
                F.draw(ctx, 'Bluetooth', 5, ry, color);
                var st = s.powered ? 'On' : 'Off';
                F.draw(ctx, st, 245 - F.textWidth(st), ry, color);
            } else {
                var d = r.dev, busy = s.busy && s.busy.address === d.address;
                canvas.drawSprite(KIND_ICON[d.kind] || KIND_ICON.other, 5, ry + 1, color);
                var status = busy ? (s.busy.what === 'pairing' ? 'Pairing...' : 'Connecting...')
                    : d.paired ? (d.connected ? 'Connected' + (d.battery !== null ? '  ' + d.battery + '%' : '') : 'Not connected') : '';
                var sw = status ? F.textWidth(status) : 14;
                if (status) F.draw(ctx, status, 245 - sw, ry, color);
                else bars(canvas, 233, ry + 1, d.rssi, color);
                F.draw(ctx, S.fit(d.name, 230 - 17 - sw), 17, ry, color);
            }
        }
        if (rows.length > VISIBLE) new UI.Scrollbar(rows.length - VISIBLE + 1, 1, this._top).render(canvas, 252, y, VISIBLE * ROW - 2, 1);

        var by = y + VISIBLE * ROW + 1, row = rows[this._index], act = this._action(row);
        canvas.drawRect(0, by - 2, canvas.w, 1, '#824704');
        var hint = this._msg || s.error || '';
        if (!hint && row && row.type === 'dev') {
            hint = row.dev.paired ? (row.dev.connected ? 'In use, also in Kodi and Kali' : 'Triangle connects it') : 'Triangle pairs it';
        }
        if (!hint && row && row.type === 'power') hint = s.powered ? 'Square searches for devices' : 'Bluetooth is off';
        S.text(canvas, S.fit(hint, 250), 5, by);
        if (s.powered) {
            this._searchBtn.text = s.searching ? 'Stop' : 'Search';
            this._searchBtn.render(canvas);
        }
        if (row && row.type === 'dev' && row.dev.paired) this._forgetBtn.render(canvas);
        if (act) { this._actBtn.text = act[0]; this._actBtn.render(canvas); }

        // A keyboard asks for a number while pairing.
        var modal = s.passkey ? ['Type ' + s.passkey + ' on the keyboard,', 'then press Enter on it.', 'It connects by itself after']
            : this._confirm ? ['Forget ' + S.fit(this._confirm.name, 120) + '?', 'It must be paired again to use it.', 'OK forgets, Back keeps it'] : null;
        if (modal) {
            canvas.drawRect(0, 0, canvas.w, canvas.h, 'rgba(255,255,255,0.75)');
            var bw = 200, bh = 46, bx = (canvas.w - bw) / 2, by2 = 44;
            canvas.drawRoundRect(bx, by2, bw, bh, 4, '#000');
            canvas.drawRoundRect(bx + 1, by2 + 1, bw - 2, bh - 2, 3, '#ffab3d');
            S.text(canvas, modal[0], bx + 8, by2 + 5);
            S.text(canvas, modal[1], bx + 8, by2 + 5 + S.ROW_H);
            S.text(canvas, modal[2], bx + 8, by2 + 5 + 2 * S.ROW_H, S.LABEL);
        }
    };

    return BtSettingsScene;
})();
