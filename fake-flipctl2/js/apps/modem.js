/**
 * ModemScene
 *
 * The 4G modem (USB dongle such as the Quectel EC25) through ModemManager:
 * provider, signal, band and data. Says what is missing when it cannot work.
 */
var ModemScene = (function() {
    var TITLE_H = 16;
    function repaint() { if (window.requestRender) window.requestRender(); }
    // Received power of the cell, in words: dBm.
    function rsrpWord(v) { v = parseFloat(v); return isNaN(v) ? '' : v >= -80 ? 'excellent' : v >= -90 ? 'good' : v >= -100 ? 'fair' : 'poor'; }

    var data = null;
    var loading = true;
    var error = false;
    var pollTimer = null;

    function fetchModem() {
        var xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/modem', true);
        xhr.timeout = 2000;
        xhr.onload = function() {
            try { data = JSON.parse(xhr.responseText); error = false; } catch (e) { error = true; }
            loading = false;
            repaint();
        };
        xhr.onerror = function() { error = true; loading = false; };
        xhr.ontimeout = function() { error = true; loading = false; };
        xhr.send();
    }

    function techLabel(techs) {
        if (!techs || !techs.length) return '--';
        var labels = [];
        for (var i = 0; i < techs.length; i++) {
            var t = techs[i].toLowerCase().replace(/[\s-]/g, '');
            if (t === '5gnr') labels.push('5G');
            else if (t === 'lte') labels.push('LTE');
            else if (t === 'umts' || t === 'hspa' || t === 'hsdpa' || t === 'hsupa') labels.push('3G');
            else if (t === 'gsm' || t === 'gprs' || t === 'edge') labels.push('2G');
            else labels.push(t.toUpperCase());
        }
        return labels.join('+');
    }

    function signalBars(pct) {
        if (pct === null || pct === undefined || pct <= 0) return 0;
        if (pct >= 80) return 5;
        if (pct >= 60) return 4;
        if (pct >= 40) return 3;
        if (pct >= 20) return 2;
        return 1;
    }


    function ModemScene() {
        this.displayName = '4G Modem';
        this.breadcrumbTitle = '4G Modem';
    }

    ModemScene.prototype.enter = function() {
        loading = true;
        error = false;
        data = null;
        fetchModem();
        pollTimer = setInterval(fetchModem, 1000);
    };
    ModemScene.prototype.exit = function() {
        clearInterval(pollTimer);
        pollTimer = null;
    };
    ModemScene.prototype.handleInput = function(action) {
        if (action === 'back' || action === 'esc') return 'pop';
    };

    /** What is in the way, or null when the modem can work. */
    function problem(d) {
        if (error) return ['No connection to server'];
        if (loading) return ['Looking for the modem...'];
        if (!d || !d.available) return ['No 4G modem found.', 'Plug in the USB dongle, or share', 'internet from your phone over USB.'];
        if (d.failed === 'sim-missing') return ['No SIM card found.', 'Turn the dongle off, put the', 'SIM card in and plug it in again.'];
        if (d.unlock === 'sim-pin') return ['The SIM card asks for its PIN.', 'Remove the PIN with a phone', 'for now.'];
        if (d.unlock === 'sim-puk') return ['The SIM card is blocked (PUK).', 'Unblock it with a phone.'];
        if (d.failed) return ['The modem does not work:', String(d.failed)];
        return null;
    }
    var STATES = { connected: 'Connected', connecting: 'Connecting...', disconnecting: 'Disconnecting...', registered: 'Not connected',
                   searching: 'Searching...', enabling: 'Starting...', enabled: 'Searching...', disabled: 'Turned off', locked: 'Locked',
                   initializing: 'Starting...' };

    ModemScene.prototype.render = function(canvas) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, d = data, titleY = UI.STATUS_BAR_H, top = titleY + TITLE_H;
        function text(t, x, y, c) { F.draw(ctx, String(t).replace(/[^\x20-\x7e]/g, '?'), x, y, c || '#000'); }
        function right(t, x, y) { text(t, x - F.textWidth(t), y); }

        canvas.clear('#ffab3d');
        UI.drawStatusBar(canvas, '');
        canvas.drawRect(0, titleY, canvas.w, TITLE_H, '#D9D9D9');
        canvas.drawSprite(Icons.modem_4g, 2, titleY + 1, '#000');
        Born2bSportyV2Medium.draw(ctx, '4G Modem', 18, titleY + 1, '#000');

        if (d && !d.available && d.phone && !error) return this._renderPhone(canvas, d.phone);
        var lines = problem(d);
        if (lines) {
            lines.forEach(function(l, i) { text(l, Math.round((canvas.w - F.textWidth(l)) / 2), 52 + i * 14 - (lines.length - 1) * 7); });
            if (d && d.model) right(d.model, 252, titleY + 2);
            return;
        }
        right(STATES[d.state] || d.state || '', 252, titleY + 2);

        // Large signal bars with the percentage under them.
        var bars = signalBars(d.signalQuality);
        for (var i = 0; i < 5; i++) {
            var h = 6 + i * 5, x = 6 + i * 8, y = top + 34 - h;
            if (i < bars) canvas.drawRect(x, y, 6, h, '#000');
            else canvas.drawRoundFrame(x, y, 6, h, 1, '#000');
        }
        var pct = d.signalQuality !== null && d.signalQuality !== undefined ? d.signalQuality + '%' : '--';
        text(pct, 26 - Math.round(F.textWidth(pct) / 2), top + 37);

        var operator = d.operator || (d.state === 'searching' ? 'Looking for a network' : 'No network');
        Born2bSportyV2Medium.draw(ctx, operator.replace(/[^\x20-\x7e]/g, '?'), 54, top + 4, '#000');
        var tech = techLabel(d.accessTech);
        if (tech !== '--') {
            var tw = F.textWidth(tech) + 8;
            canvas.drawRoundRect(250 - tw, top + 5, tw, 13, 2, '#000');
            text(tech, 254 - tw, top + 5, '#ffab3d');
        }
        var sub = [d.rsrp ? d.rsrp.replace(/\s*dBm$/, '') + ' dBm ' + rsrpWord(d.rsrp) : '', d.rsrq ? 'RSRQ ' + d.rsrq : ''].filter(Boolean).join('   ');
        text(sub || 'Signal ' + pct, 54, top + 22);

        canvas.drawRect(0, top + 51, canvas.w, 1, '#824704');
        var rows = [
            ['Band', d.band ? String(d.band).trim() : d.earfcn ? 'EARFCN ' + d.earfcn : '--'],
            ['Cell', (d.tac ? 'TAC ' + d.tac : '') + (d.cellId ? '   ID ' + d.cellId : '') || '--'],
            ['Address', d.ip4 || 'none'],
            ['Data', d.dlMbps !== null && d.dlMbps !== undefined ? 'down ' + d.dlMbps + '   up ' + d.ulMbps + ' Mbit/s' : '--']
        ];
        rows.forEach(function(r, k) {
            text(r[0], 6, top + 54 + k * 12);
            text(r[1], 60, top + 54 + k * 12);
        });
        if (d.model) right(d.model.slice(0, 24), 252, top + 54 + 36);
    };

    /** No dongle, but a phone shares its internet over USB. */
    ModemScene.prototype._renderPhone = function(canvas, p) {
        var ctx = canvas.ctx, F = HaxrcorpFont16, titleY = UI.STATUS_BAR_H, top = titleY + TITLE_H;
        function text(t, x, y) { F.draw(ctx, t, x, y, '#000'); }
        var state = !p.link ? 'Waiting...' : !p.ip ? 'Getting address...' : 'Connected';
        text(state, 252 - F.textWidth(state), titleY + 2);
        // A phone outline
        canvas.drawRoundFrame(10, top + 6, 22, 38, 2, '#000');
        canvas.drawRect(18, top + 9, 6, 1, '#000');
        canvas.drawRoundFrame(18, top + 38, 6, 4, 1, '#000');
        Born2bSportyV2Medium.draw(ctx, p.kind, 44, top + 4, '#000');
        if (!p.ip) {
            var hint = p.kind === 'iPhone' ? ['Unlock it and tap Trust.', 'Personal Hotspot must be on.'] : ['Turn on USB tethering.'];
            hint.forEach(function(l, i) { text(l, 44, top + 22 + i * 12); });
            return;
        }
        text(p.internet ? 'Internet goes through it' : 'Standby: another connection goes first', 44, top + 22);
        canvas.drawRect(0, top + 51, canvas.w, 1, '#824704');
        [['Address', p.ip], ['Router', p.gateway || '--'], ['Device', p.dev],
         ['Data', p.dlMbps !== null && p.dlMbps !== undefined ? 'down ' + p.dlMbps + '   up ' + p.ulMbps + ' Mbit/s' : '--']].forEach(function(r, k) {
            text(r[0], 6, top + 54 + k * 12);
            text(r[1], 60, top + 54 + k * 12);
        });
    };

    return ModemScene;
})();
