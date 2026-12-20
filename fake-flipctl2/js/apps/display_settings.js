/**
 * Settings > Display: screen theme and colour. The UI draws itself in a
 * single amber brightness ramp (no greys), so the whole screen can be
 * re-tinted with one SVG filter on the screen canvas:
 *   - Amber  : the UI's own colours, untinted (the native look).
 *   - Green  : a Game Boy DMG green monochrome.
 *   - Blue   : a blue CRT monochrome.
 *   - Mono   : greyscale (black and white).
 * A theme desaturates the amber UI to brightness, then tints that brightness
 * with the theme's ramp. On top of that, a Warmth step bends green (and a
 * little blue) down, to correct panels (the 7" Waveshare DSI) that show amber
 * as yellow. Theme and warmth are kept in this browser only (localStorage),
 * so other browsers and the headless tests are untouched.
 */
var ScreenColour = (function() {
    var NS = 'http://www.w3.org/2000/svg';
    // Warmth: [name, green exponent, blue exponent]; a higher exponent = less.
    var LEVELS = [['Normal', 1, 1], ['Warm 1', 1.3, 1.1], ['Warm 2', 1.6, 1.2], ['Warm 3', 2.0, 1.3], ['Warm 4', 2.6, 1.4]];
    // Themes. `tint` tables map brightness (0..1, four stops) to each channel;
    // `desat` first flattens the amber UI to pure brightness. Amber is native.
    var THEMES = [
        { id: 'amber', name: 'Amber' },
        { id: 'green', name: 'Green (Game Boy)', desat: true, tint: {
            R: '0.05 0.19 0.55 0.86', G: '0.22 0.39 0.74 0.95', B: '0.06 0.10 0.06 0.30' } },
        { id: 'blue', name: 'Blue', desat: true, tint: {
            R: '0.05 0.13 0.32 0.62', G: '0.14 0.33 0.60 0.90', B: '0.32 0.58 0.86 1.00' } },
        { id: 'mono', name: 'Mono (B&W)', desat: true }
    ];
    var K_WARM = 'display.colour', K_THEME = 'display.theme';

    function themeIndex() {
        var id = localStorage.getItem(K_THEME);
        for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return i;
        return 0;
    }
    function level() {
        var n = parseInt(localStorage.getItem(K_WARM), 10);
        return n >= 0 && n < LEVELS.length ? n : 0;
    }

    // (Re)build the whole filter chain for a theme index and warmth step.
    // Returns true when the chain has any effect (so the caller can clear the
    // filter when it would be a no-op).
    function build(ti, warmN) {
        var old = document.getElementById('screen-colour-svg');
        if (old) old.parentNode.removeChild(old);
        var theme = THEMES[ti] || THEMES[0];
        var hasTheme = theme.desat || theme.tint;
        if (!hasTheme && !warmN) return false;

        var svg = document.createElementNS(NS, 'svg');
        svg.setAttribute('id', 'screen-colour-svg');
        svg.setAttribute('width', '0'); svg.setAttribute('height', '0');
        svg.style.position = 'absolute';
        var f = document.createElementNS(NS, 'filter');
        f.setAttribute('id', 'screen-colour');
        f.setAttribute('color-interpolation-filters', 'sRGB');

        if (theme.desat) {
            var cm = document.createElementNS(NS, 'feColorMatrix');
            cm.setAttribute('type', 'saturate');
            cm.setAttribute('values', '0');
            f.appendChild(cm);
        }
        if (theme.tint) {
            var ct = document.createElementNS(NS, 'feComponentTransfer');
            ['R', 'G', 'B'].forEach(function(c) {
                var fn = document.createElementNS(NS, 'feFunc' + c);
                fn.setAttribute('type', 'table');
                fn.setAttribute('tableValues', theme.tint[c]);
                ct.appendChild(fn);
            });
            f.appendChild(ct);
        }
        if (warmN) {
            var ctw = document.createElementNS(NS, 'feComponentTransfer');
            [['R', 1], ['G', LEVELS[warmN][1]], ['B', LEVELS[warmN][2]]].forEach(function(p) {
                var fn = document.createElementNS(NS, 'feFunc' + p[0]);
                fn.setAttribute('type', 'gamma');
                fn.setAttribute('amplitude', '1'); fn.setAttribute('exponent', String(p[1])); fn.setAttribute('offset', '0');
                ctw.appendChild(fn);
            });
            f.appendChild(ctw);
        }
        svg.appendChild(f);
        document.body.appendChild(svg);
        return true;
    }
    function apply(ti, warmN) {
        var el = document.getElementById('screen');
        if (!el) return;
        var active = build(ti === undefined ? themeIndex() : ti, warmN === undefined ? level() : warmN);
        el.style.filter = active ? 'url(#screen-colour)' : '';
    }
    function setTheme(ti) {
        if (ti) localStorage.setItem(K_THEME, THEMES[ti].id); else localStorage.removeItem(K_THEME);
        apply();
    }
    function setWarm(n) {
        if (n) localStorage.setItem(K_WARM, String(n)); else localStorage.removeItem(K_WARM);
        apply();
    }
    if (document.body) apply();
    else document.addEventListener('DOMContentLoaded', function() { apply(); });
    return {
        THEMES: THEMES, LEVELS: LEVELS,
        themeIndex: themeIndex, level: level,
        setTheme: setTheme, setWarm: setWarm, preview: apply
    };
})();

