/**
 * Shared folders in the network (SMB: NAS, Mac, Windows) for the Files app.
 * Locations that worked are kept with their password in a file only root reads.
 */
var fs = require('fs'), path = require('path'), os = require('os'), childProcess = require('child_process');
var STORE = '/var/lib/flipper-ui/network.json';

/** tools: { media, run, mounted, tidy, ids, freeTarget } of files.js */
module.exports = function(tools) {
    var saved = null;

    function load() {
        if (!saved) try { saved = JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch (e) { saved = []; }
        return saved;
    }
    function store() {
        var temp = STORE + '.new';
        fs.mkdirSync(path.dirname(STORE), { recursive: true });
        try { fs.unlinkSync(temp); } catch (e) {}
        fs.writeFileSync(temp, JSON.stringify(saved), { mode: 0o600, flag: 'wx' });
        fs.renameSync(temp, STORE);
    }
    function idOf(l) { return 'net:' + l.user + '@' + l.host + '/' + l.share; }
    function source(l) { return '//' + l.host + '/' + l.share; }
    function good(l, withShare) {
        return l && typeof l.host === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]{0,250}$/.test(l.host)
            && [l.user, l.password].every(function(t) { return typeof t === 'string' && t.length < 256 && !/[\0\r\n]/.test(t); })
            && (!withShare || typeof l.share === 'string' && /^[^\/\\\0-\x1f]{1,80}$/.test(l.share) && l.share !== '..' && l.share !== '.');
    }
    /** Name and password in a file for a moment: arguments can be seen by every program. */
    function withLogin(l, use) {
        var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-net-')), file = path.join(dir, 'login');     // mkdtemp: 0700
        fs.writeFileSync(file, 'username=' + l.user + '\npassword=' + l.password + '\n', { mode: 0o600 });
        use(file, function() { fs.rmSync(dir, { recursive: true, force: true }); });
    }
    function problem(text) {
        if (/LOGON_FAILURE|ACCESS_DENIED|error\(13\)|WRONG_PASSWORD|ACCOUNT_/.test(text)) return 'Wrong name or password';
        if (/error\(2\)|error\(6\)|BAD_NETWORK_NAME/.test(text)) return 'Shared folder not found';
        return 'Not reachable';
    }
    function at(l) {
        var m = tools.mounted().filter(function(x) { return x.device === source(l) && x.path.indexOf(tools.media + '/') === 0; })[0];
        return m ? m.path : null;
    }
    function find(id) { return load().filter(function(l) { return idOf(l) === id; })[0]; }

    function connect(l, done) {
        var there = at(l);
        if (there) return done({ path: there });
        var target = tools.freeTarget(l.share), ids = tools.ids();
        if (!target) return done({ error: 'Failed' });
        withLogin(l, function(file, clean) {
            var options = ['nosuid', 'nodev', '_netdev', 'soft', 'echo_interval=10', 'iocharset=utf8', 'uid=' + ids[0], 'gid=' + ids[1],
                           'file_mode=0644', 'dir_mode=0755', l.user ? 'credentials=' + file : 'guest'].join(',');
            tools.run('mount', ['-t', 'cifs', '-o', options, source(l), target], function(err, _, warn) {
                clean();
                if (!err) return done({ path: target });
                console.warn('[files] ' + l.host + ': ' + warn.trim().split('\n')[0]);
                tools.tidy(target);
                done({ error: problem(warn) });
            });
        });
    }

    return {
        list: function() {
            return load().map(function(l) { return { name: l.share, host: l.host, device: idOf(l), net: true, path: at(l) }; });
        },
        /** Computers that say they share files. */
        hosts: function(done) {
            tools.run('timeout', ['6', 'avahi-browse', '-rptk', '_smb._tcp'], function(err, out) {
                var found = {};
                out.split('\n').forEach(function(l) {
                    l = l.split(';');
                    if (l[0] !== '=' || l[2] !== 'IPv4' || !/^[\d.]+$/.test(l[7])) return;
                    var bytes = [];         // name: \195\169 are the bytes of a letter
                    l[3].replace(/\\(\d{3})|\\(.)|([^\\]+)/g, function(_, n, c, t) { bytes.push(n ? Buffer.from([+n]) : Buffer.from(c || t)); });
                    found[l[7]] = Buffer.concat(bytes).toString();
                });
                done({ hosts: Object.keys(found).map(function(h) { return { host: h, name: found[h] }; }) });
            });
        },
        shares: function(l, done) {
            if (!good(l)) return done({ error: 'Address not possible' });
            withLogin(l, function(file, clean) {
                tools.run('smbclient', ['-g', '-t', '8', '-L', '//' + l.host].concat(l.user ? ['-A', file] : ['-N']), function(err, out, warn) {
                    clean();
                    var names = out.split('\n').filter(function(x) { return /^Disk\|/.test(x); }).map(function(x) { return x.split('|')[1]; })
                        .filter(function(n) { return !/\$$/.test(n); });
                    done(names.length ? { shares: names } : { error: err ? problem(out + warn) : 'Nothing is shared there' });
                });
            });
        },
        /** New location: kept when it works. */
        connect: function(l, done) {
            if (!good(l, true)) return done({ error: 'Address not possible' });
            l = { host: l.host, share: l.share, user: l.user, password: l.password };
            connect(l, function(r) {
                if (!r.error) {
                    saved = load().filter(function(x) { return idOf(x) !== idOf(l); }).concat(l);
                    try { store(); } catch (e) { console.warn('[files] ' + e.message); }
                }
                done(r);
            });
        },
        mount: function(id, done) {
            var l = find(id);
            if (l) connect(l, done);
            else done({ error: 'Not there any more' });
        },
        unmount: function(id, done) {
            var l = find(id), p = l && at(l);
            if (!p) return done({ ejected: id });
            // Lazy: must also work when the other computer is off.
            tools.run('umount', ['-l', p], function(err) {
                if (err) return done({ error: 'Failed' });
                tools.tidy(p);
                done({ ejected: id });
            });
        },
        forget: function(id, done) {
            var self = this;
            self.unmount(id, function(r) {
                if (r.error) return done(r);
                saved = load().filter(function(l) { return idOf(l) !== id; });
                try { store(); } catch (e) { return done({ error: 'Failed' }); }
                done({});
            });
        }
    };
};
