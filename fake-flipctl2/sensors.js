/**
 * Sensors: weather stations, thermometers and other 433 MHz sensors nearby,
 * as rtl_433 decodes them from the CC1101 (subghz_ctl.py read <MHz>).
 * Sensors listens on 433.92 MHz, Alerts on the frequencies of what it
 * watches (opts.alsoMhz(), a list): with more than one, the listener hops
 * between them. It restarts when that list changes.
 * Receive only.
 *
 * Listens while the app polls state() (within IDLE_MS), or all the time
 * with background on. The Sub-GHz app has the chip first: while opts.busy()
 * says it is in use, this pauses, and pause(cb) stops it right away.
 *
 * The same listener serves Alerts: opts.alsoWanted() keeps it running,
 * opts.onSignal(sig) gets every signal it receives.
 *
 * Per sensor (key: model, id, channel): its latest values, a name the user
 * gave it, and a history of temperature and humidity, a point per
 * HIST_STEP_MS over HIST_MS. Kept in opts.file.
 */
var fs = require('fs'), path = require('path');
var spawn = require('child_process').spawn;

var IDLE_MS = 8000, RETRY_MS = 5000, TICK_MS = 2000, SAVE_MS = 60000;
var HIST_MS = 24 * 3600 * 1000, HIST_STEP_MS = 5 * 60 * 1000;
var FORGET_MS = 7 * 24 * 3600 * 1000;      // not heard for a week: dropped
// Values shown on a tile, in this order.
var FIELDS = ['temperature_C', 'humidity', 'pressure_hPa', 'wind_avg_km_h', 'wind_avg_m_s',
              'rain_mm', 'moisture', 'light_lux', 'uv', 'battery_ok'];

