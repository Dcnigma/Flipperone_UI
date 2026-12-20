/**
 * SpectrumScene
 *
 * Live 2.4 GHz spectrum from a MetaGeek Wi-Spy (Wi-Spy v1: 83 samples,
 * 2400-2482 MHz in 1 MHz steps, about 8 sweeps a second), streamed by
 * GET /api/spectrum/stream. Top: current level as bars plus an optional
 * peak line. Middle: Wi-Fi channel ruler. Bottom: waterfall, newest on top.
 *
 * Left/right moves the cursor (readout above the graph), up/down jumps
 * between Wi-Fi channels, Peak toggles the peak line (and clears it),
 * Hold freezes the picture, Back leaves.
 */
var SpectrumScene = (function() {
    var SAMPLES = 83, START_MHZ = 2400, COL_W = 3, PLOT_X = 4;
    var PLOT_W  = SAMPLES * COL_W;
    var READ_Y  = 30;
    var SPEC_Y  = 43, SPEC_H = 34, SPEC_BASE = SPEC_Y + SPEC_H;
    var RULER_Y = SPEC_BASE + 1;
    var FALL_Y  = 91, FALL_H = 38;
    var MIN_DB  = -98, MAX_DB = -40;
    var STALE_MS = 3000;

    function channelMhz(ch) { return ch === 14 ? 2484 : 2407 + ch * 5; }
    // Nearest Wi-Fi channel (1-13) to a frequency.
    function nearestChannel(mhz) {
        return Math.max(1, Math.min(13, Math.round((mhz - 2407) / 5)));
    }
    // dBm -> 0..1
    function level(db) {
        return Math.max(0, Math.min(1, (db - MIN_DB) / (MAX_DB - MIN_DB)));
    }

    function SpectrumScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Spectrum (Wi-Spy)';
        this.breadcrumbTitle = 'Spectrum (Wi-Spy)';
        this._isApp   = true;
        this._sweep   = null;
        this._peak    = [];
        this._cursor  = channelMhz(6) - START_MHZ;
        this._message = 'Starting...';
        this._lastAt  = 0;

        this._fall = document.createElement('canvas');
        this._fall.width = SAMPLES;
        this._fall.height = FALL_H;

        this._peakBtn = new UI.MiddleToggleButton('Peak', 1, 48, 4, 'edit', null, true);
        this._holdBtn = new UI.MiddleToggleButton('Hold', 3, 48, 4, 'del', null, false);
    }

    SpectrumScene.prototype.enter = function() {
        var self = this;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, Icons.testing || null,
                function(sm) { return new SpectrumScene(sm); });
        }
        this._es = new EventSource('/api/spectrum/stream');
        this._es.onmessage = function(e) { self._onSweep(e.data.split(',').map(Number)); };
        this._es.addEventListener('status', function(e) {
            self._message = e.data;
            if (window.requestRender) window.requestRender();
        });
        this._es.onerror = function() {
            self._message = 'No connection to server';
            if (window.requestRender) window.requestRender();
        };
        // Repaint once in a while so a stalled stream becomes visible.
        this._timer = setInterval(function() {
            if (window.requestRender) window.requestRender();
        }, 1000);
    };

    SpectrumScene.prototype.exit = function() {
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

    SpectrumScene.prototype._onSweep = function(s) {
        if (s.length !== SAMPLES || s.some(isNaN)) return;
        this._lastAt = Date.now();
        if (this._holdBtn.toggled) return;
        this._sweep = s;
        for (var i = 0; i < SAMPLES; i++) {
            if (this._peak[i] === undefined || s[i] > this._peak[i]) this._peak[i] = s[i];
        }
        // Waterfall: move everything one row down, paint the new row on top.
        var ctx = this._fall.getContext('2d');
        ctx.globalCompositeOperation = 'copy';
        ctx.drawImage(this._fall, 0, 1);
        ctx.globalCompositeOperation = 'source-over';
        for (var j = 0; j < SAMPLES; j++) {
            ctx.fillStyle = 'rgba(0,0,0,' + level(s[j]).toFixed(2) + ')';
            ctx.fillRect(j, 0, 1, 1);
        }
        if (window.requestRender) window.requestRender();
    };

    SpectrumScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'left' || action === 'right') {
            var step = action === 'left' ? -1 : 1;
            this._cursor = Math.max(0, Math.min(SAMPLES - 1, this._cursor + step));
        } else if (action === 'up' || action === 'down') {
            var ch = nearestChannel(START_MHZ + this._cursor) + (action === 'up' ? 1 : -1);
            this._cursor = channelMhz(Math.max(1, Math.min(13, ch))) - START_MHZ;
        } else if (action === 'edit') {
            this._peakBtn.toggle();
            this._peak = [];
        } else if (action === 'del') {
            this._holdBtn.toggle();
        }
        if (window.requestRender) window.requestRender();
    };

    // Touchscreen: a tap on the graph or waterfall moves the cursor there, on the ruler to that channel.
    SpectrumScene.prototype.handleTap = function(x, y) {
        if (!this._sweep || x < PLOT_X || x >= PLOT_X + PLOT_W || y < SPEC_Y || y >= FALL_Y + FALL_H) return true;
        var col = Math.floor((x - PLOT_X) / COL_W);
        this._cursor = y >= RULER_Y && y < FALL_Y ? channelMhz(nearestChannel(START_MHZ + col)) - START_MHZ : col;
        return true;
    };

    SpectrumScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, i, x;
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        UI.drawAppTitle(canvas, Icons.testing || null, 'Spectrum (Wi-Spy)', this._holdBtn.toggled ? 'HOLD' : '');

        var live = this._sweep && (this._holdBtn.toggled || Date.now() - this._lastAt < STALE_MS);
        if (!live) {
            var msg = this._sweep ? 'No data from Wi-Spy' : this._message;
            F.draw(ctx, msg, Math.floor((canvas.w - F.textWidth(msg)) / 2), 70, '#000');
            return;
        }

        // Cursor readout.
        var mhz = START_MHZ + this._cursor;
        F.draw(ctx, mhz + ' MHz  Ch ' + nearestChannel(mhz), PLOT_X, READ_Y, '#000');
        var val = this._sweep[this._cursor] + ' dBm';
        if (this._peakBtn.toggled && this._peak.length) val += '  Peak ' + this._peak[this._cursor];
        F.draw(ctx, val, PLOT_X + PLOT_W - F.textWidth(val), READ_Y, '#000');

        // Bars and peak line.
        for (i = 0; i < SAMPLES; i++) {
            x = PLOT_X + i * COL_W;
            var h = Math.round(level(this._sweep[i]) * SPEC_H);
            if (h) canvas.drawRect(x, SPEC_BASE - h, COL_W, h, i === this._cursor ? '#613708' : '#000');
            if (this._peakBtn.toggled && this._peak.length) {
                canvas.drawRect(x, SPEC_BASE - Math.round(level(this._peak[i]) * SPEC_H) - 1, COL_W, 1, '#824704');
            }
        }
        canvas.drawHLine(PLOT_X, SPEC_BASE, PLOT_W, '#000');

        // Channel ruler: a tick per channel, labels where they fit.
        for (var ch = 1; ch <= 13; ch++) {
            x = PLOT_X + (channelMhz(ch) - START_MHZ) * COL_W + 1;
            canvas.drawVLine(x, RULER_Y, 2, '#000');
            var t = String(ch);
            F.draw(ctx, t, x - Math.floor(F.textWidth(t) / 2), RULER_Y + 1, '#000');
        }

        // Waterfall.
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(this._fall, PLOT_X, FALL_Y, PLOT_W, FALL_H);

        // Cursor.
        x = PLOT_X + this._cursor * COL_W + 1;
        for (var y = SPEC_Y; y < SPEC_BASE; y += 3) canvas.drawPixel(x, y, '#000');

        this._peakBtn.render(canvas);
        this._holdBtn.render(canvas);
    };

    return SpectrumScene;
})();
