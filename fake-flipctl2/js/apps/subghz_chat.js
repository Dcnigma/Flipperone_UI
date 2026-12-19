/**
 * SubGhzChatScene: chat with Flipper Zeros over Sub-GHz. On the Flipper
 * Zero's command line (lab.flipper.net/cli, or a terminal on its USB
 * port): "subghz chat 433920000 0". Same radio as its chat: GFSK 9.99 kb
 * on 433.92 MHz (left/right: 433.42 or 434.42); here at about 3 mW, in
 * the EU 433 MHz band only. The Pi shows up as FlipperOne.
 *
 * Looks like a messenger: their messages in light bubbles on the left with
 * the name above, ours in black bubbles on the right with a tick once
 * sent, joined/left in the middle. The antenna at the top sends out waves
 * when a message comes in; next to it who is in the chat.
 *
 * Write (left button) opens the on-screen keyboard; the chat stays open
 * meanwhile, so the Flipper does not see us leave and come back.
 * Up/down scroll by message.
 */
var SubGhzChatScene = (function() {
    var BG = '#ffab3d', LIGHT = '#ffd08f', BROWN = '#824704', RED = '#9c1c00';
    var AREA_TOP = 26, AREA_BOTTOM = 128, LINE = 11, GAP = 4;    // the buttons start at 130
    var TEXT_W = 150, MAX_MSGS = 100, WAVE_MS = 1500;
    var FREQS = [433.42, 433.92, 434.42];
    var ME = 'FlipperOne';

    function repaint() { if (window.requestRender) window.requestRender(); }
    function F() { return HaxrcorpFont16; }

    // Words over lines that fit TEXT_W pixels (a long word is cut).
    function wrap(t) {
        var out = [], line = '';
        t.split(/\s+/).forEach(function(w) {
            while (F().textWidth(w) > TEXT_W) {
                var n = w.length;
                while (n > 1 && F().textWidth(w.slice(0, n)) > TEXT_W) n--;
                if (line) { out.push(line); line = ''; }
                out.push(w.slice(0, n));
                w = w.slice(n);
            }
            var next = line ? line + ' ' + w : w;
            if (F().textWidth(next) > TEXT_W) { out.push(line); line = w; } else line = next;
        });
        if (line || !out.length) out.push(line);
        return out;
    }

    function SubGhzChatScene(sceneManager) {
        this.sceneManager    = sceneManager || null;
        this.displayName     = 'Sub-GHz chat';
        this.breadcrumbTitle = 'Chat';
        this._isApp   = true;
        this._mhz     = 433.92;
        this._message = 'Starting...';
        this._msgs    = [];       // { kind: 'in' | 'me' | 'sys', name, text, lines, ok }
        this._people  = [];       // names seen, in order
        this._scroll  = 0;        // messages up from the newest
        this._typing  = false;
        this._rxAt    = 0;
        this._writeBtn = new UI.MiddleButton('Write', 1, 48, 4, 'edit');
    }

    SubGhzChatScene.prototype.enter = function() {
        this._typing = false;
        if (!this._es) this._open();
        this._timer = setInterval(repaint, 1000);
    };
    SubGhzChatScene.prototype.exit = function() {
        clearInterval(this._timer);
        if (this._typing) return;          // the keyboard: stay in the chat
        if (this._es) { this._es.close(); this._es = null; }
    };
    SubGhzChatScene.prototype._open = function() {
        var self = this;
        if (this._es) this._es.close();
        this._message = 'Starting...';
        var es = this._es = new EventSource('/api/subghz/stream?mode=chat&mhz=' + this._mhz);
        es.onmessage = function(e) {
            if (self._es !== es) return;
            var d;
            try { d = JSON.parse(e.data); } catch (err) { return; }
            if (d.type === 'error') self._message = d.text;
            if (d.type === 'ready') self._message = null;
            if (d.type === 'rx') self._onRx(d.text);
            if (d.type === 'tx') {
                // The oldest of ours still waiting gets the result (the
                // join line the helper sends itself finds none waiting).
                var m = self._msgs.filter(function(x) { return x.kind === 'me' && x.ok === null; })[0];
                if (m) m.ok = d.ok;
            }
            repaint();
        };
        es.onerror = function() { if (self._es === es) { self._message = 'No connection to server'; repaint(); } };
    };

    SubGhzChatScene.prototype._onRx = function(text) {
        var joined = /^(.+) joined chat\.$/.exec(text), left = /^(.+) left chat\.$/.exec(text);
        if (joined || left) {
            var who = (joined || left)[1], i = this._people.indexOf(who);
            if (joined && i < 0) this._people.push(who);
            if (left && i >= 0) this._people.splice(i, 1);
            this._add({ kind: 'sys', text: text });
            return;
        }
        var m = /^([^:]{1,24}): ([\s\S]*)$/.exec(text);
        var name = m ? m[1] : '?', body = m ? m[2] : text;
        if (m && this._people.indexOf(name) < 0) this._people.push(name);
        this._add({ kind: 'in', name: name, text: body });
        this._rxAt = Date.now();
    };
    SubGhzChatScene.prototype._add = function(msg) {
        msg.lines = msg.kind === 'sys' ? [msg.text] : wrap(msg.text);
        this._msgs.push(msg);
        if (this._msgs.length > MAX_MSGS) this._msgs.shift();
        this._scroll = 0;
    };

    SubGhzChatScene.prototype._send = function(text) {
        var msg = { kind: 'me', text: text, ok: null };
        this._add(msg);
        fetch('/api/subghz/chat/send', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text })
        }).then(function(r) { return r.json(); }).then(function(r) {
            if (!r.success) { msg.ok = false; repaint(); }
        }).catch(function() { msg.ok = false; repaint(); });
    };

    SubGhzChatScene.prototype.handleInput = function(action) {
        var self = this;
        if (action === 'back' || action === 'esc') return 'pop';
        if (action === 'edit' && !this._message && typeof TextInputScreen !== 'undefined') {
            this._typing = true;
            this.sceneManager.push(new TextInputScreen({
                displayName: 'Message', title: 'Message to the Flippers', initialText: '',
                onSave: function(text) {
                    text = String(text || '').trim();
                    if (text) self._send(text);
                }
            }));
            return true;
        }
        if (action === 'left' || action === 'right') {
            var i = FREQS.indexOf(this._mhz) + (action === 'left' ? -1 : 1);
            if (i >= 0 && i < FREQS.length) {
                this._mhz = FREQS[i];
                this._people = [];
                this._add({ kind: 'sys', text: 'Now on ' + this._mhz.toFixed(2) + ' MHz' });
                this._open();
            }
        } else if (action === 'up') {
            this._scroll = Math.min(Math.max(0, this._msgs.length - 1), this._scroll + 1);
        } else if (action === 'down') {
            this._scroll = Math.max(0, this._scroll - 1);
        }
        repaint();
    };
    SubGhzChatScene.prototype.handleTap = function() { return true; };

    // The antenna, with waves while a message has just come in.
    function antenna(canvas, x, y, waves) {
        canvas.drawVLine(x + 5, y + 3, 8, '#000');
        canvas.drawRect(x + 4, y + 2, 3, 2, '#000');
        canvas.drawHLine(x + 3, y + 11, 5, '#000');
        if (!waves) return;
        var step = Math.floor(Date.now() / 150) % 3;
        [[2, 1], [0, 2]].forEach(function(w, k) {
            if (k > step) return;
            var d = w[0], h = 2 + k * 2;
            canvas.drawVLine(x + 2 - k * 2, y + 1 + d, h + 1, '#000');
            canvas.drawVLine(x + 8 + k * 2, y + 1 + d, h + 1, '#000');
        });
    }

    // Our tick: sent; dots: on its way; ! : not sent.
    function mark(canvas, ctx, x, y, ok) {
        if (ok === null) {
            var n = Math.floor(Date.now() / 300) % 4;
            for (var i = 0; i < n; i++) canvas.drawRect(x + i * 3, y + 6, 2, 2, BG);
        } else if (ok) {
            [[0, 4], [1, 5], [2, 6], [3, 5], [4, 4], [5, 3], [6, 2], [7, 1]].forEach(function(p) {
                canvas.drawRect(x + p[0], y + p[1], 1, 2, BG);
            });
        } else {
            F().draw(ctx, '!', x + 2, y - 1, '#ff6a4d');
        }
    }

    SubGhzChatScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, f = F(), self = this, now = Date.now();
        function text(t, x, y, c) { f.draw(ctx, t, x, y, c || '#000'); }
        function centred(t, y, c) { text(t, Math.floor((canvas.w - f.textWidth(t)) / 2), y, c); }

        canvas.clear(BG);
        UI.drawStatusBar(canvas, '');
        if (this._message) { centred(this._message, 62); return; }

        // Header: antenna, frequency, who is here.
        var waving = now - this._rxAt < WAVE_MS;
        antenna(canvas, 3, 12, waving);
        text(this._mhz.toFixed(2) + ' MHz', 16, 12);
        var with_ = this._people.length ? 'with ' + this._people.join(', ') : 'waiting for Flippers...';
        while (f.textWidth(with_) > 150 && with_.length > 8) with_ = with_.slice(0, -4) + '...';
        text(with_, 252 - f.textWidth(with_), 12, this._people.length ? '#000' : BROWN);
        canvas.drawHLine(2, 25, 252, BROWN);

        if (!this._msgs.length) {
            centred('On your Flipper Zero\'s command line:', 46, BROWN);
            canvas.drawRoundRect(38, 60, 180, 15, 3, '#000');
            centred('subghz chat ' + Math.round(this._mhz * 1e6) + ' 0', 61, BG);
            centred('Then Write to say hello', 84, BROWN);
            this._writeBtn.render(canvas);
            if (waving) setTimeout(repaint, 150);
            return;
        }

        // Messages from the bottom up, clipped to the area between header and buttons.
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, AREA_TOP, canvas.w, AREA_BOTTOM - AREA_TOP);
        ctx.clip();
        var y = AREA_BOTTOM - 2, pending = false;
        for (var i = this._msgs.length - 1 - this._scroll; i >= 0 && y > AREA_TOP; i--) {
            var m = this._msgs[i], h, w, x;
            if (m.kind === 'sys') {
                h = LINE + 2;
                y -= h;
                var tw = f.textWidth(m.text), cx = Math.floor((canvas.w - tw) / 2);
                canvas.drawHLine(8, y + 6, cx - 14, BROWN);
                canvas.drawHLine(cx + tw + 6, y + 6, 248 - cx - tw - 6, BROWN);
                text(m.text, cx, y, BROWN);
            } else if (m.kind === 'in') {
                w = Math.max(f.textWidth(m.name), Math.max.apply(null, m.lines.map(function(l) { return f.textWidth(l); }))) + 9;
                h = (m.lines.length + 1) * LINE + 4;
                y -= h;
                canvas.drawRoundRect(4, y, w, h, 3, LIGHT);
                canvas.drawRoundFrame(4, y, w, h, 3, '#000');
                // A little tail at the bottom left.
                canvas.drawPixel(3, y + h - 3, '#000'); canvas.drawPixel(2, y + h - 2, '#000');
                text(m.name, 8, y + 1, BROWN);
                m.lines.forEach(function(l, k) { text(l, 8, y + 1 + (k + 1) * LINE); });
            } else {
                w = Math.max.apply(null, m.lines.map(function(l) { return f.textWidth(l); })) + 21;
                h = m.lines.length * LINE + 4;
                y -= h;
                x = 252 - w;
                canvas.drawRoundRect(x, y, w, h, 3, '#000');
                canvas.drawPixel(253, y + h - 3, '#000'); canvas.drawPixel(254, y + h - 2, '#000');
                m.lines.forEach(function(l, k) { text(l, x + 4, y + 1 + k * LINE, BG); });
                mark(canvas, ctx, x + w - 12, y + h - 12, m.ok);
                if (m.ok === null) pending = true;
            }
            y -= GAP;
        }
        ctx.restore();

        if (this._scroll) {
            var more = this._scroll + ' newer below';
            canvas.drawRoundRect(252 - f.textWidth(more) - 6, AREA_BOTTOM - 14, f.textWidth(more) + 6, 13, 3, BROWN);
            text(more, 252 - f.textWidth(more) - 3, AREA_BOTTOM - 14, BG);
        }
        this._writeBtn.render(canvas);
        // Keep animating while waves or dots are showing.
        if (waving || pending) setTimeout(repaint, 150);
    };

    return SubGhzChatScene;
})();