module.exports = function(opts) {
    var child = null, childMhz = null, stopping = null, retryAt = 0, watchedAt = 0, dirty = false;
    var data = load();          // { background, sensors: { key: sensor } }
    var error = null;

    function load() {
        try {
            var d = JSON.parse(fs.readFileSync(opts.file, 'utf8'));
            if (d && d.sensors) return d;
        } catch (e) {}
        return { background: false, sensors: {} };
    }
    function save() {
        if (!dirty) return;
        dirty = false;
        try {
            fs.mkdirSync(path.dirname(opts.file), { recursive: true });
            fs.writeFileSync(opts.file + '.tmp', JSON.stringify(data));
            fs.renameSync(opts.file + '.tmp', opts.file);
        } catch (e) { console.warn('[sensors] save: ' + e.message); }
    }

    function keyOf(d) {
        return [d.model, d.id, d.channel].filter(function(v) { return v !== undefined; }).join('/');
    }
    // A decoded message from subghz_ctl.py.
    function heard(sig) {
        if (opts.onSignal) { try { opts.onSignal(sig); } catch (e) { console.warn('[sensors] onSignal: ' + e.message); } }
        var d = sig.decoded;
        if (!d || !d.model) return;
        var has = FIELDS.some(function(f) { return f !== 'battery_ok' && d[f] !== undefined; });
        if (!has) return;       // remotes and the like: not a sensor
        var key = keyOf(d), now = Date.now();
        var s = data.sensors[key] || (data.sensors[key] = {
            key: key, model: d.model, id: d.id, channel: d.channel, name: '', first: now, history: [], count: 0
        });
        s.last = now;
        s.count++;
        s.rssi = sig.rssi;
        s.values = {};
        FIELDS.forEach(function(f) { if (d[f] !== undefined) s.values[f] = d[f]; });
        // History: one point per step, the latest value in that step.
        var t = Math.floor(now / HIST_STEP_MS) * HIST_STEP_MS;
        var pt = [t, d.temperature_C === undefined ? null : d.temperature_C,
                  d.humidity === undefined ? null : d.humidity];
        var h = s.history;
        if (h.length && h[h.length - 1][0] === t) h[h.length - 1] = pt;
        else h.push(pt);
        while (h.length && h[0][0] < now - HIST_MS) h.shift();
        dirty = true;
    }

    function ownWanted() { return data.background || Date.now() - watchedAt < IDLE_MS; }
    // The frequencies to listen on, as subghz_ctl.py takes them: "433.92,315".
    function wantedMhz() {
        var list = (opts.alsoMhz && opts.alsoMhz()) || [];
        if (ownWanted() && list.indexOf(433.92) < 0) list = [433.92].concat(list);
        return (list.length ? list : [433.92]).join(',');
    }
    function wanted() {
        return data.background || Date.now() - watchedAt < IDLE_MS || !!(opts.alsoWanted && opts.alsoWanted());
    }

    function start() {
        if (child || stopping || Date.now() < retryAt || opts.busy()) return;
        childMhz = wantedMhz();
        var c = child = spawn('python3', ['-u', opts.ctl, 'read', String(childMhz)],
            { stdio: ['ignore', 'pipe', 'pipe'] });
        var buf = '';
        error = null;
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', function(chunk) {
            var lines = (buf + chunk).split('\n');
            buf = lines.pop();
            lines.forEach(function(l) {
                var m;
                try { m = JSON.parse(l); } catch (e) { return; }
                if (m.type === 'error') error = m.text;
                if (m.type === 'signal') heard(m);
            });
        });
        c.stderr.on('data', function(d) {
            var t = String(d).trim();
            if (!/^burst /.test(t)) console.warn('[sensors] ' + t.slice(0, 300));
        });
        c.on('exit', function() {
            if (child === c) { child = null; retryAt = Date.now() + RETRY_MS; }
            if (stopping && stopping.c === c) {
                var cbs = stopping.cbs;
                stopping = null;
                cbs.forEach(function(cb) { cb(); });
            }
        });
    }
    // Stop listening; cb once the chip is free again.
    function pause(cb) {
        cb = cb || function() {};
        if (stopping) { stopping.cbs.push(cb); return; }
        var c = child;
        if (!c) return cb();
        child = null;
        stopping = { c: c, cbs: [cb] };
        c.kill('SIGTERM');
        setTimeout(function() { try { c.kill('SIGKILL'); } catch (e) {} }, 3000);
    }

    setInterval(function() {
        var now = Date.now();
        Object.keys(data.sensors).forEach(function(k) {
            if (now - data.sensors[k].last > FORGET_MS && !data.sensors[k].name) {
                delete data.sensors[k];
                dirty = true;
            }
        });
        // Stop first when it is not wanted or on the wrong frequency; the
        // next tick starts it again where it should listen.
        if (child && (!wanted() || opts.busy() || childMhz !== wantedMhz())) pause();
        else if (wanted() && !opts.busy()) start();
    }, TICK_MS);
    setInterval(save, SAVE_MS);

    return {
        running: function() { return !!child || !!stopping; },
        pause: pause,
        // For the Alerts app: the listener's state, without counting as Sensors in use.
        alertsState: function() {
            if (!child && wanted() && !opts.busy()) start();
            return { listening: !!child, mhz: child ? childMhz.split(',').map(Number) : null, paused: opts.busy(), error: error };
        },
        state: function() {
            watchedAt = Date.now();
            if (!child && !opts.busy()) start();
            var list = Object.keys(data.sensors).map(function(k) { return data.sensors[k]; })
                .sort(function(a, b) { return (b.last || 0) - (a.last || 0); });
            return {
                now: Date.now(), listening: !!child, mhz: child ? childMhz.split(',').map(Number) : null, paused: opts.busy(), error: error,
                background: data.background, sensors: list
            };
        },
        setBackground: function(on) { data.background = !!on; dirty = true; save(); return data.background; },
        rename: function(key, name) {
            var s = data.sensors[key];
            if (!s) return false;
            s.name = String(name || '').trim().slice(0, 24);
            dirty = true;
            save();
            return true;
        },
        forget: function(key) {
            if (!data.sensors[key]) return false;
            delete data.sensors[key];
            dirty = true;
            save();
            return true;
        },
        saveNow: save
    };
};
