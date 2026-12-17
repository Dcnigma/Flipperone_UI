/**
 * Wardriving: passive Wi-Fi scans tagged with GPS positions.
 *
 * Wi-Fi: repeated `iw scan`, so no monitor mode needed, with a USB adapter,
 * the built-in one or both. GPS: gpsd on localhost. Log: WiGLE CSV,
 * one row per network when first seen and again after every MOVE_M metres.
 * Only names, settings and signal levels of access points are recorded, and
 * networks that opted out (_nomap / _optout) are left out.
 *
 * GPS and scanning run while logging or while state() is being polled.
 */
var fs = require('fs'), net = require('net'), path = require('path');
var execFile = require('child_process').execFile;

var IDLE_MS      = 5000;    // no polls for this long: stop, unless logging
var SCAN_GAP_MS  = 500;
var FIX_MAX_MS   = 3000;    // a position must be this close in time
var ACC_MAX_M    = 50;      // save nothing while the position is less accurate
var SEEN_MAX_MS  = 5000;    // ignore results the driver cached earlier
var LIST_MS      = 15000;   // how long a network stays in the live list
var MOVE_M       = 20;
var TRACK_M      = 5;
var MAP_POINTS   = 400;
var ZYDAS_OFFSET = 97;      // see wifi_mon.py
var KINDS = ['usb', 'builtin'], CHOICES = ['both'].concat(KINDS);
var CSV_HEAD = 'WigleWifi-1.6,appRelease=1.0,model=RaspberryPi4,release=1.0,device=flipper-one-pi,'
    + 'display=none,board=none,brand=DIY,star=Sol,body=3,subBody=0\n'
    + 'MAC,SSID,AuthMode,FirstSeen,Channel,Frequency,RSSI,CurrentLatitude,CurrentLongitude,'
    + 'AltitudeMeters,AccuracyMeters,RCOIs,MfgrId,Type\n';

