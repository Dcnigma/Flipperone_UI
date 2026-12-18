/**
 * What the Settings screens show: the system, the power supply, the disks,
 * and updates from a git repository the user chooses.
 */
var fs = require('fs');
var os = require('os');
var path = require('path');
var childProcess = require('child_process');

module.exports = function(opts) {
    var repo = opts.repo;                       // this UI's git checkout
    var UPDATE_FILE = '/var/lib/flipper-ui/update.json';

    function run(cmd, args, done, timeout) {
        childProcess.execFile(cmd, args, { timeout: timeout || 5000, maxBuffer: 1 << 20, env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }) },
            function(err, out, warn) { done(err, String(out || '').trim(), String(warn || '').trim()); });
    }
    function read(p) { try { return fs.readFileSync(p, 'utf8').replace(/\0/g, '').trim(); } catch (e) { return null; } }
    function num(p) { var v = parseInt(read(p), 10); return isNaN(v) ? null : v; }
    // As the owner of the checkout: git refuses others' folders, and root does not need to.
    function git(args, done, timeout, env) {
        // Browser uploads to GitHub drop the executable flag: not a change.
        var cmd = ['git', '-C', repo, '-c', 'core.fileMode=false'].concat(args);
        if (env) cmd = ['env'].concat(env, cmd);
        if (process.getuid && process.getuid() === 0) cmd = ['runuser', '-u', opts.user, '--'].concat(cmd);
        run(cmd[0], cmd.slice(1), done, timeout);
    }
    /** Used and total bytes of the file system at p, or null. */
    function usage(p) {
        try {
            var s = fs.statfsSync(p);
            return { total: s.blocks * s.bsize, used: (s.blocks - s.bfree) * s.bsize };
        } catch (e) { return null; }
    }

    // ── System ──
    function system(done) {
        var mem = {};
        (read('/proc/meminfo') || '').split('\n').forEach(function(l) {
            var m = /^(\w+):\s+(\d+)/.exec(l);
            if (m) mem[m[1]] = +m[2] * 1024;
        });
        var osName = /PRETTY_NAME="?([^"\n]*)/.exec(read('/etc/os-release') || '');
        var temp = opts.cpuTemp();
        git(['log', '-1', '--format=%h %cs'], function(err, version) {
            git(['rev-parse', '--abbrev-ref', 'HEAD'], function(err2, branch) {
                done({
                    model: read('/proc/device-tree/model') || os.cpus()[0].model,
                    os: osName ? osName[1] : os.type(),
                    kernel: os.release(),
                    host: os.hostname(),
                    uptime: Math.round(os.uptime()),
                    cores: os.cpus().length,
                    mhz: Math.round((num('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq') || 0) / 1000),
                    maxMhz: Math.round((num('/sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq') || 0) / 1000),
                    load: os.loadavg().map(function(l) { return +l.toFixed(2); }),
                    temp: temp ? temp.tempC : null,
                    memTotal: mem.MemTotal || os.totalmem(),
                    memUsed: (mem.MemTotal || 0) - (mem.MemAvailable || 0),
                    swapTotal: mem.SwapTotal || 0,
                    swapUsed: (mem.SwapTotal || 0) - (mem.SwapFree || 0),
                    version: err ? null : version,
                    branch: err2 ? null : branch
                });
            });
        });
    }

    // ── Power ── what the Pi says about its supply since it started.
    var THROTTLE = [
        [0, 'now', 'Supply too low'], [1, 'now', 'Speed capped'], [2, 'now', 'Slowed down'], [3, 'now', 'Hot: soft limit'],
        [16, 'boot', 'Supply too low'], [17, 'boot', 'Speed capped'], [18, 'boot', 'Slowed down'], [19, 'boot', 'Hot: soft limit']
    ];
    function power(done) {
        // Batteries of controllers and other devices (scope Device).
        var devices = [];
        try {
            fs.readdirSync('/sys/class/power_supply').forEach(function(n) {
                var b = '/sys/class/power_supply/' + n;
                if (read(b + '/type') !== 'Battery' || read(b + '/scope') !== 'Device') return;
                devices.push({
                    name: /controller/i.test(n) ? 'Controller' : (read(b + '/model_name') || n),
                    capacity: num(b + '/capacity'), status: read(b + '/status')
                });
            });
        } catch (e) {}
        var temp = opts.cpuTemp();
        run('vcgencmd', ['get_throttled'], function(err, out) {
            var m = /0x([0-9a-f]+)/i.exec(out || ''), bits = m ? parseInt(m[1], 16) : null;
            done({
                throttled: bits === null ? null : THROTTLE.filter(function(t) { return bits & (1 << t[0]); })
                    .map(function(t) { return { when: t[1], what: t[2] }; }),
                devices: devices,
                supply: opts.supply ? opts.supply() : null,      // ok | low | usb, or watts with a battery
                temp: temp ? temp.tempC : null,
                uptime: Math.round(os.uptime())
            });
        });
    }

    // ── Disks ── the SD card, then USB disks and network folders.
    function disks(done) {
        var list = [
            { name: 'SD card', kind: 'sd', path: '/', usage: usage('/') },
            { name: 'Boot', kind: 'boot', path: '/boot/firmware', usage: fs.existsSync('/boot/firmware') ? usage('/boot/firmware') : null }
        ];
        opts.files.disks(function(found) {
            found.forEach(function(d) {
                list.push({
                    name: d.name, kind: d.net ? 'net' : 'usb', device: d.device, type: d.type || (d.net ? d.host : ''),
                    size: d.size || null, path: d.path || null, usage: d.path ? usage(d.path) : null
                });
            });
            done({ disks: list.filter(function(d) { return d.kind !== 'boot' || d.usage; }) });
        });
    }

    // ── Updates ── fetch from a repository the user sets, fast-forward only.
    function source() {
        try {
            var s = JSON.parse(fs.readFileSync(UPDATE_FILE, 'utf8'));
            if (s && s.url) return { url: String(s.url), branch: String(s.branch || 'main') };
        } catch (e) {}
        return null;
    }
    function updateSource(done) {
        var s = source();
        if (s) return done(s);
        // Until one is set: where this checkout came from.
        git(['remote', 'get-url', 'origin'], function(err, url) {
            git(['rev-parse', '--abbrev-ref', 'HEAD'], function(err2, branch) {
                done({ url: err ? '' : url, branch: err2 ? 'main' : branch, guessed: true });
            });
        });
    }
    function validUrl(u) {
        return /^(https:\/\/|git@|ssh:\/\/)[^\s'"]+$/.test(u) && u.length < 300;
    }
    function setSource(data, done) {
        var url = String(data && data.url || '').trim(), branch = String(data && data.branch || '').trim() || 'main';
        if (!validUrl(url)) return done({ error: 'Use an https:// or git@ address' });
        if (!/^[\w.\/-]{1,100}$/.test(branch) || /\.\.|^[-\/]/.test(branch)) return done({ error: 'Not a valid branch name' });
        try {
            fs.mkdirSync(path.dirname(UPDATE_FILE), { recursive: true });
            fs.writeFileSync(UPDATE_FILE, JSON.stringify({ url: url, branch: branch }) + '\n');
        } catch (e) { return done({ error: 'Cannot save' }); }
        done({ url: url, branch: branch });
    }
    /** Local changes would be lost or mixed in: then nothing is updated. */
    function localChanges(done) {
        git(['status', '--porcelain', '--untracked-files=no'], function(err, out) { done(err ? 'Not a git folder' : out ? 'Changed here, not updated' : null); });
    }
    /**
     * Are the files here (changed ones and new ones too, as git add -A sees
     * them) exactly the new version? Then updating loses nothing. A private
     * index file keeps git's own one untouched.
     */
    function sameAsFetched(done) {
        var index = path.join(os.tmpdir(), 'flipper-update-index-' + process.pid + '-' + Date.now());
        var env = ['GIT_INDEX_FILE=' + index];
        function finish(v) { fs.unlink(index, function() {}); done(v); }
        git(['read-tree', 'HEAD'], function(e1) {
            if (e1) return finish(false);
            git(['add', '-A'], function(e2) {
                if (e2) return finish(false);
                git(['write-tree'], function(e3, here) {
                    git(['rev-parse', 'FETCH_HEAD^{tree}'], function(e4, there) {
                        finish(!e3 && !e4 && here && here === there);
                    });
                }, 20000, env);
            }, 60000, env);
        }, 20000, env);
    }
    function check(done) {
        updateSource(function(s) {
            if (!s.url) return done({ source: s, error: 'No update source set' });
            if (!validUrl(s.url)) return done({ source: s, error: 'Update source is not valid' });
            git(['log', '-1', '--format=%h %s'], function(err, current) {
                if (err) return done({ source: s, error: 'Not a git folder' });
                git(['fetch', '--quiet', s.url, s.branch], function(err2, _, warn) {
                    if (err2) {
                        var why = /not found|does not exist|couldn't find remote ref/i.test(warn) ? 'Repository or branch not found'
                            : /resolve host|unable to access|timed out/i.test(warn) ? 'No internet' : 'Cannot reach the source';
                        return done({ source: s, current: current, error: why });
                    }
                    git(['log', '--format=%h %s', 'HEAD..FETCH_HEAD'], function(err3, newer) {
                        git(['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'], function(notAhead) {
                            localChanges(function(changed) {
                                if (changed && newer) return sameAsFetched(function(same) {
                                    done({ source: s, current: current, commits: newer.split('\n').slice(0, 200), diverged: !same && !!notAhead, changed: same ? null : changed, same: same });
                                });
                                done({
                                    source: s, current: current,
                                    commits: newer ? newer.split('\n').slice(0, 200) : [],
                                    diverged: !!notAhead,          // this checkout has its own commits
                                    changed: changed
                                });
                            });
                        });
                    });
                }, 30000);
            });
        });
    }
    function apply(done) {
        sameAsFetched(function(same) {
            // The files here are already the new version (copied by hand): just record it.
            if (same) return git(['reset', '--hard', 'FETCH_HEAD'], function(err) { done(err ? { error: 'Update failed' } : { success: true }); }, 60000);
            applyMerge(done);
        });
    }
    function applyMerge(done) {
        localChanges(function(changed) {
            if (changed) return done({ error: changed });
            git(['merge', '--ff-only', 'FETCH_HEAD'], function(err, _, warn) {
                if (err) return done({ error: /not possible to fast-forward|diverg/i.test(warn) ? 'Has its own changes, not updated' : 'Update failed' });
                done({ success: true });
            }, 60000);
        });
    }

    return { system: system, power: power, disks: disks, updateSource: updateSource, setSource: setSource, check: check, apply: apply };
};