var DisplaySettingsScene = (function() {
    var S = SettingsUI, BROWN = '#824704';
    var THEME_ROW = 33, WARM_ROW_Y = 52;        // the two selector rows
    // The theme popup window.
    var PX = 44, PY = 24, PW = 168, PROW = 14, PHEAD = 17;
    // The amber brightness ramp shown as a palette strip (the live screen
    // filter tints it to the chosen theme).
    var RAMP = ['#2b1d0a', '#613708', '#824704', '#c2741a', '#ed9b2f', '#ffab3d', '#ffd08f'];

    function DisplaySettingsScene() {
        this.displayName = 'Display';
        this._theme = ScreenColour.themeIndex();
        this._warm = ScreenColour.level();
        this._sel = 0;                            // 0 = Theme row, 1 = Warmth row
        this._popup = false;
        this._pcur = this._theme;                 // highlighted row inside the popup
        this._note = '';
        this._saveBtn = new UI.RightButton('Save', 48, 'run');
    }
    DisplaySettingsScene.prototype.enter = function() {
        this._theme = ScreenColour.themeIndex();
        this._warm = ScreenColour.level();
        this._sel = 0; this._popup = false; this._note = '';
    };
    DisplaySettingsScene.prototype.exit = function() {
        ScreenColour.preview(ScreenColour.themeIndex(), ScreenColour.level());
    };
    // The popup can pick either the theme or the warmth; both use the same
    // list window, so each is touch-selectable (not buttons only).
    DisplaySettingsScene.prototype._popLen = function() {
        return this._popKind === 'warmth' ? ScreenColour.LEVELS.length : ScreenColour.THEMES.length;
    };
    DisplaySettingsScene.prototype._popName = function(i) {
        return this._popKind === 'warmth' ? ScreenColour.LEVELS[i][0] : ScreenColour.THEMES[i].name;
    };
    DisplaySettingsScene.prototype._popCurrent = function() {
        return this._popKind === 'warmth' ? this._warm : this._theme;
    };
    DisplaySettingsScene.prototype._popPreview = function() {    // live preview of the highlighted row
        if (this._popKind === 'warmth') ScreenColour.preview(this._theme, this._pcur);
        else ScreenColour.preview(this._pcur, this._warm);
    };
    DisplaySettingsScene.prototype._open = function(kind) {
        this._popup = true; this._popKind = kind;
        this._pcur = this._popCurrent(); this._note = '';
        this._popPreview();
    };
    DisplaySettingsScene.prototype._commit = function() {
        if (this._popKind === 'warmth') { this._warm = this._pcur; ScreenColour.setWarm(this._warm); }
        else { this._theme = this._pcur; ScreenColour.setTheme(this._theme); }
        this._note = 'Saved: ' + this._popName(this._pcur);
        this._popup = false;
    };
    DisplaySettingsScene.prototype._restore = function() {       // back to the saved selection
        this._popup = false;
        ScreenColour.preview(this._theme, this._warm);
    };
    DisplaySettingsScene.prototype.handleInput = function(action) {
        if (this._popup) {
            var n = this._popLen();
            if (action === 'up') { this._pcur = (this._pcur + n - 1) % n; this._popPreview(); }
            else if (action === 'down') { this._pcur = (this._pcur + 1) % n; this._popPreview(); }
            else if (action === 'ok' || action === 'run') { this._commit(); }
            else if (action === 'back' || action === 'esc') { this._restore(); }
            return true;
        }
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'up' || action === 'down') this._sel = 1 - this._sel;
        else if (action === 'ok' || action === 'left' || action === 'right') this._open(this._sel === 0 ? 'theme' : 'warmth');
        else if (action === 'run') {                 // Save: re-persist (picks already auto-save)
            ScreenColour.setTheme(this._theme); ScreenColour.setWarm(this._warm);
            this._note = 'Saved: ' + ScreenColour.THEMES[this._theme].name;
        }
        return true;
    };
    DisplaySettingsScene.prototype.handleTap = function(x, y) {
        if (this._popup) {
            var i = Math.floor((y - (PY + PHEAD)) / PROW);
            if (x >= PX && x <= PX + PW && i >= 0 && i < this._popLen()) { this._pcur = i; this._commit(); }
            else this._restore();                               // tap outside closes
            return true;
        }
        // Tap either selector row to open its picker popup.
        if (y >= THEME_ROW && y < THEME_ROW + 16) { this._sel = 0; this._open('theme'); }
        else if (y >= WARM_ROW_Y && y < WARM_ROW_Y + 16) { this._sel = 1; this._open('warmth'); }
        return true;
    };
    DisplaySettingsScene.prototype.render = function(canvas) {
        var F = HaxrcorpFont16, ctx = canvas.ctx;
        S.frame(canvas, null, 'Display', 'Theme & colour');

        // Two bordered selector rows, in the house "Dropdowns" style.
        UI.selectorRow(canvas, 4, THEME_ROW, 248, 'Theme', ScreenColour.THEMES[this._theme].name,
            { focused: this._sel === 0 && !this._popup, drill: true });
        UI.selectorRow(canvas, 4, WARM_ROW_Y, 248, 'Warmth', ScreenColour.LEVELS[this._warm][0],
            { focused: this._sel === 1 && !this._popup, chevrons: true });

        // Palette: the brightness ramp, dark to light (tinted live by the theme).
        F.draw(ctx, 'Palette', 8, 74, BROWN);
        var px0 = 60, sw = 26;
        canvas.drawRoundFrame(px0 - 2, 71, RAMP.length * sw + 4, 15, 3, '#000');
        RAMP.forEach(function(c, i) { canvas.drawRect(px0 + i * sw, 73, sw - 1, 11, c); });

        F.draw(ctx, this._note || 'Tap a row to pick from the list.', 6, 100, this._note ? '#000' : BROWN);
        F.draw(ctx, 'Saved at once. This browser only.', 6, 112, BROWN);
        this._saveBtn.render(canvas);

        if (this._popup) {
            var self = this, n = this._popLen(), cur = this._popCurrent();
            var ph = PHEAD + n * PROW + 4;
            var by = UI.panel(canvas, PX, PY, PW, ph, this._popKind === 'warmth' ? 'Warmth' : 'Theme');
            for (var i = 0; i < n; i++) {
                var ry = by + i * PROW, on = this._pcur === i;
                if (on) canvas.drawRoundRect(PX + 3, ry - 1, PW - 6, PROW, 2, '#000');   // clean filled selection
                F.draw(ctx, this._popName(i), PX + 9, ry + 2, on ? '#ffab3d' : '#000');
                if (cur === i) F.draw(ctx, 'on', PX + PW - 9 - F.textWidth('on'), ry + 2, on ? '#ffd08f' : BROWN);
            }
        }
    };
    return DisplaySettingsScene;
})();