function channel(mhz) {
    if (mhz === 2484) return 14;
    if (mhz < 2484) return Math.round((mhz - 2407) / 5);
    if (mhz >= 5955) return Math.round((mhz - 5950) / 5);
    return Math.round((mhz - 5000) / 5);
}
// iw prints bytes outside printable ASCII as \xNN.
function decodeSsid(s) {
    var bytes = [];
    for (var i = 0; i < s.length; i++) {
        var m = s[i] === '\\' && /^\\x([0-9a-f]{2})/i.exec(s.substr(i, 4));
        if (m) { bytes.push(parseInt(m[1], 16)); i += 3; }
        else if (s[i] === '\\' && s[i + 1] === '\\') { bytes.push(92); i++; }
        else Buffer.from(s[i], 'utf8').forEach(function(b) { bytes.push(b); });
    }
    return Buffer.from(bytes).toString('utf8').replace(/[\x00-\x1f\x7f]/g, '');
}
function security(block) {
    var tags = [], name = 'Open';
    function section(title) {
        var m = new RegExp('^\\t' + title + ':[^\\n]*\\n(?:\\t\\t[^\\n]*\\n?)*', 'm').exec(block);
        return m && m[0];
    }
    var rsn = section('RSN'), wpa = section('WPA');
    function auth(s) { return (/Authentication suites: (.*)/.exec(s) || ['', ''])[1]; }
    function cipher(s) { return /Pairwise ciphers:.*(CCMP|GCMP)/.test(s) ? 'CCMP' : 'TKIP'; }
    if (wpa) {
        tags.push('WPA-' + (/802\.1X/.test(auth(wpa)) ? 'EAP' : 'PSK') + '-' + cipher(wpa));
        name = 'WPA';
    }
    if (rsn) {
        var a = auth(rsn), c = cipher(rsn);
        if (/PSK/.test(a)) { tags.push('WPA2-PSK-' + c); name = 'WPA2'; }
        if (/802\.1X/.test(a)) { tags.push('WPA2-EAP-' + c); name = 'WPA2'; }
        if (/SAE/.test(a)) { tags.push('WPA3-SAE-' + c); name = 'WPA3'; }
        if (/OWE/.test(a)) { tags.push('WPA3-OWE-' + c); name = 'OWE'; }
        if (!tags.length) { tags.push('WPA2'); name = 'WPA2'; }
    }
    if (!tags.length && /capability:.*Privacy/.test(block)) { tags.push('WEP'); name = 'WEP'; }
    return { name: name, auth: tags.concat('ESS').map(function(t) { return '[' + t + ']'; }).join('') };
}
function parseScan(text) {
    return text.split(/^(?=BSS [0-9a-f:]{17})/m).map(function(b) {
        var mac = /^BSS ([0-9a-f:]{17})/.exec(b), freq = /^\tfreq: (\d+)/m.exec(b);
        var sig = /^\tsignal: (-?[\d.]+)/m.exec(b);
        // Without an SSID line (hidden networks have an empty one) the driver
        // returned no details, and the security would be a guess.
        var ssid = /^\tSSID:(?: (.*))?$/m.exec(b);
        if (!mac || !freq || !sig || !ssid) return null;
        var age = /^\tlast seen: (\d+) ms ago/m.exec(b);
        // ZyDAS adapters use their own scale and call it dBm.
        var rssi = +sig[1] >= 0 ? +sig[1] - ZYDAS_OFFSET : +sig[1];
        var sec = security(b);
        var stations = /^\t\t \* station count: (\d+)/m.exec(b), load = /^\t\t \* channel utilisation: (\d+)\/255/m.exec(b);
        return {
            mac: mac[1], ssid: decodeSsid(ssid[1] || ''), freq: +freq[1],
            channel: channel(+freq[1]), rssi: Math.round(rssi),
            security: sec.name, auth: sec.auth, age: age ? +age[1] : 0,
            stations: stations ? +stations[1] : null, load: load ? Math.round(load[1] / 2.55) : null
        };
    }).filter(Boolean);
}
// Metres between two points; fine for short distances.
function distance(a, b) {
    var k = Math.PI / 180 * 6371000;
    var x = (b.lon - a.lon) * k * Math.cos((a.lat + b.lat) / 2 * Math.PI / 180);
    var y = (b.lat - a.lat) * k;
    return Math.sqrt(x * x + y * y);
}
// Unknown accuracy counts as bad: with a real position gpsd reports it.
function accurate(fix) { return fix.acc !== null && fix.acc <= ACC_MAX_M; }
function csvText(s) { return /[",]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
function csvRow(n, fix) {
    return [n.mac, csvText(n.ssid), n.auth, fix.utc.replace('T', ' ').slice(0, 19), n.channel, n.freq,
        n.rssi, fix.lat.toFixed(7), fix.lon.toFixed(7), Math.round(fix.alt || 0),
        fix.acc === null ? '' : fix.acc.toFixed(1), '', '', 'WIFI'].join(',') + '\n';
}

// opts: { dir, owner (user name), gpsdPort }
module.exports = function(opts) {
    var logging = false, lastPoll = 0, running = false;
    var networks, savedCount, track, file, startedAt, fileError;
    var fixes = [], gps = { connected: false, device: false, sats: 0, inView: 0 };
    var sock = null, gpsRetry = null, run = 0;
    var adapters = { usb: { name: null, error: null }, builtin: { name: null, error: null } };
    var settings = path.join(opts.dir, 'settings.json'), choice = 'both';
    try {
        var stored = JSON.parse(fs.readFileSync(settings, 'utf8')).adapter;
        if (CHOICES.indexOf(stored) >= 0) choice = stored;
    } catch (e) {}
    function reset() {
        networks = new Map(); savedCount = 0; track = []; file = null; startedAt = null; fileError = null;
    }
    reset();

    function wanted() { return logging || Date.now() - lastPoll < IDLE_MS; }

    // ── GPS ──
    function connectGps() {
        if (sock || !running) return;
        var buf = '', s = sock = net.connect(opts.gpsdPort || 2947, '127.0.0.1');
        s.setEncoding('utf8');
        s.on('connect', function() {
            gps.connected = true;
            s.write('?WATCH={"enable":true,"json":true};\n');
        });
        s.on('data', function(d) {
            buf += d;
            var lines = buf.split('\n');
            buf = lines.pop();
            lines.forEach(function(l) {
                try { onGps(JSON.parse(l)); } catch (e) {}
            });
        });
        s.on('error', function() {});
        s.on('close', function() {
            if (sock !== s) return;
            sock = null;
            gps = { connected: false, device: false, sats: 0, inView: 0 };
            clearTimeout(gpsRetry);
            gpsRetry = setTimeout(connectGps, 3000);
        });
    }
    function onGps(m) {
        if (m.class === 'DEVICES') gps.device = m.devices.length > 0;
        if (m.class === 'DEVICE') gps.device = !!m.activated;
        if (m.class === 'SKY' && (m.uSat !== undefined || m.satellites)) {
            gps.sats = m.uSat !== undefined ? m.uSat
                : m.satellites.filter(function(x) { return x.used; }).length;
            // Without a place in the sky it is mostly noise.
            if (m.satellites) gps.inView = m.satellites.filter(function(x) { return typeof x.el === 'number'; }).length;
        }
        if (m.class !== 'TPV') return;
        gps.device = true;
        if (!(m.mode >= 2) || typeof m.lat !== 'number' || typeof m.lon !== 'number') return;
        var fix = {
            at: Date.now(), lat: m.lat, lon: m.lon, mode: m.mode,
            alt: m.altMSL !== undefined ? m.altMSL : m.alt,
            acc: typeof m.eph === 'number' ? m.eph : null, speed: m.speed || 0,
            // GPS time: the Pi has no clock battery.
            utc: m.time || new Date().toISOString()
        };
        fixes.push(fix);
        if (fixes.length > 60) fixes.shift();
        if (logging && accurate(fix) && (!track.length || distance(track[track.length - 1], fix) >= TRACK_M)) {
            track.push({ lat: fix.lat, lon: fix.lon });
        }
    }
    function fixAt(time) {
        var best = null;
        fixes.forEach(function(f) {
            if (!best || Math.abs(f.at - time) < Math.abs(best.at - time)) best = f;
        });
        return best && Math.abs(best.at - time) <= FIX_MAX_MS ? best : null;
    }

    // ── Wi-Fi ──
    // First usable adapter of a kind ('usb' or 'builtin'), or null.
    function findAdapter(kind) {
        var base = '/sys/class/net/';
        try {
            return fs.readdirSync(base).filter(function(n) {
                // type 1 = normal mode; monitor interfaces cannot scan
                return fs.existsSync(base + n + '/phy80211')
                    && fs.readFileSync(base + n + '/type', 'utf8').trim() === '1'
                    && /\/usb\d/.test(fs.realpathSync(base + n + '/device')) === (kind === 'usb');
            }).sort()[0] || null;
        } catch (e) { return null; }
    }
    // One loop per kind, so both scan at the same time and can be plugged in later.
    function scanLoop(kind, me) {
        if (me !== run) return;
        if (!wanted()) return stop();
        function again(ms) { setTimeout(scanLoop, ms, kind, me); }
        var a = adapters[kind];
        a.name = findAdapter(kind);
        if (!a.name || (choice !== 'both' && choice !== kind)) { a.error = null; return again(1000); }
        execFile('iw', ['dev', a.name, 'scan'], { timeout: 15000, maxBuffer: 16 << 20 }, function(err, out, stderr) {
            if (me !== run) return;
            if (err) {
                // Busy: another program is scanning. Just try again.
                if (/-16/.test(stderr)) return again(1000);
                a.error = /-100/.test(stderr) ? 'Wi-Fi is off' : 'Wi-Fi scan failed';
                return again(3000);
            }
            a.error = null;
            onScan(parseScan(out), kind);
            again(SCAN_GAP_MS);
        });
    }
    // Only a problem when no chosen adapter works.
    function scanError() {
        var used = KINDS.filter(function(k) { return choice === 'both' || choice === k; });
        var found = used.filter(function(k) { return adapters[k].name; });
        if (!found.length) return choice === 'usb' ? 'USB Wi-Fi adapter not found' : 'No Wi-Fi adapter';
        return found.every(function(k) { return adapters[k].error; }) ? adapters[found[0]].error : null;
    }
    function onScan(list, kind) {
        var now = Date.now(), rows = [], done = [];
        list.forEach(function(r) {
            if (r.age > SEEN_MAX_MS) return;
            var n = networks.get(r.mac);
            if (!n) networks.set(r.mac, n = { saved: false, best: -999, pos: null, last: null });
            n.mac = r.mac; n.ssid = r.ssid || n.ssid || ''; n.security = r.security;
            // Heard by both adapters: show the stronger signal.
            n.rssi = n.kind && n.kind !== kind && now - n.seen < SEEN_MAX_MS && n.rssi > r.rssi ? n.rssi : r.rssi;
            if (n.rssi === r.rssi) n.kind = kind;
            n.channel = r.channel; n.seen = now - r.age;
            if (!logging || /_nomap$|_optout/i.test(r.ssid)) return;
            var fix = fixAt(n.seen);
            if (!fix || !accurate(fix) || (n.last && distance(n.last, fix) < MOVE_M)) return;
            rows.push(csvRow(r, fix));
            done.push({ n: n, fix: fix, rssi: r.rssi });
        });
        if (!rows.length || !write(rows.join(''), done[0].fix)) return;
        done.forEach(function(d) {
            d.n.last = d.fix;
            if (!d.n.saved) { d.n.saved = true; savedCount++; }
            if (d.rssi > d.n.best) { d.n.best = d.rssi; d.n.pos = d.fix; }
        });
    }
    function write(text, fix) {
        try {
            if (!file) {
                fs.mkdirSync(opts.dir, { recursive: true });
                var name = 'wardrive_' + fix.utc.slice(0, 19).replace('T', '_').replace(/:/g, '-') + '.csv';
                file = path.join(opts.dir, name);
                if (!fs.existsSync(file)) fs.writeFileSync(file, CSV_HEAD);
                // The server runs as root; let the desktop user own the logs.
                try {
                    var own = fs.statSync('/home/' + opts.owner);
                    fs.chownSync(opts.dir, own.uid, own.gid);
                    fs.chownSync(file, own.uid, own.gid);
                } catch (e) {}
            }
            fs.appendFileSync(file, text);
            fileError = null;
            return true;
        } catch (e) { fileError = 'Cannot save: ' + e.code; return false; }
    }

    function start() {
        if (running) return;
        running = true;
        connectGps();
        run++;
        KINDS.forEach(function(k) {
            adapters[k].name = findAdapter(k);
            scanLoop(k, run);
        });
    }
    function stop() {
        running = false;
        run++;      // ends the scan loops
        clearTimeout(gpsRetry);
        var s = sock;
        sock = null;
        if (s) s.destroy();
        fixes = [];
        gps = { connected: false, device: false, sats: 0, inView: 0 };
    }

    return {
        setAdapter: function(which) {
            if (CHOICES.indexOf(which) < 0) return false;
            choice = which;
            try {
                fs.mkdirSync(opts.dir, { recursive: true });
                fs.writeFileSync(settings, JSON.stringify({ adapter: choice }));
            } catch (e) { console.warn('[wardrive] cannot save the adapter choice: ' + e.code); }
            return true;
        },
        setLogging: function(on) {
            if (on && !logging) { reset(); startedAt = Date.now(); }
            logging = !!on;
            lastPoll = Date.now();
            start();
        },
        state: function(withMap) {
            lastPoll = Date.now();
            start();
            var now = Date.now(), fix = fixes[fixes.length - 1], live = [], open = 0;
            if (fix && now - fix.at > FIX_MAX_MS) fix = null;
            networks.forEach(function(n) {
                if (n.security === 'Open') open++;
                if (now - n.seen < LIST_MS) {
                    live.push({ ssid: n.ssid, security: n.security, channel: n.channel,
                                rssi: n.rssi, saved: n.saved });
                }
            });
            live.sort(function(a, b) { return b.rssi - a.rssi; });
            var r = {
                logging: logging, seen: networks.size, saved: savedCount, open: open, networks: live,
                seconds: startedAt && logging ? Math.round((now - startedAt) / 1000) : 0,
                file: file && path.basename(file), error: fileError || scanError(),
                adapter: choice, usb: !!adapters.usb.name, builtin: !!adapters.builtin.name,
                gps: {
                    connected: gps.connected, device: gps.device, sats: gps.sats, inView: gps.inView,
                    fix: fix ? { lat: fix.lat, lon: fix.lon, mode: fix.mode, acc: fix.acc, speed: fix.speed, good: accurate(fix) } : null
                }
            };
            if (withMap) {
                var step = Math.ceil(track.length / MAP_POINTS) || 1;
                r.track = track.filter(function(p, i) { return i % step === 0 || i === track.length - 1; });
                r.points = [];
                networks.forEach(function(n) { if (n.pos) r.points.push({ lat: n.pos.lat, lon: n.pos.lon }); });
            }
            return r;
        }
    };
};
module.exports.parseScan = parseScan;
