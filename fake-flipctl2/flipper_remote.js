/**
 * Flipper Zero remote: runs flipper_remote.py while a client is connected
 * and passes its messages on as server-sent events.
 */
var path = require('path'), spawn = require('child_process').spawn;

var KEYS = ['up', 'down', 'left', 'right', 'ok', 'back'];
var TYPES = ['press', 'release', 'short', 'long', 'repeat'];
var RETRY_MS = 2000;

module.exports = function() {
    var clients = new Set(), child = null, retry = null, lastName = null, lastFrame = null;

    function send(line) { clients.forEach(function(r) { r.write('data: ' + line + '\n\n'); }); }
    function start() {
        clearTimeout(retry);
        if (child || !clients.size) return;
        var buf = '', c = child = spawn('python3', ['-B', path.join(__dirname, 'flipper_remote.py')]);
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', function(d) {
            if (child !== c) return;
            var lines = (buf + d).split('\n');
            buf = lines.pop();
            lines.forEach(function(l) {
                if (l.indexOf('{"name"') === 0) lastName = l;
                if (l.indexOf('{"frame"') === 0) lastFrame = l;
                send(l);
            });
        });
        c.stderr.on('data', function(d) { console.warn('[flipper] ' + String(d).trim()); });
        c.stdin.on('error', function() {});
        function ended() {
            if (child !== c) return;
            child = lastName = lastFrame = null;
            retry = setTimeout(start, RETRY_MS);
        }
        c.on('exit', ended);
        c.on('error', ended);
    }
    function stop() {
        var c = child;
        clearTimeout(retry);
        if (!c) return;
        c.stdin.end();   // releases held buttons and ends the session
        setTimeout(function() { if (c.exitCode === null) c.kill('SIGKILL'); }, 5000).unref();
    }

    return {
        connect: function(req, res) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
            res.write('\n');
            clients.add(res);
            if (lastName) res.write('data: ' + lastName + '\n\n');
            if (lastFrame) res.write('data: ' + lastFrame + '\n\n');
            req.on('close', function() {
                clients.delete(res);
                if (!clients.size) stop();
            });
            start();
        },
        // events: [[key, type], ...]
        input: function(events) {
            var ok = Array.isArray(events) && events.every(function(e) {
                return Array.isArray(e) && KEYS.indexOf(e[0]) >= 0 && TYPES.indexOf(e[1]) >= 0;
            });
            if (ok && child) child.stdin.write(JSON.stringify(events) + '\n');
            return ok && !!child;
        }
    };
};
