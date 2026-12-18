/**
 * AudioSettingsScene (Settings > Audio)
 *
 * Where sound goes: headphone jack, HDMI, USB or a Bluetooth speaker. The
 * choice is used by this UI and by Kodi and the Kali desktop too. Volume of
 * that output, and a test sound.
 *   Up/Down   choose a row     OK   use that output / play the test
 *   Left/Right on Volume: quieter / louder
 */
var AudioSettingsScene = (function() {
    var S = SettingsUI, ROW = 13, VISIBLE = 6, STEP = 5;

    var ICON = Icons.fromRows([
        '..............',
        '.......#......',
        '......##...#..',
        '.....###....#.',
        '.####.##..#.#.',
        '.#..#.##...#.#',
        '.#..#.##...#.#',
        '.#..#.##...#.#',
        '.####.##..#.#.',
        '.....###....#.',
        '......##...#..',
        '.......#......',
        '..............',
        '..............'
    ]);
    var BT = Icons.fromRows(['...#..........', '...##.........', '.#.#.#........', '..###.........', '...#..........', '..###.........', '.#.#.#........', '...##.........', '...#..........']);

    function AudioSettingsScene() {
        this.displayName = 'Audio';
        this.breadcrumbTitle = 'Audio';
        this._outs = null;
        this._current = null;
        this._volume = null;
        this._muted = false;
        this._index = 0;
        this._top = 0;
        this._msg = '';
        this._error = 'Loading...';
        this._testBtn = new UI.RightButton('Test', 48, 'run');
    }

    AudioSettingsScene.prototype.enter = function() {
        var self = this;
        this._load(true);
        this._timer = setInterval(function() { self._load(false); }, 3000);
    };
    AudioSettingsScene.prototype.exit = function() { clearInterval(this._timer); };

    AudioSettingsScene.prototype._load = function(first) {
        var self = this;
        Promise.all([S.get('/api/sound/outputs'), S.get('/api/sound/volume')]).then(function(r) {
            var sel = self._rows()[self._index];
            self._outs = r[0].outputs || [];
            self._current = r[0].current;
            self._system = r[0].system;
            self._volume = r[1].speaker;
            self._muted = !!r[1].speakerMuted;
            self._error = '';
            var rows = self._rows();
            var keep = sel ? rows.findIndex(function(x) { return x.type === sel.type && (!sel.out || x.out && x.out.id === sel.out.id); }) : -1;
            if (first) keep = rows.findIndex(function(x) { return x.out && x.out.id === self._current; });
            self._index = keep >= 0 ? keep : Math.min(self._index, rows.length - 1);
            if (rows[self._index].type === 'header') self._index++;
            self._scroll();
            S.repaint();
        }, function() { self._error = 'No answer from the server'; S.repaint(); });
    };

    AudioSettingsScene.prototype._rows = function() {
        var rows = [{ type: 'header', text: 'Sound goes to' }];
        (this._outs || []).forEach(function(o) { rows.push({ type: 'out', out: o }); });
        rows.push({ type: 'header', text: 'Volume and test' });
        rows.push({ type: 'volume' });
        rows.push({ type: 'test' });
        return rows;
    };
    AudioSettingsScene.prototype._move = function(dir) {
        var rows = this._rows(), n = rows.length, i = this._index;
        for (var k = 0; k < n; k++) {
            i = (i + dir + n) % n;
            if (rows[i].type !== 'header') { this._index = i; return; }
        }
    };
    AudioSettingsScene.prototype._scroll = function() {
        var n = this._rows().length;
        if (this._index - 1 < this._top) this._top = Math.max(0, this._index - 1);     // keep the header above in view
        if (this._index >= this._top + VISIBLE) this._top = this._index - VISIBLE + 1;
        this._top = Math.max(0, Math.min(this._top, n - VISIBLE));
    };

    AudioSettingsScene.prototype._use = function(out) {
        var self = this;
        this._msg = 'Switching...';
        S.post('/api/sound/output', { id: out.id, system: true }).then(function(r) {
            self._msg = r.success ? 'Kodi and Kali use it too' : (r.error || 'Failed');
            self._load(false);
        }, function() { self._msg = 'No answer from the server'; S.repaint(); });
        S.repaint();
    };
    AudioSettingsScene.prototype._setVolume = function(v) {
        var self = this;
        v = Math.max(0, Math.min(100, v));
        this._volume = v;
        this._muted = v === 0;
        S.post('/api/sound/volume', { control: 'Speaker', volume: v }).then(function(r) {
            if (!r.success) { self._msg = r.error || 'No volume control'; self._load(false); }
        });
        S.repaint();
    };
    AudioSettingsScene.prototype._test = function() {
        var self = this;
        S.post('/api/sound/test').then(function(r) { self._msg = r.success ? 'Playing a test sound...' : (r.error || 'Failed'); S.repaint(); });
    };

    AudioSettingsScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        if (!this._outs) return;
        var row = this._rows()[this._index];
        if (action === 'up' || action === 'down') {
            this._move(action === 'down' ? 1 : -1);
            this._msg = '';
            this._scroll();
        } else if ((action === 'left' || action === 'right') && row.type === 'volume' && this._volume !== null) {
            this._setVolume(this._volume + (action === 'right' ? STEP : -STEP));
        } else if (action === 'run') {
            this._test();
        } else if (action === 'ok') {
            if (row.type === 'out') this._use(row.out);
            else if (row.type === 'test') this._test();
        }
    };
    // Touchscreen: tap an output to use it; on Volume, tap where it should be.
    AudioSettingsScene.prototype.handleTap = function(x, y) {
        var top = UI.STATUS_BAR_H + S.TITLE_H + 2, rows = this._rows();
        var i = Touch.row(y, top, ROW, this._top);
        if (i < 0 || i >= rows.length || i >= this._top + VISIBLE || rows[i].type === 'header') return true;
        this._index = i;
        this._msg = '';
        if (rows[i].type === 'volume') {
            if (this._volume !== null && x >= 90) this._setVolume(Math.round((x - 92) / 120 * 100 / STEP) * STEP);
            return true;
        }
        return this.handleInput('ok');
    };

    AudioSettingsScene.prototype.render = function(canvas) {
        var F = HaxrcorpFont16, ctx = canvas.ctx, self = this;
        var cur = (this._outs || []).filter(function(o) { return o.id === self._current; })[0];
        var y = S.frame(canvas, ICON, 'Audio', cur ? S.fit(cur.label, 120) : '');
        if (!this._outs) return S.text(canvas, this._error, 6, y + 30);

        var rows = this._rows();
        for (var i = 0; i < VISIBLE && this._top + i < rows.length; i++) {
            var k = this._top + i, r = rows[k], ry = y + i * ROW, sel = k === this._index;
            var color = sel ? '#ffab3d' : '#000';
            if (sel) canvas.drawRoundRect(1, ry - 1, 248, ROW, 3, '#000');
            if (r.type === 'header') {
                F.draw(ctx, r.text, 5, ry, '#824704');
                canvas.drawRect(9 + F.textWidth(r.text), ry + 6, 236 - F.textWidth(r.text), 1, '#824704');
            } else if (r.type === 'out') {
                var on = r.out.id === this._current;
                // A filled dot for the output in use.
                canvas.drawFrame(6, ry + 3, 7, 7, color);
                if (on) canvas.drawRect(8, ry + 5, 3, 3, color);
                if (r.out.bluetooth) canvas.drawSprite(BT, 17, ry + 1, color);
                F.draw(ctx, S.fit(r.out.label, 150), r.out.bluetooth ? 25 : 17, ry, color);
                var tag = on ? 'In use' : r.out.bluetooth ? 'Bluetooth' : '';
                if (tag) F.draw(ctx, tag, 245 - F.textWidth(tag), ry, color);
            } else if (r.type === 'volume') {
                F.draw(ctx, 'Volume', 5, ry, color);
                if (this._volume === null) F.draw(ctx, 'not adjustable here', 92, ry, color);
                else {
                    canvas.drawFrame(92, ry + 3, 122, 7, color);
                    var f = Math.round(120 * this._volume / 100);
                    if (f > 0) canvas.drawRect(93, ry + 4, f, 5, color);
                    var t = this._muted ? 'off' : this._volume + '%';
                    F.draw(ctx, t, 245 - F.textWidth(t), ry, color);
                }
            } else {
                F.draw(ctx, 'Test sound', 5, ry, color);
            }
        }
        if (rows.length > VISIBLE) new UI.Scrollbar(rows.length - VISIBLE + 1, 1, this._top).render(canvas, 252, y, VISIBLE * ROW - 2, 1);

        var by = y + VISIBLE * ROW + 1, row = rows[this._index];
        canvas.drawRect(0, by - 2, canvas.w, 1, '#824704');
        var sys = (this._outs || []).filter(function(o) { return o.id === self._system; })[0];
        var used = !this._system || this._system === this._current ? 'Used here, in Kodi and Kali' : 'Used here; Kodi and Kali use ' + (sys ? sys.label : 'another');
        var hint = this._msg || (row.type === 'volume' ? 'Left and right change it' : row.type === 'out' ? (row.out.id === this._current ? used : 'OK uses it here, in Kodi and Kali') : 'OK plays it');
        S.text(canvas, S.fit(hint, 196), 5, by);
        this._testBtn.render(canvas);
    };

    return AudioSettingsScene;
})();
