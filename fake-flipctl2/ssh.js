/**
 * SSH server on/off for the SSH app.
 *
 * state() gives { installed, on, boot, port, user, addrs: [{dev, ip}],
 * sessions, storage: {used, total}, io: {r, w} } (io in bytes/s since the
 * last call). set(on, cb) starts and enables, or stops and disables,
 * ssh.service: the choice stays after a reboot. Stopping it does not end open
 * sessions (Debian's ssh.service uses KillMode=process), it only refuses new
 * ones.
 */
var fs = require('fs');
var os = require('os');
var execFile = require('child_process').execFile;

module.exports = function(options) {
    var user = options.user;
    var cache = { on: null, boot: null }, lastIo = null;

    function installed() { return fs.existsSync('/usr/sbin/sshd'); }

    function port() {
        try {
            var m = /^\s*Port\s+(\d+)/mi.exec(fs.readFileSync('/etc/ssh/sshd_config', 'utf8'));
            if (m) return Number(m[1]);
        } catch (e) {}
        return 22;
    }

    // Established TCP connections to the SSH port, from /proc/net/tcp{,6}.
    function sessions(p) {
        var hex = ':' + ('000' + p.toString(16).toUpperCase()).slice(-4), n = 0;
        ['/proc/net/tcp', '/proc/net/tcp6'].forEach(function(f) {
            try {
                fs.readFileSync(f, 'utf8').split('\n').slice(1).forEach(function(l) {
                    var c = l.trim().split(/\s+/);
                    if (c.length > 3 && c[1].slice(-5) === hex && c[3] === '01') n++;
                });
            } catch (e) {}
        });
        return n;
    }

    function addrs() {
        var nets = os.networkInterfaces(), out = [];
        Object.keys(nets).sort().forEach(function(n) {
            if (n === 'frt0' || n === 'lo') return;
            (nets[n] || []).forEach(function(a) {
                if (a.family === 'IPv4' && !a.internal) out.push({ dev: n, ip: a.address });
            });
        });
        // Wired first: it is the steadier address.
        out.sort(function(a, b) { return (a.dev[0] === 'w') - (b.dev[0] === 'w'); });
        return out;
    }

    function storage() {
        try {
            var s = fs.statfsSync('/');
            return { used: (s.blocks - s.bfree) * s.bsize, total: s.blocks * s.bsize };
        } catch (e) { return null; }
    }

    // Bytes read and written per second over all whole disks.
    function io() {
        var r = 0, w = 0, now = Date.now();
        try {
            fs.readFileSync('/proc/diskstats', 'utf8').split('\n').forEach(function(l) {
                var c = l.trim().split(/\s+/);
                if (/^(mmcblk\d+|sd[a-z]+|nvme\d+n\d+)$/.test(c[2])) {
                    r += Number(c[5]) * 512;
                    w += Number(c[9]) * 512;
                }
            });
        } catch (e) { return null; }
        var out = null;
        if (lastIo && now > lastIo.t) {
            var dt = (now - lastIo.t) / 1000;
            out = { r: Math.max(0, Math.round((r - lastIo.r) / dt)), w: Math.max(0, Math.round((w - lastIo.w) / dt)) };
        }
        lastIo = { r: r, w: w, t: now };
        return out;
    }

    function refresh(cb) {
        execFile('systemctl', ['is-active', 'ssh'], function(e1, out1) {
            execFile('systemctl', ['is-enabled', 'ssh'], function(e2, out2) {
                cache.on = String(out1).trim() === 'active';
                cache.boot = String(out2).trim() === 'enabled';
                if (cb) cb();
            });
        });
    }
    refresh();

    function state(cb) {
        refresh(function() {
            var p = port();
            cb({
                installed: installed(), on: cache.on, boot: cache.boot, port: p, user: user,
                addrs: addrs(), sessions: sessions(p), storage: storage(), io: io()
            });
        });
    }

    function set(on, cb) {
        var args = on ? ['enable', '--now', 'ssh'] : ['disable', '--now', 'ssh', 'ssh.socket'];
        execFile('systemctl', args, { timeout: 20000 }, function(err, out, errOut) {
            refresh(function() {
                cb(err ? { error: String(errOut || err.message).trim().split('\n').pop() } : {});
            });
        });
    }

    return { state: state, set: set };
};
