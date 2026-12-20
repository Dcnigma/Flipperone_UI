/**
 * SubGhzSignalTestScene: range and antenna test with the CC1101.
 *
 * Receive: send something on repeat with another device (a Flipper Zero)
 * and walk around. Each burst the Pi hears (also one too weak to decode)
 * shows as a big dBm number, a bar and a dot in a 60 s graph with the
 * noise floor; best, worst and how many. Left/right: frequency.
 *
 * Send: the Pi sends a test signal every 2 s on 433.92 MHz (Princeton key
 * F1A0nn, nn counting up; about 3 mW, 6.7 % of the time). Read it with a
 * Flipper Zero: its strength there, and a gap in nn is a missed one.
 *
 * Mode (left button) switches, Reset (right) clears the numbers.
 */
var SubGhzSignalTestScene = (function() {
    var BG = '#ffab3d', SPAN_MS = 60000;
    var FREQS = [315.00, 433.42, 433.92, 434.42];
    var GRAPH_X = 4, GRAPH_Y = 70, GRAPH_W = 248, GRAPH_H = 54;
    var LO_DBM = -100, HI_DBM = -10;

    function repaint() { if (window.requestRender) window.requestRender(); }
    function frac(dbm) { return Math.max(0, Math.min(1, (dbm - LO_DBM) / (HI_DBM - LO_DBM))); }

    function SubGhzSignalTestScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Signal test';
        this.breadcrumbTitle = 'Signal test';
        this._isApp   = true;
        this._mode    = 'receive';
        this._mhz     = 433.92;
        this._message = 'Starting...';
        this._reset();
        this._modeBtn  = new UI.MiddleButton('Send', 1, 48, 4, 'edit');
        this._resetBtn = new UI.MiddleButton('Reset', 3, 48, 4, 'del');
    }

    SubGhzSignalTestScene.prototype._reset = function() {
        this._bursts = [];        // { at, rssi }
        this._floor  = null;
        this._level  = null;
        this._sent   = 0;
        this._lastKey = null;
        this._startAt = Date.now();
    };

    SubGhzSignalTestScene.prototype.enter = function() {
        this._open();
        this._timer = setInterval(repaint, 500);
    };
    SubGhzSignalTestScene.prototype.exit = function() {
        if (this._es) { this._es.close(); this._es = null; }
        clearInterval(this._timer);
    };
    SubGhzSignalTestScene.prototype._open = function() {
        var self = this;
        if (this._es) this._es.close();
        this._message = 'Starting...';
        var url = this._mode === 'send'
            ? '/api/subghz/stream?mode=beacon&mhz=433.92'
            : '/api/subghz/stream?mode=read&mhz=' + this._mhz;
        var es = this._es = new EventSource(url);
        es.onmessage = function(e) {
            if (self._es !== es) return;
            var d;
            try { d = JSON.parse(e.data); } catch (err) { return; }
            if (d.type === 'error') self._message = d.text;
            if (d.type === 'ready') self._message = null;
            if (d.type === 'level') { self._level = d.rssi; self._floor = d.floor; }
            if (d.type === 'burst') {
                self._bursts.push({ at: Date.now(), rssi: d.rssi });
                if (self._bursts.length > 2000) self._bursts.shift();
            }
            if (d.type === 'beacon') { self._sent++; self._lastKey = d.key; }
            repaint();
        };
        es.onerror = function() { if (self._es === es) { self._message = 'No connection to server'; repaint(); } };
    };

    SubGhzSignalTestScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'edit') {
            this._mode = this._mode === 'send' ? 'receive' : 'send';
            this._modeBtn.text = this._mode === 'send' ? 'Receive' : 'Send';
            this._reset();
            this._open();
        } else if (action === 'del') {
            this._reset();
        } else if (this._mode === 'receive' && (action === 'left' || action === 'right')) {
            var i = FREQS.indexOf(this._mhz) + (action === 'left' ? -1 : 1);
            if (i >= 0 && i < FREQS.length) { this._mhz = FREQS[i]; this._reset(); this._open(); }
        }
        repaint();
    };
    SubGhzSignalTestScene.prototype.handleTap = function() { return true; };

    SubGhzSignalTestScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, B = Born2bSportyV2Medium, now = Date.now();
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function centred(t, y, c) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y, c); }

        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');
        UI.drawAppTitle(canvas, SubGhzScene.ICON, 'Signal test',
            this._mode === 'send' ? 'sending' : this._message ? '' : '< ' + this._mhz.toFixed(2) + ' MHz >');
        if (this._message) {
            centred(this._message, 70);
            this._modeBtn.render(canvas);
            return;
        }

        if (this._mode === 'send') {
            text('Sending a test signal every 2 s', 4, 30);
            B.draw(ctx, 'Key F1A0' + (this._lastKey ? this._lastKey.slice(4) : '--'), 4, 44, '#000');
            right(this._sent + ' sent', 252, 46);
            var t = ['On your Flipper Zero: Sub-GHz > Read,',
                     '433.92 MHz AM650. It shows Princeton',
                     'F1A0nn and how strong. A skipped nn is',
                     'one it missed. About 3 mW, 433.92 MHz.'];
            t.forEach(function(l, i) { text(l, 4, 62 + i * 13, i === 3 ? '#613708' : '#000'); });
            this._modeBtn.render(canvas);
            this._resetBtn.render(canvas);
            return;
        }

        // Receive: the last burst big, with a bar; numbers on the right.
        var recent = this._bursts.filter(function(b) { return now - b.at < SPAN_MS; });
        var last = this._bursts[this._bursts.length - 1];
        var floor = 'floor ' + (this._floor === null ? '--' : Math.round(this._floor));
        var big = last && now - last.at < 5000 ? Math.round(last.rssi) + ' dBm' : (last ? 'quiet' : 'waiting');
        B.draw(ctx, big, 4, 36, '#000');
        if (recent.length) {
            var rs = recent.map(function(b) { return b.rssi; });
            right('best ' + Math.round(Math.max.apply(null, rs)) + '  worst ' + Math.round(Math.min.apply(null, rs)), 252, 30);
            right(recent.length + ' in 60 s  ' + floor, 252, 42);
        } else {
            right('send on repeat, walk around', 252, 30);
            right(floor, 252, 42);
        }
        canvas.drawRoundFrame(4, 57, 248, 7, 2, '#000');
        if (last && now - last.at < 5000) canvas.drawRect(6, 59, Math.round(244 * frac(last.rssi)), 3, '#000');

        // 60 s graph: a dot per burst, the floor as a dotted line.
        canvas.drawRoundFrame(GRAPH_X - 2, GRAPH_Y - 2, GRAPH_W + 4, GRAPH_H + 4, 2, '#000');
        function py(dbm) { return GRAPH_Y + GRAPH_H - 1 - Math.round(frac(dbm) * (GRAPH_H - 1)); }
        if (this._floor !== null) {
            for (var x = GRAPH_X; x < GRAPH_X + GRAPH_W; x += 3) canvas.drawPixel(x, py(this._floor), '#824704');
        }
        recent.forEach(function(b) {
            var bx = GRAPH_X + Math.round((1 - (now - b.at) / SPAN_MS) * (GRAPH_W - 2));
            canvas.drawRect(bx, py(b.rssi) - 1, 2, 2, '#000');
        });
        this._modeBtn.render(canvas);
        this._resetBtn.render(canvas);
    };

    return SubGhzSignalTestScene;
})();
