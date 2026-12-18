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
    var BOB = [0, 0, -1, -1, -2, -2, -2, -1, -1, 0, 0, 1, 1, 1];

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

    // The jar dolphin from the home screen: floats when happy, rests on the
    // floor when sad, jumps when petted.
    PassportScene.prototype._avatar = function(canvas, x, y, w, h) {
        var D = JarSprites.dolphin, s = this._s, dy;
        canvas.drawRoundFrame(x, y, w, h, 2, '#000');
        var top = y + Math.round((h - D.h) / 2), floor = y + h - D.h - 3;
        if (Date.now() < this._jump) dy = -[0, 3, 6, 8, 8, 6, 3, 0][Math.floor((900 - (this._jump - Date.now())) / 113) % 8];
        else if (s && s.mood < 10) dy = floor - top;
        else if (s && s.mood < 30) dy = BOB[Math.floor(this._tick / 2) % BOB.length];
        else dy = BOB[this._tick % BOB.length];
        var dx = x + Math.round((w - D.w) / 2), py = top + dy;
        for (var i = 0; i < D.mask.length; i += 3) {
            canvas.drawRect(dx + D.mask[i + 1], py + D.mask[i], D.mask[i + 2] - D.mask[i + 1], 1, '#ffab3d');
        }
        canvas.drawSprite(D, dx, py, '#000');
        if (s && s.mood < 10 && Math.floor(this._tick / 3) % 2) HaxrcorpFont16.draw(canvas.ctx, 'z', x + w - 9, y + 2, '#000');
        if (Date.now() < this._jump) {
            HaxrcorpFont16.draw(canvas.ctx, '<3', x + 3, y + 2, '#000');
        }
    };

    PassportScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, B = Born2bSportyV2Medium, s = this._s;
        var y = S.frame(canvas, ICON, 'Passport', s ? 'Level ' + s.level : '');
        if (!s) { F.draw(ctx, 'Reading...', 8, y + 4, S.LABEL); return; }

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

        this._avatar(canvas, 5, y, 54, 62);

        var x = 66, vx = 100, bx = 150, bw = 100;
        B.draw(ctx, S.fit(s.name, 180), x, y - 1, '#000');
        F.draw(ctx, 'Mood', x, y + 13, S.LABEL);
        F.draw(ctx, s.moodWord, vx, y + 13, '#000');
        S.bar(canvas, bx, y + 13, bw, s.mood / 100);
        F.draw(ctx, 'Level', x, y + 25, S.LABEL);
        F.draw(ctx, String(s.level), vx, y + 25, '#000');
        var part = s.levelNext === null ? 1 : (s.xp - s.levelStart) / (s.levelNext - s.levelStart);
        S.bar(canvas, bx, y + 25, bw, part);
        F.draw(ctx, 'XP', x, y + 37, S.LABEL);
        F.draw(ctx, s.levelNext === null ? s.xp + ' (top level)' : s.xp + ' / ' + s.levelNext, vx, y + 37, '#000');
        F.draw(ctx, 'Days', x, y + 49, S.LABEL);
        F.draw(ctx, String(s.days), vx, y + 49, '#000');
        F.draw(ctx, 'Apps', bx, y + 49, S.LABEL);
        F.draw(ctx, String(s.appsUsed), bx + 30, y + 49, '#000');

        var note = this._note || (s.mood < 30 ? s.name + ' is bored. Open an app, or pet it.'
                                              : 'Open apps to earn XP. Pet me now and then.');
        F.draw(ctx, S.fit(note, 246), 5, y + 66, S.LABEL);

        this._appsBtn.text = 'Apps';
        this._appsBtn.render(canvas);
        this._petBtn.render(canvas);
    };

    return PassportScene;
})();
