/**
 * Network traffic: runs traffic_mon.py while state() is being polled.
 * Saving is separate: dumpcap writes a file for Wireshark and goes on after
 * leaving the app, until stopped or MAX_BYTES.
 */
var fs = require('fs'), path = require('path');
var childProcess = require('child_process'), spawn = childProcess.spawn;

var IDLE_MS = 5000, RETRY_MS = 5000;
var MAX_BYTES = 200e6, SIZE_CHECK_MS = 1000, MIN_FREE = 1e9;

// opts: { dir, owner (user name) }
module.exports = function(opts) {
    var child = null, idle = null, retryAt = 0, data = null, error = null;
    var saver = null, saved = null;      // saved: { file, startedAt, seconds, full, error }

    function stop() {
        var c = child;
        child = data = error = null;
        if (c) c.kill('SIGTERM');
    }
    function start() {
        if (child || Date.now() < retryAt) return;
        var buf = '', c = child = spawn('python3', ['-B', path.join(__dirname, 'traffic_mon.py')],
            { stdio: ['ignore', 'pipe', 'pipe'] });
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', function(d) {
            if (child !== c) return;
            var lines = (buf + d).split('\n');
            buf = lines.pop();
            lines.forEach(function(l) { try { data = JSON.parse(l); error = null; } catch (e) {} });
        });
        c.stderr.on('data', function(d) { console.warn('[traffic] ' + String(d).trim()); });
        function ended() {
            if (child !== c) return;
            child = data = null;
            error = 'Meter stopped';
            retryAt = Date.now() + RETRY_MS;
        }
        c.on('exit', ended);
        c.on('error', ended);
    }

    function size() {
        try { return fs.statSync(path.join(opts.dir, saved.file)).size; } catch (e) { return 0; }
    }
    function save(names) {
        if (saver) return { success: false, error: 'Already saving' };
        // Only real adapters, so nothing else ends up on the command line.
        if (!Array.isArray(names) || !names.length || names.length > 8 || !names.every(function(n) {
            return /^[a-zA-Z0-9_.-]+$/.test(n) && fs.existsSync('/sys/class/net/' + n + '/device');
        })) return { success: false, error: 'No adapter' };
        var d = new Date(), p = function(n) { return ('0' + n).slice(-2); }, file, own, fd;
        try {
            fs.mkdirSync(opts.dir, { recursive: true });
            var fsInfo = fs.statfsSync(opts.dir);
            if (fsInfo.bavail * fsInfo.bsize < MIN_FREE) return { success: false, error: 'Card is almost full' };
            own = fs.statSync('/home/' + opts.owner);
            fs.chownSync(opts.dir, own.uid, own.gid);
            file = 'traffic_' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
                + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds()) + '.pcapng';
            // Can hold passwords of unencrypted connections: for the owner only.
            fd = fs.openSync(path.join(opts.dir, file), 'wx', 0o600);
            fs.fchownSync(fd, own.uid, own.gid);
        } catch (e) { return { success: false, error: 'Cannot save: ' + e.code }; }

        // dumpcap gives up its rights and then cannot open the file itself.
        var args = ['-q', '-w', '-'], last = '';
        names.forEach(function(n) { args.push('-i', n); });
        var mine = saved = { file: file, startedAt: Date.now(), seconds: 0, full: false, error: null };
        var c = saver = spawn('dumpcap', args, { stdio: ['ignore', fd, 'pipe'] });
        fs.closeSync(fd);
        var sizeTimer = setInterval(function() {
            if (size() >= MAX_BYTES) { mine.full = true; c.kill('SIGINT'); }
        }, SIZE_CHECK_MS);
        c.stderr.on('data', function(x) { last = String(x).trim() || last; });
        function ended(code) {
            if (saver !== c) return;
            clearInterval(sizeTimer);
            saver = null;
            mine.seconds = Math.round((Date.now() - mine.startedAt) / 1000);
            if (code) { mine.error = 'Saving stopped'; console.warn('[traffic] dumpcap: ' + last); }
        }
        c.on('exit', ended);
        c.on('error', function() { ended(1); });
        return { success: true };
    }

    return {
        save: save,
        stopSaving: function() {
            if (saver) saver.kill('SIGINT');
            return { success: true };
        },
        state: function() {
            clearTimeout(idle);
            idle = setTimeout(stop, IDLE_MS);
            start();
            return Object.assign({ error: error, saving: !!saver, saved: saved && {
                file: saved.file, bytes: size(), error: saved.error, full: saved.full,
                seconds: saver ? Math.round((Date.now() - saved.startedAt) / 1000) : saved.seconds
            } }, data || { adapters: null, hosts: [], kinds: [] });
        }
    };
};
