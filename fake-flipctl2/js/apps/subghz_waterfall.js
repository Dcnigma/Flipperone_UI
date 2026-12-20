/**
 * SubGhzWaterfallScene: the 433 MHz band (433.000-434.800 MHz) as a
 * spectrum and a waterfall, with the CC1101 (subghz_ctl.py waterfall),
 * receive only: 433.020-434.820 MHz, about 7 sweeps a second, an RSSI
 * per 25 kHz.
 *
 * Bars jump up with a signal and sink slowly, so a short remote press
 * stays visible for a moment; the waterfall shows each sweep as it was.
 * Left/right moves the cursor 25 kHz, up/down jumps between the usual
 * frequencies (433.075, 433.42, 433.92, 434.42, 434.775), Read opens
 * Sub-GHz Read on the cursor, Hold freezes the picture, Back leaves.
 */
var SubGhzWaterfallScene = (function() {
    var N = 73, START = 433.020, STEP = 0.025, COL_W = 3;
    var PLOT_W = N * COL_W, PLOT_X = Math.floor((256 - PLOT_W) / 2);
    var READ_Y = 30;
    var SPEC_Y = 43, SPEC_H = 34, SPEC_BASE = SPEC_Y + SPEC_H;
    var RULER_Y = SPEC_BASE + 1;
    var FALL_Y = 91, FALL_H = 38;
    var RANGE_DB = 30;          // floor .. floor + 30 dB fills a bar
    var DECAY = 0.06;           // how fast a bar sinks (share of its height per sweep)
    var STALE_MS = 3000;
    var BG = '#ffab3d';
    var MARKS = [433.075, 433.42, 433.92, 434.42, 434.775];

    function repaint() { if (window.requestRender) window.requestRender(); }
    function mhzOf(i) { return START + i * STEP; }
    function indexOf(mhz) { return Math.max(0, Math.min(N - 1, Math.round((mhz - START) / STEP))); }

    function SubGhzWaterfallScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Sub-GHz waterfall';
        this.breadcrumbTitle = 'Waterfall';
        this._isApp   = true;
        this._rssi    = null;       // last sweep, dBm
        this._bar     = null;       // shown level 0..1 per point
        this._floor   = -100;
        this._cursor  = indexOf(433.92);
        this._message = 'Starting...';
        this._lastAt  = 0;

        this._fall = document.createElement('canvas');
        this._fall.width = N;
        this._fall.height = FALL_H;

        this._readBtn = new UI.MiddleButton('Read', 1, 48, 4, 'edit');
        this._holdBtn = new UI.MiddleToggleButton('Hold', 3, 48, 4, 'del', null, false);
    }

    SubGhzWaterfallScene.prototype.enter = function() {
        var self = this;
        this._es = new EventSource('/api/subghz/stream?mode=waterfall');
        this._es.onmessage = function(e) {
            var d;
            try { d = JSON.parse(e.data); } catch (err) { return; }
            if (d.type === 'error') self._message = d.text;
            if (d.type === 'ready') self._message = null;
            if (d.type === 'sweep') self._onSweep(d.rssi, d.floor);
            repaint();
        };
        this._es.onerror = function() { self._message = 'No connection to server'; repaint(); };
        this._timer = setInterval(repaint, 1000);
    };
    // Also on push (Read): Read needs the module, so the stream stops.
    SubGhzWaterfallScene.prototype.exit = function() {
        if (this._es) { this._es.close(); this._es = null; }
        clearInterval(this._timer);
    };

    function level(dbm, floor) { return Math.max(0, Math.min(1, (dbm - floor - 3) / RANGE_DB)); }

    SubGhzWaterfallScene.prototype._onSweep = function(rssi, floor) {
        if (!rssi || rssi.length !== N) return;
        this._lastAt = Date.now();
        if (this._holdBtn.toggled) return;
        this._rssi = rssi;
        this._floor = floor;
        if (!this._bar) this._bar = new Array(N).fill(0);
        for (var i = 0; i < N; i++) {
            var v = level(rssi[i], floor);
            this._bar[i] = v > this._bar[i] ? v : Math.max(v, this._bar[i] - DECAY);
        }
        var ctx = this._fall.getContext('2d');
        ctx.globalCompositeOperation = 'copy';
        ctx.drawImage(this._fall, 0, 1);
        ctx.globalCompositeOperation = 'source-over';
        ctx.clearRect(0, 0, N, 1);
        for (var j = 0; j < N; j++) {
            // Only clearly above the noise (about 12 dB over the floor), and then dark.
            var v = level(rssi[j], floor), a = Math.min(1, 0.4 + v * 2);
            if (v > 0.3) {
                ctx.fillStyle = 'rgba(0,0,0,' + a.toFixed(2) + ')';
                ctx.fillRect(j, 0, 1, 1);
            }
        }
    };

    SubGhzWaterfallScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'left' || action === 'right') {
            this._cursor = Math.max(0, Math.min(N - 1, this._cursor + (action === 'left' ? -1 : 1)));
        } else if (action === 'up' || action === 'down') {
            var here = mhzOf(this._cursor), next;
            if (action === 'up') next = MARKS.filter(function(m) { return m > here + 0.01; })[0];
            else next = MARKS.filter(function(m) { return m < here - 0.01; }).pop();
            if (next !== undefined) this._cursor = indexOf(next);
        } else if (action === 'edit' && typeof SubGhzScene !== 'undefined') {
            var mhz = Math.round(mhzOf(this._cursor) * 1000) / 1000;
            this.sceneManager.push(new SubGhzScene.Read(this.sceneManager, mhz));
            return true;
        } else if (action === 'del') {
            this._holdBtn.toggle();
        }
        repaint();
    };

    // Touchscreen: a tap on the graph or waterfall moves the cursor there.
    SubGhzWaterfallScene.prototype.handleTap = function(x, y) {
        if (x < PLOT_X || x >= PLOT_X + PLOT_W || y < SPEC_Y || y >= FALL_Y + FALL_H) return true;
        this._cursor = Math.floor((x - PLOT_X) / COL_W);
        repaint();
        return true;
    };

    SubGhzWaterfallScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, i, x;
        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');

        var live = this._bar && (this._holdBtn.toggled || Date.now() - this._lastAt < STALE_MS);
        if (this._message || !live) {
            UI.drawAppTitle(canvas, SubGhzScene.ICON, 'Waterfall 433 MHz');
            var msg = this._message || (this._bar ? 'No data from the CC1101' : 'Starting...');
            F.draw(ctx, msg, Math.floor((canvas.w - F.textWidth(msg)) / 2), 70, '#000');
            return;
        }

        UI.drawAppTitle(canvas, SubGhzScene.ICON, 'Waterfall 433 MHz', this._holdBtn.toggled ? 'HOLD' : '');
        var head = mhzOf(this._cursor).toFixed(3) + ' MHz  ' + Math.round(this._rssi[this._cursor]) + ' dBm';
        F.draw(ctx, head, PLOT_X, READ_Y, '#000');
        var fl = 'floor ' + Math.round(this._floor);
        F.draw(ctx, fl, PLOT_X + PLOT_W - F.textWidth(fl), READ_Y, '#000');

        for (i = 0; i < N; i++) {
            x = PLOT_X + i * COL_W;
            var h = Math.round(this._bar[i] * SPEC_H);
            if (h) canvas.drawRect(x, SPEC_BASE - h, COL_W - 1, h, i === this._cursor ? '#613708' : '#000');
        }
        canvas.drawHLine(PLOT_X, SPEC_BASE, PLOT_W, '#000');

        // Ruler: ticks at the usual frequencies, labels at 433.0, 433.92 and 434.8.
        MARKS.forEach(function(m) {
            canvas.drawVLine(PLOT_X + indexOf(m) * COL_W + 1, RULER_Y, 3, '#613708');
        });
        [[433.02, '433.0', 0], [433.92, '433.92', 0.5], [434.82, '434.8', 1]].forEach(function(l) {
            var lx = PLOT_X + indexOf(l[0]) * COL_W + 1 - Math.round(F.textWidth(l[1]) * l[2]);
            F.draw(ctx, l[1], Math.max(PLOT_X, lx), RULER_Y + 1, '#000');
        });

        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(this._fall, PLOT_X, FALL_Y, PLOT_W, FALL_H);

        x = PLOT_X + this._cursor * COL_W + 1;
        for (var y = SPEC_Y; y < SPEC_BASE; y += 3) canvas.drawPixel(x, y, '#000');

        this._readBtn.render(canvas);
        this._holdBtn.render(canvas);
    };

    return SubGhzWaterfallScene;
})();
