/**
 * Pi-hole: today's numbers and pausing blocking, through Pi-hole v6's own API
 * on this device. Logs in with the password Pi-hole keeps for local scripts
 * (/etc/pihole/cli_pw); the session is kept and renewed when it runs out.
 */
var fs = require('fs'), http = require('http');
var childProcess = require('child_process');

module.exports = function() {
    var sid = null, cache = null, cacheAt = 0, waiting = [];

    function port() {
        try {
            // The [webserver] port, like "80o,443os,[::]:80o": other sections have a port too.
            var web = fs.readFileSync('/etc/pihole/pihole.toml', 'utf8').split(/^\s*\[webserver\]\s*$/m)[1] || '';
            var m = web.split(/^\s*\[/m)[0].match(/^\s*port\s*=\s*"(\d+)/m);
            if (m) return +m[1];
        } catch (e) {}
        return 80;
    }

    function request(method, url, body, cb) {
        var data = body ? JSON.stringify(body) : null, headers = { Accept: 'application/json' };
        if (sid) headers['X-FTL-SID'] = sid;
        if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
        var req = http.request({ host: '127.0.0.1', port: port(), method: method, path: url, headers: headers, timeout: 4000 }, function(res) {
            var buf = '';
            res.setEncoding('utf8');
            res.on('data', function(d) { if (buf.length < 200000) buf += d; });
            res.on('end', function() {
                var j = null;
                try { j = JSON.parse(buf); } catch (e) {}
                cb(res.statusCode, j);
            });
        });
        req.on('timeout', function() { req.destroy(); });
        req.on('error', function() { cb(0, null); });
        if (data) req.write(data);
        req.end();
    }
    function login(cb) {
        var pw;
        try { pw = fs.readFileSync('/etc/pihole/cli_pw', 'utf8').trim(); } catch (e) { return cb(false); }
        sid = null;
        request('POST', '/api/auth', { password: pw }, function(code, j) {
            sid = j && j.session && j.session.valid ? j.session.sid : null;
            cb(!!sid);
        });
    }
    /** An API call; logs in first or again when needed. */
    function api(method, url, body, cb) {
        function go(retry) {
            request(method, url, body, function(code, j) {
                if (code === 401 && retry) return login(function(ok) { ok ? go(false) : cb(code, j); });
                cb(code, j);
            });
        }
        if (!sid) return login(function() { go(false); });
        go(true);
    }

    function installed() { return fs.existsSync('/usr/bin/pihole-FTL'); }
    function running(cb) {
        childProcess.execFile('systemctl', ['is-active', '--quiet', 'pihole-FTL'], function(err) { cb(!err); });
    }

    /** Asked at most every 2 s; screens poll more often. */
    function read(cb) {
        if (cache && Date.now() - cacheAt < 2000) return cb(cache);
        waiting.push(cb);
        if (waiting.length > 1) return;
        function done(r) {
            cache = r; cacheAt = Date.now();
            var list = waiting; waiting = [];
            list.forEach(function(f) { f(r); });
        }
        if (!installed()) return done({ installed: false });
        running(function(on) {
            if (!on) return done({ installed: true, running: false });
            var r = { installed: true, running: true }, left = 3;
            function part() { if (--left === 0) done(r); }
            api('GET', '/api/stats/summary', null, function(code, j) {
                if (j && j.queries) {
                    r.queries = j.queries.total; r.blocked = j.queries.blocked;
                    r.percent = Math.round((j.queries.percent_blocked || 0) * 10) / 10;
                    r.clients = j.clients && j.clients.active;
                    r.listed = j.gravity && j.gravity.domains_being_blocked;
                    r.listUpdated = j.gravity && j.gravity.last_update;
                } else r.error = code === 401 ? 'Cannot log in' : 'No answer';
                part();
            });
            api('GET', '/api/stats/top_domains?blocked=true&count=4', null, function(code, j) {
                r.top = j && j.domains ? j.domains.map(function(d) { return { domain: d.domain, count: d.count }; }) : [];
                part();
            });
            api('GET', '/api/dns/blocking', null, function(code, j) {
                if (j) { r.blocking = j.blocking; r.timer = j.timer; }
                part();
            });
        });
    }

    return {
        state: read,
        /** seconds > 0: pause for that long; 0: pause until resumed; null: block again. */
        pause: function(seconds, cb) {
            var body = seconds === null ? { blocking: true, timer: null } : { blocking: false, timer: seconds > 0 ? Math.min(+seconds, 86400) : null };
            api('POST', '/api/dns/blocking', body, function(code, j) {
                cache = null;
                cb(j && j.blocking ? { ok: true, blocking: j.blocking, timer: j.timer } : { error: 'Pi-hole did not answer' });
            });
        }
    };
};
