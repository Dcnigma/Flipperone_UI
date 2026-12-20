/**
 * Dolphin: the advisor from the Flipper One Figma file (Dolphin page,
 * nmap_advice_v004..v006). A portrait at the left that talks (mouth open and
 * closed while the words appear), a speech bubble with a title and text, a
 * (?) tab under the portrait, Close at the left and OK / Next / Hi! at the right.
 *
 *   Dolphin.say(sceneManager, pages, options)
 *       pages: [{ title, text, button }], one after the other (Next).
 *       options.onOk(): after the last page's right button; onClose(): Close / Back.
 *   Dolphin.tips(): on or off. Each app's tips show the first time it opens,
 *       see TIPS; the very first time the dolphin says hello first.
 *
 * Pictures: js/dolphin_sprites.js, made by dolphin-to-js.py.
 */
var Dolphin = (function() {
    var AMBER = '#ffab3d', LABEL = '#824704';
    var BUBBLE_X = 118, BUBBLE_Y = 33, BUBBLE_W = 135, TEXT_W = 127, LINE = 12;
    var CHARS_PER_S = 45, MOUTH_MS = 110, RISE_MS = 160;

    // First visit of an app (its displayName): what it does and one good tip.
    var TIPS = {
        'Nmap': [{ title: 'Nmap advice', text: 'Scan only your own network. Find devices first, then pick one to see its open ports.' }],
        'Network bridge': [{ title: 'Bridge', text: 'One cable to the router, one to the device. I check for loops before passing anything.' }],
        'Router': [{ title: 'Router', text: 'Join my Wi-Fi with the password on this page. Pi-hole keeps the ads away.' },
                   { title: 'Router', text: 'Left and right show who is connected and what Pi-hole blocked.' }],
        'Network traffic': [{ title: 'Traffic', text: 'Who this device talks to, and how much. Save writes it all for Wireshark.' }],
        'Wi-Fi monitor': [{ title: 'Wi-Fi monitor', text: 'I only listen, and only while this screen is open. Alerts shows attacks I saw.' }],
        'Wardriving': [{ title: 'Wardriving', text: 'GPS first! I log networks with where they were strongest. Map shows the route.' }],
        'Marauder': [{ title: 'Marauder', text: 'Plug the ESP32 Marauder into USB. I only run listening scans with it.' }],
        'Serial terminal': [{ title: 'Serial terminal', text: 'Before flashing a board I back up all of it, so you can always go back.' }],
        'Bluetooth': [{ title: 'Bluetooth', text: 'Devices nearby, strongest first. Pick one and walk around to find it.' }],
        'Wall of Flippers': [{ title: 'Wall of Flippers', text: 'Other Flippers nearby, and Bluetooth spam when someone tries it.' }],
        'Files': [{ title: 'Files', text: 'Two sides: copy and move go to the other one. Admin is root, so careful there.' }],
        'Satellites': [{ title: 'Satellites', text: 'Filled ones are used for the position. Outside works best!' }],
        'Spectrum (Wi-Spy)': [{ title: 'Spectrum', text: 'Needs the Wi-Spy. Up and down jump between Wi-Fi channels.' }],
        'Frequency analyzer': [{ title: 'Sub-GHz', text: 'Press a remote close by. Read listens on the frequency I found.' }],
        'Sub-GHz read': [{ title: 'Sub-GHz', text: 'I only listen. Save keeps a signal as a .sub file for your Flipper Zero.' }],
        'Sub-GHz waterfall': [{ title: '433 MHz', text: 'Press a remote and watch it appear. Read listens where the cursor is.' }],
        'Sub-GHz chat': [{ title: 'Chat', text: 'On your Flipper Zero type: subghz chat 433920000. I join as FlipperOne.' }],
        'Signal test': [{ title: 'Signal test', text: 'Send on repeat from another device and walk around. Send makes me the one sending.' }],
        'Sub-GHz remote': [{ title: 'Remote', text: 'Only for your own devices. I send on 433 MHz, never on 315: that is not allowed here.' }],
        'Sub-GHz alerts': [{ title: 'Alerts', text: 'Tick a saved signal. When I hear it again, I come and tell you.' }],
        'Sensors': [{ title: 'Sensors', text: 'Weather stations nearby show up by themselves. Always keeps listening.' }],
        'Wireless link': [{ title: 'Wireless link', text: 'Flash the ESP32 sketch first. Range pings every second: walk and watch the %.' }],
        'Wi-Fi channel': [{ title: 'Wi-Fi channel', text: 'I listen for a minute. Only 1, 6 and 11 do not overlap, so I pick from those.' }],
        '2.4 GHz scanner': [{ title: '2.4 GHz', text: 'B marks Bluetooth. A busy Wi-Fi channel lights up while it streams.' }]
    };
    // The (?) on the tab, as in the design.
    var HELP = Icons.fromRows([
        '...#####...',
        '..#.....#..',
        '.#..###..#.',
        '#..#...#..#',
        '#......#..#',
        '#.....#...#',
        '#....#....#',
        '#.........#',
        '.#...#...#.',
        '..#.....#..',
        '...#####...'
    ]);
    var HELLO = { title: 'Hello!', text: 'I\'m here to help you!', button: 'Hi!' };

    function store(key, value) {
        try {
            if (value === undefined) return localStorage.getItem('dolphin.' + key);
            localStorage.setItem('dolphin.' + key, value);
        } catch (e) {}
        return null;
    }
    function seen() { try { return JSON.parse(store('seen') || '[]'); } catch (e) { return []; } }
    function repaint() { if (window.requestRender) window.requestRender(); }

    /** Words wrapped to width; a word that does not fit alone is cut. */
    function wrap(text, width) {
        var F = HaxrcorpFont16, lines = [], line = '';
        String(text).split(/\s+/).forEach(function(word) {
            var next = line ? line + ' ' + word : word;
            if (F.textWidth(next) <= width) { line = next; return; }
            if (line) lines.push(line);
            while (F.textWidth(word) > width) {
                var n = word.length;
                while (n > 1 && F.textWidth(word.slice(0, n)) > width) n--;
                lines.push(word.slice(0, n));
                word = word.slice(n);
            }
            line = word;
        });
        if (line) lines.push(line);
        return lines;
    }

    /** The talking portrait as in the design; dy moves it down (rising in). */
    function drawPortrait(canvas, open, dy) {
        var s = open ? DolphinSprites.talk_open : DolphinSprites.talk_closed, m = s.mask, ctx = canvas.ctx;
        ctx.fillStyle = AMBER;
        for (var i = 0; i < m.length; i += 3) ctx.fillRect(s.x + m[i + 1], s.y + dy + m[i], m[i + 2] - m[i + 1], 1);
        canvas.drawSprite(s, s.x, s.y + dy, '#000');
        // (?) tab under the portrait
        var y = 124 + dy;
        canvas.drawRect(51, y, 50, 13, AMBER);
        canvas.drawRect(51, y, 1, 12, '#000');
        canvas.drawRect(100, y, 1, 12, '#000');
        canvas.drawRect(53, y + 13, 46, 1, '#000');
        canvas.drawRect(52, y + 12, 1, 1, '#000');
        canvas.drawRect(99, y + 12, 1, 1, '#000');
        canvas.drawSprite(HELP, 70, y + 1, '#000');
    }

    function drawBubble(canvas, page, shown) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, B = Born2bSportyV2Medium;
        var lines = wrap(page.text || '', TEXT_W), titleH = page.title ? 15 : 0;
        var w = Math.min(BUBBLE_W, Math.max(page.title ? B.textWidth(page.title) : 0,
            lines.reduce(function(m, l) { return Math.max(m, F.textWidth(l)); }, 0)) + 9);
        var h = titleH + lines.length * LINE + 6, y = BUBBLE_Y;
        if (!lines.length) h = 22;
        canvas.drawRoundRect(BUBBLE_X, y, w, h, 3, AMBER);
        canvas.drawRoundFrame(BUBBLE_X, y, w, h, 3, '#000');
        // Tail to the mouth: a small triangle, open towards the bubble.
        for (var c = 0; c < 9; c++) {
            var half = Math.floor(c / 2), x = 110 + c;
            canvas.drawRect(x, 60 - half, 1, half * 2 + 1, AMBER);
            canvas.drawRect(x, 60 - half, 1, 1, '#000');
            canvas.drawRect(x, 60 + half, 1, 1, '#000');
        }
        canvas.drawRect(BUBBLE_X, 57, 1, 7, AMBER);
        if (page.title) B.draw(ctx, page.title, BUBBLE_X + 4, y + 1, '#000');
        var left = shown;
        lines.forEach(function(l, i) {
            if (left <= 0) return;
            F.draw(ctx, l.slice(0, left), BUBBLE_X + 4, y + titleH + 2 + i * LINE, '#000');
            left -= l.length + 1;
        });
    }

    // ── The advice screen, on top of the app it talks about ──
    function DolphinScene(sceneManager, under, pages, options) {
        this.sceneManager = sceneManager;
        this.displayName = under && under.displayName || 'Dolphin';
        this._isApp = under && under._isApp;
        this._under = under;
        this._pages = pages;
        this._opt = options || {};
        this._page = 0;
        this._closeBtn = new UI.LeftButton('Close', 48, 'back');
        this._okBtn = new UI.RightButton('OK', 48, 'ok');
    }
    DolphinScene.prototype.enter = function() {
        if (!this._started) { this._started = Date.now(); this._pageAt = this._started + RISE_MS; }
    };
    DolphinScene.prototype.exit = function() {};
    DolphinScene.prototype._length = function() {
        var p = this._pages[this._page];
        return (p.text || '').length;
    };
    DolphinScene.prototype._shown = function() {
        return Math.max(0, Math.floor((Date.now() - this._pageAt) * CHARS_PER_S / 1000));
    };
    DolphinScene.prototype.handleInput = function(action) {
        var talking = this._shown() < this._length();
        if (action === 'back' || action === 'esc') {
            if (this._opt.onClose) setTimeout(this._opt.onClose, 0);
            return 'pop';
        }
        if (action === 'ok' || action === 'run' || action === 'del') {
            if (talking) { this._pageAt = 0; repaint(); return; }       // show all words at once
            if (this._page < this._pages.length - 1) {
                this._page++;
                this._pageAt = Date.now();
                repaint();
                return;
            }
            if (this._opt.onOk) setTimeout(this._opt.onOk, 0);
            return 'pop';
        }
    };
    DolphinScene.prototype.handleTap = function(x, y) {
        if (x >= 51 && x < 101 && y >= 124) return this.handleInput('del');
        return false;           // a tap elsewhere is OK
    };
    DolphinScene.prototype.render = function(canvas) {
        if (this._under && this._under.render) {
            this._under.render(canvas);
            Touch.clear();      // only this screen's buttons
        } else canvas.clear(AMBER);
        canvas.drawRect(0, 0, canvas.w, canvas.h, 'rgba(255,255,255,0.75)');

        var now = Date.now(), rise = Math.max(0, 1 - (now - this._started) / RISE_MS);
        var page = this._pages[this._page], shown = this._shown(), talking = shown < this._length();
        var open = talking && Math.floor(now / MOUTH_MS) % 2 === 0 && /\S/.test((page.text || '')[shown] || '');
        drawPortrait(canvas, open, Math.round(rise * 60));
        if (!rise) drawBubble(canvas, page, talking ? shown : Infinity);

        this._okBtn.text = page.button || (this._page < this._pages.length - 1 ? 'Next' : 'OK');
        this._closeBtn.render(canvas);
        this._okBtn.render(canvas);
        if (rise || talking) repaint();         // next animation frame
    };

    function say(sm, pages, options) {
        if (!sm || !pages || !pages.length || typeof DolphinSprites === 'undefined') return;
        var under = sm.current();
        if (under instanceof DolphinScene) return;
        sm.push(new DolphinScene(sm, under, pages, options));
        repaint();
    }

    // The first time an app opens: its tips, a moment after it shows.
    var push = SceneManager.prototype.push;
    SceneManager.prototype.push = function(scene) {
        var r = push.apply(this, arguments), sm = this, name = scene && scene.displayName;
        if (TIPS[name] && api.tips() && seen().indexOf(name) < 0 && !(scene instanceof DolphinScene)) {
            setTimeout(function() {
                if (sm.current() !== scene || !api.tips()) return;
                var list = seen(), pages = TIPS[name];
                if (!list.length) pages = [HELLO].concat(pages);
                list.push(name);
                store('seen', JSON.stringify(list));
                say(sm, pages);
            }, 600);
        }
        return r;
    };

    var api = {
        say: say,
        TIPS: TIPS,
        Scene: DolphinScene,
        tips: function() { return store('tips') !== 'off'; },
        setTips: function(on) { store('tips', on ? 'on' : 'off'); },
        seenCount: function() { return seen().length; },
        resetTips: function() { store('seen', '[]'); }
    };
    return api;
})();

