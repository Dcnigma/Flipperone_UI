/**
 * NmapScene
 *
 * Network scanner with the same option rows as Internet radio. Three pages:
 *   options: target, kind of scan, ports and speed. Scan starts or stops.
 *   hosts:   devices found. OK opens one, Pick makes it the next target.
 *   host:    open ports and other details of one device.
 * The scan itself runs on the server (nmap.js there) and goes on when this
 * screen is closed.
 */
var NmapScene = (function() {
    var POLL_MS = 1000, TITLE_H = 16, ROW_PITCH = 15;
    var LIST_ROWS = 7, LIST_PITCH = 14;

    var SCANS = [['devices', 'Find devices'], ['ports', 'Open ports'], ['versions', 'Ports + versions'],
                 ['os', 'Versions + system'], ['checks', 'Versions + checks']];
    var PORTS = [['top100', '100 most used'], ['top1000', '1000 most used'], ['web', 'Web servers'],
                 ['remote', 'Files + remote access'], ['all', 'All 65535 (slow)']];
    var SPEEDS = [['gentle', 'Gentle (slow)'], ['normal', 'Normal'], ['fast', 'Fast']];
    var TYPE = 'Type an address...';

    var ICON = Icons.fromRows([
        '....####......',
        '..##....##....',
        '.#........#...',
        '.#...##...#...',
        '#...#..#...#..',
        '#...#..#...#..',
        '.#...##...#...',
        '.#........#...',
        '..##....###...',
        '....####.###..',
        '..........###.',
        '...........###',
        '............#.',
        '..............'
    ]);

    // Kept between visits.
    var saved = { target: null, typed: null, scan: 'Find devices', ports: '100 most used', speed: 'Normal', shown: 0 };

    function labels(list) { return list.map(function(x) { return x[1]; }); }
    function idOf(list, label) { return list.filter(function(x) { return x[1] === label; })[0][0]; }
    function repaint() { if (window.requestRender) window.requestRender(); }
    // The bitmap font has ASCII only.
    function ascii(s) { return String(s).replace(/[^\x20-\x7e]/g, '?'); }
    function fit(text, w) {
        var F = HaxrcorpFont16;
        text = ascii(text);
        if (F.textWidth(text) <= w) return text;
        while (text && F.textWidth(text + '..') > w) text = text.slice(0, -1);
        return text + '..';
    }
    function isPrivate(t) {
        return /^(10\.|192\.168\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(t) || /\.(local|lan|home)$/i.test(t)
            || !/\./.test(t);
    }

    function NmapScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Nmap';
        this.breadcrumbTitle = 'Nmap';
        this._isApp  = true;
        this._page   = 'options';
        this._state  = null;
        this._note   = '';
        this._row    = 0;
        this._host   = 0;        // index in the list of devices
        this._scroll = 0;        // first line on the host page
        this._targets = {};      // dropdown label -> address
        this._pickers = {
            target: { options: ['Loading...'], current: 'Loading...' },
            scan:   { options: labels(SCANS), current: saved.scan },
            ports:  { options: labels(PORTS), current: saved.ports },
            speed:  { options: labels(SPEEDS), current: saved.speed }
        };
        this._dropdownKey   = null;
        this._dropdownIndex = 0;
        this._resultsBtn = new UI.MiddleButton('Results', 1, 48, 4, 'edit');
        this._pickBtn    = new UI.MiddleButton('Pick', 3, 48, 4, 'del');
        this._scanBtn    = new UI.RightButton('Scan', 48, 'run');
        this._selector   = new MenuSelectorFrame({
            x: 2, y: 0, width: 252, height: 15, anchorH: 'left', anchorV: 'top',
            strokeColor: '#000', showStroke: true, showFill: false
        });
    }
    NmapScene.ICON = ICON;

    NmapScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new NmapScene(sm); });
        }
        this._poll();
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };

    NmapScene.prototype.exit = function() {
        this._active = false;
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

    NmapScene.prototype._poll = function() {
        var self = this;
        fetch('/api/nmap', { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            if (!self._active) return;
            self._state = d;
            self._updateTargets();
            // Show the result of a finished scan once.
            if (!d.running && d.id > saved.shown) {
                saved.shown = d.id;
                if (d.hosts.length && self._page === 'options' && !self._dropdownKey) self._showResults();
            }
            repaint();
        }).catch(function() { self._note = 'No connection to server'; repaint(); });
    };
    NmapScene.prototype._post = function(url, body) {
        var self = this;
        fetch(url, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {})
        }).then(function(r) { return r.json(); }).then(function(d) {
            self._note = d.error || '';
            self._poll();
        }).catch(function() { self._note = 'No connection to server'; repaint(); });
    };

    // ── Target ──
    NmapScene.prototype._updateTargets = function() {
        var s = this._state, t = this._targets = {}, p = this._pickers.target;
        s.networks.slice(0, 2).forEach(function(n, i) { t[(i ? 'Network 2: ' : 'My network: ') + n] = n; });
        if (s.router) t['Router: ' + s.router] = s.router;
        if (saved.typed) t[saved.typed] = saved.typed;
        p.options = Object.keys(t).concat(TYPE);
        var now = Object.keys(t).filter(function(k) { return t[k] === saved.target; })[0] || Object.keys(t)[0];
        p.current = now || TYPE;
        saved.target = now ? t[now] : null;
    };
    NmapScene.prototype._setTarget = function(address) {
        saved.target = saved.typed = address;
        if (this._state) {
            // Already in the list as a network or the router.
            if (this._state.networks.concat(this._state.router).indexOf(address) >= 0) saved.typed = null;
            this._updateTargets();
        }
    };
    NmapScene.prototype._typeTarget = function() {
        var self = this;
        this.sceneManager.push(new TextInputScreen({
            displayName: 'Address', title: 'IP address or name', initialText: saved.typed || '',
            onSave: function(text) {
                text = String(text || '').trim();
                if (text) self._setTarget(text);
            }
        }));
    };

    NmapScene.prototype._choose = function(key, label) {
        if (key !== 'target') {
            this._pickers[key].current = saved[key] = label;
        } else if (label === TYPE) this._typeTarget();
        else if (this._targets[label]) {
            saved.target = this._targets[label];
            this._pickers.target.current = label;
        }
        this._note = '';
    };

    NmapScene.prototype._rows = function() {
        var rows = [['target', 'Target'], ['scan', 'Scan'], ['ports', 'Ports'], ['speed', 'Speed']];
        // Looking for devices does not touch ports.
        return saved.scan === 'Find devices' ? rows.filter(function(r) { return r[0] !== 'ports'; }) : rows;
    };

    NmapScene.prototype._toggleScan = function() {
        if (!this._state) return;
        if (this._state.running) { this._post('/api/nmap/stop'); return; }
        if (!saved.target) { this._note = 'Choose a target first'; return; }
        // The dolphin's advice from the design, once per visit: all ports take long.
        var self = this;
        if (saved.ports === 'All 65535 (slow)' && saved.scan !== 'Find devices' && !this._advised && typeof Dolphin !== 'undefined') {
            this._advised = true;
            Dolphin.say(this.sceneManager, [{ title: 'Nmap advice', text: 'You are scanning all 65535 ports. Try 100 most popular to speed up.', button: 'Use 100' }], {
                onOk: function() { saved.ports = '100 most used'; self._toggleScan(); }
            });                                 // Close: nothing; Start again scans all
            return;
        }
        this._post('/api/nmap/start', {
            target: saved.target, scan: idOf(SCANS, saved.scan), ports: idOf(PORTS, saved.ports),
            speed: idOf(SPEEDS, saved.speed)
        });
    };

    // ── Results ──
    NmapScene.prototype._showResults = function() {
        this._host = this._scroll = 0;
        this._page = this._state.hosts.length === 1 ? 'host' : 'hosts';
    };
    NmapScene.prototype._lines = function(h) {
        var s = this._state, lines = [];
        if (h.name) lines.push('Name: ' + h.name);
        if (s.own.indexOf(h.ip) >= 0) lines.push('This is your own device');
        if (h.vendor) lines.push('Made by: ' + h.vendor);
        if (h.mac) lines.push('MAC: ' + h.mac);
        if (h.os) lines.push('System (guess): ' + h.os);
        if (s.scan === 'devices') lines.push('Pick it to scan its ports');
        else if (!h.ports.length) lines.push('No open ports found');
        h.ports.forEach(function(p) {
            lines.push(p.port + '/' + p.proto + '  ' + p.service + (p.version ? '  ' + p.version : ''));
            p.notes.forEach(function(n) { lines.push('    ' + n); });
        });
        return lines;
    };

    NmapScene.prototype.handleInput = function(action) {
        var r = this._handle(action);
        repaint();
        return r;
    };
    NmapScene.prototype._handle = function(action) {
        var back = action === 'back' || action === 'esc';
        if (this._dropdownKey) {
            var p = this._pickers[this._dropdownKey], n = p.options.length;
            if (action === 'down') this._dropdownIndex = (this._dropdownIndex + 1) % n;
            if (action === 'up')   this._dropdownIndex = (this._dropdownIndex - 1 + n) % n;
            if (back) this._dropdownKey = null;
            if (action === 'ok' || action === 'run') {
                var key = this._dropdownKey;
                this._dropdownKey = null;
                this._choose(key, p.options[Math.min(this._dropdownIndex, n - 1)]);
            }
            return;
        }
        if (action === 'run') { this._page = 'options'; this._toggleScan(); return; }

        var hosts = this._state ? this._state.hosts : [];
        if (this._page === 'options') {
            if (back) return 'pop';
            var rows = this._rows();
            this._row = Math.min(this._row, rows.length - 1);
            var picker = this._pickers[rows[this._row][0]];
            if (action === 'down') this._row = (this._row + 1) % rows.length;
            if (action === 'up')   this._row = (this._row - 1 + rows.length) % rows.length;
            if (action === 'edit' && hosts.length) this._showResults();
            if (action === 'ok') {
                this._dropdownKey = rows[this._row][0];
                this._dropdownIndex = Math.max(0, picker.options.indexOf(picker.current));
            }
            if (action === 'left' || action === 'right') {
                // Typing an address is only in the dropdown.
                var o = picker.options.filter(function(x) { return x !== TYPE; });
                if (!o.length) return;
                var i = o.indexOf(picker.current) + (action === 'right' ? 1 : -1);
                this._choose(rows[this._row][0], o[(i + o.length) % o.length]);
            }
            return;
        }
        if (!hosts.length) { this._page = 'options'; return; }
        this._host = Math.min(this._host, hosts.length - 1);
        if (action === 'del') {
            this._setTarget(hosts[this._host].ip);
            if (saved.scan === 'Find devices') this._choose('scan', 'Open ports');
            this._page = 'options';
        } else if (action === 'edit') this._page = 'options';
        else if (this._page === 'hosts') {
            if (back) this._page = 'options';
            if (action === 'down') this._host = Math.min(hosts.length - 1, this._host + 1);
            if (action === 'up')   this._host = Math.max(0, this._host - 1);
            if (action === 'ok') { this._page = 'host'; this._scroll = 0; }
        } else {
            var max = Math.max(0, this._lines(hosts[this._host]).length - LIST_ROWS);
            if (back) this._page = hosts.length > 1 ? 'hosts' : 'options';
            if (action === 'down') this._scroll = Math.min(max, this._scroll + 1);
            if (action === 'up')   this._scroll = Math.max(0, this._scroll - 1);
        }
    };

    // Touchscreen: options like the radio (label selects, < > change, value opens the list), tap a device to select, again to open.
    NmapScene.prototype.handleTap = function(x, y) {
        var top = UI.STATUS_BAR_H + TITLE_H, hosts = this._state ? this._state.hosts : [];
        var chipX = 256 - MenuDropdownLine.CHIP_WIDTH - 5, chipW = MenuDropdownLine.CHIP_WIDTH;
        if (this._dropdownKey) {
            var rows = this._rows(), key = this._dropdownKey, n = this._pickers[key].options.length;
            var at = rows.findIndex(function(r) { return r[0] === key; });
            var k = Touch.row(y, top + at * ROW_PITCH + MenuDropdownLine.TOP_PAD + 1, 14, 0);
            if (x >= chipX && x < chipX + chipW && k >= 0 && k < n) {
                this._dropdownIndex = k;
                this.handleInput('ok');
            } else this.handleInput('back');
            return true;
        }
        if (!hosts.length) this._page = 'options';
        if (this._page === 'options') {
            var r = Touch.row(y, top, ROW_PITCH, 0);
            if (r < 0 || r >= this._rows().length) return true;
            var was = r === this._row;
            this._row = r;
            if (x >= chipX && x < chipX + 40) this.handleInput('left');
            else if (x >= chipX + chipW - 40 && x < chipX + chipW) this.handleInput('right');
            else if (x >= chipX || was) this.handleInput('ok');
            return true;
        }
        if (this._page !== 'hosts') return true;
        var sel = Math.min(this._host, hosts.length - 1), first = Math.max(0, Math.min(sel - 3, hosts.length - LIST_ROWS));
        var i = Touch.row(y, top + 2, LIST_PITCH, first);
        if (i < first || i >= hosts.length || i >= first + LIST_ROWS) return true;
        if (i !== sel) { this._host = i; return true; }
        this.handleInput('ok');
        return true;
    };

    // ── Drawing ──
    NmapScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state;
        var titleY = UI.STATUS_BAR_H, top = titleY + TITLE_H;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#C2741A');
        canvas.drawSprite(ICON, 2, titleY + 1, '#000');
        var hosts = s ? s.hosts : [];
        var page = hosts.length ? this._page : 'options';
        var host = hosts[Math.min(this._host, hosts.length - 1)];
        Born2bSportyV2Medium.draw(ctx, page === 'host' ? host.ip
            : page === 'hosts' ? 'Nmap: ' + hosts.length + (hosts.length === 1 ? ' device' : ' devices') : 'Nmap',
            18, titleY + 1, '#000');
        if (s && s.running) right(s.seconds + ' s', 252, titleY + 1);

        if (page === 'options') this._renderOptions(canvas, text, right, top);
        else if (page === 'hosts') {
            var sel = Math.min(this._host, hosts.length - 1);
            var first = Math.max(0, Math.min(sel - 3, hosts.length - LIST_ROWS));
            hosts.slice(first, first + LIST_ROWS).forEach(function(h, i) {
                var y = top + 2 + i * LIST_PITCH, c = '#000';
                if (first + i === sel) {
                    canvas.drawRoundRect(2, y, 252, LIST_PITCH, 3, '#000');
                    c = '#ffab3d';
                }
                text(h.ip, 6, y, c);
                var open = s.scan === 'devices' ? '' : h.ports.length + ' open';
                var name = s.own.indexOf(h.ip) >= 0 ? 'This device' : h.name || h.vendor || 'Unknown';
                text(fit(name, open ? 112 : 156), 92, y, c);
                right(open, 250, y, c);
            });
        } else {
            var lines = this._lines(host), from = Math.min(this._scroll, Math.max(0, lines.length - LIST_ROWS));
            lines.slice(from, from + LIST_ROWS).forEach(function(l, i) {
                text(fit(l, 238), 6, top + 2 + i * LIST_PITCH);
            });
            if (from > 0) right('^', 252, top + 2);
            if (from + LIST_ROWS < lines.length) right('v', 252, top + 2 + (LIST_ROWS - 1) * LIST_PITCH);
        }

        this._resultsBtn.text = page === 'options' ? 'Results' : 'Options';
        this._scanBtn.text = s && s.running ? 'Stop' : 'Scan';
        if (hosts.length) this._resultsBtn.render(canvas);
        if (page !== 'options') this._pickBtn.render(canvas);
        this._scanBtn.render(canvas);

        if (this._dropdownKey) {
            var key = this._dropdownKey, rows = this._rows();
            var at = rows.findIndex(function(r) { return r[0] === key; });
            this._renderDropdown(canvas, canvas.w - MenuDropdownLine.CHIP_WIDTH - 5,
                top + at * ROW_PITCH + MenuDropdownLine.TOP_PAD, rows[at][1]);
        }
    };

    NmapScene.prototype._renderOptions = function(canvas, text, right, top) {
        var self = this, s = this._state, rows = this._rows();
        this._row = Math.min(this._row, rows.length - 1);
        rows.forEach(function(r, i) {
            new MenuDropdownLine({
                y: top + i * ROW_PITCH, title: r[1], value: ascii(self._pickers[r[0]].current),
                selected: i === self._row
            }).render(canvas);
        });
        if (!this._dropdownKey) {
            this._selector.setPosition(2, top + this._row * ROW_PITCH);
            this._selector.render(canvas);
        }
        var y = top + 4 * ROW_PITCH + 4;
        canvas.drawHLine(5, y - 2, canvas.w - 10, '#c48021');
        if (!s) { text(this._note || 'Loading...', 6, y); return; }
        if (s.running) {
            text(s.task + (s.percent === null ? '...' : '  ' + s.percent + '%'), 6, y);
            if (s.left > 1) right(s.left < 60 ? s.left + ' s left' : Math.round(s.left / 60) + ' min left', 250, y);
            canvas.drawRoundFrame(6, y + 17, 244, 9, 3, '#000');
            if (s.percent) canvas.drawRect(8, y + 19, Math.round(240 * Math.min(100, s.percent) / 100), 5, '#000');
            return;
        }
        var line = this._note || s.error;
        if (!line && s.id) {
            line = s.stopped ? 'Scan stopped' : s.hosts.length
                ? s.hosts.length + (s.hosts.length === 1 ? ' device' : ' devices') + ' found in ' + s.seconds + ' s'
                : 'No devices answered';
        }
        text(line || 'Ready', 6, y);
        if (saved.target && !isPrivate(saved.target)) text('On the internet: only with permission!', 6, y + 15);
    };
    // Same look as the radio: uses _pickers, _dropdownKey and _dropdownIndex.
    NmapScene.prototype._renderDropdown = InternetRadioScene.prototype._renderDropdown;

    return NmapScene;
})();
