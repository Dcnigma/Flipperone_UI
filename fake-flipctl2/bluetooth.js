/**
 * Bluetooth scanner: runs bt_scan.py while state() is being polled.
 */
var path = require('path');
var spawn = require('child_process').spawn;

var IDLE_MS = 5000, RETRY_MS = 5000;

module.exports = function() {
    var child = null, idle = null, retryAt = 0, finding = '';
    var state = { scanning: false, error: null, devices: [] };

    function stop() {
        clearTimeout(idle);
        var c = child;
        child = null;
        state = { scanning: false, error: null, devices: [] };
        if (c) c.kill('SIGTERM');
    }
    function start() {
        if (child || Date.now() < retryAt) return;
        var buf = '', c = child = spawn('python3', ['-B', path.join(__dirname, 'bt_scan.py')],
            { stdio: ['pipe', 'pipe', 'pipe'] });
        finding = '';
        c.stdin.on('error', function() {});
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', function(d) {
            if (child !== c) return;
            var lines = (buf + d).split('\n');
            buf = lines.pop();
            lines.forEach(function(l) { try { state = JSON.parse(l); } catch (e) {} });
        });
        c.stderr.on('data', function(d) { console.warn('[bluetooth] ' + String(d).trim()); });
        function ended() {
            if (child !== c) return;
            child = null;
            retryAt = Date.now() + RETRY_MS;
            state = { scanning: false, error: 'Scanner stopped', devices: [] };
        }
        c.on('exit', ended);
        c.on('error', ended);
    }

    return {
        stop: stop,
        // find: address of the device being looked for, or empty
        state: function(find) {
            clearTimeout(idle);
            idle = setTimeout(stop, IDLE_MS);
            start();
            if (child && find !== finding && /^([0-9A-F]{2}(:[0-9A-F]{2}){5})?$/.test(find)) {
                finding = find;
                child.stdin.write(find + '\n');
            }
            return state;
        }
    };
};
