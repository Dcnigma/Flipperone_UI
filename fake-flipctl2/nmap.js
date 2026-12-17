/**
 * Nmap for the Nmap app: one scan at a time, results kept until the next.
 * A scan goes on when the app is closed. The readable report of every scan
 * is saved in opts.dir. opts: { dir, owner (user name) }
 */
var fs = require('fs'), os = require('os'), path = require('path');
var spawn = require('child_process').spawn;

var SCANS = {
    devices:  ['-sn'],
    ports:    ['-sS'],
    versions: ['-sS', '-sV'],
    os:       ['-sS', '-sV', '-O', '--osscan-guess'],
    checks:   ['-sS', '-sV', '-sC']
};
var PORTS = {
    top100:  ['--top-ports', '100'],
    top1000: ['--top-ports', '1000'],
    all:     ['-p-'],
    web:     ['-p', '80,81,443,3000,5000,8000,8008,8080,8081,8443,8888,9000,9090'],
    remote:  ['-p', '21,22,23,139,445,548,873,2049,3389,5800,5900,5901,5985']
};
var SPEEDS = { gentle: '-T2', normal: '-T3', fast: '-T4' };
var TASKS = [
    [/ping/i, 'Finding devices'], [/dns/i, 'Looking up names'], [/stealth|connect/i, 'Checking ports'],
    [/service/i, 'Checking versions'], [/os detection/i, 'Guessing the system'], [/NSE|script/i, 'Running checks']
];

// One IPv4 address, a range in the last number, a network of /16 or
// smaller, or a host name. Never anything nmap could read as an option.
function validTarget(t) {
    if (typeof t !== 'string' || t.length > 253) return false;
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:-(\d{1,3})|\/(\d{1,2}))?$/.exec(t);
    if (m) {
        return [1, 2, 3, 4].every(function(i) { return +m[i] <= 255; })
            && (m[5] === undefined || (+m[5] <= 255 && +m[5] >= +m[4]))
            && (m[6] === undefined || (+m[6] >= 16 && +m[6] <= 32));
    }
    return /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z]([a-z0-9-]{0,61}[a-z0-9])?\.?$/i.test(t);
}

function attrs(tag) {
    var r = {}, re = /([\w-]+)="([^"]*)"/g, m;
    while ((m = re.exec(tag))) {
        r[m[1]] = m[2].replace(/&#x([0-9a-f]+);/gi, function(_, h) { return String.fromCodePoint(parseInt(h, 16)); })
            .replace(/&#(\d+);/g, function(_, d) { return String.fromCodePoint(+d); })
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
            .replace(/&amp;/g, '&');
    }
    return r;
}
function first(xml, tag) {
    var m = new RegExp('<' + tag + '\\b[^>]*>').exec(xml);
    return m ? attrs(m[0]) : {};
}
function parseHost(xml) {
    if (first(xml, 'status').state !== 'up') return null;
    var h = { ip: '', mac: '', vendor: '', name: first(xml, 'hostname').name || '', os: '', ports: [] };
    (xml.match(/<address\b[^>]*>/g) || []).map(attrs).forEach(function(a) {
        if (a.addrtype === 'mac') { h.mac = a.addr; h.vendor = a.vendor || ''; }
        else h.ip = a.addr;
    });
    (xml.match(/<port\b[\s\S]*?<\/port>/g) || []).forEach(function(p) {
        if (first(p, 'state').state !== 'open') return;
        var port = first(p, 'port'), s = first(p, 'service');
        h.ports.push({
            port: +port.portid, proto: port.protocol, service: (s.tunnel === 'ssl' ? 'ssl/' : '') + (s.name || ''),
            version: [s.product, s.version].filter(Boolean).join(' '),
            notes: (p.match(/<script\b[^>]*>/g) || []).map(attrs).map(function(x) {
                return x.id + ': ' + (x.output || '').trim().split('\n')[0].trim();
            })
        });
    });
    h.os = first(xml, 'osmatch').name || '';
    return h;
}

function number(ip) { return ip.split('.').reduce(function(n, p) { return n * 256 + +p; }, 0); }
function address(n) { return [24, 16, 8, 0].map(function(s) { return Math.floor(n / Math.pow(2, s)) % 256; }).join('.'); }

// The networks this device is on, and its router.
function surroundings() {
    var nets = [], own = [], router = null, all = os.networkInterfaces();
    for (var name in all) {
        all[name].forEach(function(a) {
            if (a.internal || a.family !== 'IPv4') return;
            own.push(a.address);
            // Large networks: only the 254 addresses around our own.
            var bits = Math.max(+a.cidr.split('/')[1], 24);
            if (+a.cidr.split('/')[1] >= 22) bits = +a.cidr.split('/')[1];
            if (bits > 30) return;
            var size = Math.pow(2, 32 - bits);
            var net = address(Math.floor(number(a.address) / size) * size) + '/' + bits;
            if (nets.indexOf(net) < 0) nets.push(net);
        });
    }
    try {
        // Default routes: destination and mask zero; address in hex, reversed.
        fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1).forEach(function(l) {
            var f = l.split('\t');
            if (router || f[1] !== '00000000' || f[2] === '00000000' || !f[2]) return;
            router = f[2].match(/../g).reverse().map(function(h) { return parseInt(h, 16); }).join('.');
        });
    } catch (e) {}
    return { networks: nets, router: router, own: own };
}

