/**
 * Settings > Display: screen colour. Some panels (the 7" Waveshare DSI on
 * the Pi) show too much green, so the amber looks yellow; the DSI output
 * ignores xrandr gamma, so the browser corrects it: an SVG filter on the
 * screen canvas bends green (and a little blue) down. Black and white stay
 * as they are, the UI keeps drawing its own colours. The step is kept in
 * this browser only (localStorage), so other browsers and the headless
 * tests are not touched.
 */
var ScreenColour = (function() {
    // [name, green exponent, blue exponent]: a higher exponent = less of it
    var LEVELS = [['Normal', 1, 1], ['Warm 1', 1.3, 1.1], ['Warm 2', 1.6, 1.2], ['Warm 3', 2.0, 1.3], ['Warm 4', 2.6, 1.4]];
    var KEY = 'display.colour';
    var NS = 'http://www.w3.org/2000/svg';
    var funcs = null;

    function filterNodes() {
        if (funcs) return funcs;
        var svg = document.createElementNS(NS, 'svg');
        svg.setAttribute('width', '0'); svg.setAttribute('height', '0');
        svg.style.position = 'absolute';
        var f = document.createElementNS(NS, 'filter');
        f.setAttribute('id', 'screen-colour');
        f.setAttribute('color-interpolation-filters', 'sRGB');
        var ct = document.createElementNS(NS, 'feComponentTransfer');
        funcs = {};
        ['R', 'G', 'B'].forEach(function(c) {
            var fn = document.createElementNS(NS, 'feFunc' + c);
            fn.setAttribute('type', 'gamma');
            fn.setAttribute('amplitude', '1'); fn.setAttribute('exponent', '1'); fn.setAttribute('offset', '0');
            ct.appendChild(fn);
            funcs[c] = fn;
        });
        f.appendChild(ct); svg.appendChild(f);
        document.body.appendChild(svg);
        return funcs;
    }
    function level() {
        var n = parseInt(localStorage.getItem(KEY), 10);
        return n >= 0 && n < LEVELS.length ? n : 0;
    }
    function apply(n) {
        var el = document.getElementById('screen');
        if (!el) return;
        if (!n) { el.style.filter = ''; return; }
        var f = filterNodes();
        f.G.setAttribute('exponent', String(LEVELS[n][1]));
        f.B.setAttribute('exponent', String(LEVELS[n][2]));
        el.style.filter = 'url(#screen-colour)';
    }
    function set(n) {
        if (n) localStorage.setItem(KEY, String(n)); else localStorage.removeItem(KEY);
        apply(n);
    }
    if (document.body) apply(level());
    else document.addEventListener('DOMContentLoaded', function() { apply(level()); });
    return { LEVELS: LEVELS, level: level, set: set, preview: apply };
})();

var DisplaySettingsScene = (function() {
    var S = SettingsUI, LIST_Y = 33, ROW_H = 13;
    // Up/down (or a tap) shows a step at once; Save keeps it. Leaving
    // without saving goes back to the saved step.
    function DisplaySettingsScene() {
        this.displayName = 'Display';
        this._sel = ScreenColour.level();
        this._saveBtn = new UI.RightButton('Save', 48, 'run');
    }
    DisplaySettingsScene.prototype.enter = function() { this._sel = ScreenColour.level(); this._note = ''; };
    DisplaySettingsScene.prototype.exit = function() { ScreenColour.preview(ScreenColour.level()); };
    DisplaySettingsScene.prototype._pick = function(i) {
        this._sel = i;
        this._note = '';
        ScreenColour.preview(i);
    };
    DisplaySettingsScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        var n = ScreenColour.LEVELS.length;
        if (action === 'up' || action === 'left') this._pick((this._sel + n - 1) % n);
        else if (action === 'down' || action === 'right') this._pick((this._sel + 1) % n);
        else if (action === 'run' || action === 'ok') {
            ScreenColour.set(this._sel);
            this._note = 'Saved: ' + ScreenColour.LEVELS[this._sel][0];
        }
    };
    DisplaySettingsScene.prototype.handleTap = function(x, y) {
        // (the Save button is a touch target of its own; a tap elsewhere
        // does nothing, so it never saves by accident)
        var i = Math.floor((y - LIST_Y) / ROW_H);
        if (x <= 120 && i >= 0 && i < ScreenColour.LEVELS.length) this._pick(i);
        return true;
    };
    DisplaySettingsScene.prototype.render = function(canvas) {
        var F = HaxrcorpFont16, ctx = canvas.ctx, BROWN = '#824704';
        S.frame(canvas, null, 'Display', 'Screen colour');
        var sel = this._sel, saved = ScreenColour.level();
        ScreenColour.LEVELS.forEach(function(l, i) {
            var y = LIST_Y + i * ROW_H, fg = i === sel ? '#ffab3d' : '#000';
            if (i === sel) canvas.drawRect(4, y - 1, 112, ROW_H - 1, '#000');
            F.draw(ctx, l[0], 9, y, fg);
            if (i === saved) F.draw(ctx, 'saved', 112 - F.textWidth('saved'), y, i === sel ? '#ffd08f' : BROWN);
        });
        // Colours of the UI side by side, to judge by eye.
        var SW = [['#ffab3d', 'Amber'], ['#ffd08f', 'Light'], ['#824704', 'Brown'], ['#D9D9D9', 'Grey'], ['#ffffff', 'White']];
        SW.forEach(function(c, i) {
            var x = 128 + (i % 3) * 42, y = LIST_Y + Math.floor(i / 3) * 28;
            canvas.drawRect(x, y, 38, 14, '#000');
            canvas.drawRect(x + 1, y + 1, 36, 12, c[0]);
            F.draw(ctx, c[1], x, y + 14, BROWN);
        });
        F.draw(ctx, this._note || (sel === saved ? 'Pick the step where amber looks orange.' : 'Not saved yet: Save keeps it.'), 6, 102, this._note ? '#000' : BROWN);
        F.draw(ctx, 'Kept in this browser only.', 6, 113, BROWN);
        this._saveBtn.render(canvas);
    };
    return DisplaySettingsScene;
})();
