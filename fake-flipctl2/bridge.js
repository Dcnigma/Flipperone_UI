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
    function ports() {
        var base = '/sys/class/net/';
        function read(p) { try { return fs.readFileSync(p, 'utf8').trim(); } catch (e) { return null; } }
        try {
            return fs.readdirSync(base).filter(function(n) {
                var driver = '';
                try { driver = path.basename(fs.realpathSync(base + n + '/device/driver')); } catch (e) {}
                // Phones and modems sharing internet look like Ethernet, but are no ports.
                return /^(eth|en)/.test(n) && fs.existsSync(base + n + '/device') && !fs.existsSync(base + n + '/phy80211')
                    && ['ipheth', 'rndis_host', 'qmi_wwan', 'cdc_mbim', 'huawei_cdc_ncm'].indexOf(driver) < 0;
            }).sort().slice(0, 2).map(function(n) {
                return { name: n, link: read(base + n + '/carrier') === '1', speed: Math.max(0, +read(base + n + '/speed') || 0) };
            });
        } catch (e) { return []; }
    }

    return {
        start: function() {
            if (child) return;
            error = null;
            startedAt = Date.now();
            var buf = '', c = child = spawn('python3', ['-B', SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] });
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
        state: function() {
            var r = { state: child ? 'checking' : 'off', error: error, devices: [] };
            if (child && state) Object.assign(r, state);
            if (!r.ports || !r.ports.length) r.ports = ports();
            r.devices.forEach(function(d) { d.maker = maker(d.mac); });
            r.seconds = child ? Math.round((Date.now() - startedAt) / 1000) : 0;
            return r;
        }
    };
};
