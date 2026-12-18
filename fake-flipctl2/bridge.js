/**
 * Bridge between the two Ethernet ports. bridge_ctl.py does the work and stays
 * running until stopped, also after leaving the app. It ends with this server.
 */
var fs = require('fs'), path = require('path');
var childProcess = require('child_process'), spawn = childProcess.spawn;
var SCRIPT = path.join(__dirname, 'bridge_ctl.py');

module.exports = function() {
    var child = null, state = null, makers = null, startedAt = null, error = null;

    // Left over when the server was killed: would run without the loop check.
    if (fs.existsSync('/sys/class/net/fbr0') || fs.existsSync('/run/systemd/network/05-flipper-bridge.network')) clean();
    function clean() {
        childProcess.execFile('python3', ['-B', SCRIPT, 'clean'], function() {});
    }

    function maker(mac) {
        if (parseInt(mac[1], 16) & 2) return '';      // made-up address
        if (!makers) {
            makers = {};
            try {
                fs.readFileSync('/usr/share/nmap/nmap-mac-prefixes', 'utf8').split('\n').forEach(function(l) {
                    if (l[6] === ' ') makers[l.slice(0, 6)] = l.slice(7);
                });
            } catch (e) {}
        }
        return makers[mac.replace(/:/g, '').slice(0, 6).toUpperCase()] || '';
    }
    var CHOICE = '/var/lib/flipper-ui/bridge.json';
    function read(p) { try { return fs.readFileSync(p, 'utf8').trim(); } catch (e) { return null; } }
    /** Every Ethernet adapter that can be a port: name, cable, speed, built-in or USB, own connection. */
    function candidates() {
        var base = '/sys/class/net/', routes = '';
        try { routes = childProcess.execFileSync('ip', ['-4', 'route', 'show', 'default'], { encoding: 'utf8', timeout: 2000 }); } catch (e) {}
        try {
            return fs.readdirSync(base).filter(function(n) {
                var driver = '';
                try { driver = path.basename(fs.realpathSync(base + n + '/device/driver')); } catch (e) {}
                // Phones and modems sharing internet look like Ethernet, but are no ports.
                return /^(eth|en)/.test(n) && fs.existsSync(base + n + '/device') && !fs.existsSync(base + n + '/phy80211')
                    && ['ipheth', 'rndis_host', 'qmi_wwan', 'cdc_mbim', 'huawei_cdc_ncm'].indexOf(driver) < 0;
            }).sort().map(function(n) {
                var usb = /\/usb\d/.test(fs.realpathSync(base + n + '/device'));
                return {
                    name: n, link: read(base + n + '/carrier') === '1', speed: Math.max(0, +read(base + n + '/speed') || 0),
                    usb: usb,
                    own: new RegExp('\\bdev ' + n + '\\b').test(routes)      // this device's own way to the network
                };
            });
        } catch (e) { return []; }
    }
    function chosen() {
        var all = candidates().map(function(p) { return p.name; }), c = null;
        try { c = JSON.parse(read(CHOICE)).ports; } catch (e) {}
        return Array.isArray(c) && c.length === 2 && c.every(function(n) { return all.indexOf(n) >= 0; }) ? c : null;
    }
    function ports() {
        var all = candidates(), c = chosen();
        return c ? c.map(function(n) { return all.filter(function(p) { return p.name === n; })[0]; }) : all.slice(0, 2);
    }

    return {
        candidates: candidates,
        running: function() { return !!child; },
        start: function() {
            if (child) return;
            error = null;
            startedAt = Date.now();
            var use = ports().map(function(p) { return p.name; }).join(',');
            var buf = '', c = child = spawn('python3', ['-B', SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], env: Object.assign({}, process.env, { BRIDGE_USE: use }) });
            c.stdin.on('error', function() {});
            c.stdout.setEncoding('utf8');
            c.stdout.on('data', function(d) {
                if (child !== c) return;
                var lines = (buf + d).split('\n');
                buf = lines.pop();
                lines.forEach(function(l) { try { state = JSON.parse(l); } catch (e) {} });
            });
            c.stderr.on('data', function(d) { console.warn('[bridge] ' + String(d).trim()); });
            function ended() {
                if (child !== c) return;
                error = state && state.error || 'Bridge stopped';
                child = state = null;
                clean();
            }
            c.on('exit', ended);
            c.on('error', ended);
        },
        stop: function() {
            var c = child;
            child = state = error = null;
            if (c) c.kill('SIGTERM');       // puts the ports back
        },
        /** Two adapter names chosen on the screen; only while the bridge is off. */
        choose: function(names) {
            if (child) return { error: 'Stop the bridge first' };
            var all = candidates().map(function(p) { return p.name; });
            if (!Array.isArray(names) || names.length !== 2 || names[0] === names[1]
                || !names.every(function(n) { return all.indexOf(n) >= 0; })) return { error: 'Choose two different ports' };
            try {
                fs.mkdirSync(path.dirname(CHOICE), { recursive: true });
                fs.writeFileSync(CHOICE, JSON.stringify({ ports: names }) + '\n');
            } catch (e) { return { error: 'Cannot save' }; }
            return { ok: true };
        },
        state: function() {
            var r = { state: child ? 'checking' : 'off', error: error, devices: [] };
            if (child && state) Object.assign(r, state);
            if (!r.ports || !r.ports.length) r.ports = ports();
            r.devices.forEach(function(d) { d.maker = maker(d.mac); });
            r.seconds = child ? Math.round((Date.now() - startedAt) / 1000) : 0;
            r.candidates = candidates();
            r.chosen = chosen();
            return r;
        }
    };
};
