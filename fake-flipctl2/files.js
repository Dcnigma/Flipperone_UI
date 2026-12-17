/**
 * Files app: the places to start from, the contents of a folder, and one file
 * action at a time (files_op.py), which goes on after leaving the app.
 * Works as the normal user; only with admin as root.
 */
var fs = require('fs'), path = require('path'), childProcess = require('child_process');
var LIST = path.join(__dirname, 'files_list.py'), ACTION = path.join(__dirname, 'files_op.py');
var ACTIONS = ['measure', 'copy', 'move', 'delete', 'rename', 'mkdir', 'read', 'write'];

module.exports = function(user, mediaBase) {
    var child = null, job = null, jobs = 0;
    var env = Object.assign({}, process.env, {
        // What the system and this UI need to run, also safe from admin.
        FILES_PROTECTED: ['/boot', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/proc', '/sys', '/dev', __dirname].join(':'),
        FILES_KEEP: ['/etc', '/home/' + user, '/media', '/media/' + user, '/mnt', '/opt', '/root', '/run', '/srv', '/tmp', '/var', mediaBase].join(':')
    });

    function command(script, admin) {
        var c = ['python3', '-B', script];
        return !admin && process.getuid() === 0 ? ['runuser', '-u', user, '--'].concat(c) : c;
    }
    // ── USB disks ── mounted when opened, below /media/<user>
    var MEDIA = '/media/' + user, ids = null;
    var OWNED = ['vfat', 'exfat', 'ntfs', 'hfs', 'hfsplus'];      // do not know our users: files become this user's
    var KNOWN = OWNED.concat('ext2', 'ext3', 'ext4', 'btrfs', 'xfs', 'f2fs', 'iso9660', 'udf');

    function run(command, args, done) {
        childProcess.execFile(command, args, { timeout: 30000, maxBuffer: 4 << 20 }, function(err, out, warn) { done(err, out || '', warn || ''); });
    }
    function unescape(p) { return p.replace(/\\([0-7]{3})/g, function(_, o) { return String.fromCharCode(parseInt(o, 8)); }); }
    function mounted() {
        try {
            return fs.readFileSync('/proc/mounts', 'utf8').split('\n').filter(Boolean).map(function(l) {
                l = l.split(' ');
                return { device: unescape(l[0]), path: unescape(l[1]) };
            });
        } catch (e) { return []; }
    }
    /** Only partitions on USB; the disk this system runs from is never in here. */
    function usb(done) {
        run('lsblk', ['-J', '-b', '-o', 'NAME,PATH,TRAN,FSTYPE,LABEL,SIZE,MODEL'], function(err, out) {
            var list = [], at = {};
            mounted().forEach(function(m) { at[m.device] = at[m.device] || m.path; });
            try {
                JSON.parse(out).blockdevices.forEach(function(disk) {
                    if (disk.tran !== 'usb') return;
                    var parts = [disk].concat(disk.children || []);
                    if (parts.some(function(p) { return ['/', '/boot', '/boot/firmware'].indexOf(at[p.path]) >= 0; })) return;
                    parts.forEach(function(p) {
                        if (KNOWN.indexOf(p.fstype) >= 0) list.push({
                            name: p.label || (disk.model || 'USB disk').trim(), device: p.path, disk: disk.path, type: p.fstype, size: +p.size, path: at[p.path] || null
                        });
                    });
                });
            } catch (e) {}
            done(list);
        });
    }
    function tidy(p) { if (p.indexOf(MEDIA + '/') === 0) fs.rmdir(p, function() {}); }       // only goes when empty

    function userIds() {
        ids = ids || [['-u'], ['-g']].map(function(a) { return childProcess.execFileSync('id', a.concat(user)).toString().trim(); });
        return ids;
    }
    /** New empty folder to mount on. */
    function freeTarget(name) {
        name = name.replace(/[\/\0-\x1f]/g, '_').replace(/^\.+/, '_');
        var used = mounted().map(function(m) { return m.path; }), target = MEDIA + '/' + name, n = 2;
        // First the mounts: looking at one of a computer that is off takes long.
        while (used.indexOf(target) >= 0 || fs.existsSync(target)) target = MEDIA + '/' + name + ' ' + n++;
        try { fs.mkdirSync(target, { recursive: true }); } catch (e) { return null; }
        return target;
    }
    var net = require('./files_net')({ media: MEDIA, run: run, mounted: mounted, tidy: tidy, ids: userIds, freeTarget: freeTarget });

    function mount(device, done) {
        if (/^net:/.test(device)) return net.mount(device, done);
        usb(function(list) {
            var d = list.filter(function(x) { return x.device === device; })[0];
            if (!d) return done({ error: 'Disk was removed' });
            if (d.path) return done({ path: d.path });
            var target = freeTarget(d.name);
            if (!target) return done({ error: 'Failed' });
            // Writing to Mac disks is not reliable on Linux.
            var options = 'nosuid,nodev' + (/^hfs/.test(d.type) ? ',ro' : '') + (d.type === 'vfat' ? ',iocharset=utf8' : '') + (OWNED.indexOf(d.type) >= 0 ? ',uid=' + userIds()[0] + ',gid=' + userIds()[1] : '');
            run('mount', ['-o', options, d.device, target], function(err, _, warn) {
                if (!err) return done({ path: target });
                console.warn('[files] mount ' + d.device + ': ' + warn.trim());
                tidy(target);
                done({ error: 'This disk cannot be opened' });
            });
        });
    }
    /** Writes everything and lets go of the whole stick. */
    function eject(device, done) {
        if (child) return done({ error: 'Still busy' });
        if (/^net:/.test(device)) return net.unmount(device, done);
        usb(function(list) {
            var d = list.filter(function(x) { return x.device === device; })[0];
            if (!d) return done({ error: 'Disk was removed' });
            var todo = list.filter(function(x) { return x.disk === d.disk && x.path; });
            (function next() {
                var p = todo.shift();
                if (!p) return done({ ejected: d.name });
                run('umount', [p.path], function(err) {
                    if (err) return done({ error: 'Still in use' });
                    tidy(p.path);
                    next();
                });
            })();
        });
    }

    function places(done) {
        // Pulled out without Eject: the empty place would stay.
        mounted().forEach(function(m) {
            if (m.path.indexOf(MEDIA + '/') === 0 && /^\/dev\//.test(m.device) && !fs.existsSync(m.device)) {
                run('umount', ['-l', m.path], function() { tidy(m.path); });
            }
        });
        usb(function(disks) {
            disks = disks.concat(net.list());
            var list = [{ name: 'Home', path: '/home/' + user }, { name: 'Recordings and logs', path: mediaBase }].concat(disks);
            mounted().forEach(function(m) {
                if (/^\/(media|run\/media|mnt)\//.test(m.path) && !disks.some(function(d) { return d.path === m.path; })
                    && (!/^\/dev\//.test(m.device) || fs.existsSync(m.device))) list.push({ name: path.basename(m.path), path: m.path });
            });
            list.push({ name: 'Whole system', path: '/' });
            done(list);
        });
    }

    return {
        places: places,
        /** USB partitions and saved network folders, mounted or not. */
        disks: function(done) { usb(function(list) { done(list.concat(net.list())); }); },
        mount: mount,
        eject: eject,
        hosts: function(_, done) { net.hosts(done); },
        shares: net.shares,
        connect: net.connect,
        forget: function(device, done) { child ? done({ error: 'Still busy' }) : net.forget(device, done); },
        list: function(folder, admin, done) {
            if (typeof folder !== 'string' || folder[0] !== '/' || folder.indexOf('\0') >= 0) return done({ error: 'Not a folder' });
            var c = command(LIST, admin).concat(path.normalize(folder));
            childProcess.execFile(c[0], c.slice(1), { timeout: 10000, maxBuffer: 16 << 20 }, function(err, out) {
                var result;
                try { result = JSON.parse(out); } catch (e) { result = { error: err && err.killed ? 'Takes too long' : 'Failed' }; }
                done(result);
            });
        },

        job: function() { return job; },
        stop: function() { if (child) child.kill('SIGTERM'); return job; },

        start: function(r) {
            if (child) return { error: 'Still busy' };
            if (!r || ACTIONS.indexOf(r.op) < 0 || !Array.isArray(r.paths)
                || !r.paths.concat(r.op === 'copy' || r.op === 'move' ? [r.to] : []).every(function(p) {
                    return typeof p === 'string' && p[0] === '/' && p.indexOf('\0') < 0;
                })) return { error: 'Not possible' };
            var c = command(ACTION, r.admin === true), buf = '';
            var j = job = { id: ++jobs, op: r.op, items: r.paths.length, running: true, progress: null, result: null };
            var p = child = childProcess.spawn(c[0], c.slice(1), { env: env, stdio: ['pipe', 'pipe', 'pipe'] });
            p.stdin.on('error', function() {});
            p.stdout.setEncoding('utf8');
            p.stdout.on('data', function(d) {
                var lines = (buf + d).split('\n');
                buf = lines.pop();
                lines.forEach(function(l) {
                    try { l = JSON.parse(l); } catch (e) { return; }
                    if (l.progress) j.progress = l.progress;
                    if (l.result) j.result = l.result;
                });
            });
            p.stderr.on('data', function(d) { console.warn('[files] ' + String(d).trim()); });
            function ended() {
                if (child !== p) return;
                child = null;
                j.running = false;
                if (!j.result) j.result = { error: 'Failed' };
            }
            p.on('error', ended);
            p.on('close', ended);
            p.stdin.end(JSON.stringify({ op: r.op, paths: r.paths, to: r.to, name: r.name, conflict: r.conflict, text: r.text, encoding: r.encoding, stamp: r.stamp }));
            return job;
        }
    };
};
