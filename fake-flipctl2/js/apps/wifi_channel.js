/**
 * WifiChannelScene: which 2.4 GHz Wi-Fi channel is best here (1, 6 or 11),
 * measured for a minute with the nRF24 plus the networks NetworkManager
 * sees (wifi_channel.js on the server). Receive only.
 *
 * Opening starts a measurement: a progress bar and how busy channels 1-13
 * are so far. Then a column per candidate (lower is better), the best one,
 * and whether your own network should move. Again measures once more,
 * Networks lists the networks by channel.
 */
var WifiChannelScene = (function() {
    var POLL_MS = 1000, BG = '#ffab3d';

    var ROWS = 6;           // networks on screen
    var ICON = Icons.fromRows([
        '..............',
        '....######....',
        '..##......##..',
        '.#..######..#.',
        '...#......#...',
        '....#.##.#....',
        '......##......',
        '..............',
        '.#...#...#....',
        '.#...#...#....',
        '.#.#.#.#.#.#..',
        '.#.#.#.#.#.#..',
        '###########...',
        '..............'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }

    function WifiChannelScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Wi-Fi channel';
        this.breadcrumbTitle = 'Wi-Fi channel';
        this._isApp  = true;
        this._state  = null;
        this._error  = 'Starting...';
        this._scroll = 0;
        this._againBtn = new UI.MiddleButton('Again', 1, 48, 4, 'edit');
        this._netsBtn  = new UI.MiddleToggleButton('Networks', 3, 48, 4, 'del', null, false);
    }
    WifiChannelScene.ICON = ICON;

    WifiChannelScene.prototype.enter = function() {
        var self = this;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new WifiChannelScene(sm); });
        }
        this._poll(function(s) { if (s.state === 'idle' || s.state === 'error') self._start(); });
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };
    WifiChannelScene.prototype.exit = function() {
        clearInterval(this._timer);
        // Leaving the app ends a measurement: nothing would show its result.
        if (this.sceneManager && this.sceneManager._stack && this.sceneManager._stack.indexOf(this) < 0) {
            fetch('/api/wifichannel/stop', { method: 'POST' }).catch(function() {});
        }
    };
    WifiChannelScene.prototype._start = function() {
        var self = this;
        this._netsBtn.toggled = false;
        fetch('/api/wifichannel/start', { method: 'POST' }).then(function(r) { return r.json(); }).then(function(r) {
            if (!r.success) self._error = r.error;
            self._poll();
        }).catch(function() { self._error = 'No connection to server'; repaint(); });
    };
    WifiChannelScene.prototype._poll = function(then) {
        var self = this;
        fetch('/api/wifichannel', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(s) {
            self._state = s;
            if (s.state !== 'idle') self._error = s.state === 'error' ? s.error : null;
            if (then) then(s);
            repaint();
        }).catch(function() { self._error = 'No connection to server'; repaint(); });
    };

    WifiChannelScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') {
            if (!this._netsBtn.toggled) return 'pop';
            this._netsBtn.toggled = false;
        } else if (action === 'edit') {
            this._start();
        } else if (action === 'del' && this._state && this._state.state === 'done') {
            this._netsBtn.toggle();
            this._scroll = 0;
        } else if (this._netsBtn.toggled && (action === 'up' || action === 'down')) {
            var n = (this._state.networks || []).length;
            this._scroll = Math.max(0, Math.min(Math.max(0, n - ROWS), this._scroll + (action === 'up' ? -1 : 1)));
        }
        repaint();
    };
    WifiChannelScene.prototype.handleTap = function() { return true; };

    WifiChannelScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function centred(t, y, c) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y, c); }

        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');
        var measuring = s && !this._error && s.state === 'measuring';
        var title = measuring ? Math.max(0, Math.ceil((s.total - s.elapsed) / 1000)) + ' s'
                  : s && s.state === 'done' && s.result ? 'best: ' + s.result.best : '';
        UI.drawAppTitle(canvas, ICON, 'Wi-Fi channel', title);
        if (this._error || !s) {
            centred(this._error || 'Starting...', 66);
            if (this._error && this._error !== 'Starting...') this._againBtn.render(canvas);
            return;
        }

        if (s.state === 'measuring') {
            text('Measuring...', 4, 31);
            canvas.drawRoundFrame(70, 33, 182, 9, 2, '#000');
            canvas.drawRect(72, 35, Math.round(178 * s.elapsed / s.total), 5, '#000');
            this._renderChannels(canvas, s, text);
            centred(s.networks.length + ' networks seen so far', 116);
            return;
        }
        if (s.state !== 'done' || !s.result) { centred('Starting...', 66); return; }

        if (this._netsBtn.toggled) {
            this._renderNetworks(canvas, s, text, right);
        } else {
            this._renderResult(canvas, s, text, right, centred);
        }
        this._againBtn.render(canvas);
        this._netsBtn.render(canvas);
    };

    // Channels 1-13 as bars: how busy their 20 MHz were.
    WifiChannelScene.prototype._renderChannels = function(canvas, s, text) {
        for (var ch = 1; ch <= 13; ch++) {
            var lo = 2407 + ch * 5 - 10 - 2400, sum = 0;
            for (var i = lo; i < lo + 21; i++) sum += s.share[i] || 0;
            var busy = sum / 21;
            var x = 8 + (ch - 1) * 19, h = Math.round(Math.min(1, Math.sqrt(busy * 3)) * 50);
            if (h) canvas.drawRect(x, 101 - h, 13, h, (ch === 1 || ch === 6 || ch === 11) ? '#000' : '#824704');
            canvas.drawHLine(x, 101, 13, '#000');
            text(String(ch), x + 7 - Math.floor(HaxrcorpFont16.textWidth(String(ch)) / 2), 102);
        }
    };

    WifiChannelScene.prototype._renderResult = function(canvas, s, text, right, centred) {
        var r = s.result, mine = r.mine;
        Born2bSportyV2Medium.draw(canvas.ctx, 'Best: channel ' + r.best, 4, 31, '#000');
        var worst = Math.max.apply(null, r.candidates.map(function(c) { return c.score; })) || 1;
        r.candidates.forEach(function(c, i) {
            var x = 8 + i * 84, best = c.ch === r.best;
            var h = Math.max(2, Math.round(c.score / worst * 36));
            if (best) canvas.drawRoundRect(x - 4, 45, 80, 52, 3, '#000');
            var col = best ? BG : '#000';
            text('Ch ' + c.ch, x, 46, col);
            if (mine && mine.chan === c.ch) text('yours', x, 58, col);
            canvas.drawRect(x + 58, 94 - h, 12, h, col);
            text(c.busy + '% busy', x, 70, col);
            text(c.networks + (c.networks === 1 ? ' network' : ' networks'), x, 82, col);
        });
        // Your own network: stay or move.
        var line;
        if (!mine && r.mine5) line = 'You are on 5 GHz (ch ' + r.mine5.chan + '), this is 2.4 GHz';
        else if (!mine) line = 'Not on Wi-Fi: set the best one in your router';
        else if (mine.chan === r.best) line = mine.ssid.slice(0, 16) + ' is on ' + mine.chan + ': already the best';
        else if ([1, 6, 11].indexOf(mine.chan) < 0) line = mine.ssid.slice(0, 14) + ' is on ' + mine.chan + ': move it to ' + r.best;
        else line = mine.ssid.slice(0, 16) + ' is on ' + mine.chan + ': ' + r.best + ' is quieter';
        text(line.slice(0, 46), 4, 101);
        text('Lower bar is better. Set it in your router.', 4, 113, '#613708');
    };

    WifiChannelScene.prototype._renderNetworks = function(canvas, s, text, right) {
        var list = s.networks.slice().sort(function(a, b) { return a.chan - b.chan || b.signal - a.signal; });
        text('Ch', 4, 30); text('Network', 28, 30); right('Signal', 252, 30);
        canvas.drawHLine(4, 43, 248, '#000');
        list.slice(this._scroll, this._scroll + ROWS).forEach(function(w, i) {
            var y = 45 + i * 13;
            text(String(w.chan), 4, y);
            text((w.mine ? '* ' : '') + w.ssid.slice(0, 26), 28, y);
            right(w.signal + '%', 252, y);
        });
        if (!list.length) text('No 2.4 GHz networks seen', 28, 58);
    };

    return WifiChannelScene;
})();
