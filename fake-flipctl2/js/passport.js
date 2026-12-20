/**
 * Passport (Settings > Passport): the dolphin as a pet. Using apps earns XP
 * and levels (1..10); its mood drops when the device sits unused and goes up
 * with use and petting. The numbers live on the server (/api/passport).
 *
 * Passport.deed(name, sceneManager) is called when an app opens (menu.js); on a new level
 * the dolphin says so.
 */
var Passport = (function() {
    var S = SettingsUI;

    function deed(app, sm) {
        S.post('/api/passport/deed', { app: app }).then(function(r) {
            if (!r || !r.levelUp || !sm || typeof Dolphin === 'undefined' || !Dolphin.tips()) return;
            setTimeout(function() {
                Dolphin.say(sm, [{ title: 'Level up!', text: 'I reached level ' + r.levelUp + '! Thanks for taking me along.', button: 'Yay!' }]);
            }, 900);
        }).catch(function() {});
    }
    return { deed: deed };
})();

var PassportScene = (function() {
    var S = SettingsUI, ROW = 12;

    var ICON = Icons.fromRows([
        '..............',
        '.############.',
        '.#..........#.',
        '.#.###......#.',
        '.#.#.#.####.#.',
        '.#.###......#.',
        '.#.....###..#.',
        '.#.###......#.',
        '.#.....####.#.',
        '.#..........#.',
        '.############.',
        '..............',
        '..............',
        '..............'
    ]);

    // The mood portraits (the user's drawings with their own rounded frame,
    // amber at twice the screen grid, clear around them): happy, good, okay,
    // bored, sad, 140 x 134 each, side by side; the frame starts 13 px in
    // (the fin sticks out on the left).
    var FACE_W = 140, FACE_H = 134, FIN = 6;
    var MOODS = ['Happy', 'Good', 'Okay', 'Bored', 'Sad'];
    var faces = new Image();
    faces.onload = function() { S.repaint(); };
    faces.src = 'assets/passport/moods.png';

    function px(canvas, x, y, c) { canvas.drawRect(x, y, 1, 1, c); }
    function seg(canvas, x0, y0, x1, y1, c) {
        var dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1, e = dx + dy;
        for (;;) {
            px(canvas, x0, y0, c);
            if (x0 === x1 && y0 === y1) return;
            var e2 = 2 * e;
            if (e2 >= dy) { e += dy; x0 += sx; }
            if (e2 <= dx) { e += dx; y0 += sy; }
        }
    }
    function poly(canvas, pts, c) {
        for (var i = 0; i < pts.length; i++) {
            var a = pts[i], b = pts[(i + 1) % pts.length];
            seg(canvas, a[0], a[1], b[0], b[1], c);
        }
    }
    // The card: cut corners and a notch in each side, like the Flipper Zero
    // passport; i moves every edge inwards (for the double line).
    function cardShape(L, T, R, B, i) {
        var c = 5 - Math.min(i, 2), n = 4, a = 26, b = 30;
        return [[L + c + i, T + i], [R - c - i, T + i], [R - i, T + c + i], [R - i, T + a], [R - n - i, T + b],
                [R - n - i, B - b], [R - i, B - a], [R - i, B - c - i], [R - c - i, B - i], [L + c + i, B - i],
                [L + i, B - c - i], [L + i, B - a], [L + n + i, B - b], [L + n + i, T + b], [L + i, T + a], [L + i, T + c + i]];
    }
    function card(canvas, L, T, R, B) {
        poly(canvas, cardShape(L, T, R, B, 0), '#000');
        poly(canvas, cardShape(L, T, R, B, 1), '#000');
        poly(canvas, cardShape(L, T, R, B, 3), '#824704');
        // two slots on the left side, as on the Flipper Zero card
        [T + 36, B - 52].forEach(function(y) {
            canvas.drawRoundFrame(L + 7, y, 5, 16, 2, '#000');
        });
    }

    function PassportScene(sceneManager) {
        this.sceneManager = sceneManager;
        this.displayName = 'Passport';
        this._s = null;
        this._page = 0;                 // 0: the card, 1: most used apps
        this._note = '';
        this._jump = 0;                 // time the petting jump ends
        this._tick = 0;
        this._timer = null;
        this._appsBtn = new UI.MiddleButton('Apps', 1, 48, 4, 'edit');
        this._appsBtn.x = 104;
        this._petBtn = new UI.RightButton('Pet', 48, 'run');
    }
    PassportScene.ICON = ICON;

    PassportScene.prototype.enter = function() {
        var self = this;
        this._load();
        this._timer = setInterval(function() {
            self._tick++;
            if (self._tick % 20 === 0) self._load();
            S.repaint();
        }, 450);
    };
    PassportScene.prototype.exit = function() { clearInterval(this._timer); };

    PassportScene.prototype._load = function() {
        var self = this;
        S.get('/api/passport').then(function(d) { self._s = d; S.repaint(); }).catch(function() {});
    };

    PassportScene.prototype._pet = function() {
        var self = this;
        S.post('/api/passport/pet', {}).then(function(r) {
            self._s = r.state;
            if (r.pet) {
                self._jump = Date.now() + 900;
                self._note = 'Squeak! ' + r.state.name + ' feels ' + r.state.moodWord.toLowerCase() + '.';
                setTimeout(S.repaint, 950);
            } else {
                self._note = 'Enough petting for now. Again in ' + r.state.petIn + ' min.';
            }
            S.repaint();
        }).catch(function() {});
    };

    PassportScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') {
            if (this._page) { this._page = 0; S.repaint(); return; }
            return 'pop';
        }
        if (action === 'edit' || action === 'left' || action === 'right') this._page = this._page ? 0 : 1;
        else if (action === 'run' || action === 'ok') this._pet();
        S.repaint();
    };

    // Page 0: the dolphin's card. Portrait by mood on the left; name, mood,
    // level with ten ticks, XP and its bar on the right; days and apps
    // under the portrait.
    PassportScene.prototype._card = function(canvas, s) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, B = Born2bSportyV2Medium;
        var L = 2, T = 15, R = 253, BOT = 129;
        card(canvas, L, T, R, BOT);

        // Portrait: the mood's face; petting: the happy one, hopping.
        var jumping = Date.now() < this._jump;
        var k = jumping ? 0 : Math.max(0, MOODS.indexOf(s.moodWord));
        var PX = 16 - FIN, PY = 17, PW = FACE_W / 2, PH = FACE_H / 2;
        var hop = jumping ? -[0, 1, 2, 3, 3, 2, 1, 0][Math.floor((900 - (this._jump - Date.now())) / 113) % 8] : 0;
        if (faces.complete && faces.naturalWidth) {
            ctx.save();
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(faces, k * FACE_W, 0, FACE_W, FACE_H, PX, PY + hop, PW, PH);
            ctx.restore();
        }
        if (jumping) F.draw(ctx, '<3', PX + PW - 14, PY + 4, '#000');
        F.draw(ctx, 'Day ' + s.days, PX + FIN + 1, PY + PH + 2, '#000');
        var apps = s.appsUsed + (s.appsUsed === 1 ? ' app' : ' apps');
        F.draw(ctx, apps, PX + PW - 1 - F.textWidth(apps), PY + PH + 2, '#824704');

        // Name, mood, level and XP.
        var X = 86, W = 158;
        B.draw(ctx, S.fit(s.name, W), X, 18, '#000');
        F.draw(ctx, 'Mood:', X, 33, '#000');
        F.draw(ctx, s.moodWord, X + F.textWidth('Mood:') + 3, 33, '#000');
        F.draw(ctx, 'Level:', X, 46, '#000');
        F.draw(ctx, String(s.level), X + F.textWidth('Level:') + 3, 46, '#000');
        for (var i = 0; i < 10; i++) {
            var tx = X + 62 + i * 5;
            if (i < s.level) canvas.drawRect(tx, 48, 3, 7, '#000');
            else { canvas.drawRect(tx, 48, 3, 1, '#824704'); canvas.drawRect(tx, 54, 3, 1, '#824704'); }
        }
        var top = s.levelNext === null;
        F.draw(ctx, top ? 'Max level!' : 'XP: ' + s.xp + ' / ' + s.levelNext, X, 59, '#000');
        var part = top ? 1 : Math.max(0, Math.min(1, (s.xp - s.levelStart) / (s.levelNext - s.levelStart)));
        canvas.drawRoundFrame(X, 73, W, 10, 3, '#000');
        var fw = Math.round((W - 4) * part);
        if (fw > 0) canvas.drawRect(X + 2, 75, fw, 6, '#000');

        // A word from the dolphin, and the strip along the bottom.
        var note = this._note || (s.mood < 30 ? s.name + ' is bored. Open an app, or pet it.'
                                              : 'Open apps to earn XP. Pet me now and then.');
        var words = note.split(' '), lines = [''], k2 = 0;
        words.forEach(function(w) {
            var t = lines[k2] ? lines[k2] + ' ' + w : w;
            if (F.textWidth(t) > W && lines[k2]) { lines.push(w); k2++; } else lines[k2] = t;
        });
        lines.slice(0, 2).forEach(function(t, j) { F.draw(ctx, t, X, 86 + j * 10, '#824704'); });
        // PASSPORT bottom left, the strip from it to the right side
        var PL = 16, SX = PL + B.textWidth('PASSPORT') + 8, SW = 243 - SX;
        B.draw(ctx, 'PASSPORT', PL, 106, '#000');
        for (var dx = 0; dx < SW; dx++) {
            for (var dy = 0; dy < 5; dy++) {
                if ((dx + dy) % 2 === 0 && dx > dy * SW / 7) px(canvas, SX + dx, 110 + dy, '#000');
            }
        }
    };

    PassportScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, B = Born2bSportyV2Medium, s = this._s;
        if (this._page === 0) {
            canvas.clear('#ffab3d');
            UI.drawStatusBar(canvas, '');
            if (!s) { F.draw(ctx, 'Reading...', 20, 30, S.LABEL); return; }
        } else {
            var y = S.frame(canvas, ICON, 'Passport', s ? 'Level ' + s.level : '');
            if (!s) { F.draw(ctx, 'Reading...', 8, y + 4, S.LABEL); return; }
        }

        if (this._page === 1) {
            F.draw(ctx, 'Most used apps', 5, y, S.LABEL);
            if (!s.apps.length) F.draw(ctx, 'None yet: open an app from the menu.', 5, y + ROW, '#000');
            s.apps.slice(0, 7).forEach(function(a, i) {
                var t = a.count + 'x';
                F.draw(ctx, S.fit(a.name, 200), 5, y + ROW * (i + 1), '#000');
                F.draw(ctx, t, 250 - F.textWidth(t), y + ROW * (i + 1), '#000');
            });
            this._appsBtn.text = 'Card';
            this._appsBtn.render(canvas);
            return;
        }

        this._card(canvas, s);
        this._appsBtn.text = 'Apps';
        this._appsBtn.render(canvas);
        this._petBtn.render(canvas);
    };

    return PassportScene;
})();
