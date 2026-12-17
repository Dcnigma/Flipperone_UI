/**
 * UpdateScene (Settings > Update)
 *
 * Updates this UI from a git repository: by default where it came from,
 * Square sets another one (address, then branch). Only updates when nothing
 * was changed here and the new version follows on from this one.
 */
var UpdateScene = (function() {
    var S = SettingsUI, VISIBLE = 4;
    var ICON = Icons.fromRows([
        '..............',
        '......##......',
        '......##......',
        '......##......',
        '......##......',
        '...########...',
        '....######....',
        '.....####.....',
        '......##......',
        '..............',
        '.##........##.',
        '.############.',
        '..............',
        '..............'
    ]);

    function UpdateScene(sceneManager) {
        this.sceneManager = sceneManager || null;
        this.displayName = 'Update';
        this.breadcrumbTitle = 'Update';
        this._state = 'checking';      // checking | ready | confirm | updating | done
        this._d = null;
        this._msg = '';
        this._top = 0;
        this._typing = false;
        this._next = null;
        this._srcBtn = new UI.MiddleButton('Source', 1, 48, 4, 'edit');
        this._srcBtn.x = 152;
        this._runBtn = new UI.RightButton('Check', 48, 'run');
    }

    UpdateScene.prototype.enter = function() {
        if (this._typing) {             // back from the keyboard
            this._typing = false;
            var next = this._next;
            this._next = null;
            if (next) next();
            return;
        }
        this._check();
    };
    UpdateScene.prototype.exit = function() {};

    UpdateScene.prototype._check = function() {
        var self = this;
        this._state = 'checking';
        this._msg = '';
        this._top = 0;
        S.get('/api/update/check').then(function(d) {
            self._d = d;
            self._state = 'ready';
            S.repaint();
        }, function() { self._d = null; self._state = 'ready'; self._msg = 'No answer from the server'; S.repaint(); });
        S.repaint();
    };
    UpdateScene.prototype._canUpdate = function() {
        var d = this._d;
        return d && !d.error && d.commits && d.commits.length && !d.changed && !d.diverged;
    };
    UpdateScene.prototype._apply = function() {
        var self = this;
        this._state = 'updating';
        S.post('/api/update/apply').then(function(r) {
            if (r.success) { self._state = 'done'; }
            else { self._state = 'ready'; self._msg = r.error || 'Update failed'; }
            S.repaint();
        }, function() { self._state = 'ready'; self._msg = 'No answer from the server'; S.repaint(); });
        S.repaint();
    };
    /** Address, then branch, on the keyboard. */
    UpdateScene.prototype._editSource = function() {
        var self = this, src = (this._d && this._d.source) || {};
        function ask(title, initial, then) {
            self._typing = true;
            self.sceneManager.push(new TextInputScreen({
                displayName: 'Update source', title: title, initialText: initial || '',
                onSave: function(text) { self._next = function() { then(String(text || '').trim()); }; }
            }));
        }
        ask('Repository address', src.url || 'https://github.com/', function(url) {
            if (!url) return S.repaint();
            ask('Branch', src.branch || 'main', function(branch) {
                S.post('/api/update/source', { url: url, branch: branch || 'main' }).then(function(r) {
                    if (r.error) { self._msg = r.error; S.repaint(); }
                    else self._check();
                }, function() { self._msg = 'No answer from the server'; S.repaint(); });
            });
        });
    };

    UpdateScene.prototype.handleInput = function(action) {
        if (this._state === 'updating' || this._state === 'done') return;
        if (this._state === 'confirm') {
            if (action === 'ok' || action === 'run') this._apply();
            else if (action === 'back' || action === 'esc') this._state = 'ready';
            return;
        }
        if (action === 'back' || action === 'esc') return 'pop';
        if (this._state === 'checking') return;
        var n = this._d && this._d.commits ? this._d.commits.length : 0;
        if (action === 'up' && this._top > 0) this._top--;
        else if (action === 'down' && this._top < n - VISIBLE) this._top++;
        else if (action === 'edit') this._editSource();
        else if (action === 'run' || action === 'ok') {
            if (this._canUpdate()) this._state = 'confirm';
            else this._check();
        }
    };
    // Touchscreen: the bottom buttons do it all, a tap elsewhere does nothing.
    UpdateScene.prototype.handleTap = function() {
        if (this._state === 'confirm') { this._state = 'ready'; }
        return true;
    };

    function shortUrl(u) { return String(u || '').replace(/^https:\/\//, '').replace(/\.git$/, ''); }

    UpdateScene.prototype.render = function(canvas) {
        var d = this._d, H = S.ROW_H, st = this._state;
        var right = st === 'checking' ? 'Checking...' : st === 'updating' ? 'Updating...' : st === 'done' ? 'Restarting...'
            : !d || d.error ? 'Not checked' : this._canUpdate() ? d.commits.length + ' new' : d.commits && d.commits.length ? 'Cannot update' : 'Up to date';
        var y = S.frame(canvas, ICON, 'Update', right);
        var src = d && d.source;
        S.row(canvas, 'Source', src && src.url ? shortUrl(src.url) : 'not set', y, 48); y += H;
        S.row(canvas, 'Branch', src ? src.branch + (src.guessed ? '   (where this came from)' : '') : '-', y, 48); y += H;
        S.row(canvas, 'Now', d && d.current ? d.current : '-', y, 48); y += H;
        canvas.drawRect(0, y + 1, canvas.w, 1, '#824704');
        y += 3;

        var lines;
        if (st === 'done') lines = ['Updated. The UI restarts and comes back by itself.'];
        else if (st === 'updating') lines = ['Updating, do not switch off...'];
        else if (st === 'checking') lines = ['Looking for a newer version...'];
        else if (this._msg) lines = [this._msg];
        else if (!d) lines = ['-'];
        else if (d.error) lines = [d.error, d.error === 'No update source set' ? 'Square sets the repository address.' : 'Triangle tries again.'];
        else if (!d.commits.length) lines = ['This is the newest version.'];
        else if (d.changed) lines = ['Files were changed here, so it is not updated.', d.commits.length + ' new on the source.'];
        else if (d.diverged) lines = ['This version has its own changes, so it is', 'not updated. ' + d.commits.length + ' new on the source.'];
        else lines = null;

        if (lines) lines.forEach(function(l, i) { S.text(canvas, S.fit(l, 244), 5, y + i * H); });
        else {
            for (var i = 0; i < VISIBLE && this._top + i < d.commits.length; i++) {
                S.text(canvas, S.fit(d.commits[this._top + i], 240), 5, y + i * (H - 1));
            }
            if (d.commits.length > VISIBLE) new UI.Scrollbar(d.commits.length - VISIBLE + 1, 1, this._top).render(canvas, 252, y, VISIBLE * (H - 1), 1);
        }

        if (st === 'ready' || st === 'confirm') {
            this._srcBtn.render(canvas);
            this._runBtn.text = this._canUpdate() ? 'Update' : 'Check';
            this._runBtn.render(canvas);
        }
        if (st === 'confirm') {
            canvas.drawRect(0, 0, canvas.w, canvas.h, 'rgba(255,255,255,0.75)');
            var bw = 190, bh = 46, bx = (canvas.w - bw) / 2, by = 44;
            canvas.drawRoundRect(bx, by, bw, bh, 4, '#000');
            canvas.drawRoundRect(bx + 1, by + 1, bw - 2, bh - 2, 3, '#ffab3d');
            S.text(canvas, 'Install ' + d.commits.length + ' update' + (d.commits.length === 1 ? '' : 's') + '?', bx + 8, by + 5);
            S.text(canvas, 'The UI restarts afterwards.', bx + 8, by + 5 + H);
            S.text(canvas, 'OK installs, Back cancels', bx + 8, by + 5 + 2 * H, S.LABEL);
        }
    };

    return UpdateScene;
})();
