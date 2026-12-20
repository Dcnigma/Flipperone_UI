/**
 * MarauderScene
 *
 * ESP32 Marauder on USB, as an app: scans Wi-Fi networks (with the devices
 * using them) and Bluetooth devices, and shows them as lists sorted by signal.
 * Only listening scans. It shares the Serial terminal's connection
 * (/api/serial), so the terminal shows the same output.
 */
var MarauderScene = (function() {
    var S = SettingsUI, H = 12, ROWS = 7, POLL_MS = 500, TAB_Y = 29;

    var ICON = Icons.fromRows([
        '..............',
        '....######....',
        '...########...',
        '..##########..',
        '..##..##..##..',
        '..##..##..##..',
        '..##########..',
        '...###..###...',
        '....######....',
        '....#.##.#....',
        '..............',
        '.#..........#.',
        '..##......##..',
        '....######....'
    ]);
    var TABS = [{ id: 'wifi', name: 'Wi-Fi' }, { id: 'ble', name: 'Bluetooth' }, { id: 'chan', name: 'Channels' }];
    var MAC = '[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5}';
    // "-52 Ch: 2 54:67:..:3c ESSID: name" (v1.1+), "RSSI: -55 Ch: 2 BSSID: .. ESSID: name" (v1.0)
    var AP_RE = new RegExp('(?:RSSI: )?(-\\d{1,3}) Ch: (\\d{1,3}) (?:BSSID: )?(' + MAC + ') ESSID: ?([^\\r\\n]*)');
    // A device on a network: "sta: S -> ap: A" (scanall) or "ap: A -> sta: S" (recon wifi)
    var STA_RE = new RegExp('sta: (' + MAC + ') -> ap: (' + MAC + ')');
    var AP_STA_RE = new RegExp('ap: (' + MAC + ') -> sta: (' + MAC + ')');
    function multicast(mac) { return parseInt(mac.slice(0, 2), 16) & 1; }    // group address, not a device
    // "-60 Device: name-or-mac", often several on one line
    var BLE_RE = /(-\d{1,3}) Device: (.*?)(?=-\d{1,3} Device: |[\r\n#>]|$)/g;
    // The same, but only devices that the next one already follows (no half names).
    var BLE_DONE_RE = /(-\d{1,3}) Device: (.*?)(?=-\d{1,3} Device: |[\r\n#>])/g;

    function bars(canvas, x, y, rssi) {
        var n = rssi >= -55 ? 4 : rssi >= -67 ? 3 : rssi >= -78 ? 2 : 1;
        for (var i = 0; i < 4; i++) {
            var h = 2 + i * 2;
            if (i < n) canvas.drawRect(x + i * 3, y + 9 - h, 2, h, '#000');
            else canvas.drawRect(x + i * 3, y + 8, 2, 1, '#000');
        }
    }
    function ago(ms) {
        var s = Math.round(ms / 1000);
        return s < 60 ? s + ' s ago' : Math.round(s / 60) + ' min ago';
    }

    function MarauderScene(sceneManager) {
        this.sceneManager = sceneManager || null;
        this.displayName = 'Marauder';
        this.breadcrumbTitle = 'Marauder';
        this._isApp = true;
        this._s = null;
        this._end = 0;
        this._tail = '';             // output not parsed yet (an unfinished line)
        this._seen = '';             // recent output, to find the version
        this._tab = 0;
        this._aps = {};              // bssid → { ssid, ch, rssi, seen, clients: {mac: seen} }
        this._ble = {};              // name or mac → { rssi, seen }
        this._tabX = [];             // tab hit areas, filled while drawing
        this._index = 0;
        this._top = 0;
        this._sortByName = false;
        this._scanning = null;       // tab id while a scan runs
        this._detail = null;
        this._makers = {};
        this._version = null;
        this._msg = '';
        this._scanBtn = new UI.RightButton('Scan', 48, 'run');
        this._sortBtn = new UI.MiddleButton('Sort', 1, 48, 4, 'edit');
        this._sortBtn.x = 100;
        this._clearBtn = new UI.MiddleButton('Clear', 1, 48, 4, 'del');
        this._clearBtn.x = 48;
    }
    MarauderScene.ICON = ICON;

    MarauderScene.prototype.enter = function() {
        this._active = true;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new MarauderScene(sm); });
        }
        this._poll(true);
    };
    MarauderScene.prototype.exit = function() {
        this._active = false;
        clearTimeout(this._timer);
        if (this._scanning) this._stop();         // no scan left running unseen
    };

    // ── Talking to the board ──
    MarauderScene.prototype._post = function(body) {
        var self = this;
        return S.post('/api/serial', body).then(function(r) {
            if (r.error) self._msg = r.error;
            return r;
        }, function() { self._msg = 'No answer from the server'; return {}; });
    };
    MarauderScene.prototype._send = function(line) { return this._post({ cmd: 'send', text: line + '\n' }); };

    MarauderScene.prototype._poll = function(first) {
        var self = this;
        clearTimeout(this._timer);
        S.get('/api/serial?since=' + (first ? 0 : this._end)).then(function(d) {
            self._s = d;
            if (first) {
                // Only the version from what is already there; old scan lines are not ours.
                self._seen = d.text.slice(-4000);
                self._findVersion();
            } else if (d.text) {
                self._parse(d.text);
            }
            self._end = d.end;
            if (first) self._connect(d);
            S.repaint();
        }, function() { self._msg = 'No connection to server'; S.repaint(); }).then(function() {
            if (self._active) self._timer = setTimeout(function() { self._poll(false); }, POLL_MS);
        });
    };

    /** Opens the one USB serial port if none is open; asks the board what it is. */
    MarauderScene.prototype._connect = function(d) {
        var self = this, usb = d.ports.filter(function(p) { return p.usb; });
        if (d.open) { if (!this._version) this._send('info'); return; }
        if (!usb.length) return;
        var port = d.port && usb.some(function(p) { return p.port === d.port; }) ? d.port : usb[0].port;
        this._post({ cmd: 'open', port: port, baud: 115200 }).then(function() {
            // Opening restarts the board; it takes about 3 s before it listens.
            setTimeout(function() { if (self._active && !self._version) self._send('info'); }, 3500);
        });
    };

    MarauderScene.prototype._findVersion = function() {
        var m = this._seen.match(/Version: v?(\d+\.\d+\.\d+)/) || this._seen.match(/Marauder[\s\S]{0,120}?v(\d+\.\d+\.\d+)/);
        if (m) this._version = m[1];
    };
    MarauderScene.prototype._old = function() {
        var v = (this._version || '').split('.').map(Number);
        return v.length === 3 && (v[0] < 1 || (v[0] === 1 && v[1] < 1));
    };

    MarauderScene.prototype._parse = function(text) {
        var now = Date.now(), self = this;
        this._seen = (this._seen + text).slice(-4000);
        if (!this._version) this._findVersion();
        var all = this._tail + text.replace(/\r/g, '');
        var lines = all.split('\n');
        this._tail = lines.pop().slice(-300);
        lines.forEach(function(l) {
            var m = l.match(AP_RE);
            if (m) {
                var ap = self._aps[m[3].toLowerCase()] || (self._aps[m[3].toLowerCase()] = { clients: {} });
                // recon wifi adds two hex bytes (capabilities) after the name, and
                // prints the address as the name of a hidden network.
                var name = m[4].replace(/( [0-9A-F]{2}){2} ?$/, '').trim();
                if (name.toLowerCase() === m[3].toLowerCase()) name = '';
                ap.rssi = +m[1]; ap.ch = +m[2]; ap.ssid = name; ap.seen = now;
                return;
            }
            m = l.match(STA_RE);
            var sta = m && m[1], apMac = m && m[2];
            if (!m && (m = l.match(AP_STA_RE))) { sta = m[2]; apMac = m[1]; }
            if (m) {
                if (!multicast(sta)) {
                    var a = self._aps[apMac.toLowerCase()] || (self._aps[apMac.toLowerCase()] = { clients: {}, ssid: '', ch: 0, rssi: -100, seen: now });
                    a.clients[sta.toLowerCase()] = now;
                }
                return;
            }
            var b;
            BLE_RE.lastIndex = 0;
            while ((b = BLE_RE.exec(l))) {
                var key = b[2].trim();
                if (key) self._ble[key] = { rssi: +b[1], seen: now };
            }
        });
        // Bluetooth devices come without line breaks: take the finished ones from
        // the unfinished line and keep the rest for later.
        var b2, cut = 0;
        BLE_DONE_RE.lastIndex = 0;
        while ((b2 = BLE_DONE_RE.exec(this._tail))) {
            if (b2[2].trim()) this._ble[b2[2].trim()] = { rssi: +b2[1], seen: now };
            cut = BLE_DONE_RE.lastIndex;
        }
        this._tail = this._tail.slice(cut);
        if (/Device unplugged|Port closed/.test(text)) this._scanning = null;
        // Refused because it still thought a scan ran: stop, then try once more.
        if (/Stop the current scan/.test(text) && this._scanning && !this._retried) {
            var tab = this._scanning, self2 = this;
            this._retried = true;
            this._send('stopscan').then(function() {
                setTimeout(function() { if (self2._scanning === tab) self2._send(self2._command(tab, self2._old())); }, 400);
            });
        }
    };

    // ── Scans ──
    MarauderScene.prototype._scan = function() {
        var tab = TABS[this._tab].id, old = this._old();
        if (!this._s || !this._s.open) { this._msg = 'Plug the Marauder into USB'; return; }
        var self = this;
        this._scanning = tab;
        this._msg = '';
        this._retried = false;
        // One command at a time, with a pause: the board handles them in turn.
        // Stop first (it refuses a new scan while it thinks one runs). For Wi-Fi
        // also clear its list: it reports each network only once until then.
        var steps = ['stopscan'].concat(tab !== 'ble' ? ['clearlist -a', 'clearlist -c'] : []);
        steps.push(this._command(tab, old));
        (function next() {
            if (self._scanning !== tab || !steps.length) return;
            self._send(steps.shift()).then(function() { setTimeout(next, 250); });
        })();
    };
    MarauderScene.prototype._command = function(tab, old) {
        // The Channels tab reads channels from a normal Wi-Fi scan.
        return tab !== 'ble' ? (old ? 'scanap' : 'recon wifi') : (old ? 'sniffbt' : 'recon ble');
    };
    MarauderScene.prototype._stop = function() {
        this._scanning = null;
        this._send('stopscan');
    };

    // ── Lists ──
    MarauderScene.prototype._list = function() {
        var self = this, rows;
        if (TABS[this._tab].id === 'wifi') {
            rows = Object.keys(this._aps).filter(function(k) { return self._aps[k].seen && self._aps[k].ch; }).map(function(k) {
                var a = self._aps[k];
                return { key: k, mac: k, name: a.ssid || '(hidden)', rssi: a.rssi, ch: a.ch, seen: a.seen,
                         clients: Object.keys(a.clients) };
            });
        } else {
            rows = Object.keys(this._ble).map(function(k) {
                var isMac = new RegExp('^' + MAC + '$').test(k);
                return { key: k, mac: isMac ? k.toLowerCase() : null, name: k, named: !isMac, rssi: self._ble[k].rssi, seen: self._ble[k].seen };
            });
        }
        rows.sort(this._sortByName ? function(a, b) { return a.name.localeCompare(b.name); } : function(a, b) { return b.rssi - a.rssi; });
        return rows;
    };

    /** Makers for addresses not looked up yet, a few at a time. */
    MarauderScene.prototype._lookup = function(macs) {
        var self = this, want = macs.filter(function(m) { return m && !(m in self._makers); }).slice(0, 40);
        if (!want.length || this._looking) return;
        this._looking = true;
        want.forEach(function(m) { self._makers[m] = ''; });
        S.get('/api/mac-makers?m=' + want.join(',')).then(function(r) {
            Object.keys(r).forEach(function(m) { self._makers[m] = r[m]; });
        }, function() {}).then(function() { self._looking = false; S.repaint(); });
    };

    // ── Input ──
    MarauderScene.prototype.handleInput = function(action) {
        var list = this._list();
        if (this._detail) {
            if (action === 'back' || action === 'esc' || action === 'ok') this._detail = null;
            S.repaint();
            return;
        }
        if (action === 'back' || action === 'esc') return 'pop';
        this._msg = '';
        if (action === 'left' || action === 'right') {
            if (this._scanning) this._stop();
            this._tab = (this._tab + (action === 'left' ? TABS.length - 1 : 1)) % TABS.length;
            this._index = this._top = 0;
        } else if (action === 'up' && list.length) {
            this._index = Math.max(0, this._index - 1);
        } else if (action === 'down' && list.length) {
            this._index = Math.min(list.length - 1, this._index + 1);
        } else if (action === 'run') {
            if (this._scanning) this._stop(); else this._scan();
        } else if (action === 'edit') {
            this._sortByName = !this._sortByName;
            this._index = this._top = 0;
        } else if (action === 'del') {
            if (TABS[this._tab].id === 'ble') this._ble = {};
            else this._aps = {};        // Wi-Fi and Channels share the network list
            this._index = this._top = 0;
        } else if (action === 'ok' && list[this._index]) {
            this._detail = list[this._index].key;
        }
        this._top = Math.max(Math.min(this._top, this._index), this._index - ROWS + 1);
        S.repaint();
    };

    // Touchscreen: tap a tab, tap a row to select it and again for details.
    MarauderScene.prototype.handleTap = function(x, y) {
        if (this._detail) { this._detail = null; return true; }
        if (y >= TAB_Y && y < TAB_Y + H) {
            for (var t = 0; t < this._tabX.length; t++) {
                if (x >= this._tabX[t][0] && x < this._tabX[t][1] && t !== this._tab) {
                    if (this._scanning) this._stop();
                    this._tab = t; this._index = this._top = 0; S.repaint();
                    break;
                }
            }
            return true;
        }
        if (TABS[this._tab].id === 'chan') return true;
        var row = Touch.row(y, TAB_Y + H + 2, H, this._top), list = this._list();
        if (row < 0 || row >= list.length || row >= this._top + ROWS) return true;
        if (row !== this._index) { this._index = row; return true; }
        return this.handleInput('ok');
    };

    // ── Drawing ──
    MarauderScene.prototype.render = function(canvas) {
        var s = this._s, self = this, now = Date.now();
        var status = !s ? '' : !s.open ? 'no board' : this._scanning ? 'scanning' : this._version ? 'v' + this._version : 'connecting';
        var y = S.frame(canvas, ICON, 'Marauder', status);

        // Tabs
        var x = 4;
        this._tabX = [];
        TABS.forEach(function(t, i) {
            var w = HaxrcorpFont16.textWidth(t.name) + 10;
            if (i === self._tab) canvas.drawRoundRect(x, TAB_Y, w, H, 2, '#000');
            S.text(canvas, t.name, x + 5, TAB_Y, i === self._tab ? '#ffab3d' : '#000');
            self._tabX.push([x, x + w]);
            x += w + 4;
        });

        y = TAB_Y + H + 2;
        if (!s) { S.text(canvas, this._msg || 'Loading...', 6, y + 10); return; }
        if (!s.open) {   // board not connected: a clear "plug it in" screen
            UI.drawConnectNotice(canvas, 'No Marauder', ['Plug the ESP32 Marauder into USB.', 'It opens by itself.']);
            return;
        }
        if (TABS[this._tab].id === 'chan') {
            this._renderChannels(canvas, y);
            if (s.open) {
                this._scanBtn.text = this._scanning ? 'Stop' : 'Scan';
                this._scanBtn.render(canvas);
                if (Object.keys(this._aps).length) this._clearBtn.render(canvas);
            }
            return;
        }
        var list = this._list();
        var count = list.length + (TABS[this._tab].id === 'wifi' ? ' networks' : ' devices') + (this._sortByName ? ', A-Z' : '');
        S.text(canvas, count, 252 - HaxrcorpFont16.textWidth(count), TAB_Y, S.LABEL);
        if (!list.length) {
            var hint = !s.open ? ['Plug the Marauder into USB.', 'It opens by itself.'] :
                this._scanning ? ['Listening...'] : ['Scan starts a ' + TABS[this._tab].name + ' scan.', 'Left and right switch tabs.'];
            if (this._msg) hint = [this._msg];
            hint.forEach(function(t, i) { S.text(canvas, t, 6, y + 4 + i * H, i ? S.LABEL : '#000'); });
        }
        if (this._index >= list.length) this._index = Math.max(0, list.length - 1);
        this._top = Math.max(0, Math.min(this._top, list.length - ROWS));
        list.slice(this._top, this._top + ROWS).forEach(function(r, i) {
            var ry = y + i * H, on = self._top + i === self._index, c = on ? '#ffab3d' : '#000';
            var old = now - r.seen > 60000;
            if (on) canvas.drawRoundRect(2, ry, 248, H, 2, '#000');
            var right = r.ch ? 'ch' + r.ch : '';
            if (r.clients && r.clients.length) right = r.clients.length + ' dev  ' + right;
            var rw = HaxrcorpFont16.textWidth(right);
            S.text(canvas, S.fit(r.name, 200 - rw - 8), 6, ry, old && !on ? S.LABEL : c);
            S.text(canvas, right, 222 - rw, ry, c);
            if (on) canvas.drawRect(226, ry + 1, 22, 10, '#ffab3d');
            bars(canvas, 228, ry + 1, r.rssi);
        });
        if (list.length > ROWS) new UI.Scrollbar(list.length - ROWS + 1, 1, this._top).render(canvas, 252, y, ROWS * H - 2, 1);

        if (s.open) {
            this._scanBtn.text = this._scanning ? 'Stop' : 'Scan';
            this._scanBtn.render(canvas);
            if (list.length) { this._sortBtn.text = this._sortByName ? 'Signal' : 'A-Z'; this._sortBtn.render(canvas); this._clearBtn.render(canvas); }
        }
        this._lookup(list.slice(this._top, this._top + ROWS).map(function(r) { return r.mac; }));
        if (this._detail) this._renderDetail(canvas, list);
    };

    // Channels tab: how many 2.4 GHz networks sit on each channel, from a Wi-Fi
    // scan. Shows which channel is crowded, so you can pick a free one. (The
    // board's own packet counter is screen-only, so it sends nothing over USB.)
    MarauderScene.prototype._renderChannels = function(canvas, y) {
        var self = this, hits = {}, total = 0;
        Object.keys(this._aps).forEach(function(k) {
            var ch = self._aps[k].ch;
            if (ch >= 1 && ch <= 13) { hits[ch] = (hits[ch] || 0) + 1; total++; }
        });
        var chans = [];
        for (var c = 1; c <= 13; c++) chans.push({ ch: c, n: hits[c] || 0 });
        var max = Math.max.apply(null, chans.map(function(c) { return c.n; }).concat([1]));
        var busiest = chans.reduce(function(a, b) { return b.n > a.n ? b : a; });

        var head = this._scanning ? 'scanning...' : total ? total + ' networks on 2.4 GHz' : 'Scan to map the channels';
        S.text(canvas, head, 6, y, '#000');
        if (busiest.n) {
            var r = 'busiest ch ' + busiest.ch;
            S.text(canvas, r, 252 - HaxrcorpFont16.textWidth(r), y, S.LABEL);
        }
        if (!total) {
            S.text(canvas, 'Shows how many networks use each', 6, y + H + 2, S.LABEL);
            S.text(canvas, 'channel. 1, 6 and 11 do not overlap.', 6, y + 2 * H + 2, S.LABEL);
            return;
        }
        var base = canvas.h - 27, top = y + 14 + H, bw = 17;   // room above the tallest bar for its count
        canvas.drawRect(6, base, 247, 1, '#000');
        chans.forEach(function(c, i) {
            var x = 6 + i * 19, hgt = c.n ? Math.max(2, Math.round((base - top) * c.n / max)) : 0;
            if (hgt) canvas.drawRect(x, base - hgt, bw, hgt, '#000');
            // Channel number under each bar; the non-overlapping 1/6/11 in black.
            var key = (c.ch === 1 || c.ch === 6 || c.ch === 11);
            S.text(canvas, '' + c.ch, x + (c.ch < 10 ? 6 : 3), base + 2, key ? '#000' : S.LABEL);
            if (c.n) {
                var t = '' + c.n;
                S.text(canvas, t, x + Math.round((bw - HaxrcorpFont16.textWidth(t)) / 2), base - hgt - H, '#000');
            }
        });
    };

    MarauderScene.prototype._renderDetail = function(canvas, list) {
        var self = this, r = list.filter(function(x) { return x.key === self._detail; })[0];
        if (!r) { this._detail = null; return; }
        canvas.drawRect(0, 0, canvas.w, canvas.h, 'rgba(255,255,255,0.75)');
        var bx = 10, by = 22, bw = 236, bh = 104, y = by + 4, X = 70;
        canvas.drawRoundRect(bx, by, bw, bh, 4, '#000');
        canvas.drawRoundRect(bx + 1, by + 1, bw - 2, bh - 2, 3, '#ffab3d');
        function row(label, value) { S.text(canvas, label, bx + 6, y, S.LABEL); S.text(canvas, S.fit(value, bw - X - 4), bx + X, y); y += H; }
        S.text(canvas, S.fit(r.name, bw - 12), bx + 6, y); y += H + 2;
        if (r.mac) row('Address', r.mac);
        if (r.mac) row('Maker', this._makers[r.mac] === 'random' ? 'random address (privacy)' : this._makers[r.mac] || 'unknown');
        if (r.ch) row('Channel', r.ch + (r.ch > 14 ? '  (5 GHz)' : '  (2.4 GHz)'));
        row('Signal', r.rssi + ' dBm');
        row('Seen', ago(Date.now() - r.seen));
        if (r.clients) {
            row('Devices', r.clients.length ? r.clients.length + ' using it' : 'none seen');
            this._lookup(r.clients);
            r.clients.slice(0, Math.max(0, Math.floor((by + bh - y - 2) / H))).forEach(function(m) {
                var mk = self._makers[m];
                S.text(canvas, S.fit(m + '  ' + (mk === 'random' ? 'random' : mk || ''), bw - 16), bx + 12, y);
                y += H;
            });
        }
        this._lookup(r.mac ? [r.mac] : []);
    };

    return MarauderScene;
})();
