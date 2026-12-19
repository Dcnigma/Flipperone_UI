/**
 * Nrf24LinkScene: chat over the nRF24 with a second nRF24 (the ESP32
 * sketch in pi4/esp32/flipper_link). Channel 76, 250 kbps. Every message
 * is acknowledged by the other side: a tick when it arrived (with how
 * many retries), a cross when not.
 *
 * Write (left button) opens the on-screen keyboard (31 characters).
 * Range (right) sends "ping n" every second; the ESP32 answers each with
 * "pong n", and the top line shows how many arrived over the last 20, to
 * walk around with. Up/down scroll the conversation.
 */
var Nrf24LinkScene = (function() {
    var BG = '#ffab3d', ROW_H = 12, LIST_Y = 26, ROWS = 7, MAX_MSGS = 200, PING_MS = 1000, WINDOW = 20;

    var ICON = Icons.fromRows([
        '..............',
        '.#..........#.',
        '#.#........#.#',
        '.#..........#.',
        '.#..........#.',
        '.#.##....##.#.',
        '.#..........#.',
        '.#.###..###.#.',
        '.#..........#.',
        '.#..........#.',
        '###........###',
        '..............',
        '..............',
        '..............'
    ]);

    function repaint() { if (window.requestRender) window.requestRender(); }

    function Nrf24LinkScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Wireless link';
        this.breadcrumbTitle = 'Wireless link';
        this._isApp   = true;
        this._message = 'Starting...';
        this._msgs    = [];        // { dir: 'out'|'in', text, seq, ok, retries }
        this._pending = [];        // sent, waiting for the helper's tx report
        this._scroll  = 0;         // rows up from the bottom
        this._pings   = [];        // last WINDOW: true = pong came back
        this._pingN   = 0;
        this._writeBtn = new UI.MiddleButton('Write', 1, 48, 4, 'edit');
        this._rangeBtn = new UI.MiddleToggleButton('Range', 3, 48, 4, 'del', null, false);
    }
    Nrf24LinkScene.ICON = ICON;

    Nrf24LinkScene.prototype.enter = function() {
        var self = this;
        if (typeof RunningApps !== 'undefined') {
            RunningApps.open(this.displayName, null, ICON, function(sm) { return new Nrf24LinkScene(sm); });
        }
        var es = this._es = new EventSource('/api/nrf24/link');
        es.onmessage = function(e) {
            var d;
            try { d = JSON.parse(e.data); } catch (err) { return; }
            if (d.type === 'error') self._message = d.text;
            if (d.type === 'ready') {
                self._message = null;
                // Written while the keyboard was open: send it now.
                if (self._queued) { self._send(self._queued); self._queued = null; }
            }
            if (d.type === 'tx') self._onTx(d);
            if (d.type === 'rx') self._onRx(d);
            repaint();
        };
        es.onerror = function() { self._message = 'No connection to server'; repaint(); };
        if (this._rangeBtn.toggled) this._startPings();
    };
    // Also on push (keyboard): the stream and the pings stop meanwhile.
    Nrf24LinkScene.prototype.exit = function() {
        if (this._es) { this._es.close(); this._es = null; }
        clearInterval(this._pingTimer);
    };

    Nrf24LinkScene.prototype._add = function(m) {
        this._msgs.push(m);
        if (this._msgs.length > MAX_MSGS) this._msgs.shift();
    };
    Nrf24LinkScene.prototype._onTx = function(d) {
        var m = this._pending.shift();
        if (!m) return;
        m.ok = d.ok;
        m.retries = d.retries;
        if (m.ping && !d.ok) this._pingResult(m.ping, false);
    };
    Nrf24LinkScene.prototype._onRx = function(d) {
        var pong = /^pong (\d+)$/.exec(d.text);
        if (pong) { this._pingResult(+pong[1], true); return; }
        this._add({ dir: 'in', text: d.text });
        this._scroll = 0;
    };
    Nrf24LinkScene.prototype._pingResult = function(n, ok) {
        var p = this._pingWait && this._pingWait[n];
        if (p === undefined) return;
        delete this._pingWait[n];
        this._pings.push(ok);
        if (this._pings.length > WINDOW) this._pings.shift();
    };

    Nrf24LinkScene.prototype._send = function(text, quiet, ping) {
        var self = this, m = { dir: 'out', text: text, ok: null, ping: ping };
        if (!quiet) { this._add(m); this._scroll = 0; }
        this._pending.push(m);
        fetch('/api/nrf24/link/send', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text })
        }).then(function(r) { return r.json(); }).then(function(r) {
            if (!r.success) {
                var i = self._pending.indexOf(m);
                if (i >= 0) self._pending.splice(i, 1);
                m.ok = false;
                if (ping) self._pingResult(ping, false);
                repaint();
            }
        }).catch(function() {});
    };

    Nrf24LinkScene.prototype._startPings = function() {
        var self = this;
        clearInterval(this._pingTimer);
        this._pingWait = {};
        this._pingTimer = setInterval(function() {
            if (self._message) return;
            var n = ++self._pingN;
            self._pingWait[n] = Date.now();
            // No pong within 2 s: missed.
            setTimeout(function() { self._pingResult(n, false); repaint(); }, 2000);
            self._send('ping ' + n, true, n);
        }, PING_MS);
    };

    Nrf24LinkScene.prototype.handleInput = function(action) {
        var self = this;
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'edit' && !this._message && typeof TextInputScreen !== 'undefined') {
            this.sceneManager.push(new TextInputScreen({
                displayName: 'Message', title: 'Message (31 characters)', initialText: '',
                onSave: function(text) {
                    text = String(text || '').trim().slice(0, 31);
                    // Sent once the link is open again (it stops while the keyboard shows).
                    if (text) self._queued = text;
                }
            }));
            return true;
        }
        if (action === 'del') {
            this._rangeBtn.toggle();
            if (this._rangeBtn.toggled) { this._pings = []; this._startPings(); }
            else clearInterval(this._pingTimer);
        } else if (action === 'up') {
            this._scroll = Math.min(Math.max(0, this._msgs.length - ROWS), this._scroll + 1);
        } else if (action === 'down') {
            this._scroll = Math.max(0, this._scroll - 1);
        }
        repaint();
    };
    Nrf24LinkScene.prototype.handleTap = function() { return true; };

    Nrf24LinkScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, self = this;
        function text(t, x, y, c) { F.draw(ctx, t, x, y, c || '#000'); }
        function right(t, x, y, c) { text(t, x - F.textWidth(t), y, c); }
        function centred(t, y, c) { text(t, Math.floor((canvas.w - F.textWidth(t)) / 2), y, c); }

        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');
        if (this._message) { centred(this._message, 62); return; }

        // Top line: channel, or the range result.
        if (this._rangeBtn.toggled) {
            var got = this._pings.filter(Boolean).length;
            text('Range: ' + (this._pings.length ? Math.round(got / this._pings.length * 100) + '% arrive' : 'measuring...'), 4, 11);
            right(got + '/' + this._pings.length + ' last ' + WINDOW, 252, 11);
        } else {
            text('Channel 76 (2476 MHz), 250 kbps', 4, 11);
            right(this._msgs.length ? '' : 'say hello!', 252, 11);
        }

        if (!this._msgs.length) {
            centred('Write sends a message to the ESP32', 56);
            centred('It answers from its serial monitor', 70);
        }
        var end = this._msgs.length - this._scroll;
        this._msgs.slice(Math.max(0, end - ROWS), end).forEach(function(m, i) {
            var y = LIST_Y + i * ROW_H;
            if (m.dir === 'out') {
                var mark = m.ok === null ? '...' : m.ok ? 'ok' + (m.retries ? ' (' + m.retries + ')' : '') : 'not sent';
                right(m.text, 252 - F.textWidth(mark) - 6, y);
                right(mark, 252, y, m.ok === false ? '#9c1c00' : '#613708');
            } else {
                text('> ' + m.text, 4, y);
            }
        });
        if (this._scroll) right('more below', 252, 109, '#613708');

        this._writeBtn.render(canvas);
        this._rangeBtn.render(canvas);
    };

    return Nrf24LinkScene;
})();
