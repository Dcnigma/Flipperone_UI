/**
 * FilesScene
 *
 * Two folders next to each other. Left/right changes the side, Cross opens,
 * Circle goes up and at last leaves. Share marks, Triangle shows what can be done
 * with the marked or selected ones; copy and move go to the other side. Admin
 * works as root: asked first, and off again after leaving. USB disks are in the
 * list of places, Triangle there ejects them.
 */
var FilesScene = (function() {
    var TITLE_H = 16, ROW_H = 12, ROWS = 6, PANE_W = 126;
    var DISKS_MS = 3000;            // look for new USB disks in the list of places
    var last = [null, null];        // folders of both sides, kept after leaving

    var ICON = Icons.fromRows([
        '..............',
        '..............',
        '.#####........',
        '.######.......',
        '.############.',
        '.#..........#.',
        '.#..........#.',
        '.#..........#.',
        '.#..........#.',
        '.#..........#.',
        '.#..........#.',
        '.############.',
        '..............',
        '..............'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }
    function clean(t) { return String(t).replace(/[\u2018\u2019]/g, "'").replace(/[^\x20-\x7e]/g, '?'); }
    function fit(text, w, fromEnd) {
        var F = HaxrcorpFont16;
        text = clean(text);
        if (F.textWidth(text) <= w) return text;
        while (text && F.textWidth(text + '..') > w) text = fromEnd ? text.slice(1) : text.slice(0, -1);
        return fromEnd ? '..' + text : text + '..';
    }
    function size(n) {
        if (n === null || n === undefined) return '';
        var units = ['B', 'K', 'M', 'G', 'T'], i = 0;
        while (n >= 1000 && i < 4) { n /= 1024; i++; }
        return (i && n < 10 ? n.toFixed(1) : Math.round(n)) + units[i];
    }
    function parent(p) { return p.replace(/\/[^\/]+\/?$/, '') || '/'; }
    function join(a, b) { return (a === '/' ? '' : a) + '/' + b; }

    function FilesScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Files';
        this.breadcrumbTitle = 'Files';
        this._isApp = true;
        this._side  = 0;
        this._admin = false;
        this._box   = null;         // { lines, yes, label } over the page
        this._menu  = null;         // { title, items: [[label, action]], index }
        this._job   = null;         // { id, done(result), state }
        this._typing = false;       // keyboard is open, not really left
        this._panes = [0, 1].map(function() { return { path: null, entries: [], index: 0, top: 0, note: 'Loading...', seq: 0, marked: {} }; });
        this._adminBtn = new UI.MiddleButton('Admin', 1, 48, 4, 'edit');
        this._markBtn  = new UI.MiddleButton('Mark', 3, 48, 4, 'del');
        this._okBtn    = new UI.RightButton('Actions', 48, 'run');
    }
    FilesScene.ICON = ICON;

    FilesScene.prototype.enter = function() {
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new FilesScene(sm); });
        }
        if (!this._typing) {
            this._load(0, last[0]);
            this._load(1, last[1]);
            this._resume();
        } else if (this._reload) this._finished({}, this._reload);
        this._reload = null;
        this._typing = false;
        var self = this, next = this._next;
        this._next = null;
        if (next) setTimeout(function() { if (self._active) next(); }, 0);
        this._timer = setInterval(function() {
            if (self._box || self._menu || self._job) return;
            self._panes.forEach(function(p, i) {
                var e = p.entries[p.index];
                if (p.path === null && !p.busy) self._load(i, null, e && (e.device || e.path));
            });
        }, DISKS_MS);
    };
    FilesScene.prototype.exit = function() {
        this._active = false;
        clearInterval(this._timer);
        if (!this._typing) {
            this._admin = false;
            this._box = this._menu = this._job = null;
        }
        var el = document.getElementById('screen');
        if (el && window._lastRenderedScene === this && typeof RunningApps !== 'undefined') {
            var snap = document.createElement('canvas');
            snap.width = el.width;
            snap.height = el.height;
            snap.getContext('2d').drawImage(el, 0, 0);
            RunningApps.setSnapshot(this.displayName, snap);
        }
    };

    /** path null: the list of places. select: name to put the cursor on. */
    FilesScene.prototype._load = function(side, path, select) {
        var self = this, pane = this._panes[side], seq = ++pane.seq;
        var query = '';
        try { if (path !== null) query = 'path=' + encodeURIComponent(path) + (this._admin ? '&admin=1' : ''); }
        catch (e) { this._box = { lines: ['This name cannot be opened.'] }; return; }
        pane.busy = true;
        fetch('/api/files?' + query, { cache: 'no-store' })
            .then(function(r) { return r.json(); })
            .catch(function() { return { error: 'No connection' }; })
            .then(function(d) {
                if (seq !== pane.seq) return;
                pane.busy = false;
                if (path !== pane.path) pane.index = pane.top = 0;
                pane.path = last[side] = path;
                pane.marked = {};
                pane.entries = path === null
                    ? (d.places || []).map(function(p) { return { name: p.name, path: p.path, dir: true, device: p.device, size: p.size, net: p.net, host: p.host }; }).concat(d.places ? [{ name: 'Add network folder', add: true, path: '+' }] : [])
                    : d.entries || [];
                pane.free = d.free;
                pane.writable = d.writable;
                pane.note = d.error || (pane.entries.length ? '' : 'Empty');
                pane.index = Math.max(0, Math.min(pane.index, pane.entries.length - 1));
                pane.entries.forEach(function(e, i) { if (select && (e.device === select || (e.path || e.name) === select)) pane.index = i; });
                if (self._active) repaint();
            });
    };

    FilesScene.prototype._up = function(pane) {
        // From the top of a place back to the list of places.
        var self = this, path = pane.path;
        fetch('/api/files', { cache: 'no-store' }).then(function(r) { return r.json(); }).catch(function() { return {}; }).then(function(d) {
            var place = path === '/' || (d.places || []).some(function(p) { return p.path === path; });
            if (place) self._load(self._panes.indexOf(pane), null, path);
            else self._load(self._panes.indexOf(pane), parent(path), path.split('/').pop());
        });
    };

    /** Index of the menu item at x, y; -1 outside the menu. */
    FilesScene.menuAt = function(m, x, y) {
        var count = Math.min(7, m.items.length), from = Math.max(0, m.index - count + 1), h = 18 + count * 13;
        var top = Math.round((144 - h) / 2) + 4 + 16;
        if (x < 50 || x > 206 || y < top || y >= top + count * 13) return -1;
        return from + Math.floor((y - top) / 13);
    };

    // Touchscreen: tap a row to select it, tap it again to open it.
    FilesScene.prototype.handleTap = function(x, y) {
        if (this._job) return true;
        if (this._menu) {
            var i = FilesScene.menuAt(this._menu, x, y);
            if (i < 0) { this._menu = null; return true; }
            this._menu.index = i;
            return this.handleInput('ok');
        }
        if (this._box) return false;
        var side = x < 128 ? 0 : 1, pane = this._panes[side];
        var top = UI.STATUS_BAR_H + TITLE_H + 1 + ROW_H + 2;
        var row = Touch.row(y, top, ROW_H, pane.top);
        this._side = side;
        if (row < 0 || row >= pane.entries.length || row >= pane.top + ROWS) return true;
        if (row !== pane.index) { pane.index = row; return true; }
        return this.handleInput('ok');
    };

    FilesScene.prototype.handleInput = function(action) {
        var pane = this._panes[this._side], n = pane.entries.length, e = pane.entries[pane.index];
        if (this._box) {
            var yes = this._box.yes;
            if (action === 'back' || action === 'esc' || (action === 'ok' && !yes)) this._box = null;
            else if (action === 'run' && yes) { this._box = null; yes(); }
            return repaint();
        }
        if (this._job) {
            if (action === 'esc' || action === 'back') return 'pop';        // goes on
            if (action === 'run') this._post('/stop', {});
            return;
        }
        if (this._menu) {
            var m = this._menu, count = m.items.length;
            if (action === 'up') m.index = (m.index + count - 1) % count;
            else if (action === 'down') m.index = (m.index + 1) % count;
            else if (action === 'back' || action === 'esc') this._menu = null;
            else if (action === 'ok' || action === 'run') { this._menu = null; m.items[m.index][1](); }
            return repaint();
        }
        if (action === 'esc') return 'pop';
        if (action === 'back') {
            if (pane.path === null) return 'pop';
            if (!pane.busy) this._up(pane);
        } else if (action === 'left' || action === 'right') this._side = action === 'left' ? 0 : 1;
        else if (action === 'up' && n) pane.index = (pane.index + n - 1) % n;
        else if (action === 'down' && n) pane.index = (pane.index + 1) % n;
        else if (action === 'edit') this._switchAdmin();
        else if (action === 'run' && pane.path !== null && !pane.busy) this._actions();
        else if (action === 'run' && e && e.net && !pane.busy) this._networkMenu(e);
        else if (action === 'run' && e && e.device && !pane.busy) this._eject(e);
        else if (action === 'del' && pane.path !== null && e) {
            if (pane.marked[e.name]) delete pane.marked[e.name];
            else pane.marked[e.name] = true;
            if (pane.index < n - 1) pane.index++;
        }
        else if (action === 'ok' && e && !pane.busy) {
            if (e.add) this._addNetwork();
            else if (e.device && !e.path) this._mount(pane, e);
            else if (e.dir) this._load(this._side, e.path || join(pane.path, e.name));
            else this._open(join(pane.path, e.name), e);
        }
        repaint();
    };

    FilesScene.prototype._switchAdmin = function() {
        var self = this;
        function set(on) {
            self._admin = on;
            self._panes.forEach(function(p, i) { if (p.path !== null) self._load(i, p.path); });
        }
        if (this._admin) return set(false);
        this._box = { lines: ['Turn on Admin?', 'You can then change system folders.', 'Off again when you leave Files.'], label: 'Turn on', yes: function() { set(true); } };
    };

    /** Text opens in the editor; of anything else the size and date. */
    FilesScene.prototype._open = function(path, e) {
        var self = this, admin = this._admin;
        this._start({ op: 'read', paths: [path] }, function(r) {
            if (!self._active) return;
            if (r.error) {
                self._box = { lines: [e.name, size(e.size) + (e.time ? '   ' + new Date(e.time * 1000).toLocaleString('en-GB').slice(0, 17) : ''), r.error] };
                return;
            }
            self._typing = true;
            self._reload = e.name;
            self.sceneManager.push(new TextScene(self.sceneManager, path, r, admin, function(body, done) { self._background(body, done); }));
        });
    };
    /** Runs an action for another screen on top of this one. */
    FilesScene.prototype._background = function(body, done) {
        var self = this;
        this._post('/job', body).then(function(d) {
            if (d.error) return done(d);
            (function look() {
                fetch('/api/files/job', { cache: 'no-store' }).then(function(r) { return r.json(); }).catch(function() { return null; }).then(function(j) {
                    if (!j || j.id !== d.id) return done({ error: 'No connection' });
                    if (j.running) setTimeout(look, 150);
                    else done(j.result);
                });
            })();
        });
    };

    // ── USB disks ──
    FilesScene.prototype._mount = function(pane, e) {
        var self = this;
        pane.busy = true;
        if (e.net) this._box = { lines: ['Connecting...'] };
        this._post('/mount', { device: e.device }).then(function(d) {
            pane.busy = false;
            self._box = d.error ? { lines: [d.error] } : null;
            if (!d.error) self._load(self._panes.indexOf(pane), d.path);
            repaint();
        });
    };
    FilesScene.prototype._eject = function(e) {
        var self = this;
        if (!e.path) { this._box = { lines: ['You can take it out.'] }; return; }
        this._box = { lines: e.net ? ['Disconnecting...'] : ['Ejecting...', 'Do not take it out yet.'] };
        this._post('/eject', { device: e.device }).then(function(d) {
            self._box = e.net ? d.error ? { lines: [d.error] } : null : { lines: d.error ? [d.error, 'Do not take it out yet.'] : ['Done.', 'You can take it out.'] };
            self._panes.forEach(function(p, i) {
                var inside = p.path !== null && (p.path + '/').indexOf(e.path + '/') === 0;
                if (p.path === null || (inside && !d.error)) self._load(i, null, e.device);
            });
            repaint();
        });
    };

    // ── Network folders ──
    FilesScene.prototype._networkMenu = function(e) {
        var self = this, items = [];
        if (e.path) items.push(['Disconnect', function() { self._eject(e); }]);
        items.push(['Forget', function() {
            self._box = { lines: ['Forget ' + e.name + '?', 'Nothing on ' + e.host + ' is deleted.'], label: 'Forget', yes: function() {
                self._post('/forget', { device: e.device }).then(function(d) {
                    if (d.error) self._box = { lines: [d.error] };
                    self._panes.forEach(function(p, i) {
                        if (p.path === null || e.path && (p.path + '/').indexOf(e.path + '/') === 0) self._load(i, null);
                    });
                    repaint();
                });
            } };
        }]);
        this._menu = { title: e.name + ' on ' + e.host, items: items, index: 0 };
    };
    /** Computer, name, password, then which of its shared folders. */
    FilesScene.prototype._addNetwork = function() {
        var self = this, side = this._side, login = {};
        function ask(title, next) {
            self._typing = true;
            self.sceneManager.push(new TextInputScreen({
                displayName: 'Network', title: title, initialText: '',
                onSave: function(text) { self._next = function() { next(String(text || '')); }; }
            }));
        }
        function connect(share) {
            login.share = share;
            self._box = { lines: ['Connecting...'] };
            self._post('/connect', login).then(function(d) {
                self._box = d.error ? { lines: [d.error] } : null;
                if (!d.error && self._active) self._load(side, d.path);
                repaint();
            });
        }
        function name() {
            ask('User name (empty: guest)', function(user) {
                login.user = user.trim();
                login.password = '';
                if (login.user) ask('Password', function(p) { login.password = p; shares(); });
                else shares();
            });
        }
        function shares() {
            if (login.share) return connect(login.share);
            self._box = { lines: ['Connecting...'] };
            repaint();
            self._post('/shares', login).then(function(d) {
                self._box = d.error ? { lines: [d.error] } : null;
                if (!d.error) self._menu = { title: 'Which folder?', index: 0, items: d.shares.map(function(s) { return [s, function() { connect(s); }]; }) };
                repaint();
            });
        }
        this._box = { lines: ['Looking for computers...'] };
        this._post('/hosts', {}).then(function(d) {
            if (!self._box || self._job || self._menu) return;      // closed meanwhile
            self._box = null;
            function typeAddress() {
                ask('Address, like 192.168.1.20', function(t) {
                    var m = /^(?:smb:)?[\/\\]*([^\/\\@]+)(?:[\/\\]+([^\/\\]+))?/i.exec(t.trim());
                    if (!m) return;
                    login.host = m[1];
                    login.share = m[2];
                    name();
                });
            }
            // Finding computers is off on this device, so mostly typed.
            if (!(d.hosts || []).length) return typeAddress();
            self._menu = { title: 'Which computer?', index: 0, items: d.hosts.map(function(h) {
                return [h.name + '  ' + h.host, function() { login.host = h.host; name(); }];
            }).concat([['Type the address', typeAddress]]) };
            repaint();
        });
    };

    // ── Actions ──
    FilesScene.prototype._actions = function() {
        var self = this, side = this._side, pane = this._panes[side], other = this._panes[1 - side];
        var names = pane.entries.filter(function(e) { return pane.marked[e.name]; }).map(function(e) { return e.name; });
        if (!names.length && pane.entries.length) names = [pane.entries[pane.index].name];
        var paths = names.map(function(n) { return join(pane.path, n); });
        var what = names.length === 1 ? names[0] : names.length + ' items';
        function transfer(op, conflict) {
            if (other.path === null) { self._box = { lines: ['Open a folder on the other', 'side first.'] }; return; }
            self._start({ op: op, paths: paths, to: other.path, conflict: conflict }, function(r) {
                if (!r.conflicts) return self._finished(r);
                var items = [['Keep both', function() { transfer(op, 'both'); }]];
                if (r.replaceable) items.push(['Replace', function() { transfer(op, 'replace'); }]);
                items.push(['Cancel', function() {}]);
                self._menu = { title: (r.conflicts.length === 1 ? r.conflicts[0] : r.conflicts.length + ' names') + ' already there', items: items, index: 0 };
            });
        }
        function remove() {
            self._start({ op: 'measure', paths: paths }, function(r) {
                if (r.error) return self._finished(r);
                self._box = {
                    lines: ['Delete ' + what + '?', (r.complete ? '' : 'More than ') + r.files + (r.files === 1 ? ' file, ' : ' files, ') + size(r.size), 'This cannot be undone.'],
                    label: 'Delete', yes: function() { self._start({ op: 'delete', paths: paths }, function(d) { self._finished(d); }); }
                };
            });
        }
        function type(title, text, request) {
            self._typing = true;
            self.sceneManager.push(new TextInputScreen({
                displayName: 'Name', title: title, initialText: text,
                onSave: function(name) {
                    name = String(name || '').trim();
                    if (!name || name === text) return;
                    request.name = name;
                    self._start(request, function(r) { self._finished(r, r.name); });
                }
            }));
        }
        var items = [];
        if (names.length) {
            items.push(['Copy to other side', function() { transfer('copy'); }], ['Move to other side', function() { transfer('move'); }]);
            if (names.length === 1) items.push(['Rename', function() { type('New name', names[0], { op: 'rename', paths: paths }); }]);
        }
        items.push(['New folder', function() { type('Name of the folder', '', { op: 'mkdir', paths: [pane.path] }); }]);
        if (names.length) items.push(['Delete', remove]);
        this._menu = { title: names.length ? what : 'Actions', items: items, index: 0 };
    };

    FilesScene.prototype._post = function(what, body) {
        return fetch('/api/files' + what, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            .then(function(r) { return r.json(); }).catch(function() { return { error: 'No connection' }; });
    };
    FilesScene.prototype._start = function(request, done) {
        var self = this, job = this._job = { id: null, done: done, state: { op: request.op, progress: null } };
        request.admin = this._admin;
        this._post('/job', request).then(function(d) {
            if (self._job !== job) return;
            if (d.error) { self._job = null; self._finished(d); return repaint(); }
            job.id = d.id;
            self._follow(job);
        });
    };
    /** Still busy from before: show it again. */
    FilesScene.prototype._resume = function() {
        var self = this;
        fetch('/api/files/job', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            if (!d || !d.running || self._job || !self._active) return;
            self._job = { id: d.id, state: d, done: function(r) { if (d.op !== 'measure' && d.op !== 'read' && !r.conflicts) self._finished(r); } };
            self._follow(self._job);
        }).catch(function() {});
    };
    FilesScene.prototype._follow = function(job) {
        var self = this;
        fetch('/api/files/job', { cache: 'no-store' }).then(function(r) { return r.json(); }).catch(function() { return null; }).then(function(d) {
            if (self._job !== job) return;
            if (d && d.id === job.id && d.running) {
                job.state = d;
                setTimeout(function() { self._follow(job); }, 250);
            } else {
                self._job = null;
                job.done(d && d.id === job.id ? d.result : { error: 'No connection' });
            }
            if (self._active) repaint();
        });
    };
    FilesScene.prototype._finished = function(r, select) {
        var self = this;
        if (r.error) this._box = { lines: [r.error].concat(r.items > 1 ? [r.finished + ' of ' + r.items + ' done'] : []) };
        else if (r.skipped) this._box = { lines: ['Done, but ' + r.skipped + ' special files', 'could not be copied.', 'The originals are still there.'] };
        this._panes.forEach(function(p, i) { if (p.path !== null) self._load(i, p.path, i === self._side ? select : null); });
    };

    FilesScene.drawMenu = function(canvas, m) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, count = Math.min(7, m.items.length), from = Math.max(0, m.index - count + 1), h = 18 + count * 13, y = Math.round((canvas.h - h) / 2) + 4;
        canvas.drawRoundRect(48, y, 160, h, 3, '#ffab3d');
        canvas.drawRoundFrame(48, y, 160, h, 3, '#000');
        F.draw(ctx, fit(m.title, 150), 53, y + 2, '#000');
        canvas.drawRect(49, y + 14, 158, 1, '#824704');
        m.items.slice(from, from + count).forEach(function(item, i) {
            var on = from + i === m.index;
            if (on) canvas.drawRoundRect(50, y + 16 + i * 13, 156, 13, 2, '#000');
            F.draw(ctx, fit(item[0], 148), 54, y + 16 + i * 13, on ? '#ffab3d' : '#000');
        });
    };
    FilesScene.prototype._renderJob = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._job.state, p = s.progress;
        canvas.drawRoundRect(16, 42, 224, 54, 3, '#ffab3d');
        canvas.drawRoundFrame(16, 42, 224, 54, 3, '#000');
        F.draw(ctx, { copy: 'Copying...', move: 'Moving...', 'delete': 'Deleting...', measure: 'Counting...', read: 'Opening...', write: 'Saving...' }[s.op] || 'Busy...', 22, 45, '#000');
        if (!p) return;
        var part = p.total ? p.done / p.total : p.files ? p.count / p.files : 0;
        var t = p.total ? size(p.done) + ' of ' + size(p.total) : p.count + ' of ' + p.files;
        F.draw(ctx, t, 234 - F.textWidth(t), 45, '#000');
        F.draw(ctx, fit(p.name, 212), 22, 59, '#000');
        canvas.drawRoundFrame(22, 77, 212, 10, 2, '#000');
        canvas.drawRect(24, 79, Math.round(208 * Math.min(1, part)), 6, '#000');
    };

    FilesScene.prototype._renderPane = function(canvas, side) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, pane = this._panes[side], active = side === this._side;
        var x = side ? canvas.w - PANE_W - 1 : 1, y = UI.STATUS_BAR_H + TITLE_H + 1;
        if (active) canvas.drawRect(x, y, PANE_W, ROW_H, '#000');
        F.draw(ctx, fit(pane.path === null ? 'Places' : pane.path, PANE_W - 6, true), x + 3, y, active ? '#ffab3d' : '#000');
        y += ROW_H + 2;
        if (pane.note) { F.draw(ctx, fit(pane.note, PANE_W - 6), x + 3, y, '#000'); return; }

        pane.top = Math.max(Math.min(pane.top, pane.index), pane.index - ROWS + 1);
        for (var i = 0; i < ROWS && pane.top + i < pane.entries.length; i++) {
            var e = pane.entries[pane.top + i], ry = y + i * ROW_H, on = pane.top + i === pane.index;
            if (on && active) canvas.drawRoundRect(x, ry, PANE_W, ROW_H, 2, '#000');
            else if (on) canvas.drawRoundFrame(x, ry, PANE_W, ROW_H, 2, '#000');
            var color = on && active ? '#ffab3d' : '#000', s = e.add ? '+' : e.net ? (e.path ? 'on' : 'off') : e.dir && !e.device ? '>' : size(e.size), w = F.textWidth(s);
            F.draw(ctx, s, x + PANE_W - 3 - w, ry, color);
            var dx = pane.marked[e.name] ? 8 : 0;
            if (dx) canvas.drawRect(x + 4, ry + 4, 4, 4, color);
            F.draw(ctx, fit(e.name, PANE_W - 12 - w - dx), x + 3 + dx, ry, color);
        }
    };

    FilesScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, titleY = UI.STATUS_BAR_H, pane = this._panes[this._side];
        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#D9D9D9');
        canvas.drawSprite(ICON, 2, titleY + 1, '#000');
        Born2bSportyV2Medium.draw(ctx, 'Files', 18, titleY + 1, '#000');
        if (this._admin) {
            canvas.drawRoundRect(60, titleY + 2, 42, 12, 2, '#000');
            F.draw(ctx, 'ADMIN', 81 - Math.round(F.textWidth('ADMIN') / 2), titleY + 2, '#ffab3d');
        }
        if (pane.path !== null && pane.free !== undefined) {
            var t = pane.writable ? size(pane.free) + ' free' : 'read-only';
            F.draw(ctx, t, 252 - F.textWidth(t), titleY + 2, '#000');
        }
        this._renderPane(canvas, 0);
        this._renderPane(canvas, 1);
        canvas.drawRect(canvas.w / 2, titleY + TITLE_H, 1, 14 + ROWS * ROW_H + 2, '#824704');

        var over = this._box || this._menu || this._job;
        if (over) {
            ctx.fillStyle = 'rgba(255, 255, 255, 0.75)';
            ctx.fillRect(0, 0, canvas.w, canvas.h);
        }
        var here = pane.entries[pane.index];
        this._okBtn.text = this._box ? this._box.label : this._job ? 'Stop' : pane.path === null && !(here && here.net) ? 'Eject' : 'Actions';
        if (this._box) {
            canvas.drawRoundRect(16, 42, 224, 54, 3, '#ffab3d');
            canvas.drawRoundFrame(16, 42, 224, 54, 3, '#000');
            this._box.lines.forEach(function(l, i) {
                l = fit(l, 212);
                F.draw(ctx, l, Math.round((canvas.w - F.textWidth(l)) / 2), 47 + i * 14, '#000');
            });
            if (this._box.yes) this._okBtn.render(canvas);
        } else if (this._menu) FilesScene.drawMenu(canvas, this._menu);
        else if (this._job) {
            this._renderJob(canvas);
            this._okBtn.render(canvas);
        } else {
            this._adminBtn.text = this._admin ? 'User' : 'Admin';
            this._adminBtn.render(canvas);
            if (pane.path !== null) {
                if (pane.entries.length) this._markBtn.render(canvas);
                this._okBtn.render(canvas);
            } else if (here && here.device && (here.path || here.net)) this._okBtn.render(canvas);
        }
    };

    return FilesScene;
})();
