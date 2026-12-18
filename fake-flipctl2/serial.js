/**
 * Serial terminal and ESP32 firmware update. serial_ctl.py does the work; this
 * keeps the open port, the last output and the running firmware job.
 */
var path = require('path'), childProcess = require('child_process');
var SCRIPT = path.join(__dirname, 'serial_ctl.py');
var BACKUPS = '/var/lib/flipper-ui/marauder/backups';
var KEEP = 64 * 1024;           // characters of output kept
var BAUDS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

module.exports = function() {
    var term = null, port = null, baud = 115200, text = '', end = 0, error = null;
    var job = null;             // { kind: 'check'|'flash', step, pct, done, error }

    function lines(child, onLine) {
        var buf = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', function(d) {
            var l = (buf + d).split('\n');
            buf = l.pop();
            l.forEach(function(x) { try { onLine(JSON.parse(x)); } catch (e) {} });
        });
        child.stderr.on('data', function(d) { console.warn('[serial] ' + String(d).trim().slice(0, 300)); });
    }
    function add(t) {
        text += t;
        end += t.length;
        if (text.length > KEEP) text = text.slice(text.length - KEEP);
    }
    var portsAt = 0, portsList = [];
    function listPorts() {
        if (Date.now() - portsAt < 3000) return portsList;
        portsAt = Date.now();
        try { portsList = JSON.parse(childProcess.execFileSync('python3', ['-B', SCRIPT, 'ports'], { encoding: 'utf8', timeout: 5000 })); }
        catch (e) { portsList = []; }
        return portsList;
    }
    function close() {
        var t = term;
        term = null;
        if (t) t.kill('SIGTERM');
    }
    function open(p, b) {
        close();
        port = p;
        baud = b;
        error = null;
        add('\n--- ' + p + ' at ' + b + ' ---\n');
        var c = term = childProcess.spawn('python3', ['-B', SCRIPT, 'term', p, String(b)], { stdio: ['pipe', 'pipe', 'pipe'] });
        c.stdin.on('error', function() {});
        lines(c, function(m) {
            if (term !== c) return;
            if (m.data) add(m.data);
            if (m.error) error = m.error;
        });
        c.on('exit', function() {
            if (term !== c) return;
            term = null;
            error = error || 'Port closed';
            add('\n--- ' + error + ' ---\n');
        });
    }
    function runJob(kind, args, reopen) {
        var p = port, b = baud;
        close();
        job = { kind: kind, step: kind === 'check' ? 'Checking the board' : 'Starting', pct: 0, done: null, error: null };
        var j = job, c = childProcess.spawn('python3', ['-B', SCRIPT].concat(args), { stdio: ['pipe', 'pipe', 'pipe'] });
        c.stdin.on('error', function() {});
        lines(c, function(m) {
            if (m.step) { j.step = m.step; j.pct = m.pct || 0; }
            if (m.done) j.done = m.done;
            if (m.error) j.error = m.error;
        });
        c.on('exit', function() {
            j.finished = true;
            if (!j.done && !j.error) j.error = 'Stopped';
            // Back to the terminal, where a new firmware shows itself while starting.
            if (reopen && p) open(p, b);
        });
    }

    return {
        state: function(since) {
            since = +since || 0;
            var from = Math.max(0, text.length - (end - since));
            return {
                ports: listPorts(), port: port, baud: baud, bauds: BAUDS, open: !!term, error: error,
                text: since > end ? text : text.slice(from), end: end, job: job
            };
        },
        command: function(d) {
            d = d || {};
            var busy = job && !job.finished;
            if (busy && d.cmd !== 'dismiss') return { error: 'Firmware job running' };
            var known = listPorts().map(function(x) { return x.port; });
            switch (d.cmd) {
            case 'open':
                if (known.indexOf(d.port) < 0) return { error: 'No such port' };
                if (BAUDS.indexOf(+d.baud) < 0) return { error: 'Bad speed' };
                open(d.port, +d.baud);
                return { ok: true };
            case 'close':
                close();            // the port is remembered for the next open
                return { ok: true };
            case 'send':
                if (!term || typeof d.text !== 'string') return { error: 'Port not open' };
                term.stdin.write(JSON.stringify({ send: d.text.slice(0, 1024) }) + '\n');
                return { ok: true };
            case 'reset':
                if (!term) return { error: 'Port not open' };
                term.stdin.write('{"reset":1}\n');
                return { ok: true };
            case 'clear':
                text = '';
                return { ok: true };
            case 'check':
                if (known.indexOf(port) < 0) return { error: 'Choose a port first' };
                runJob('check', ['check', port, BACKUPS], true);
                return { ok: true };
            case 'flash':
                if (known.indexOf(port) < 0) return { error: 'Choose a port first' };
                // marauder:<build>, or file:<path> from the check's list (serial_ctl.py checks the folder)
                if (!/^(marauder:\w+|file:\/[^\0\n]+)$/.test(d.source || '')) return { error: 'Choose a firmware' };
                runJob('flash', ['flash', port, d.source, BACKUPS].concat(d.erase ? ['erase'] : []), true);
                return { ok: true };
            case 'dismiss':
                if (!busy) job = null;
                return { ok: true };
            }
            return { error: 'Unknown command' };
        }
    };
};
