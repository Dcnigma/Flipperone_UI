/**
 * Nrf24Scene: 2.4 GHz channel scanner with an nRF24L01+ on SPI5 (README),
 * receive only. GET /api/nrf24/stream sends a sweep about 17 times a
 * second: per channel (126, 2400-2525 MHz) whether it had a signal above
 * about -64 dBm. Shown like the Spectrum app: how busy each channel is as
 * bars plus an optional peak line, a Wi-Fi channel ruler (B marks the
 * Bluetooth LE advertising channels 2402, 2426, 2480) and a waterfall.
 *
 * Left/right moves the cursor, up/down jumps between Wi-Fi channels, Peak
 * toggles the peak line (and clears it), Hold freezes the picture, Back
 * leaves.
 */
var Nrf24Scene = (function() {
    var N = 126, START_MHZ = 2400, COL_W = 2, PLOT_X = 2;
    var PLOT_W  = N * COL_W;
    var READ_Y  = 30;
    var SPEC_Y  = 43, SPEC_H = 34, SPEC_BASE = SPEC_Y + SPEC_H;
    var RULER_Y = SPEC_BASE + 1;
    var FALL_Y  = 91, FALL_H = 38;
    var ALPHA   = 0.12;        // how fast the bars follow (per sweep)
    var STALE_MS = 3000;
    var BG = '#ffab3d';
    var BT_ADV = [2402, 2426, 2480];   // Bluetooth LE advertising channels 37, 38, 39

    var ICON = Icons.fromRows([
        '..............',
        '..........#...',
        '..........#...',
        '......#...#...',
        '......#...#...',
        '..#...#...#.#.',
        '..#.#.#.#.#.#.',
        '..#.#.#.#.#.#.',
        '#.#.#.#.#.#.#.',
        '#.#.#.#.#.#.#.',
        '##############',
        '..............',
        '.#..##..#..##.',
        '..............'
    ]);

    function wifiMhz(ch) { return 2407 + ch * 5; }
    function nearestWifi(mhz) { return Math.max(1, Math.min(13, Math.round((mhz - 2407) / 5))); }
    // Busy share 0..1 -> bar height 0..1; the square root shows light use too.
    function level(v) { return Math.sqrt(Math.max(0, Math.min(1, v))); }
    function repaint() { if (window.requestRender) window.requestRender(); }

    function Nrf24Scene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = '2.4 GHz scanner';
        this.breadcrumbTitle = '2.4 GHz scanner';
        this._isApp   = true;
        this._busy    = null;      // moving average per channel, 0..1
        this._peak    = [];
        this._cursor  = wifiMhz(6) - START_MHZ;
        this._message = 'Starting...';
        this._lastAt  = 0;

        this._fall = document.createElement('canvas');
        this._fall.width = N;
        this._fall.height = FALL_H;

        this._peakBtn = new UI.MiddleToggleButton('Peak', 1, 48, 4, 'edit', null, true);
        this._holdBtn = new UI.MiddleToggleButton('Hold', 3, 48, 4, 'del', null, false);
    }
    Nrf24Scene.ICON = ICON;

    Nrf24Scene.prototype.enter = function() {
        var self = this;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new Nrf24Scene(sm); });
        }
        this._es = new EventSource('/api/nrf24/stream');
        this._es.onmessage = function(e) {
            var d;
            try { d = JSON.parse(e.data); } catch (err) { return; }
            if (d.type === 'error') self._message = d.text;
            if (d.type === 'ready') self._message = null;
            if (d.type === 'sweep') self._onSweep(d.hits);
            repaint();
        };
        this._es.onerror = function() { self._message = 'No connection to server'; repaint(); };
        this._timer = setInterval(repaint, 1000);
    };

    Nrf24Scene.prototype.exit = function() {
        if (this._es) { this._es.close(); this._es = null; }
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

    Nrf24Scene.prototype._onSweep = function(hits) {
        if (typeof hits !== 'string' || hits.length !== N) return;
        this._lastAt = Date.now();
        if (this._holdBtn.toggled) return;
        if (!this._busy) this._busy = new Array(N).fill(0);
        for (var i = 0; i < N; i++) {
            var hit = hits.charCodeAt(i) === 49 ? 1 : 0;
            this._busy[i] += (hit - this._busy[i]) * ALPHA;
            if (this._peak[i] === undefined || this._busy[i] > this._peak[i]) this._peak[i] = this._busy[i];
        }
        // Waterfall: move everything one row down, paint the new row on top.
        var ctx = this._fall.getContext('2d');
        ctx.globalCompositeOperation = 'copy';
        ctx.drawImage(this._fall, 0, 1);
        ctx.globalCompositeOperation = 'source-over';
        ctx.clearRect(0, 0, N, 1);
        for (var j = 0; j < N; j++) {
            var a = Math.max(hits.charCodeAt(j) === 49 ? 1 : 0, Math.min(1, level(this._busy[j]) * 1.3));
            if (a > 0.08) {
                ctx.fillStyle = 'rgba(0,0,0,' + a.toFixed(2) + ')';
                ctx.fillRect(j, 0, 1, 1);
            }
        }
    };

    Nrf24Scene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'left' || action === 'right') {
            this._cursor = Math.max(0, Math.min(N - 1, this._cursor + (action === 'left' ? -1 : 1)));
        } else if (action === 'up' || action === 'down') {
            var ch = nearestWifi(START_MHZ + this._cursor) + (action === 'up' ? 1 : -1);
            this._cursor = wifiMhz(Math.max(1, Math.min(13, ch))) - START_MHZ;
        } else if (action === 'edit') {
            this._peakBtn.toggle();
            this._peak = [];
        } else if (action === 'del') {
            this._holdBtn.toggle();
        }
        repaint();
    };

    // Touchscreen: a tap on the graph or waterfall moves the cursor there, on the ruler to that Wi-Fi channel.
    Nrf24Scene.prototype.handleTap = function(x, y) {
        if (!this._busy || x < PLOT_X || x >= PLOT_X + PLOT_W || y < SPEC_Y || y >= FALL_Y + FALL_H) return true;
        var col = Math.floor((x - PLOT_X) / COL_W);
        this._cursor = y >= RULER_Y && y < FALL_Y ? wifiMhz(nearestWifi(START_MHZ + col)) - START_MHZ : col;
        return true;
    };

    Nrf24Scene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, i, x;
        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');

        var live = this._busy && (this._holdBtn.toggled || Date.now() - this._lastAt < STALE_MS);
        if (this._message || !live) {
            UI.drawAppTitle(canvas, ICON, '2.4 GHz scanner');
            var msg = this._message || (this._busy ? 'No data from the nRF24' : 'Starting...');
            F.draw(ctx, msg, Math.floor((canvas.w - F.textWidth(msg)) / 2), 70, '#000');
            return;
        }

        // Title with HOLD; cursor readout: frequency, nRF24 channel, nearest Wi-Fi channel, how busy.
        UI.drawAppTitle(canvas, ICON, '2.4 GHz scanner', this._holdBtn.toggled ? 'HOLD' : '');
        var mhz = START_MHZ + this._cursor;
        F.draw(ctx, mhz + ' MHz  nRF ' + this._cursor + '  Wi-Fi ' + nearestWifi(mhz), PLOT_X + 2, READ_Y, '#000');
        var val = Math.round(this._busy[this._cursor] * 100) + '% busy';
        F.draw(ctx, val, PLOT_X + PLOT_W - F.textWidth(val) - 2, READ_Y, '#000');

        for (i = 0; i < N; i++) {
            x = PLOT_X + i * COL_W;
            var h = Math.round(level(this._busy[i]) * SPEC_H);
            if (h) canvas.drawRect(x, SPEC_BASE - h, COL_W, h, i === this._cursor ? '#613708' : '#000');
            if (this._peakBtn.toggled && this._peak[i] > 0.01) {
                canvas.drawRect(x, SPEC_BASE - Math.round(level(this._peak[i]) * SPEC_H) - 1, COL_W, 1, '#824704');
            }
        }
        canvas.drawHLine(PLOT_X, SPEC_BASE, PLOT_W, '#000');

        // Wi-Fi channel ruler: a tick per channel, labels for 1, 6, 11 and 13.
        for (var ch = 1; ch <= 13; ch++) {
            x = PLOT_X + (wifiMhz(ch) - START_MHZ) * COL_W;
            canvas.drawVLine(x, RULER_Y, 2, '#000');
            if (ch === 1 || ch === 6 || ch === 11 || ch === 13) {
                var t = String(ch);
                F.draw(ctx, t, x - Math.floor(F.textWidth(t) / 2), RULER_Y + 1, '#000');
            }
        }
        // Bluetooth LE advertising channels: a taller tick and a B.
        BT_ADV.forEach(function(m) {
            x = PLOT_X + (m - START_MHZ) * COL_W;
            canvas.drawVLine(x, RULER_Y, 4, '#613708');
            F.draw(ctx, 'B', x - Math.floor(F.textWidth('B') / 2), RULER_Y + 1, '#613708');
        });
        F.draw(ctx, '2525', PLOT_X + PLOT_W - F.textWidth('2525'), RULER_Y + 1, '#000');

        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(this._fall, PLOT_X, FALL_Y, PLOT_W, FALL_H);

        x = PLOT_X + this._cursor * COL_W;
        for (var y = SPEC_Y; y < SPEC_BASE; y += 3) canvas.drawPixel(x, y, '#000');

        this._peakBtn.render(canvas);
        this._holdBtn.render(canvas);
    };

    return Nrf24Scene;
})();
