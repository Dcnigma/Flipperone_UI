/**
 * Wall of Flippers: runs wof_scan.py while state() is being polled.
 * opts: { dir } is the Wall of Flippers folder.
 */
var fs = require('fs'), path = require('path');
var spawn = require('child_process').spawn;

var IDLE_MS = 6000, RETRY_MS = 5000;

module.exports = function(opts) {
    var child = null, idle = null, retryAt = 0;
    var state = { ready: false, flippers: [], error: null };

    function stop() {
        clearTimeout(idle);
        var c = child;
        child = null;
        state = { ready: false, flippers: state.flippers, error: null };
        if (!c) return;
        c.kill('SIGTERM');   // lets it end the Bluetooth scan
        setTimeout(function() {
            // Own process group: also ends a stuck bluepy-helper.
            if (c.exitCode === null && c.signalCode === null) {
                try { process.kill(-c.pid, 'SIGKILL'); } catch (e) {}
            }
        }, 3000);
    }
    function start() {
        if (child || Date.now() < retryAt) return;
        var python = path.join(opts.dir, '.venv/bin/python');
        if (!fs.existsSync(python)) { state.error = 'Wall of Flippers not found'; return; }
        var c = child = spawn(python, ['-B', path.join(__dirname, 'wof_scan.py')],
            { cwd: opts.dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        var buf = '';
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', function(d) {
            if (child !== c) return;
            var lines = (buf + d).split('\n');
            buf = lines.pop();
            lines.forEach(function(l) {
                var m;
                try { m = JSON.parse(l); } catch (e) { return; }
                if (m.error) { state.error = m.error; return; }
                state.flippers = m.flippers;
                if (m.devices === undefined) return;   // database only, no scan yet
                state = m;
                state.ready = true;
                state.error = null;
            });
        });
        c.stderr.on('data', function(d) {
            console.warn('[wof] ' + String(d).trim());
            // A Python upgrade leaves WoF's .venv without its packages.
            if (/ModuleNotFoundError/.test(d)) state.error = 'WoF needs a new .venv (Python changed)';
        });
        function ended() {
            if (child !== c) return;
            child = null;
            retryAt = Date.now() + RETRY_MS;
            state = { ready: false, flippers: state.flippers, error: state.error || 'Scanner stopped' };
        }
        c.on('exit', ended);
        c.on('error', ended);
    }

    return {
        stop: stop,
        state: function() {
            clearTimeout(idle);
            idle = setTimeout(stop, IDLE_MS);
            start();
            return Object.assign({ now: Math.floor(Date.now() / 1000) }, state);
        }
    };
};