module.exports = function(opts) {
    var child = null;
    var scan = { id: 0, running: false, hosts: [] };

    function start(o) {
        if (child) return { success: false, error: 'A scan is already running' };
        if (!validTarget(o.target)) return { success: false, error: 'Not a valid address' };
        var kind = Object.prototype.hasOwnProperty.call(SCANS, o.scan) && SCANS[o.scan];
        var ports = Object.prototype.hasOwnProperty.call(PORTS, o.ports) && PORTS[o.ports];
        var speed = Object.prototype.hasOwnProperty.call(SPEEDS, o.speed) && SPEEDS[o.speed];
        if (!kind || !ports || !speed) return { success: false, error: 'Unknown option' };

        var d = new Date(), p = function(n) { return ('0' + n).slice(-2); };
        var file = path.join(opts.dir, 'nmap_' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
            + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds()) + '.txt');
        try { fs.mkdirSync(opts.dir, { recursive: true }); }
        catch (e) { return { success: false, error: 'Cannot save: ' + e.code }; }

        var args = ['-oX', '-', '-oN', file, '-v', '--stats-every', '1s', speed].concat(kind);
        if (o.scan !== 'devices') args = args.concat(ports);
        var s = scan = {
            id: scan.id + 1, running: true, stopped: false, target: o.target, scan: o.scan, hosts: [],
            task: 'Starting', percent: null, left: null, error: null, startedAt: Date.now(), seconds: 0, file: path.basename(file)
        };
        var buf = '', errors = '', c = child = spawn('python3',
            ['-B', path.join(__dirname, 'nmap_pty.py')].concat(args, '--', o.target));
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', function(data) {
            buf += data;
            if (/Failed to resolve/.test(buf)) errors = 'Failed to resolve';
            var re = /<host\b[^>]*>[\s\S]*?<\/host>|<task(?:begin|progress)\b[^>]*>/g, m, end = 0;
            while ((m = re.exec(buf))) {
                end = re.lastIndex;
                if (/^<host/.test(m[0])) {
                    var h = parseHost(m[0]);
                    if (h) s.hosts.push(h);
                } else {
                    var t = attrs(m[0]);
                    var known = TASKS.filter(function(x) { return x[0].test(t.task); })[0];
                    s.task = known ? known[1] : 'Scanning';
                    s.percent = t.percent === undefined ? null : Math.round(+t.percent);
                    s.left = t.remaining === undefined ? null : +t.remaining;
                }
            }
            buf = buf.slice(end);
        });
        c.stderr.on('data', function(e) { errors = (errors + e).slice(-2000); });
        function ended(code) {
            if (child !== c) return;
            child = null;
            s.running = false;
            s.seconds = Math.round((Date.now() - s.startedAt) / 1000);
            if (/Failed to resolve/.test(errors)) s.error = 'Address not found';
            else if (code !== 0 && !s.stopped) {
                s.error = 'Scan failed';
                console.warn('[nmap] exit ' + code + ' ' + (errors || buf).trim().slice(-500));
            }
            // The server runs as root; let the desktop user own the reports.
            try {
                var own = fs.statSync('/home/' + opts.owner);
                fs.chownSync(opts.dir, own.uid, own.gid);
                if (!fs.statSync(file).size) fs.unlinkSync(file);   // stopped early
                else fs.chownSync(file, own.uid, own.gid);
            } catch (e) {}
        }
        c.on('close', ended);   // after the last output
        c.on('error', function() { ended(1); });
        return { success: true };
    }

    return {
        start: start,
        stop: function() {
            if (child) { scan.stopped = true; child.kill('SIGTERM'); }
            return { success: true };
        },
        state: function() {
            var r = Object.assign({}, scan, surroundings());
            if (scan.running) r.seconds = Math.round((Date.now() - scan.startedAt) / 1000);
            r.hosts = scan.hosts.slice().sort(function(a, b) { return number(a.ip) - number(b.ip); });
            return r;
        }
    };
};
module.exports.validTarget = validTarget;
