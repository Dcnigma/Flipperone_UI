/**
 * Satellites: what the GPS receiver hears, from gpsd, while state() is polled.
 *
 * While searching, a receiver lists satellites with a weak "signal" that is
 * mostly noise. Only those with a known place in the sky count as in view.
 */
var net = require('net');

var IDLE_MS = 5000, RETRY_MS = 3000, FRESH_MS = 5000;
var SYSTEMS = { 0: 'GPS', 1: 'SBAS', 2: 'Galileo', 3: 'BeiDou', 5: 'QZSS', 6: 'GLONASS' };

// opts: { gpsdPort }
module.exports = function(opts) {
    var sock = null, idle = null, retry = null, running = false;
    var connected, device, sats, skyAt, fix, fixAt, searching;
    function clear() {
        connected = device = false;
        sats = []; skyAt = 0; fix = null; fixAt = 0; searching = null;
    }
    clear();

    function onMessage(m) {
        if (m.class === 'DEVICES') device = m.devices.length > 0;
        if (m.class === 'DEVICE') device = !!m.activated;
        // Some SKY messages have only the accuracy figures.
        if (m.class === 'SKY' && m.satellites) {
            skyAt = Date.now();
            sats = m.satellites.map(function(s) {
                return { id: s.svid || s.PRN, system: SYSTEMS[s.gnssid] || 'Other', used: !!s.used, signal: Math.round(s.ss || 0),
                         el: typeof s.el === 'number' ? s.el : null, az: typeof s.az === 'number' ? s.az : null };
            });
        }
        if (m.class !== 'TPV') return;
        device = true;
        if (m.mode >= 2 && typeof m.lat === 'number' && typeof m.lon === 'number') {
            fixAt = Date.now();
            searching = null;
            fix = { mode: m.mode, lat: m.lat, lon: m.lon, alt: m.altMSL !== undefined ? m.altMSL : m.alt,
                    acc: typeof m.eph === 'number' ? m.eph : null, speed: m.speed || 0, track: m.track, time: m.time || null };
        } else if (!searching) searching = Date.now();
    }
    function connect() {
        if (sock || !running) return;
        var buf = '', s = sock = net.connect(opts.gpsdPort || 2947, '127.0.0.1');
        s.setEncoding('utf8');
        s.on('connect', function() {
            connected = true;
            s.write('?WATCH={"enable":true,"json":true};\n');
        });
        s.on('data', function(d) {
            var lines = (buf + d).split('\n');
            buf = lines.pop();
            lines.forEach(function(l) { try { onMessage(JSON.parse(l)); } catch (e) {} });
        });
        s.on('error', function() {});
        s.on('close', function() {
            if (sock !== s) return;
            sock = null;
            clear();
            if (running) retry = setTimeout(function() { retry = null; connect(); }, RETRY_MS);
        });
    }
    function stop() {
        running = false;
        clearTimeout(retry);
        retry = null;
        var s = sock;
        sock = null;
        if (s) s.destroy();
        clear();
    }

    return {
        state: function() {
            clearTimeout(idle);
            idle = setTimeout(stop, IDLE_MS);
            running = true;
            if (!sock && !retry) connect();
            var now = Date.now();
            return {
                connected: connected, device: device,
                satellites: now - skyAt < FRESH_MS ? sats : [],
                fix: fix && now - fixAt < FRESH_MS ? fix : null,
                searching: searching ? Math.round((now - searching) / 1000) : null
            };
        }
    };
};
