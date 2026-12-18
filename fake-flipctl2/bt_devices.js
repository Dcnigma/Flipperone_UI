/**
 * Settings > Bluetooth: runs bt_ctl.py while state() is being polled, and
 * passes the screen's commands to it.
 */
var path = require('path');
var childProcess = require('child_process'), spawn = childProcess.spawn;

var IDLE_MS = 10000, RETRY_MS = 5000;
var COMMANDS = ['power', 'search', 'pair', 'connect', 'disconnect', 'forget'];

module.exports = function(user, onSpeaker) {
    var child = null, idle = null, retryAt = 0;

    // A speaker that just connected becomes the sound output of the user's
    // session (PipeWire), which Kodi, the Kali desktop and this UI all use.
    var uid = null;
    function pactl(args, done) {
        try { uid = uid || childProcess.execFileSync('id', ['-u', user]).toString().trim(); } catch (e) { return done(true, ''); }
        var cmd = ['env', 'XDG_RUNTIME_DIR=/run/user/' + uid, 'pactl'].concat(args);
        if (process.getuid && process.getuid() === 0) cmd = ['runuser', '-u', user, '--'].concat(cmd);
        childProcess.execFile(cmd[0], cmd.slice(1), { timeout: 5000 }, function(err, out) { done(err, String(out || '')); });
    }
    // Checked every 5 s, also when this screen is closed: a speaker that
    // reconnects by itself (in Kodi or on the desktop) is used right away.
    var seenSinks = null;
    setInterval(function() {
        pactl(['list', 'short', 'sinks'], function(err, out) {
            if (err) return;
            var sinks = out.split('\n').map(function(l) { return l.split('\t')[1]; }).filter(function(n) { return n && n.indexOf('bluez_output.') === 0; });
            var fresh = seenSinks ? sinks.filter(function(n) { return seenSinks.indexOf(n) < 0; }) : [];
            seenSinks = sinks;
            if (fresh.length) {
                pactl(['set-default-sink', fresh[0]], function() {});
                if (onSpeaker) onSpeaker(fresh[0]);
            }
        });
    }, 5000).unref();

    var EMPTY = { powered: false, searching: false, devices: [], busy: null, passkey: null, error: null, adapter: true, loading: true };
    var state = EMPTY;

    function stop() {
        clearTimeout(idle);
        var c = child;
        child = null;
        state = EMPTY;
        if (c) c.kill('SIGTERM');           // stops a search and removes its agent
    }
    function start() {
        if (child || Date.now() < retryAt) return;
        var buf = '', c = child = spawn('python3', ['-B', path.join(__dirname, 'bt_ctl.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
        c.stdin.on('error', function() {});
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', function(d) {
            if (child !== c) return;
            var lines = (buf + d).split('\n');
            buf = lines.pop();
            lines.forEach(function(l) { try { state = JSON.parse(l); } catch (e) {} });
        });
        c.stderr.on('data', function(d) { console.warn('[bt-devices] ' + String(d).trim()); });
        function ended() {
            if (child !== c) return;
            child = null;
            retryAt = Date.now() + RETRY_MS;
            state = Object.assign({}, EMPTY, { loading: false, error: 'Bluetooth helper stopped' });
        }
        c.on('exit', ended);
        c.on('error', ended);
    }
    function keep() {
        clearTimeout(idle);
        idle = setTimeout(stop, IDLE_MS);
        start();
    }

    return {
        stop: stop,
        state: function() { keep(); return state; },
        /** {cmd, on?, address?} from the screen. */
        command: function(c) {
            if (!c || COMMANDS.indexOf(c.cmd) < 0) return { error: 'Unknown command' };
            if (c.address !== undefined && !/^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/.test(String(c.address))) return { error: 'Not a device address' };
            keep();
            if (!child) return { error: 'Bluetooth helper not running' };
            child.stdin.write(JSON.stringify({ cmd: c.cmd, on: !!c.on, address: c.address ? String(c.address) : undefined }) + '\n');
            return { ok: true };
        }
    };
};
