/**
 * Wi-Fi monitor. 2.4 GHz: wifi_mon.py with a USB adapter in monitor mode.
 * 5 GHz (and everything, without such an adapter): normal scans with the
 * built-in Wi-Fi, which stays connected. Those show networks, not devices
 * or attacks. Runs while state() is being polled.
 */
var path = require('path');
var childProcess = require('child_process'), spawn = childProcess.spawn;
var parseScan = require('./wardrive').parseScan;

var IDLE_MS = 5000, RETRY_MS = 5000;
var SCAN_FIRST_MS = 5000, SCAN_MS = 30000;   // quick until the first result
var SCANNED_KEEP_MS = 100000;
var MAX_ALERTS = 30;

module.exports = function(opts) {
    var scanner = opts.scanner || 'wlan0';
    var child = null, idle = null, retryAt = 0, scanTimer = null, running = false;
    var live = null, error = null, channel = null;
    var scanned = new Map();      // address -> network from a normal scan
    var log = [], session = 0;    // alerts, also of earlier visits

    function scan() {
        childProcess.execFile('iw', ['dev', scanner, 'scan'], { timeout: 15000, maxBuffer: 16 << 20 }, function(err, out) {
            if (!running) return;
            var now = Date.now();
            if (!err) {
                parseScan(out).forEach(function(n) { n.seen = now - n.age; scanned.set(n.mac, n); });
            }
            scanTimer = setTimeout(scan, err ? SCAN_FIRST_MS : SCAN_MS);
        });
    }
    function listen() {
        if (child || Date.now() < retryAt) return;
        var buf = '', me = ++session, c = child = spawn('python3', ['-B', path.join(__dirname, 'wifi_mon.py')],
            { stdio: ['pipe', 'pipe', 'pipe'] });
        channel = null;
        c.stdin.on('error', function() {});
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', function(d) {
            if (child !== c) return;
            var lines = (buf + d).split('\n');
            buf = lines.pop();
            lines.forEach(function(l) {
                try { live = JSON.parse(l); } catch (e) { return; }
                if (live.adapter) error = null;
                (live.alerts || []).forEach(function(a) {
                    var old = log.filter(function(x) { return x.session === me && x.kind === a.kind && x.first === a.first; })[0];
                    if (old) Object.assign(old, a);
                    else log.unshift(Object.assign({ session: me }, a));
                });
                log.sort(function(a, b) { return b.last - a.last; });
                log.length = Math.min(log.length, MAX_ALERTS);
            });
        });
        var last = '';
        c.stderr.on('data', function(d) { last = String(d).trim(); console.warn('[wifi monitor] ' + last); });
        function ended() {
            if (child !== c) return;
            child = live = null;
            error = 'Monitor adapter stopped';
            retryAt = Date.now() + RETRY_MS;
        }
        c.on('exit', ended);
        c.on('error', ended);
    }
    function stop() {
        running = false;
        clearTimeout(scanTimer);
        var c = child;
        child = live = error = null;
        if (c) c.kill('SIGTERM');   // puts the adapter back to normal
    }

    return {
        // stay: channel to keep listening on, or 0 for all
        state: function(stay) {
            clearTimeout(idle);
            idle = setTimeout(stop, IDLE_MS);
            if (!running) { running = true; scan(); }
            // Plugged in later: look again now and then.
            if (child && live && live.adapter === null) {
                var c = child;
                child = null;
                c.kill();
                retryAt = Date.now() + RETRY_MS;
            }
            listen();
            if (child && live && stay !== channel) {
                channel = stay;
                child.stdin.write((stay || '') + '\n');
            }

            var now = Date.now(), monitor = !!(live && live.adapter), seen = {};
            var networks = monitor ? live.networks.slice() : [];
            networks.forEach(function(n) { seen[n.mac] = true; });
            scanned.forEach(function(n, mac) {
                if (now - n.seen > SCANNED_KEEP_MS) { scanned.delete(mac); return; }
                if (seen[mac]) return;
                networks.push({ mac: mac, ssid: n.ssid, channel: n.channel, rssi: n.rssi, security: n.security,
                                load: n.load, stations: n.stations, age: Math.round((now - n.seen) / 1000),
                                maker: '', clients: null });
            });
            return { monitor: monitor, starting: !live && !error, channel: monitor ? live.channel : null,
                     stay: monitor ? live.stay : null, error: error, networks: networks,
                     alerts: log, now: now / 1000 };
        }
    };
};
