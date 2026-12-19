/**
 * Wi-Fi channel advice: which 2.4 GHz channel (1, 6 or 11, the three that
 * do not overlap) is quietest here. Receive only.
 *
 * start() measures for MEASURE_MS with the nRF24 (nrf24_ctl.py: per sweep,
 * which of the 126 channels had a signal) and asks NetworkManager which
 * networks are on which channel and how strong. Each candidate gets a
 * score from both: how busy its 20 MHz were, plus the networks that
 * overlap it, weighted by strength and overlap. Lowest score is best.
 * The network this device is connected to counts as "yours": it is not a
 * neighbour, and the advice says whether to move it.
 *
 * opts: { ctl: nrf24_ctl.py, busy(): the nRF24 is in use elsewhere }
 */
var spawn = require('child_process').spawn;
var execFile = require('child_process').execFile;

var MEASURE_MS = 60000, N = 126, CANDIDATES = [1, 6, 11];

module.exports = function(opts) {
    var child = null;
    var st = { state: 'idle' };

    function mhz(ch) { return 2407 + ch * 5; }

    // nmcli -t: fields split on ':', with '\:' inside a field.
    function networks(cb) {
        execFile('nmcli', ['-t', '-f', 'IN-USE,SSID,BSSID,CHAN,SIGNAL', 'dev', 'wifi', 'list', '--rescan', 'auto'],
            { timeout: 20000 }, function(err, out) {
                var nets = [];
                String(out || '').split('\n').forEach(function(line) {
                    if (!line) return;
                    var p = line.replace(/\\:/g, '\x01').split(':').map(function(x) { return x.replace(/\x01/g, ':'); });
                    // BSSID itself has 5 escaped colons, already restored above.
                    var chan = parseInt(p[3], 10), sig = parseInt(p[4], 10);
                    if (p[0] === '*' && chan > 14) { st.mine5 = { ssid: p[1], chan: chan }; return; }
                    if (!(chan >= 1 && chan <= 14)) return;      // 2.4 GHz only
                    nets.push({ mine: p[0] === '*', ssid: p[1] || '(hidden)', bssid: p[2], chan: chan, signal: sig || 0 });
                });
                nets.sort(function(a, b) { return b.signal - a.signal; });
                cb(nets);
            });
    }

    function score() {
        var share = st.hits.map(function(h) { return st.sweeps ? h / st.sweeps : 0; });
        var cands = CANDIDATES.map(function(c) {
            var lo = mhz(c) - 11 - 2400, hi = mhz(c) + 11 - 2400, sum = 0, n = 0;
            for (var i = Math.max(0, lo); i <= Math.min(N - 1, hi); i++) { sum += share[i]; n++; }
            var busy = n ? sum / n : 0;
            var load = 0, count = 0;
            st.networks.forEach(function(w) {
                if (w.mine) return;
                var d = Math.abs(w.chan - c);
                if (d >= 5) return;                   // no overlap
                load += (1 - d / 5) * w.signal / 100;
                count++;
            });
            return { ch: c, busy: Math.round(busy * 1000) / 10, networks: count,
                     score: Math.round((busy * 100 + load * 10) * 10) / 10 };
        });
        var best = cands.slice().sort(function(a, b) { return a.score - b.score; })[0];
        var mine = st.networks.filter(function(w) { return w.mine; })[0] || null;
        st.result = { candidates: cands, best: best.ch, mine: mine ? { ssid: mine.ssid, chan: mine.chan } : null,
                      mine5: mine ? null : (st.mine5 || null) };
    }

    function finish() {
        var c = child;
        child = null;
        if (c) c.kill('SIGTERM');
        if (st.state !== 'measuring') return;
        networks(function(nets) {
            // Keep the first scan's networks too: a network may answer only once.
            var seen = {};
            st.networks.concat(nets).forEach(function(w) {
                var k = w.bssid || w.ssid;
                if (!seen[k] || w.signal > seen[k].signal) seen[k] = w;
            });
            st.networks = Object.keys(seen).map(function(k) { return seen[k]; })
                .sort(function(a, b) { return b.signal - a.signal; });
            score();
            st.state = 'done';
        });
    }

    function start() {
        if (child) return { success: true };
        if (opts.busy()) return { success: false, error: 'Close the 2.4 GHz scanner first' };
        st = { state: 'measuring', started: Date.now(), sweeps: 0, hits: new Array(N).fill(0), networks: [] };
        networks(function(nets) { if (st.state === 'measuring') st.networks = nets; });
        var c = child = spawn('python3', ['-u', opts.ctl], { stdio: ['ignore', 'pipe', 'pipe'] });
        var buf = '';
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', function(chunk) {
            var lines = (buf + chunk).split('\n');
            buf = lines.pop();
            lines.forEach(function(l) {
                var m;
                try { m = JSON.parse(l); } catch (e) { return; }
                if (m.type === 'error') { st = { state: 'error', error: m.text }; finish(); }
                if (m.type === 'sweep' && m.hits.length === N) {
                    st.sweeps++;
                    for (var i = 0; i < N; i++) if (m.hits.charCodeAt(i) === 49) st.hits[i]++;
                }
            });
        });
        c.stderr.on('data', function(d) { console.warn('[wifi-channel] ' + String(d).trim().slice(0, 300)); });
        c.on('exit', function() {
            if (child === c) { child = null; if (st.state === 'measuring') finish(); }
        });
        setTimeout(function() { if (child === c) finish(); }, MEASURE_MS);
        return { success: true };
    }

    return {
        running: function() { return !!child; },
        start: start,
        stop: function() { if (child) { st = { state: 'idle' }; var c = child; child = null; c.kill('SIGTERM'); } },
        state: function() {
            var out = { state: st.state, error: st.error || null, total: MEASURE_MS };
            if (st.state === 'measuring' || st.state === 'done') {
                out.elapsed = Math.min(MEASURE_MS, Date.now() - st.started);
                out.sweeps = st.sweeps;
                out.share = st.hits.map(function(h) { return st.sweeps ? Math.round(h / st.sweeps * 1000) / 1000 : 0; });
                out.networks = st.networks;
                out.result = st.result || null;
            }
            return out;
        }
    };
};
