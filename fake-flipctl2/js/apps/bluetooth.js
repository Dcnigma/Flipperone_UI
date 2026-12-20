/**
 * BluetoothScene
 *
 * Bluetooth scanner. Three pages:
 *   list:    devices nearby, strongest first. Show picks all, named or trackers.
 *   details: what one device tells about itself.
 *   find:    its signal in large, with a graph: walk around to find it.
 * Scans only while this screen is open (bt_scan.py on the server).
 */
var BluetoothScene = (function() {
    var POLL_MS = 500, TITLE_H = 16, LIST_ROWS = 7, LIST_PITCH = 14;
    var GONE_S = 10;             // not heard for this long: shown as away
    var HISTORY = 120;           // points in the graph, one per poll
    var WEAK = -100, STRONG = -35;   // dBm at the ends of the bar

    var SHOW = [['All', 'devices'], ['Named', 'named'], ['Tags', 'trackers']];

    var ICON = Icons.fromRows([
        '......#.......',
        '......##......',
        '......#.#.....',
        '..#...#..#....',
        '...#..#..#....',
        '....#.#.#.....',
        '.....###......',
        '.....###......',
        '....#.#.#.....',
        '...#..#..#....',
        '..#...#..#....',
        '......#.#.....',
        '......##......',
        '......#.......'
    ]);

    var show = 0;                // kept between visits

    function repaint() { if (window.requestRender) window.requestRender(); }
    // The bitmap font has ASCII only.
    function ascii(s) { return String(s).replace(/[\u2018\u2019]/g, "'").replace(/[^\x20-\x7e]/g, '?'); }
    function fit(text, w) {
        var F = HaxrcorpFont16;
        text = ascii(text);
        if (F.textWidth(text) <= w) return text;
        while (text && F.textWidth(text + '..') > w) text = text.slice(0, -1);
        return text + '..';
    }
    function title(d) { return d.name || d.kind || d.maker || 'Unknown'; }
    function level(rssi) { return Math.max(0, Math.min(1, (rssi - WEAK) / (STRONG - WEAK))); }
    function here(d) { return d.rssi !== null && d.age < GONE_S; }
    function nearness(rssi) {
        return rssi > -50 ? 'Very close' : rssi > -65 ? 'Close' : rssi > -80 ? 'Further away' : 'Far away';
    }
    function time(s) { return s < 60 ? Math.round(s) + ' s' : Math.round(s / 60) + ' min'; }

    function BluetoothScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Bluetooth';
        this.breadcrumbTitle = 'Bluetooth';
        this._isApp   = true;
        this._page    = 'list';
        this._from    = 'list';  // page that Find was opened from
        this._state   = null;
        this._error   = 'Starting...';
        this._order   = [];      // addresses in the order shown
        this._picked  = null;    // address
        this._device  = null;    // last known data of the picked device
        this._history = [];      // signal of the device being looked for; null = not heard
        this._scroll  = 0;
        this._findBtn = new UI.MiddleButton('Find', 1, 48, 4, 'edit');
        this._showBtn = new UI.MiddleButton(SHOW[show][0], 3, 48, 4, 'del');
    }
    BluetoothScene.ICON = ICON;

    BluetoothScene.prototype.enter = function() {
        var self = this;
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new BluetoothScene(sm); });
        }
        this._poll();
        this._timer = setInterval(function() { self._poll(); }, POLL_MS);
    };

    BluetoothScene.prototype.exit = function() {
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

    BluetoothScene.prototype._poll = function() {
        var self = this;
        if (this._busy) return;
        this._busy = true;
        fetch('/api/bluetooth' + (this._page === 'find' ? '?find=' + this._picked : ''), { cache: 'no-store' }).then(function(r) { return r.json(); }).then(function(d) {
            self._state = d;
            self._error = null;
            self._update();
        }).catch(function() {
            self._error = 'No connection to server';
        }).then(function() {
            self._busy = false;
            if (self._active) repaint();
        });
    };

    BluetoothScene.prototype._update = function() {
        var self = this, byMac = {};
        this._state.devices.forEach(function(d) { byMac[d.mac] = d; });
        // Steps of 8 dB, and the old order within a step: else rows keep swapping.
        var old = this._order;
        function rank(d) { return !here(d) ? (d.connected ? 100 : -100) : Math.round(d.rssi / 8); }
        function place(d) { var i = old.indexOf(d.mac); return i < 0 ? old.length : i; }
        this._list = this._state.devices.filter(function(d) {
            return show === 1 ? d.name : show === 2 ? d.tracker : true;
        }).sort(function(a, b) { return rank(b) - rank(a) || place(a) - place(b); });
        this._order = this._list.map(function(d) { return d.mac; });

        var now = byMac[this._picked];
        if (now) this._device = now;
        else if (this._device) this._device.age += POLL_MS / 1000;
        if (this._page === 'find' && this._device) {
            this._history.push(this._device.age < 3 && now ? now.rssi : null);
            if (this._history.length > HISTORY) this._history.shift();
        }
    };

    BluetoothScene.prototype._index = function() {
        return Math.max(0, this._order.indexOf(this._picked));
    };
    BluetoothScene.prototype._pick = function(i) {
        var d = this._list[i];
        if (d.mac !== this._picked) this._history = [];
        this._picked = d.mac;
        this._device = d;
    };

    BluetoothScene.prototype.handleInput = function(action) {
        var list = this._list || [], page = this._page;
        if (action === 'back' || action === 'esc') {
            if (page === 'list') return 'pop';
            this._page = page === 'find' ? this._from : 'list';
        } else if (page === 'list') {
            if (action === 'del') {
                show = (show + 1) % SHOW.length;
                this._showBtn.text = SHOW[show][0];
                if (this._state) this._update();
            } else if (list.length && (action === 'up' || action === 'down')) {
                this._pick(Math.max(0, Math.min(list.length - 1, this._index() + (action === 'up' ? -1 : 1))));
            } else if (list.length && (action === 'ok' || action === 'edit')) {
                this._pick(this._index());
                this._page = action === 'ok' ? 'details' : 'find';
                this._from = 'list';
                this._scroll = 0;
            }
        } else if (page === 'details') {
            if (action === 'up') this._scroll = Math.max(0, this._scroll - 1);
            else if (action === 'down') this._scroll++;     // limited in render
            else if (action === 'edit') { this._page = 'find'; this._from = 'details'; }
        }
        repaint();
    };

    // Touchscreen: in the list a tap picks a device, a tap on the picked one opens its details.
    BluetoothScene.prototype.handleTap = function(x, y) {
        var list = this._list || [];
        if (this._page !== 'list' || this._error || (this._state && this._state.error) || !list.length) return true;
        var sel = this._index(), first = Math.max(0, Math.min(sel - 3, list.length - LIST_ROWS));
        var i = Touch.row(y, UI.STATUS_BAR_H + TITLE_H + 2, LIST_PITCH, first);
        if (i < 0 || i >= list.length || i >= first + LIST_ROWS) return true;
        if (i !== sel) { this._pick(i); return true; }
        return this.handleInput('ok');
    };

    BluetoothScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, s = this._state, page = this._page;
        var titleY = UI.STATUS_BAR_H, top = titleY + TITLE_H;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function centred(t, y) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#C2741A');
        canvas.drawSprite(ICON, 2, titleY + 1, '#000');
        var list = this._list || [], d = this._device, head = 'Bluetooth';
        if (page !== 'list') {
            head = ascii(title(d));
            while (head && Born2bSportyV2Medium.textWidth(head) > 232) head = head.slice(0, -1);
        } else if (list.length) head = 'Bluetooth: ' + list.length + ' ' + SHOW[show][1];
        Born2bSportyV2Medium.draw(ctx, head, 18, titleY + 1, '#000');

        var problem = this._error || (s && s.error);
        if (page === 'list') {
            if (problem || !list.length) {
                centred(problem || (show && s.devices.length ? 'No ' + SHOW[show][1] + (show === 1 ? ' devices' : '') + ' found'
                    : 'Scanning...'), 72);
            } else this._renderList(canvas, text, right, top, list);
        } else if (page === 'details') this._renderDetails(text, right, top, d);
        else this._renderFind(canvas, text, right, top, d, problem);

        if (page !== 'find' && (list.length || page === 'details')) this._findBtn.render(canvas);
        if (page === 'list') this._showBtn.render(canvas);
    };

    BluetoothScene.prototype._renderList = function(canvas, text, right, top, list) {
        var sel = this._index(), first = Math.max(0, Math.min(sel - 3, list.length - LIST_ROWS));
        list.slice(first, first + LIST_ROWS).forEach(function(d, i) {
            var y = top + 2 + i * LIST_PITCH, c = '#000';
            if (first + i === sel) {
                canvas.drawRoundRect(2, y, 252, LIST_PITCH, 3, '#000');
                c = '#ffab3d';
            }
            // Signal as four bars; none when the device is away.
            for (var b = 0; b < 4; b++) {
                var on = here(d) && level(d.rssi) > b / 4, h = 2 + b * 2;
                canvas.drawRect(6 + b * 3, y + 11 - (on ? h : 1), 2, on ? h : 1, c);
            }
            text(fit(title(d), 118), 22, y, c);
            var extra = d.name ? d.kind || d.maker : d.kind ? (d.kind.indexOf(d.maker.split(/[ ,]/)[0]) < 0 ? d.maker : '') : '';
            text(fit(extra || d.mac.slice(-8), 62), 146, y, c);
            right(d.connected ? 'In use' : here(d) ? d.rssi + '' : time(d.age), 250, y, c);
        });
    };

    BluetoothScene.prototype._renderDetails = function(text, right, top, d) {
        var lines = [];
        if (d.name) lines.push('Name: ' + d.name);
        if (d.kind) lines.push('Type: ' + d.kind);
        lines.push('Made by: ' + (d.maker || 'unknown'));
        lines.push('Signal: ' + (here(d) ? d.rssi + ' dBm, ' + nearness(d.rssi).toLowerCase()
            : d.connected ? 'in use by this device' : 'last heard ' + time(d.age) + ' ago'));
        lines.push('Address: ' + d.mac);
        lines.push(d.random ? 'Private address: can change' : 'Fixed address');
        if (d.since !== null) lines.push('Seen for: ' + time(d.since));
        if (d.paired) lines.push('Paired with this device');
        d.services.forEach(function(x, i) { if (d.services.indexOf(x) === i) lines.push('Service: ' + x); });
        this._scroll = Math.min(this._scroll, Math.max(0, lines.length - LIST_ROWS));
        lines.slice(this._scroll, this._scroll + LIST_ROWS).forEach(function(l, i) {
            text(fit(l, 238), 6, top + 2 + i * LIST_PITCH);
        });
        if (this._scroll > 0) right('^', 252, top + 2);
        if (this._scroll + LIST_ROWS < lines.length) right('v', 252, top + 2 + (LIST_ROWS - 1) * LIST_PITCH);
    };

    // Average of the last 2 seconds against the 4 seconds before.
    BluetoothScene.prototype._trend = function() {
        function mean(a) {
            a = a.filter(function(x) { return x !== null; });
            return a.length > 1 ? a.reduce(function(x, y) { return x + y; }, 0) / a.length : null;
        }
        var now = mean(this._history.slice(-4)), before = mean(this._history.slice(-12, -4));
        if (now === null || before === null) return '';
        return now - before > 3 ? 'Getting closer' : now - before < -3 ? 'Moving away' : 'About the same';
    };

    BluetoothScene.prototype._renderFind = function(canvas, text, right, top, d, problem) {
        var heard = d.rssi !== null && d.age < 5 && !problem, y = top + 4;
        Born2bSportyV2Medium.draw(canvas.ctx, problem ? problem : heard ? nearness(d.rssi) : 'No signal', 6, y, '#000');
        right(heard ? d.rssi + ' dBm' : d.rssi !== null && !problem ? time(d.age) + ' ago' : '', 250, y);
        canvas.drawRoundFrame(6, y + 17, 244, 14, 3, '#000');
        if (heard) canvas.drawRect(8, y + 19, Math.max(2, Math.round(240 * level(d.rssi))), 10, '#000');
        text(heard ? this._trend() || 'Walk around slowly' : d.connected ? 'In use: it may not send a signal'
            : d.random && d.age > 30 ? 'Gone, or it has a new address: see the list' : 'Walk around slowly', 6, y + 33);
        // The last minute, newest on the right.
        var base = canvas.h - 5, H = 38, x0 = 250 - this._history.length * 2;
        canvas.drawHLine(6, base, 244, '#000');
        this._history.forEach(function(r, i) {
            if (r === null) return;
            var h = Math.max(1, Math.round(H * level(r)));
            canvas.drawRect(x0 + i * 2, base - h, 2, h, '#824704');
        });
    };

    return BluetoothScene;
})();