/**
 * DolphinSettingsScene (Settings > Dolphin): the dolphin waves; tips on or
 * off, and Reset shows every app's tips again.
 */
var DolphinSettingsScene = (function() {
    function DolphinSettingsScene(sceneManager) {
        this.sceneManager = sceneManager;
        this.displayName = 'Dolphin';
        this._onBtn = new UI.RightButton('Off', 48, 'run');
        this._resetBtn = new UI.MiddleButton('Reset', 1, 48, 4, 'edit');
        this._hiBtn = new UI.LeftButton('Hi!', 48, 'ok');
    }
    DolphinSettingsScene.prototype.enter = function() {
        var self = this;
        this._timer = setInterval(function() { self._frame = !self._frame; if (window.requestRender) window.requestRender(); }, 450);
    };
    DolphinSettingsScene.prototype.exit = function() { clearInterval(this._timer); };
    DolphinSettingsScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'run') Dolphin.setTips(!Dolphin.tips());
        else if (action === 'edit') { Dolphin.resetTips(); this._note = 'Tips show again'; }
        else if (action === 'ok') Dolphin.say(this.sceneManager, [{ title: 'Hello!', text: 'I\'m your Flipper\'s dolphin. I give tips the first time you open an app.', button: 'Hi!' }]);
    };
    DolphinSettingsScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, top = UI.STATUS_BAR_H, s = this._frame ? DolphinSprites.wave2 : DolphinSprites.wave1;
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, top, canvas.w, 16, '#C2741A');
        Born2bSportyV2Medium.draw(ctx, 'Dolphin', 4, top + 1, '#000');
        var m = s.mask, x = 108, y = 31;
        ctx.fillStyle = '#ffab3d';
        for (var i = 0; i < m.length; i += 3) ctx.fillRect(x + m[i + 1], y + m[i], m[i + 2] - m[i + 1], 1);
        canvas.drawSprite(s, x, y, '#000');
        var on = Dolphin.tips();
        F.draw(ctx, 'Tips: ' + (on ? 'on' : 'off'), 6, top + 22, '#000');
        F.draw(ctx, 'Apps seen: ' + Dolphin.seenCount(), 6, top + 36, '#824704');
        F.draw(ctx, this._note || 'OK says hello.', 6, top + 50, '#824704');
        this._onBtn.text = on ? 'Off' : 'On';
        this._hiBtn.render(canvas);
        this._resetBtn.render(canvas);
        this._onBtn.render(canvas);
    };
    return DolphinSettingsScene;
})();
