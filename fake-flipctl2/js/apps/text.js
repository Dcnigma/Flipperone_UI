/**
 * TextScene
 *
 * Shows a text file that the Files app read, and edits it line by line. Cross
 * changes a line with the on-screen keyboard, Triangle has the other actions,
 * Square saves. Changes that are not saved are kept until the UI restarts.
 */
var TextScene = (function() {
    var TITLE_H = 16, ROW_H = 12, ROWS = 8, STEP = 60, UNDO = 50;
    var drafts = {};        // path -> what was not saved yet

    function repaint() { if (window.requestRender) window.requestRender(); }
    function shown(t) { return t.replace(/\r$/, '').replace(/\t/g, '    ').replace(/[^\x20-\x7e]/g, '?'); }

    /** file: result of 'read'; admin: save as root; request(body, done) runs a file action. */
    function TextScene(sceneManager, path, file, admin, request) {
        this.sceneManager    = sceneManager;
        this.displayName     = 'Text';
        this.breadcrumbTitle = 'Text';
        this._isApp = true;
        this._path = path;
        this._name = path.split('/').pop();
        this._file = file;
        this._admin = admin;
        this._request = request;
        this._lines = file.text.split('\n');
        this._crlf  = /\r\n/.test(file.text);
        this._index = this._top = this._x = 0;
        this._undo  = [];
        this._dirty = false;
        this._menu = this._box = null;
        this._busy = false;
        var d = drafts[path];
        if (d && file.writable) {
            this._lines = d.lines;
            this._dirty = true;
            this._index = d.index;
            // Compared with what is on disk when saving, so newer changes there are noticed.
            this._file = Object.assign({}, file, { stamp: d.stamp });
            this._box = ['Your changes from before', 'are back, not saved yet.'];
        }
        this._saveBtn = new UI.MiddleButton('Save', 1, 48, 4, 'edit');
        this._actBtn  = new UI.RightButton('Actions', 48, 'run');
    }

    TextScene.prototype.enter = function() { this._active = true; };
    TextScene.prototype.exit = function() { this._active = false; };

    TextScene.prototype._change = function(from, count, lines) {
        this._undo.push([from, lines.length, this._lines.slice(from, from + count), this._index, this._dirty]);
        if (this._undo.length > UNDO) this._undo.shift();
        this._lines.splice.apply(this._lines, [from, count].concat(lines));
        if (!this._lines.length) this._lines = [''];
        this._changed();
    };
    TextScene.prototype._changed = function() {
        this._dirty = true;
        this._index = Math.max(0, Math.min(this._index, this._lines.length - 1));
        drafts[this._path] = { lines: this._lines, stamp: this._file.stamp, index: this._index };
    };
    TextScene.prototype._revert = function() {
        var u = this._undo.pop();
        if (!u) return;
        this._lines.splice.apply(this._lines, [u[0], u[1]].concat(u[2]));
        this._index = u[3];
        this._changed();
        if (!u[4]) { this._dirty = false; delete drafts[this._path]; }
    };

    /** insert: a new line at this place instead of changing the one there. */
    TextScene.prototype._type = function(at, insert) {
        var self = this, old = insert ? '' : this._lines[at], end = /\r$/.test(old) || insert && this._crlf ? '\r' : '';
        this.sceneManager.push(new TextInputScreen({
            displayName: 'Text', title: 'Line ' + (at + 1), initialText: old.replace(/\r$/, ''),
            onSave: function(text) {
                text = String(text) + end;
                if (!insert && text === old) return;
                self._index = at;
                self._change(at, insert ? 0 : 1, [text]);
            }
        }));
    };

    TextScene.prototype._save = function(force, done) {
        var self = this;
        this._busy = true;
        this._request({ op: 'write', paths: [this._path], text: this._lines.join('\n'), encoding: this._file.encoding,
                        stamp: force ? null : this._file.stamp, admin: this._admin }, function(r) {
            self._busy = false;
            if (r.changed) {
                self._menu = { title: 'Changed by something else', index: 0, items: [
                    ['Keep editing', function() {}], ['Save mine over it', function() { self._save(true, done); }]] };
            } else if (r.error) self._box = [r.error, 'Not saved.'];
            else {
                self._file.stamp = r.stamp;
                self._dirty = false;
                self._undo = [];
                delete drafts[self._path];
                if (done) done();
                else self._box = ['Saved.'];
            }
            repaint();
        });
    };

    TextScene.prototype._actions = function() {
        var self = this, i = this._index, items = [
            ['Change line', function() { self._type(i, false); }],
            ['New line below', function() { self._type(i + 1, true); }],
            ['New line above', function() { self._type(i, true); }],
            ['Copy line', function() { self._change(i + 1, 0, [self._lines[i]]); self._index = i + 1; }],
            ['Delete line', function() { self._change(i, 1, []); }]
        ];
        if (this._undo.length) items.push(['Undo', function() { self._revert(); }]);
        this._menu = { title: 'Line ' + (i + 1), items: items, index: 0 };
    };

    // Touchscreen: tap a line to select it, tap it again to change it.
    TextScene.prototype.handleTap = function(x, y) {
        if (this._busy) return true;
        if (this._menu) {
            var i = FilesScene.menuAt(this._menu, x, y);
            if (i < 0) { this._menu = null; return true; }
            this._menu.index = i;
            return this.handleInput('ok');
        }
        if (this._box) return false;
        var row = Touch.row(y, UI.STATUS_BAR_H + TITLE_H + 1, ROW_H, this._top);
        if (row < 0 || row >= this._lines.length || row >= this._top + ROWS + 1) return true;
        if (row !== this._index) { this._index = row; return true; }
        return this.handleInput('ok');
    };

    TextScene.prototype.handleInput = function(action) {
        var n = this._lines.length, self = this;
        if (this._busy) return;
        if (this._box) {
            if (action === 'ok' || action === 'back' || action === 'esc') this._box = null;
            return repaint();
        }
        if (this._menu) {
            var m = this._menu, count = m.items.length;
            if (action === 'up') m.index = (m.index + count - 1) % count;
            else if (action === 'down') m.index = (m.index + 1) % count;
            else if (action === 'back' || action === 'esc') this._menu = null;
            else if (action === 'ok' || action === 'run') {
                this._menu = null;
                var result = m.items[m.index][1]();
                repaint();
                return result;
            }
            return repaint();
        }
        if (action === 'back' || action === 'esc') {
            if (!this._dirty) return 'pop';
            this._menu = { title: 'Save the changes?', index: 0, items: [
                ['Save', function() { self._save(false, function() { if (self.sceneManager.current() === self) self.sceneManager.pop(); }); }],
                ['Do not save', function() { delete drafts[self._path]; return 'pop'; }],
                ['Keep editing', function() {}]] };
        } else if (action === 'up') this._index = Math.max(0, this._index - 1);
        else if (action === 'down') this._index = Math.min(n - 1, this._index + 1);
        else if (action === 'left') this._x = Math.max(0, this._x - STEP);
        else if (action === 'right') {
            var widest = 0;
            for (var i = this._top; i < Math.min(n, this._top + ROWS); i++) widest = Math.max(widest, HaxrcorpFont16.textWidth(shown(this._lines[i])));
            if (widest - this._x > 246) this._x += STEP;
        } else if (this._file.writable) {
            if (action === 'ok') this._type(this._index, false);
            else if (action === 'run') this._actions();
            else if (action === 'edit' && this._dirty) this._save();
        }
        repaint();
    };

    TextScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, titleY = UI.STATUS_BAR_H, y = titleY + TITLE_H + 1, writable = this._file.writable;
        var rows = writable ? ROWS : ROWS + 1;
        function fit(t, w) {
            t = shown(t);
            if (F.textWidth(t) <= w) return t;
            while (t && F.textWidth(t + '..') > w) t = t.slice(0, -1);
            return t + '..';
        }
        canvas.clear('#ffab3d');
        this._top = Math.max(Math.min(this._top, this._index), this._index - rows + 1);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, y, canvas.w - 4, rows * ROW_H);
        ctx.clip();
        for (var i = 0; i < rows && this._top + i < this._lines.length; i++) {
            var on = this._top + i === this._index;
            if (on) canvas.drawRect(0, y + i * ROW_H, canvas.w - 5, ROW_H, '#000');
            // Very long lines: only draw what can be on the screen.
            F.draw(ctx, shown(this._lines[this._top + i].slice(0, 2000)), 3 - this._x, y + i * ROW_H, on ? '#ffab3d' : '#000');
        }
        ctx.restore();
        new UI.Scrollbar(this._lines.length, rows, this._index).render(canvas, 253, y, rows * ROW_H - 1, 1);

        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#D9D9D9');
        canvas.drawSprite(FilesScene.ICON, 2, titleY + 1, '#000');
        var right = (writable ? '' : this._file.part ? 'first part  ' : 'read-only  ') + (this._index + 1) + '/' + this._lines.length;
        F.draw(ctx, right, 252 - F.textWidth(right), titleY + 2, '#000');
        F.draw(ctx, fit((this._dirty ? '* ' : '') + this._name, 225 - F.textWidth(right)), 19, titleY + 2, '#000');

        if (this._box || this._menu || this._busy) {
            ctx.fillStyle = 'rgba(255, 255, 255, 0.75)';
            ctx.fillRect(0, 0, canvas.w, canvas.h);
        }
        if (this._menu) FilesScene.drawMenu(canvas, this._menu);
        else if (this._box || this._busy) {
            canvas.drawRoundRect(16, 48, 224, 40, 3, '#ffab3d');
            canvas.drawRoundFrame(16, 48, 224, 40, 3, '#000');
            var lines = this._box || ['Saving...'];
            lines.forEach(function(l, k) {
                l = fit(l, 212);
                F.draw(ctx, l, Math.round((canvas.w - F.textWidth(l)) / 2), 62 - lines.length * 7 + 7 + k * 14 - 7, '#000');
            });
        } else if (writable) {
            if (this._dirty) this._saveBtn.render(canvas);
            this._actBtn.render(canvas);
        }
    };

    return TextScene;
})();
