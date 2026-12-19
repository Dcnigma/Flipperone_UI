/**
 * Alerts: say so when a saved signal (a .sub in the Sub-GHz folder) is
 * received again, such as a doorbell or a gate remote. Receive only.
 *
 * Watching a file decodes it once (subghz_ctl.py signature) into a
 * signature: the decoded fields that stay the same per button (model, id,
 * cmd, ...), or the code of an unknown signal. The Sensors listener
 * passes every signal it receives to heard(); a match on the same
 * frequency becomes an event, at most one per file per COOLDOWN_MS (one
 * press repeats it).
 *
 * One receiver: listenMhz() lists the frequencies of everything watched
 * (close ones count as one); with more than one the receiver hops between
 * them, staying on one while it has a signal (subghz_ctl.py read). Any frequency the CC1101 receives
 * (BANDS) works; FM (2FSK) recordings do not, the receiver is AM (OOK).
 *
 * opts: { file: where watches and events are kept, dir: the .sub folder, ctl }
 */
var fs = require('fs'), path = require('path');
var execFile = require('child_process').execFile;

// One press sends the signal several times in a row: that counts once.
var COOLDOWN_MS = 3000, MAX_EVENTS = 50, MAIN_MHZ = 433.92, MHZ_SLACK = 0.1;
var BANDS = [[300, 348], [387, 464], [779, 928]];
// Fields that differ from press to press, or are about the reception.
var VOLATILE = ['time', 'repeats', 'mic', 'rssi', 'snr', 'noise', 'freq', 'freq1', 'freq2', 'mod',
                'temperature_C', 'humidity', 'battery_ok', 'counter', 'sequence'];

function signatureOf(res) {
    if (res.decoded && res.decoded.model) {
        var d = {};
        Object.keys(res.decoded).sort().forEach(function(k) {
            if (VOLATILE.indexOf(k) < 0) d[k] = res.decoded[k];
        });
        return 'D:' + JSON.stringify(d);
    }
    if (res.code && (res.bits || 0) >= 12) return 'C:' + res.code;
    return null;
}
function same(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    // An unknown code: the same code with a bit more or less around it.
    if (a.slice(0, 2) === 'C:' && b.slice(0, 2) === 'C:') {
        var x = a.slice(2), y = b.slice(2);
        return Math.min(x.length, y.length) >= 4 && (x.indexOf(y) >= 0 || y.indexOf(x) >= 0);
    }
    return false;
}

module.exports = function(opts) {
    var data = load();          // { watches: { file: { sig, mhz, at } }, events: [], nextId }

    function load() {
        try {
            var d = JSON.parse(fs.readFileSync(opts.file, 'utf8'));
            if (d && d.watches) return d;
        } catch (e) {}
        return { watches: {}, events: [], nextId: 1 };
    }
    function save() {
        try {
            fs.mkdirSync(path.dirname(opts.file), { recursive: true });
            fs.writeFileSync(opts.file + '.tmp', JSON.stringify(data));
            fs.renameSync(opts.file + '.tmp', opts.file);
        } catch (e) { console.warn('[alerts] save: ' + e.message); }
    }
    function validName(f) { return /^[A-Za-z0-9_-]+\.sub$/.test(f || ''); }

    function files() {
        var list = [];
        try { list = fs.readdirSync(opts.dir).filter(validName); } catch (e) {}
        // A watched file that was deleted or renamed: drop it.
        Object.keys(data.watches).forEach(function(f) {
            if (list.indexOf(f) < 0) { delete data.watches[f]; save(); }
        });
        return list.sort(function(a, b) { return a.toLowerCase() < b.toLowerCase() ? -1 : 1; });
    }
    function near(a, b) { return Math.abs(a - b) <= MHZ_SLACK; }
    // Where the receiver should listen for the watched signals, or null.
    function listenMhz() {
        var ws = Object.keys(data.watches).map(function(f) { return data.watches[f]; });
        if (!ws.length) return null;
        var list = [];
        ws.forEach(function(w) {
            var m = near(w.mhz, MAIN_MHZ) ? MAIN_MHZ : w.mhz;
            if (!list.some(function(x) { return near(x, m); })) list.push(m);
        });
        return list.sort(function(a, b) { return a - b; });
    }
    function lastSeen(f) {
        for (var i = data.events.length - 1; i >= 0; i--) if (data.events[i].file === f) return data.events[i];
        return null;
    }

    return {
        active: function() { return Object.keys(data.watches).length > 0; },
        listenMhz: listenMhz,
        // now: the frequencies the receiver listens on (null: not listening).
        state: function(now) {
            return {
                listenMhz: now || listenMhz() || [],
                files: files().map(function(f) {
                    var w = data.watches[f], seen = lastSeen(f);
                    return { file: f, watched: !!w, mhz: w ? w.mhz : null,
                             here: !!w && !!now && now.some(function(m) { return near(w.mhz, m); }),
                             seen: seen ? seen.time : null,
                             count: data.events.filter(function(e) { return e.file === f; }).length };
                }),
                events: data.events.slice(-10).reverse(),
                lastId: data.nextId - 1
            };
        },
        events: function(since) {
            return { lastId: data.nextId - 1, events: data.events.filter(function(e) { return e.id > since; }) };
        },
        // Watch or stop watching a file; cb(error or null).
        watch: function(file, on, cb) {
            if (!validName(file) || !fs.existsSync(path.join(opts.dir, file))) return cb('File not found');
            if (!on) { delete data.watches[file]; save(); return cb(null); }
            execFile('python3', ['-B', opts.ctl, 'signature', path.join(opts.dir, file)], { timeout: 30000 },
                function(err, out) {
                    var res;
                    try { res = JSON.parse(String(out).trim().split('\n').pop()); } catch (e) {}
                    if (!res || res.type !== 'signature') return cb(res && res.text || 'Could not read the file');
                    if (!BANDS.some(function(b) { return res.mhz >= b[0] && res.mhz <= b[1]; })) {
                        return cb('The CC1101 cannot receive ' + res.mhz + ' MHz');
                    }
                    if (/FSK|GFSK|MSK|FM/i.test(res.preset || '')) return cb('FM signals are not supported yet');
                    var sig = signatureOf(res);
                    if (!sig) return cb('Not recognisable: too little in it');
                    data.watches[file] = { sig: sig, mhz: res.mhz, at: Date.now() };
                    save();
                    cb(null);
                });
        },
        clear: function() { data.events = []; save(); },
        // A signal from the listener (subghz_ctl.py read).
        heard: function(sig) {
            var s = signatureOf(sig), now = Date.now();
            if (!s) return;
            Object.keys(data.watches).forEach(function(f) {
                if (sig.mhz && !near(sig.mhz, data.watches[f].mhz)) return;
                if (!same(s, data.watches[f].sig)) return;
                var last = lastSeen(f);
                if (last && now - last.time < COOLDOWN_MS) return;
                data.events.push({ id: data.nextId++, file: f, name: f.replace(/\.sub$/, ''), time: now, rssi: sig.rssi });
                if (data.events.length > MAX_EVENTS) data.events.shift();
                save();
                console.log('[alerts] seen ' + f + ' at ' + sig.rssi + ' dBm');
            });
        }
    };
};
