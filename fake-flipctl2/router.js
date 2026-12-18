/**
 * Router mode: shares this device's internet over a Wi-Fi access point and
 * chosen Ethernet ports. router_ctl.py does the work and stays running until
 * stopped, also after leaving the app. It ends with this server.
 *
 * Settings, with the Wi-Fi password, live in /var/lib/flipper-ui/router.json
 * (root, 0600).
 */
var fs = require('fs'), path = require('path'), crypto = require('crypto');
var childProcess = require('child_process'), spawn = childProcess.spawn;
var SCRIPT = path.join(__dirname, 'router_ctl.py');
var SETTINGS = '/var/lib/flipper-ui/router.json';

/** candidates(): Ethernet adapters as the bridge lists them. */
module.exports = function(options) {
    var candidates = options.candidates;
    var child = null, state = null, startedAt = null, error = null, again = false;

    // Left over when the server was killed.
    if (fs.existsSync('/sys/class/net/frt0') || fs.existsSync('/run/systemd/network/05-flipper-router.network')) clean();
    function clean() {
        childProcess.execFile('python3', ['-B', SCRIPT, 'clean'], function() {});
    }

    function password() {
        var letters = 'abcdefghjkmnpqrstuvwxyz23456789', out = '';
        crypto.randomBytes(10).forEach(function(b) { out += letters[b % letters.length]; });
        return out;
    }
    /** Saved settings; the first time a new Wi-Fi password and every USB Ethernet port. */
    function settings() {
        var s = null;
        try { s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch (e) {}
        if (s && s.ssid && s.password) return s;
        s = {
            ssid: 'Flipper One', password: password(), wifi: true, country: '',
            ports: candidates().filter(function(p) { return p.usb && !p.own; }).map(function(p) { return p.name; })
        };
        save(s);
        return s;
    }
    function save(s) {
        fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
        fs.writeFileSync(SETTINGS + '.new', JSON.stringify(s) + '\n', { mode: 0o600 });
        fs.renameSync(SETTINGS + '.new', SETTINGS);
    }

    function start() {
        if (child) return;
        error = null;
        startedAt = Date.now();
        var buf = '', c = child = spawn('python3', ['-B', SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] });
        c.stdin.on('error', function() {});
        c.stdin.write(JSON.stringify(settings()) + '\n');      // stdin stays open: closing it stops the router
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', function(d) {
            if (child !== c) return;
            var lines = (buf + d).split('\n');
            buf = lines.pop();
            lines.forEach(function(l) { try { state = JSON.parse(l); } catch (e) {} });
        });
        c.stderr.on('data', function(d) { console.warn('[router] ' + String(d).trim()); });
        function ended() {
            if (child === c) {
                error = state && state.error || 'Router stopped';
                child = state = null;
            }
            if (again) { again = false; start(); }
        }
        c.on('exit', ended);
        c.on('error', ended);
    }
    function stop() {
        var c = child;
        child = state = error = null;
        if (c) c.kill('SIGTERM');           // undoes everything
        return c;
    }

    return {
        running: function() { return !!child; },
        start: start,
        stop: function() { again = false; stop(); },
        /** Changes some settings; a running router starts again with them. */
        change: function(d) {
            var s = settings(), names = candidates().map(function(p) { return p.name; });
            d = d || {};
            if ('ssid' in d) {
                var ssid = String(d.ssid).trim();
                if (!/^[\x20-\x7e]{1,32}$/.test(ssid)) return { error: 'Name: 1 to 32 letters' };
                s.ssid = ssid;
            }
            if ('password' in d) {
                if (!/^[\x20-\x7e]{8,63}$/.test(String(d.password))) return { error: 'Password: 8 to 63 letters' };
                s.password = String(d.password);
            }
            if ('country' in d) {
                var c = String(d.country).trim().toUpperCase();
                if (c && !/^[A-Z]{2}$/.test(c)) return { error: 'Country: two letters, like BE' };
                s.country = c;
            }
            if ('wifi' in d) s.wifi = !!d.wifi;
            if ('ports' in d) {
                if (!Array.isArray(d.ports) || !d.ports.every(function(n) { return names.indexOf(n) >= 0; })) return { error: 'Unknown port' };
                s.ports = d.ports.slice(0, 4);
            }
            try { save(s); } catch (e) { return { error: 'Cannot save' }; }
            var c2 = stop();
            if (c2) again = true;           // starts when the old one has undone everything
            return { ok: true };
        },
        state: function() {
            var s = settings(), r = { state: child ? 'starting' : 'off', error: error };
            if (child && state) Object.assign(r, state);
            (r.clients || []).forEach(function(c) { if (options.maker) c.maker = options.maker(c.mac); });
            r.seconds = child ? Math.round((Date.now() - startedAt) / 1000) : 0;
            r.restarting = again;
            r.settings = { ssid: s.ssid, password: s.password, wifi: s.wifi !== false, country: s.country || '', ports: s.ports || [] };
            r.candidates = candidates();
            return r;
        }
    };
};
