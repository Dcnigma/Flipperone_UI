#!/usr/bin/env node
'use strict';

var http = require('http');
var fs = require('fs');
var os = require('os');

// Home screen numbers: CPU busy % since the last call, memory in use, uptime.
var lastCpu = null;
function systemStats() {
    var t = { busy: 0, all: 0 };
    os.cpus().forEach(function(c) {
        var all = 0;
        for (var k in c.times) all += c.times[k];
        t.all += all;
        t.busy += all - c.times.idle;
    });
    var load = null;
    if (lastCpu && t.all > lastCpu.all) load = Math.round(100 * (t.busy - lastCpu.busy) / (t.all - lastCpu.all));
    else load = Math.min(100, Math.round(100 * os.loadavg()[0] / os.cpus().length));
    lastCpu = t;
    var avail = null;
    try {
        var m = /MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
        if (m) avail = Number(m[1]) * 1024;
    } catch (e) {}
    var total = os.totalmem(), free = avail === null ? os.freemem() : avail;
    // Network: bytes per second in + out over all interfaces but lo, since the last call.
    var net = null;
    try {
        var bytes = 0;
        fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).forEach(function(line) {
            var m = /^\s*([^:]+):\s*(\d+)(?:\s+\d+){7}\s+(\d+)/.exec(line);
            if (m && m[1] !== 'lo') bytes += Number(m[2]) + Number(m[3]);
        });
        var nowMs = Date.now();
        if (lastNet && nowMs > lastNet.at && bytes >= lastNet.bytes) net = Math.round((bytes - lastNet.bytes) * 1000 / (nowMs - lastNet.at));
        lastNet = { bytes: bytes, at: nowMs };
    } catch (e) {}
    var out = { load: load, mem: Math.round(100 * (total - free) / total), uptime: Math.round(os.uptime()), net: net,
                memUsed: total - free, memTotal: total };
    dashStats(out);
    return out;
}
var lastNet = null;

// More for the home dashboard: CPU, disk, in/out speeds, the main link.
var lastDash = null, cpuName = null;
function readNum(f) { try { return Number(fs.readFileSync(f, 'utf8').trim()); } catch (e) { return null; } }
function dashStats(out) {
    if (cpuName === null) {
        cpuName = '';
        try {
            var m = /^Model\s*:\s*(.+)$/m.exec(fs.readFileSync('/proc/cpuinfo', 'utf8'));
            cpuName = m ? m[1].replace(/^Raspberry\s+/, '').replace(/\s+Rev\s+[\d.]+$/, '') : '';
        } catch (e) {}
        if (!cpuName) cpuName = ((os.cpus()[0] || {}).model || '').replace(/\(R\)|\(TM\)|CPU|@.*$/g, '').replace(/\s+/g, ' ').trim();
    }
    out.cpu = cpuName;
    out.cores = os.cpus().length;
    var khz = readNum('/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq');
    out.ghz = khz ? Math.round(khz / 1e5) / 10 : null;
    try {
        var st = fs.statfsSync('/');
        out.diskTotal = st.blocks * st.bsize;
        out.diskUsed = (st.blocks - st.bfree) * st.bsize;
    } catch (e) {}
    var now = Date.now(), cur = { at: now, rd: 0, wr: 0, rx: 0, tx: 0 };
    try {
        fs.readFileSync('/proc/diskstats', 'utf8').split('\n').forEach(function(line) {
            var f = line.trim().split(/\s+/);
            if (/^(mmcblk\d+|sd[a-z]+|nvme\d+n\d+|vd[a-z]+)$/.test(f[2])) { cur.rd += Number(f[5]) * 512; cur.wr += Number(f[9]) * 512; }
        });
    } catch (e) {}
    try {
        fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).forEach(function(line) {
            var m = /^\s*([^:]+):\s*(\d+)(?:\s+\d+){7}\s+(\d+)/.exec(line);
            if (m && m[1] !== 'lo') { cur.rx += Number(m[2]); cur.tx += Number(m[3]); }
        });
    } catch (e) {}
    if (lastDash && now > lastDash.at) {
        var per = function(k) { return cur[k] >= lastDash[k] ? Math.round((cur[k] - lastDash[k]) * 1000 / (now - lastDash.at)) : null; };
        out.diskRead = per('rd'); out.diskWrite = per('wr'); out.rx = per('rx'); out.tx = per('tx');
    }
    lastDash = cur;
    // The link of the default route, and its speed when it has one (cables do).
    try {
        var r = fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1).map(function(l) { return l.split('\t'); })
            .filter(function(f) { return f[1] === '00000000'; })
            .sort(function(a, b) { return Number(a[6]) - Number(b[6]); })[0];
        if (r) {
            out.iface = r[0];
            var sp = readNum('/sys/class/net/' + r[0] + '/speed');
            out.linkMbps = sp && sp > 0 ? sp : null;
        }
    } catch (e) {}
}
var path = require('path');
var crypto = require('crypto');
var util = require('util');
var execSync = require('child_process').execSync;
var exec = require('child_process').exec;
var spawn = require('child_process').spawn;
var execAsync = util.promisify(exec);

// ===== Top-level audio/recorder state =====
// These used to be declared inside individual handlers in the original
// Flipper One server. Node 22+ throws ReferenceError on read of an
// undeclared identifier (the old "var-hoist-to-undefined" behaviour
// is gone in strict-ish module contexts), so they have to live at
// module scope. Initialised to safe defaults so every `if (audioChild)`
// / `if (!radioPlaying)` check works on first call.
var audioChild      = null;     // sox/mpg123 child for /api/sound/play and /api/radio/play
var radioPlaying    = false;    // true while a radio stream is active
var radioUrl        = null;     // last URL passed to /api/radio/play (for restart)
var walkieChild     = null;     // sox loop child for the Walkie Talkie scene
var walkieRunning   = false;    // gate so child-exit auto-respawn knows when to stop
var recordChild     = null;     // sox/arecord child for /api/record/start
var recordingPath   = null;     // file currently being written by recordChild
var recordLevel     = 0;        // 0..1 peak from the level monitor (SSE)
var playbackChild   = null;     // sox child for /api/record/play
var playbackStart   = 0;        // Date.now() when current play segment started
var playbackOffsetMs= 0;        // resume-from offset in ms
var playbackPath    = null;     // file currently being played back
var playbackPaused  = false;
var micChild        = null;     // arecord child for /api/mic/level monitor
var micLeft         = 0;        // 0..100 percent peak, left channel
var micRight        = 0;        // 0..100 percent peak, right channel
var micSubscribers  = [];       // SSE response objects for /api/mic/level/stream
var lastRadioErr = '';

// Async exec helper that swallows errors. Returns { stdout, stderr } on
// success, null on any failure (non-zero exit, timeout, missing binary).
// Endpoints aggregating several commands chain through this so a shell
// failure in one step doesn't fault the whole refresh, and — crucially —
// the Node loop never blocks on a subprocess: that's fatal for the
// touchpad SSE stream that lives in the same process.
function tryExec(cmd, opts) {
    return execAsync(cmd, opts || { encoding: 'utf8' }).then(
        function(r) { return r; },
        function()  { return null; }
    );
}

// Background refresher: invokes `fn` (returns Promise), waits for it to
// settle, sleeps `ms`, repeats. Errors are logged but never break the
// loop. Using setTimeout chains instead of setInterval guarantees no
// overlap when a refresh runs longer than its period.
function startRefreshLoop(name, fn, ms) {
    function tick() {
        Promise.resolve().then(fn).catch(function(e) {
            console.warn('[' + name + '] refresh error: ' + (e && e.message || e));
        }).then(function() {
            setTimeout(tick, ms);
        });
    }
    tick();
}

// ── Network LEDs ─────────────────────────────────────────────────
// "Network LEDs" — the four RGB LEDs along the top of the Flipper
// One that surface networking state: wifi, eth0, eth1, link.
// Backed by sysfs at /sys/class/leds/. Sysfs entries are
// root-owned so every write goes through
// `sudo sh -c 'echo X > /path'` — passwordless sudo is configured
// for the `user` account on these devices, so the shell call
// returns without prompting.
//
// Usage model:
//   • ledState['name'] holds the LAST-applied target so we only
//     rewrite when something actually changes (cuts unnecessary
//     sysfs writes during the 1 Hz tick).
//   • applyLedTarget(name, target) writes only the diff,
//     respecting the kernel's ordering rules (set trigger=none
//     before manual color/brightness, set color BEFORE trigger
//     when activating one).
//   • applyLedsFromState() runs every second + after every wifi
//     state change, mapping (wifiCache + ethernetCache + the
//     transient `ledWifiConnecting` flag) → LED states.
var ledState = {};
function _shellQuote(s) { return JSON.stringify(String(s)); }
function _writeLedFile(led, file, value) {
    var path = '/sys/class/leds/' + led + '/' + file;
    var inner = 'echo ' + value + ' > ' + path;
    var cmd = 'sudo sh -c ' + _shellQuote(inner);
    exec(cmd, { encoding: 'utf8', timeout: 2000 }, function() {});
}
// Apply a target {trigger, multi_intensity?, brightness?,
// delay_on?, delay_off?} to `led`. Diffs against the last
// applied target so untouched fields skip the write.
function applyLedTarget(led, target) {
    var prev = ledState[led] || {};
    var t    = target.trigger || 'none';
    if (t === 'none') {
        // Manual control — release any active trigger first so
        // subsequent multi_intensity / brightness writes stick.
        if (prev.trigger !== 'none') {
            _writeLedFile(led, 'trigger', 'none');
        }
        if (target.multi_intensity != null
            && target.multi_intensity !== prev.multi_intensity) {
            _writeLedFile(led, 'multi_intensity', target.multi_intensity);
        }
        if (target.brightness != null
            && target.brightness !== prev.brightness) {
            _writeLedFile(led, 'brightness', target.brightness);
        }
    } else {
        // Trigger-driven (e.g. timer for breathing). Set
        // multi_intensity FIRST so the trigger has a colour
        // when it activates, then switch trigger, then any
        // trigger-specific knobs.
        if (target.multi_intensity != null
            && target.multi_intensity !== prev.multi_intensity) {
            _writeLedFile(led, 'multi_intensity', target.multi_intensity);
        }
        if (t !== prev.trigger) {
            _writeLedFile(led, 'trigger', t);
        }
        if (target.delay_on != null
            && target.delay_on !== prev.delay_on) {
            _writeLedFile(led, 'delay_on', target.delay_on);
        }
        if (target.delay_off != null
            && target.delay_off !== prev.delay_off) {
            _writeLedFile(led, 'delay_off', target.delay_off);
        }
    }
    ledState[led] = target;
}
function ledOff(led) {
    applyLedTarget(led, { trigger: 'none', brightness: '0' });
}
// Transient flag — set true at the start of POST /api/wifi/connect,
// flipped back to false when the call resolves. Drives the wifi
// LED's "breathing blue" pattern via the timer trigger.
var ledWifiConnecting = false;
// Link LED state — driven entirely by POST /api/led/link from
// other applications. Kept here so applyLedsFromState() doesn't
// stomp it during periodic ticks.
var ledLinkOn = false;
// Manual override — when true, applyLedsFromState() bows out so
// the testing scene's direct /api/led/set writes stick. Toggled
// via /api/led/manual.
var ledManualMode = false;
function applyLedsFromState() {
    if (ledManualMode) return;
    // ── Wi-Fi ──
    // Status colour is full cyan (0,255,255) — picked in the
    // Network LEDs testing scene and confirmed against the
    // physical hardware.
    var wifiLed = 'flipper-one:rgb:wifi';
    if (ledWifiConnecting) {
        // Breathing cyan while a connect is in flight. Timer
        // trigger gives a slow blink (500/500); not a true
        // sine "breath" but cheap and recognisable.
        applyLedTarget(wifiLed, {
            trigger:         'timer',
            multi_intensity: '0 255 255',
            delay_on:        '500',
            delay_off:       '500'
        });
    } else if (wifiCache && wifiCache.connected) {
        applyLedTarget(wifiLed, {
            trigger:         'none',
            multi_intensity: '0 255 255',
            brightness:      '255'
        });
    } else {
        ledOff(wifiLed);
    }
    // ── Ethernet ── interface name → LED slot:
    //   end0 → flipper-one:rgb:eth0
    //   end1 → flipper-one:rgb:eth1
    var ethMap = { 'end0': 'flipper-one:rgb:eth0',
                   'end1': 'flipper-one:rgb:eth1' };
    for (var ei = 0; ei < (ethernetCache || []).length; ei++) {
        var iface = ethernetCache[ei];
        var led   = ethMap[iface.name];
        if (!led) continue;
        // "Connected" = state string contains the word
        // (matches both nmcli's cleaned output and our
        // ip-address fallback).
        var isUp = !!(iface.state
                      && iface.state.indexOf('connected') !== -1
                      && iface.state.indexOf('disconnected') === -1);
        if (isUp) {
            // Status colour for both ETH LEDs is a lime green
            // (120,255,0) — picked in the Network LEDs testing
            // scene against the physical hardware.
            applyLedTarget(led, {
                trigger:         'none',
                multi_intensity: '120 255 0',
                brightness:      '255'
            });
        } else {
            ledOff(led);
        }
    }
    // Always ensure unmapped eth slot is off (e.g. eth1 LED
    // when only end0 is wired).
    for (var k in ethMap) {
        var found = false;
        for (var ej = 0; ej < (ethernetCache || []).length; ej++) {
            if (ethernetCache[ej].name === k) { found = true; break; }
        }
        if (!found) ledOff(ethMap[k]);
    }
    // ── Link ──  Driven by /api/led/link; this branch just
    // re-asserts the flag every tick so nothing else can drift
    // it (e.g. the kernel default coming back after a reboot).
    var linkLed = 'flipper-one:rgb:link';
    if (ledLinkOn) {
        applyLedTarget(linkLed, {
            trigger:         'none',
            multi_intensity: '0 0 255',
            brightness:      '255'
        });
    } else {
        ledOff(linkLed);
    }
}

var PORT = 8899;
var BIND = process.env.FLIPPER_BIND || '0.0.0.0';

// Regenerated on every process start. The browser polls /api/version
// and triggers location.reload() when this value changes, so the UI
// reloads itself after a variant switch without needing cog to restart.
var SERVER_ID = crypto.randomBytes(8).toString('hex');

// On Linux (Flipper), root is required for sysfs access
if (process.platform === 'linux' && process.getuid() !== 0) {
    console.error('Error: server must be run as root on Linux');
    process.exit(1);
}

var MIME = {
    '.html': 'text/html',
    '.css':  'text/css',
    '.js':   'application/javascript',
    '.png':  'image/png',
    '.ico':  'image/x-icon',
    '.json': 'application/json',
    '.wav':  'audio/wav'
};

var BASE = __dirname;

var PSU = '/sys/class/power_supply/bq28z610-0';
var QMI_DEV = '/dev/cdc-wdm0';

// ── Touchpad ABS_X / ABS_Y SSE stream ──────────────────────────────────
//
// Open /dev/input/event1 once at startup. The kernel emits 24-byte
// input_event structs (16-byte timeval + u16 type + u16 code + s32 value).
// Three integer fields per event at fixed offsets — no text, no spawn,
// no child process. On each EV_SYN/SYN_REPORT we flush the current
// "x,y,touching" triple to every SSE subscriber as one short line. With
// no subscribers we skip the write entirely, so idle cost is zero.
// Auto-detect Waveshare/Goodix touch (or built-in raspberrypi-ts)
// from /proc/bus/input/devices. Set TOUCH_DEVICE env to override.
// Auto-detect Waveshare/Goodix touch (or built-in raspberrypi-ts) ...
function findTouchDevice() {
    if (TOUCH_DEVICE) return TOUCH_DEVICE;
    try {
        var txt = fs.readFileSync('/proc/bus/input/devices', 'utf8');
        var blocks = txt.split('\n\n');
        for (var i = 0; i < blocks.length; i++) {
            var b = blocks[i];
            if (!/Name="[^"]*(Goodix|TouchScreen|touchscreen|raspberrypi-ts|FT5|GT911|EP0790)/i.test(b)) continue;
            var h = b.match(/Handlers=[^\n]*?\b(event\d+)/);
            if (h) return '/dev/input/' + h[1];
        }
    } catch (e) {}
    return null;
}
var TOUCHPAD_DEV = findTouchDevice();
console.log('[touch] device = ' + (TOUCHPAD_DEV || '(none detected)'));
var touchpadClients = new Set();
var tpX = 0, tpY = 0, tpTouching = false;
function startTouchpadStream() {
    if (!TOUCHPAD_DEV) { console.warn('[touchpad] no device — SSE disabled'); return; }
    var stream;
    try { stream = fs.createReadStream(TOUCHPAD_DEV); }
    catch (e) { console.warn('[touchpad] open failed: ' + e.message); return; }
    stream.on('data', function(chunk) {
        for (var off = 0; off + 24 <= chunk.length; off += 24) {
            var type = chunk.readUInt16LE(off + 16);
            var code = chunk.readUInt16LE(off + 18);
            var val  = chunk.readInt32LE (off + 20);
            if (type === 3) {
                if      (code === 0) tpX = val;
                else if (code === 1) tpY = val;
            } else if (type === 1 && code === 330) {
                tpTouching = (val === 1);
            } else if (type === 0 && code === 0 && touchpadClients.size) {
                var line = 'data:' + tpX + ',' + tpY + ',' + (tpTouching ? 1 : 0) + '\n\n';
                touchpadClients.forEach(function(res) { res.write(line); });
            }
        }
    });
    stream.on('error', function(e) { console.warn('[touchpad] ' + e.message); });
    console.log('[touchpad] streaming ABS_X/ABS_Y from ' + TOUCHPAD_DEV);
}

// Bandwidth tracking: previous byte counters + timestamp
var bwPrev = { rx: 0, tx: 0, ts: 0, iface: null };

function readSysInt(p) {
    try { return parseInt(fs.readFileSync(p, 'utf8').trim(), 10); }
    catch (e) { return null; }
}

function getBandwidth(iface) {
    if (!iface) return { dlMbps: null, ulMbps: null };
    var rx = readSysInt('/sys/class/net/' + iface + '/statistics/rx_bytes');
    var tx = readSysInt('/sys/class/net/' + iface + '/statistics/tx_bytes');
    var now = Date.now();

    if (rx === null || tx === null) return { dlMbps: null, ulMbps: null };

    var result = { dlMbps: null, ulMbps: null };
    if (bwPrev.iface === iface && bwPrev.ts > 0) {
        var dtSec = (now - bwPrev.ts) / 1000;
        if (dtSec > 0.05) {
            result.dlMbps = +((rx - bwPrev.rx) * 8 / 1000000 / dtSec).toFixed(1);
            result.ulMbps = +((tx - bwPrev.tx) * 8 / 1000000 / dtSec).toFixed(1);
        }
    }
    bwPrev.rx = rx;
    bwPrev.tx = tx;
    bwPrev.ts = now;
    bwPrev.iface = iface;
    return result;
}

function deepGet(obj, keyPath) {
    var parts = keyPath.split('.');
    var cur = obj;
    for (var i = 0; i < parts.length; i++) {
        if (cur === null || cur === undefined || typeof cur !== 'object') return null;
        cur = cur[parts[i]];
    }
    return cur !== undefined && cur !== null ? cur : null;
}

function rxMatch(str, re) {
    var m = str.match(re);
    return m ? m[1] : null;
}

// Last-known modem snapshot. Refreshed asynchronously every second by
// refreshModem(); HTTP /api/modem returns this object directly without
// any shell-out, so modem info is never on the request path's hot loop.
var modemCache = { available: false };

async function refreshModem() {
    var result = { available: false, phone: phoneLink() };
    if (result.phone && result.phone.ip) {
        var pbw = getBandwidth(result.phone.dev);
        result.phone.dlMbps = pbw.dlMbps;
        result.phone.ulMbps = pbw.ulMbps;
    }

    // 'any': the number goes up every time the modem is plugged in again.
    var mmRes = await tryExec('mmcli -m any -J 2>/dev/null', { encoding: 'utf8', timeout: 3000 });
    if (!mmRes) { modemCache = result; return; }
    var mm;
    try { mm = JSON.parse(mmRes.stdout); }
    catch (e) { modemCache = result; return; }

    var modem = mm.modem || mm;
    result.available = true;

    result.model = deepGet(modem, 'generic.model') || deepGet(modem, 'hardware.model') || null;
    result.operator = deepGet(modem, '3gpp.operator-name') || null;
    result.operatorCode = deepGet(modem, '3gpp.operator-code') || null;
    result.state = deepGet(modem, 'generic.state') || null;
    result.failed = deepGet(modem, 'generic.state-failed-reason') || null;
    result.unlock = deepGet(modem, 'generic.unlock-required') || null;
    if (result.failed === '--') result.failed = null;
    if (result.unlock === '--' || result.unlock === 'sim-pin2') result.unlock = null;

    var techs = deepGet(modem, 'generic.access-technologies') || [];
    if (typeof techs === 'string') techs = techs.split(',').map(function(s) { return s.trim(); });
    result.accessTech = techs;

    var sq = deepGet(modem, 'generic.signal-quality');
    if (sq && typeof sq === 'object') {
        result.signalQuality = parseInt(sq.value, 10) || null;
    } else if (sq) {
        result.signalQuality = parseInt(sq, 10) || null;
    } else {
        result.signalQuality = null;
    }

    result.ip4 = null;
    result.ip6 = null;
    result.iface = null;
    var bearers = deepGet(modem, 'generic.bearers') || [];
    if (bearers.length > 0) {
        var bPath = bearers[bearers.length - 1];
        var bNum = bPath.match(/(\d+)$/);
        if (bNum) {
            var bRes = await tryExec('mmcli -b ' + bNum[1] + ' -J 2>/dev/null', { encoding: 'utf8', timeout: 2000 });
            if (bRes) {
                try {
                    var bearer = JSON.parse(bRes.stdout);
                    var b = bearer.bearer || bearer;
                    result.ip4 = deepGet(b, 'ipv4-config.address') || null;
                    result.ip6 = deepGet(b, 'ipv6-config.address') || null;
                    result.iface = deepGet(b, 'status.interface') || null;
                } catch (e) {}
            }
        }
    }

    var bw = getBandwidth(result.iface);
    result.dlMbps = bw.dlMbps;
    result.ulMbps = bw.ulMbps;

    var ssRes = await tryExec(
        'qmicli -d ' + QMI_DEV + ' --device-open-proxy --nas-get-serving-system 2>/dev/null',
        { encoding: 'utf8', timeout: 2000 });
    if (ssRes && fs.existsSync(QMI_DEV)) {
        var ss = ssRes.stdout;
        result.cellId = rxMatch(ss, /3GPP cell ID:\s*'(\d+)'/);
        result.tac = rxMatch(ss, /LTE tracking area code:\s*'(\d+)'/);
        result.mcc = rxMatch(ss, /MCC:\s*'(\d+)'/);
        result.mnc = rxMatch(ss, /MNC:\s*'(\d+)'/);
    }

    var clRes = await tryExec(
        'qmicli -d ' + QMI_DEV + ' --device-open-proxy --nas-get-cell-location-info 2>/dev/null',
        { encoding: 'utf8', timeout: 2000 });
    if (clRes) {
        var cl = clRes.stdout;
        var earfcnMatch = cl.match(/EUTRA Absolute RF Channel Number:\s*'(\d+)'\s*\(([^)]+)\)/);
        if (earfcnMatch) {
            result.earfcn = earfcnMatch[1];
            result.band = earfcnMatch[2];
        }
        result.pci = rxMatch(cl, /Serving Cell ID:\s*'(\d+)'/);
    }

    var sigRes = await tryExec(
        'qmicli -d ' + QMI_DEV + ' --device-open-proxy --nas-get-signal-strength 2>/dev/null',
        { encoding: 'utf8', timeout: 2000 });
    if (sigRes) {
        var sig = sigRes.stdout;
        result.rsrp = rxMatch(sig, /RSRP:[\s\S]*?Network '[^']*':\s*'([^']+)'/);
        result.rsrq = rxMatch(sig, /RSRQ:[\s\S]*?Network '[^']*':\s*'([^']+)'/);
        result.sinr = rxMatch(sig, /SINR[^:]*:\s*'([^']+)'/);
    }

    modemCache = result;
}

function readInt(filePath) {
    try {
        return parseInt(fs.readFileSync(filePath, 'utf8').trim(), 10);
    } catch (e) {
        return null;
    }
}

function readStr(filePath) {
    try {
        return fs.readFileSync(filePath, 'utf8').trim();
    } catch (e) {
        return null;
    }
}

// Find the thermal zone registered by the battery fuel-gauge driver
// (bq28z610-0 on FlipperOne). We scan every /sys/class/thermal/thermal_zoneN
// and match the `type` file against the PSU driver name — zone indices can
// vary between kernels, so matching by type is more robust than hard-coding
// a zone number. Returns { zone, type, tempC } or null.
function getBatteryTemp() {
    var base = '/sys/class/thermal';
    var entries;
    try { entries = fs.readdirSync(base); }
    catch (e) { return null; }

    // The PSU path ends with the driver instance (e.g. "bq28z610-0") and
    // that's exactly the string exposed in thermal_zone*/type.
    var psuName = PSU.split('/').pop();

    for (var i = 0; i < entries.length; i++) {
        var name = entries[i];
        if (name.indexOf('thermal_zone') !== 0) continue;
        var type = readStr(base + '/' + name + '/type');
        if (!type) continue;
        // Prefer exact match on the PSU driver name; fall back to any
        // zone whose type starts with "bq" (battery gauge) if the rename
        // changes between board revisions.
        var isBattery = (type === psuName) || /^bq\d/i.test(type);
        if (!isBattery) continue;
        var milliC = readInt(base + '/' + name + '/temp');
        if (milliC === null) continue;
        return { zone: name, type: type, tempC: +(milliC / 1000).toFixed(1) };
    }
    return null;
}

// SoC package temperature. Scans /sys/class/thermal for the zone whose
// `type` is `package-thermal` (the Rockchip SoC package sensor on FlipperOne);
// falls back to any zone whose type contains "package". Zone indices can
// vary between kernels, so matching by type is the robust approach.
// Returns { zone, type, tempC } or null.
function getCpuTemp() {
    var base = '/sys/class/thermal';
    var entries;
    try { entries = fs.readdirSync(base); }
    catch (e) { return null; }

    var fallback = null;
    for (var i = 0; i < entries.length; i++) {
        var name = entries[i];
        if (name.indexOf('thermal_zone') !== 0) continue;
        var type = readStr(base + '/' + name + '/type');
        if (!type) continue;
        var exact = (type === 'package-thermal');
        var fuzzy = /package|cpu-thermal/i.test(type);      // cpu-thermal: Raspberry Pi
        if (!exact && !fuzzy) continue;
        var milliC = readInt(base + '/' + name + '/temp');
        if (milliC === null) continue;
        var entry = { zone: name, type: type, tempC: +(milliC / 1000).toFixed(1) };
        if (exact) return entry;
        if (!fallback) fallback = entry;
    }
    return fallback;
}

// Battery power flow in watts. The bq28z610 gauge writes a smoothed
// average to `power_avg` in microwatts. Sign convention: negative values
// mean the pack is discharging (load draws from battery), positive means
// charging.
// Without a battery gauge (the Pi) at least: is the 5 V input too low, or
// did a USB port draw too much in the last minute? state ok | low | usb.
function getPowerUsage() {
    var uW = readInt(PSU + '/power_avg');
    if (uW !== null) return { watts: +(uW / 1000000).toFixed(2) };
    var overload = usbOverloaded();
    return { watts: null, state: supplyTooLow() ? 'low' : overload ? 'usb' : 'ok' };
}

// Every USB port counts how often it drew too much power.
var usbCount = { total: null, changed: 0 };
function usbOverloaded() {
    var total = 0, base = '/sys/bus/usb/devices/';
    try {
        fs.readdirSync(base).forEach(function(dev) {
            if (dev.indexOf(':') < 0) return;               // the hubs' interfaces hold the ports
            fs.readdirSync(base + dev).forEach(function(port) {
                if (/-port\d+$/.test(port)) total += readInt(base + dev + '/' + port + '/over_current_count') || 0;
            });
        });
    } catch (e) {}
    if (usbCount.total !== null && total > usbCount.total) usbCount.changed = Date.now();
    usbCount.total = total;
    return Date.now() - usbCount.changed < 60000;
}

// The Pi's own check of its 5 V input: true, false or null (not a Pi).
// The kernel checks it every 2 seconds.
function supplyTooLow() {
    var base = '/sys/class/hwmon/', chips = [];
    try { chips = fs.readdirSync(base); } catch (e) {}
    for (var i = 0; i < chips.length; i++) {
        if (readStr(base + chips[i] + '/name') !== 'rpi_volt') continue;
        var alarm = readInt(base + chips[i] + '/in0_lcrit_alarm');
        return alarm === null ? null : alarm === 1;
    }
    return null;
}
var ups = require('./ups')({ port: process.env.UPS_PORT });

// source: 'battery' with a battery or UPS that can be read, else 'direct'.
function getPowerInfo() {
    var result = { available: false, source: 'direct', lowVoltage: supplyTooLow() };
    if (!fs.existsSync(PSU)) {
        var u = ups.state();
        if (!u) return result;
        return {
            available: true, source: 'battery', lowVoltage: result.lowVoltage, capacity: u.capacity,
            status: !u.plugged ? 'Discharging' : u.capacity >= 100 ? 'Full' : 'Charging',
            voltage: u.voltage, current: null, power: null, chargeNow: null, chargeFull: null,
            timeToEmpty: null, timeToFull: null, temp: null
        };
    }
    result.source = 'battery';

    result.available = true;
    result.status = readStr(PSU + '/status');
    result.capacity = readInt(PSU + '/capacity');

    var v_uV = readInt(PSU + '/voltage_now');
    var i_uA = readInt(PSU + '/current_now');
    var p_uW = readInt(PSU + '/power_now');

    result.voltage = v_uV !== null ? +(v_uV / 1000000).toFixed(3) : null;
    result.current = i_uA !== null ? +(i_uA / 1000000).toFixed(3) : null;

    // Power: prefer power_now, fallback to V*I
    if (p_uW !== null) {
        result.power = +(p_uW / 1000000).toFixed(3);
    } else if (v_uV !== null && i_uA !== null) {
        result.power = +((v_uV * i_uA) / 1000000000000).toFixed(3);
    } else {
        result.power = null;
    }

    var chNow = readInt(PSU + '/charge_now');
    var chFull = readInt(PSU + '/charge_full');
    result.chargeNow = chNow !== null ? +(chNow / 1000000).toFixed(3) : null;
    result.chargeFull = chFull !== null ? +(chFull / 1000000).toFixed(3) : null;

    result.timeToEmpty = readInt(PSU + '/time_to_empty_now');
    result.timeToFull = readInt(PSU + '/time_to_full_now');
    result.temp = readInt(PSU + '/temp');

    return result;
}

var routingCache = { connections: [], dns: [] };

// A phone that shares its internet over USB, by its driver.
function phoneKind(dev) {
    var driver = '';
    try { driver = path.basename(fs.realpathSync('/sys/class/net/' + dev + '/device/driver')); } catch (e) {}
    return driver === 'ipheth' ? 'iPhone' : driver === 'rndis_host' ? 'Android phone' : null;
}
function phoneLink() {
    var devs = [];
    try { devs = fs.readdirSync('/sys/class/net'); } catch (e) {}
    for (var i = 0; i < devs.length; i++) {
        var kind = phoneKind(devs[i]);
        if (!kind) continue;
        var k = routingCache.connections.filter(function(c) { return c.dev === devs[i]; })[0] || {};
        return { dev: devs[i], kind: kind, ip: k.ip || null, gateway: k.gateway || null, internet: !!k.internet,
                 link: readSysInt('/sys/class/net/' + devs[i] + '/carrier') === 1 };
    }
    return null;
}

// What kind of connection a network device is, for people.
function linkType(dev) {
    var base = '/sys/class/net/' + dev;
    var phone = phoneKind(dev);
    if (phone) return phone;
    if (fs.existsSync(base + '/wireless') || fs.existsSync(base + '/phy80211')) return 'Wi-Fi';
    if (fs.existsSync(base + '/bridge')) return 'Bridge';
    if (/^(wwan|wwp)/.test(dev) || dev === modemCache.iface) return '4G';
    if (/^(tun|tap|wg|ppp)/.test(dev)) return 'VPN';
    if (/^(usb|flipusb)/.test(dev)) return 'USB';
    var real = '';
    try { real = fs.realpathSync(base + '/device'); } catch (e) {}
    if (/^(eth|en)/.test(dev)) return /\/usb\d/.test(real) ? 'USB Ethernet' : 'Ethernet';
    return 'Network';
}

async function refreshRouting() {
    var routes = [], addrs = [], dns = [];
    var r = await tryExec('ip -j -4 route show default', { encoding: 'utf8', timeout: 2000 });
    var a = await tryExec('ip -j -4 addr show', { encoding: 'utf8', timeout: 2000 });
    try { routes = JSON.parse(r.stdout); } catch (e) {}
    try { addrs = JSON.parse(a.stdout); } catch (e) {}
    try {
        fs.readFileSync('/etc/resolv.conf', 'utf8').split('\n').forEach(function(l) {
            var m = l.match(/^nameserver\s+(\S+)/);
            if (m && m[1].indexOf(':') < 0) dns.push(m[1]);
        });
    } catch (e) {}
    var list = [];
    addrs.forEach(function(x) {
        if (x.ifname === 'lo' || !x.addr_info || !x.addr_info.length) return;
        var own = routes.filter(function(rt) { return rt.dev === x.ifname; })
            .sort(function(p, q) { return (p.metric || 0) - (q.metric || 0); })[0];
        list.push({ dev: x.ifname, type: linkType(x.ifname), ip: x.addr_info[0].local,
                    name: x.ifname === wifiCache.iface ? wifiCache.ssid : '',
                    gateway: own ? own.gateway || null : null, metric: own ? (own.metric || 0) : null });
    });
    // The internet goes through the default route with the lowest priority number.
    list.sort(function(p, q) {
        return (p.metric === null) - (q.metric === null) || (p.metric || 0) - (q.metric || 0) || (p.dev < q.dev ? -1 : 1);
    });
    if (list.length && list[0].metric !== null) list[0].internet = true;
    routingCache = { connections: list, dns: dns };
}

/** Router, internet and name lookup reachable? Times in ms, or null. */
function checkRouting(done) {
    var used = routingCache.connections.filter(function(k) { return k.internet; })[0];
    function ping(host, next) {
        if (!host) return next(null);
        require('child_process').execFile('ping', ['-n', '-c', '1', '-W', '2', host], { timeout: 4000 }, function(err, out) {
            var m = !err && /time=([\d.]+)/.exec(out);
            next(m ? Math.max(1, Math.round(+m[1])) : null);
        });
    }
    ping(used && used.gateway, function(gateway) {
        ping('1.1.1.1', function(internet) {
            require('dns').lookup('example.com', function(err) {
                done({ gateway: gateway, internet: internet, dns: !err, via: used ? used.dev : null });
            });
        });
    });
}

// `flipusb0` is the USB-gadget Ethernet device created on builds
// that ship the cdc_ether/g_ether kernel module. NetworkManager
// usually treats it as `unmanaged`, so its IPs (typically a
// link-local 169.254.x.x set by a startup script) won't appear
// via `nmcli device show` — the fallback `ip -j addr show <iface>`
// pass below picks them up.
// Wired ports by hardware rather than by name: the Pi calls them eth0 and
// eth1, the Flipper end0 and end1. Built-in port first, then USB adapters.
function ethInterfaces() {
    var names = [];
    try {
        names = fs.readdirSync('/sys/class/net').filter(function(n) {
            if (/^flipusb\d+$/.test(n)) return true;
            var dir = '/sys/class/net/' + n;
            return /^(eth|end|enx|enp|ens|eno)/.test(n)
                && fs.existsSync(dir + '/device') && !fs.existsSync(dir + '/wireless');
        });
    } catch (e) {}
    function rank(n) { return /^flipusb/.test(n) ? 2 : /^enx/.test(n) ? 1 : 0; }
    return names.sort(function(a, b) { return rank(a) - rank(b) || (a < b ? -1 : 1); });
}

var ethernetCache = [];

async function refreshEthernet() {
    var ifaces = [];
    var names = ethInterfaces();
    for (var i = 0; i < names.length; i++) {
        var name = names[i];

        var info = { name: name, state: null, ip4: [], ip6: [], gateway4: null, gateway6: null, dns: [] };
        var nmRes = await tryExec('nmcli -t device show ' + name + ' 2>/dev/null', { encoding: 'utf8', timeout: 3000 });
        if (nmRes) {
            var lines = nmRes.stdout.split('\n');
            for (var j = 0; j < lines.length; j++) {
                var parts = lines[j].split(':');
                var key = parts[0];
                var val = parts.slice(1).join(':');
                if (key === 'GENERAL.STATE') info.state = val;
                else if (key.match(/^IP4\.ADDRESS/)) info.ip4.push(val);
                else if (key.match(/^IP6\.ADDRESS/)) info.ip6.push(val);
                else if (key === 'IP4.GATEWAY') info.gateway4 = val || null;
                else if (key === 'IP6.GATEWAY') info.gateway6 = val || null;
                else if (key.match(/^IP4\.DNS/)) info.dns.push(val);
            }
        } else {
            info.state = 'unavailable';
        }
        var carrier = readSysInt('/sys/class/net/' + name + '/carrier');
        if (carrier === 0) info.state = 'disconnected (no carrier)';
        info.cable = carrier === 1;
        info.bridged = fs.existsSync('/sys/class/net/' + name + '/brport');     // a port of the network bridge

        info.speed = null;
        if (carrier !== 0) {
            var ethRes = await tryExec('ethtool ' + name + ' 2>/dev/null', { encoding: 'utf8', timeout: 1500 });
            if (ethRes) {
                var speedMatch = ethRes.stdout.match(/^\s*Speed:\s*([^\s]+)/m);
                if (speedMatch && speedMatch[1] !== 'Unknown!' && speedMatch[1] !== 'Unknown') {
                    info.speed = speedMatch[1];
                }
            }
        }
        info.rxBytes = readSysInt('/sys/class/net/' + name + '/statistics/rx_bytes');
        info.txBytes = readSysInt('/sys/class/net/' + name + '/statistics/tx_bytes');

        if (info.ip4.length === 0 && carrier !== 0) {
            var ipRes = await tryExec('ip -j addr show ' + name + ' 2>/dev/null',
                { encoding: 'utf8', timeout: 1500 });
            if (ipRes) {
                try {
                    var ipdata = JSON.parse(ipRes.stdout);
                    if (Array.isArray(ipdata) && ipdata[0]
                            && Array.isArray(ipdata[0].addr_info)) {
                        var addrs = ipdata[0].addr_info;
                        for (var ki = 0; ki < addrs.length; ki++) {
                            var a = addrs[ki];
                            if (!a || !a.local) continue;
                            var cidr = a.local + '/' + a.prefixlen;
                            if (a.family === 'inet')       info.ip4.push(cidr);
                            else if (a.family === 'inet6') info.ip6.push(cidr);
                        }
                        if (info.ip4.length > 0
                            && (!info.state || info.state.indexOf('connected') === -1)) {
                            info.state = 'connected';
                        }
                    }
                } catch (e) {}
            }
        }

        // The Pi's built-in port is run by systemd-networkd, which
        // NetworkManager reports as "unmanaged" even when it is online.
        if (carrier === 1 && info.ip4.length && /unmanaged/.test(info.state || '')) {
            info.state = 'connected';
        }

        info.ipv4Method = null;
        if (carrier !== 0) {
            var actRes = await tryExec('nmcli -t -f NAME,DEVICE connection show --active 2>/dev/null',
                { encoding: 'utf8', timeout: 1500 });
            if (actRes) {
                var actLines = actRes.stdout.split('\n');
                var connName = null;
                for (var ai = 0; ai < actLines.length; ai++) {
                    var ln = actLines[ai];
                    if (!ln) continue;
                    var idx = -1;
                    for (var p = ln.length - 1; p >= 0; p--) {
                        if (ln.charAt(p) === ':' && (p === 0 || ln.charAt(p - 1) !== '\\')) { idx = p; break; }
                    }
                    if (idx === -1) continue;
                    var dev = ln.substring(idx + 1);
                    if (dev === name) {
                        connName = ln.substring(0, idx).replace(/\\:/g, ':');
                        break;
                    }
                }
                if (connName) {
                    var methodRes = await tryExec(
                        'nmcli -t -f ipv4.method connection show "' + connName.replace(/"/g, '\\"') + '" 2>/dev/null',
                        { encoding: 'utf8', timeout: 1500 });
                    if (methodRes) {
                        var mm = methodRes.stdout.match(/ipv4\.method:(.+)/);
                        if (mm) info.ipv4Method = mm[1].trim();
                    }
                }
            }
        }
        ifaces.push(info);
    }
    ethernetCache = ifaces;
}

var diskCache = { device: '/dev/mmcblk0p2', mounted: false };

async function refreshDisk() {
    var result = { device: '/dev/mmcblk0p2', mounted: false };
    var r = await tryExec('df -k /dev/mmcblk0p2 2>/dev/null', { encoding: 'utf8' });
    if (r) {
        var lines = r.stdout.trim().split('\n');
        if (lines.length >= 2) {
            var parts = lines[1].trim().split(/\s+/);
            var totalKB = parseInt(parts[1], 10);
            var usedKB = parseInt(parts[2], 10);
            result.mounted = true;
            result.totalGB = +(totalKB / 1048576).toFixed(1);
            result.usedGB = +(usedKB / 1048576).toFixed(1);
        }
    }
    diskCache = result;
}

// ===== Raspberry Pi 4 / Kali / X11 / DSI-1 config =====
var MEDIA_BASE     = process.env.MEDIA_BASE     || '/home/kali/media-box';
var SOUND_DIR      = process.env.SOUND_DIR      || path.join(MEDIA_BASE, 'sounds');
var RECORDINGS_DIR = process.env.RECORDINGS_DIR || path.join(MEDIA_BASE, 'recordings');
var MEDIA_USER     = process.env.MEDIA_USER     || 'kali';
var X_DISPLAY      = process.env.DISPLAY        || ':0';
var X_AUTHORITY    = process.env.XAUTHORITY     || ('/home/' + MEDIA_USER + '/.Xauthority');
var DSI_DEFAULT_MODE = process.env.DSI_MODE     || '1024x600';
var TOUCH_DEVICE   = process.env.TOUCH_DEVICE   || null; // auto-detected at startup if null
// True only while a radio stream's mpg123 child is alive. Set
// when playRadioStream starts, cleared when that child exits (a
// dead URL makes mpg123 quit within a second or two) or when any
// stopSound() runs. /api/radio/status reports it so the UI shows
// "Playing" only for an actually-live stream.
var radioPlaying = false;

// ── Kodi JSON-RPC config ────────────────────────────────────────
// Kodi's web server lives on :8080 by default. Auth is OFF in
// this build (user has "Allow remote control via HTTP" ticked
// with no username/password). KODI_HOST stays 127.0.0.1 — the
// proxy is the only thing that talks to Kodi, and the UI talks
// only to the proxy, so Kodi never has to be exposed to the LAN.
var KODI_HOST = process.env.KODI_HOST || '127.0.0.1';
var KODI_PORT = parseInt(process.env.KODI_PORT || '8080', 10);
var KODI_USER = process.env.KODI_USER || '';     // '' = no auth
var KODI_PASS = process.env.KODI_PASS || '';

// Method allowlist — the proxy refuses anything not in here so a
// rogue page on the LAN can't issue arbitrary Kodi RPCs. Extend
// freely as the UI grows; the names are exactly what Kodi's
// JSON-RPC reference uses.
var KODI_ALLOWED = {
    // Liveness
    'JSONRPC.Ping':              true,
    'JSONRPC.Version':           true,
    // D-pad / OSD
    'Input.Up':                  true,
    'Input.Down':                true,
    'Input.Left':                true,
    'Input.Right':               true,
    'Input.Select':              true,
    'Input.Back':                true,
    'Input.Home':                true,
    'Input.ContextMenu':         true,
    'Input.Info':                true,
    'Input.ShowOSD':             true,
    'Input.ShowPlayerProcessInfo': true,
    'Input.ExecuteAction':       true,   // play/pause/stop/skip/etc.
    'Input.SendText':            true,
    // Playback
    'Player.GetActivePlayers':   true,
    'Player.GetItem':            true,
    'Player.GetProperties':      true,
    'Player.PlayPause':          true,
    'Player.Stop':               true,
    'Player.Seek':               true,
    'Player.SetSpeed':           true,
    'Player.GoTo':               true,
    'Player.Open':               true,
    // App-wide
    'Application.GetProperties': true,
    'Application.SetVolume':     true,
    'Application.SetMute':       true,
    'Application.Quit':          true,
    // Windows / settings
    'GUI.ActivateWindow':        true,
    'GUI.ShowNotification':      true,
    'GUI.SetFullscreen':         true,
    // Library / files (read-only)
    'VideoLibrary.GetMovies':    true,
    'VideoLibrary.GetTVShows':   true,
    'VideoLibrary.GetRecentlyAddedMovies': true,
    'AudioLibrary.GetAlbums':    true,
    'AudioLibrary.GetSongs':     true,
    'Files.GetSources':          true,
    'Files.GetDirectory':        true,
    // System power
    'System.Suspend':            true,
    'System.Hibernate':          true,
    'System.Shutdown':           true,
    'System.Reboot':             true
};

// Extra sound entries that live outside SOUND_DIR — the device
// has its stock list under /flipperone-testing/sound/audio_files
// but we also want to expose project-bundled assets (e.g. the
// Walkie Talkie loop) in the same Play sound picker. Keys are the
// display filenames the picker shows; values are entry objects
// with `path` (absolute path on disk) and optional `effects`
// (sox effect string appended to the play command — used here to
// reverse the on-disk reversed file so the picker plays it
// forwards while leaving the asset itself reversed for whatever
// else consumes it). Entries whose path doesn't resolve at read
// time are silently skipped so nothing breaks if the asset is
// missing.
var EXTRA_SOUND_FILES = {
    // Do not modify the on-disk file — playback applies the sox
    // `reverse` effect to flip the stream at play time, leaving
    // the bytes untouched. Format matches spk_mono.wav (PCM
    // s16le, 48000 Hz, mono).
    '415_audio.wav': {
        path:    path.join(BASE, 'assets/apps/walkie_talkie/415_audio.wav'),
        effects: 'reverse'
    }
};

function getSoundFiles() {
    var files = [];
    try {
        var entries = fs.readdirSync(SOUND_DIR);
        for (var i = 0; i < entries.length; i++) {
            if (/\.(wav|flac|ogg|aiff?|mp3|au|snd|caf|w64|wv|amr|voc|sph|xi)$/i.test(entries[i])) files.push(entries[i]);
        }
    } catch (e) {}
    // Append project-bundled extras when their backing file
    // actually exists. Skip names that already appeared in the
    // device listing so we don't end up with duplicates.
    Object.keys(EXTRA_SOUND_FILES).forEach(function(name) {
        if (files.indexOf(name) !== -1) return;
        try {
            if (fs.existsSync(EXTRA_SOUND_FILES[name].path)) files.push(name);
        } catch (e) {}
    });
    files.sort();
    return files;
}

// Resolve a connector's preferred mode as "WxH NNHz". Resolution comes
// from sysfs `modes` (first line = preferred); the refresh rate is
// parsed from the EDID's preferred timing via edid-decode. Cached per
// connector so edid-decode only runs when the resolution changes, not
// on every status poll. Falls back to resolution-only if edid-decode
// is unavailable.
var hdmiModeCache = {};   // connName -> { res, mode }
function getHdmiMode(connName, res) {
    if (!res) return null;
    var c = hdmiModeCache[connName];
    if (c && c.res === res) return c.mode;
    var mode = res;
    try {
        var out = execSync('edid-decode /sys/class/drm/' + connName + '/edid 2>/dev/null',
            { encoding: 'utf8', timeout: 4000 });
        var m = out.match(new RegExp(res + '\\s+([\\d.]+)\\s*Hz'));
        if (m) mode = res + ' ' + Math.round(parseFloat(m[1])) + 'Hz';
    } catch (e) {}
    hdmiModeCache[connName] = { res: res, mode: mode };
    return mode;
}

// Query xrandr (as the desktop user — root has no X auth) for
// every connected output's CURRENT mode. Returns a map of
// output-name → "WxH NNHz" so getHdmiStatus can prefer the live
// mode over the EDID-preferred one from /sys/class/drm.
//
// xrandr --listmonitors gives us only active monitors; what we
// really want is the line under `--query` that begins with the
// connector name and includes "WxH+X+Y" (active geometry) and
// the asterisked refresh-rate mode below it.
function activeXrandrModes() {
    var map = {};
    // --current: what X already knows, no new probe of every output (a
    // --query re-reads EDIDs and stalls X: video stuttered with the TV
    // Media Box app asking every 2 s). Connection state comes from sysfs.
    var dump = xUserCmd('xrandr --current');
    if (!dump) return map;
    var lines = dump.split('\n');
    var current = null;
    for (var i = 0; i < lines.length; i++) {
        var ln = lines[i];
        // Connector header: e.g. "HDMI-1 connected 1920x1080+1024+0 (...)"
        var hdr = ln.match(/^(\S+)\s+connected\s+(?:primary\s+)?(\d+x\d+)\+\d+\+\d+/);
        if (hdr) {
            current = hdr[1];
            map[current] = { res: hdr[2], rate: null };
            continue;
        }
        // Reset on next un-indented "<name> connected/disconnected" header
        if (/^\S+\s+(connected|disconnected)\b/.test(ln)) { current = null; continue; }
        if (!current) continue;
        // Mode lines look like: "   1920x1080     60.00*+  59.94    50.00 ..."
        // The starred rate is the active one.
        var rm = ln.match(/^\s+(\d+x\d+)\s+([\d.]+)\*/);
        if (rm && rm[1] === map[current].res) {
            map[current].rate = Math.round(parseFloat(rm[2]));
        }
    }
    // Collapse to "WxH NNHz" strings.
    var out = {};
    Object.keys(map).forEach(function(k) {
        out[k] = map[k].rate ? map[k].res + ' ' + map[k].rate + 'Hz' : map[k].res;
    });
    return out;
}

// DRM HDMI connector status from sysfs, with the resolution
// reconciled against xrandr's active mode where possible. Pi/Kali
// quirk: /sys/.../modes lists EDID-PREFERRED modes (the TV's
// native), which can differ from what xrandr is actually driving
// (e.g. user picked 1920x1080 in display settings on a 1440p
// TV). Without this reconciliation the UI shows the TV's native
// res and confuses the user.
function getHdmiStatus() {
    var DRM_DIR = '/sys/class/drm';
    var connectors = [];
    var connected = false;
    var resolution = null;
    var xrandrModes = activeXrandrModes();   // { 'HDMI-1': '1920x1080 60Hz', ... }
    try {
        var entries = fs.readdirSync(DRM_DIR);
        for (var i = 0; i < entries.length; i++) {
            // Accept both naming conventions: card*-HDMI-A-N (vc4)
            // and card*-HDMI-N (some kernels). Either way we strip
            // the cardN- prefix to get the xrandr name.
            if (!/-HDMI(-A)?-\d+$/.test(entries[i])) continue;
            var base   = DRM_DIR + '/' + entries[i];
            var xName  = entries[i].replace(/^card\d+-/, '')   // → HDMI-A-1 / HDMI-1
                                   .replace(/^HDMI-A-/, 'HDMI-'); // xrandr uses HDMI-N
            var status = 'unknown';
            try { status = fs.readFileSync(base + '/status', 'utf8').trim(); } catch (e) {}
            var edidBytes = 0;
            try { edidBytes = fs.readFileSync(base + '/edid').length; } catch (e) {}
            var isConn = (status === 'connected')
                       || (status !== 'disconnected' && edidBytes > 0);
            var res = null;
            if (isConn) {
                connected = true;
                // Prefer xrandr's ACTIVE mode (what the user is actually
                // seeing). Fall back to the sysfs/EDID first-line mode
                // only when xrandr isn't reachable (e.g. no X session).
                if (xrandrModes[xName]) {
                    res = xrandrModes[xName];
                } else {
                    var res0 = null;
                    try {
                        var modes = fs.readFileSync(base + '/modes', 'utf8').trim();
                        if (modes) res0 = modes.split('\n')[0].trim() || null;
                    } catch (e) {}
                    res = getHdmiMode(entries[i], res0);
                }
                if (!resolution && res) resolution = res;
            }
            connectors.push({
                name:       entries[i],
                xName:      xName,
                status:     status,
                connected:  isConn,
                resolution: res
            });
        }
    } catch (e) {}
    return { connected: connected, resolution: resolution, connectors: connectors };
}

// TV Media Box runtime dependencies → the package that provides each.
// cec-ctl: CEC control (v4l-utils); edid-decode: refresh-rate parsing.
// TV Media Box runtime dependencies → the package that provides each.
// cec-ctl: CEC control (v4l-utils); edid-decode: refresh-rate parsing.
var TVMB_DEPS = [
    { bin: 'cec-ctl',     pkg: 'v4l-utils' },
    { bin: 'edid-decode', pkg: 'edid-decode' }
];

// ── pickCecDevice() ────────────────────────────────────────────
// Pi 4 has TWO HDMI ports, each with its own /dev/cecN node.
// Only the port wired to a TV reports a non-f.f.f.f Physical
// Address. We probe each candidate, pick the first one with a
// real PA, and cache it for the process lifetime. Re-detected
// on every enableCec() call (in case the user replugged).
var _cecDeviceCache = null;
function pickCecDevice() {
    if (_cecDeviceCache) return _cecDeviceCache;
    var candidates = [];
    try {
        candidates = fs.readdirSync('/dev')
            .filter(function(n) { return /^cec\d+$/.test(n); })
            .map(function(n) { return '/dev/' + n; })
            .sort();
    } catch (e) {}
    if (!candidates.length) return null;
    for (var i = 0; i < candidates.length; i++) {
        try {
            var out = execSync('cec-ctl -d ' + candidates[i],
                               { encoding: 'utf8', timeout: 3000 });
            var pa = out.match(/Physical Address\s*:\s*([0-9a-fA-F.]+)/);
            if (pa && pa[1].toLowerCase() !== 'f.f.f.f') {
                _cecDeviceCache = candidates[i];
                console.log('[cec] using ' + candidates[i] + ' (PA=' + pa[1] + ')');
                return _cecDeviceCache;
            }
        } catch (e) {}
    }
    // No TV found anywhere — fall back to cec0 so error reporting
    // still has something to point at. enableCec() will surface
    // the "f.f.f.f" via the standard "not enabled" path.
    _cecDeviceCache = candidates[0];
    console.warn('[cec] no TV on any adapter; falling back to ' + _cecDeviceCache);
    return _cecDeviceCache;
}
function resetCecDeviceCache() { _cecDeviceCache = null; }

function missingDeps() {
    var missing = [];
    var pathDirs = ['/usr/bin/', '/usr/local/bin/', '/bin/', '/usr/sbin/'];
    TVMB_DEPS.forEach(function(d) {
        var found = pathDirs.some(function(p) {
            try { fs.accessSync(p + d.bin, fs.constants.X_OK); return true; }
            catch (e) { return false; }
        });
        if (!found && missing.indexOf(d.pkg) === -1) missing.push(d.pkg);
    });
    return missing;
}

// Preset launcher — child process currently rendering to HDMI
// (kodi-standalone, weston, etc.). Single slot: launching a new
// preset SIGTERMs the old one first. We spawn under `su - user`
// because Kodi refuses to run as root, and weston is happier as
// a non-root user too.
var tvmbPresetChild = null;
var tvmbPresetName  = null;   // 'Kodi TV' | 'Linux Desktop' | null
var tvmbPresetChild = null;
var tvmbPresetName  = null;
// True only when WE re-configured xrandr for this preset. If the
// user already had HDMI extended when startPreset ran, we leave
// it as-is on stopPreset. Avoids flipping the display layout off
// unexpectedly when quitting Kodi.
var tvmbHdmiOwned   = false;
// Preset name → shell command. Each command is invoked via
// `sh -c` so we can pipe through `su` and pick up the user's
// XDG/runtime dirs.
// All children inherit DISPLAY/XAUTHORITY so they land on the DSI-1 X session.
// All children inherit DISPLAY/XAUTHORITY so they land on the
// X session running on DSI-1.
function asUserX(cmd) {
    return "su - " + MEDIA_USER +
           " -c 'DISPLAY=" + X_DISPLAY +
           " XAUTHORITY=" + X_AUTHORITY + " " + cmd + "'";
}

// Helper: run an xrandr/X command AS the desktop user (X11 won't
// accept root client connections without xhost trickery). Returns
// stdout, or '' on failure. Synchronous — we only call it from
// Kodi start/stop so a 2 s blip is fine.
function xUserCmd(cmd) {
    try {
        return execSync(asUserX(cmd), { encoding: 'utf8', timeout: 5000 });
    } catch (e) {
        console.warn('[xrandr] ' + cmd + ' failed: ' + (e.message || e));
        return '';
    }
}

// Detect DSI-1 + HDMI output names from xrandr. RPi/Kali sometimes
// reports HDMI-A-1 and sometimes HDMI-1; DSI is usually DSI-1
// under vc4-kms-v3d. Falls back to first connected non-DSI as HDMI.
function detectXOutputs() {
    var out = { dsi: null, hdmi: null, hdmiConnected: false };
    var dump = xUserCmd('xrandr --query');
    if (!dump) return out;
    // Lines like:
    //   DSI-1 connected primary 1024x600+0+0 ...
    //   HDMI-1 connected 1920x1080+1024+0 ...
    //   HDMI-A-1 disconnected (normal left ...
    var lines = dump.split('\n');
    // Two-pass so we always prefer a *connected* HDMI over a stale
    // disconnected sibling. RPi/Kali commonly exposes HDMI-1 and
    // HDMI-2 even when only one is wired (depending on which mini-
    // HDMI port you used). Picking the first-seen would land on
    // the dead one and fail with "HDMI cable not connected".
    for (var i = 0; i < lines.length; i++) {
        var m = lines[i].match(/^(\S+)\s+(connected|disconnected)\b/);
        if (!m) continue;
        var name = m[1], state = m[2];
        if (/^DSI/i.test(name) && !out.dsi) out.dsi = name;
        // Pass 1: take the first CONNECTED HDMI we find, beats everything.
        if (/^HDMI/i.test(name) && state === 'connected' && !out.hdmiConnected) {
            out.hdmi = name;
            out.hdmiConnected = true;
        }
    }
    // Pass 2: if nothing connected, remember a disconnected HDMI name
        // anyway so the caller can return a useful "cable not connected"
        // error rather than "no HDMI output found".
        if (!out.hdmi) {
            for (var j = 0; j < lines.length; j++) {
                var m2 = lines[j].match(/^(HDMI\S*)\s+disconnected\b/i);
                if (m2) { out.hdmi = m2[1]; break; }
            }
        }
        return out;
    }

    // Bring up HDMI as an extended display to the right of DSI-1,
    // keeping DSI-1 as primary. Idempotent — IF HDMI already has an
    // active geometry (the user (or a prior call) already extended
    // it), we leave the layout alone and just return its current
    // numbers. This preserves a user-chosen mode (e.g. 1920x1080 on
    // a 1440p TV); a blind `--auto` would otherwise switch it back
    // to the EDID-preferred native mode and reflow the layout.
    function enableHdmiExtended() {
        var io = detectXOutputs();
        if (!io.dsi)  return { ok: false, error: 'No DSI-1 output found' };
        if (!io.hdmi) return { ok: false, error: 'No HDMI output found' };
        if (!io.hdmiConnected) {
            return { ok: false, error: 'HDMI cable not connected' };
        }

        // Probe whether HDMI is already showing geometry — i.e. the
        // line "<HDMI-N> connected <W>x<H>+<X>+<Y>". If yes, that's
        // an active extended layout the user explicitly arranged
        // (xrandr only prints the geometry on active outputs); we
        // honour it.
        var preDump = xUserCmd('xrandr --query');
        var preRe   = new RegExp('^' + io.hdmi +
                                 '\\s+connected\\s+(?:primary\\s+)?(\\d+)x(\\d+)\\+(\\d+)\\+(\\d+)',
                                 'm');
        var preM    = preDump.match(preRe);
        if (preM) {
            console.log('[xrandr] HDMI already active at ' +
                        preM[1] + 'x' + preM[2] + ' @ ' +
                        preM[3] + ',' + preM[4] + ' — leaving as-is');
            return {
                ok:   true,
                dsi:  io.dsi,
                hdmi: io.hdmi,
                geom: { w: +preM[1], h: +preM[2], x: +preM[3], y: +preM[4] }
            };
        }

        // First-time setup. --auto picks the EDID-preferred mode. If
        // your TV defaults to something weird (1440p, 720p) and you
        // want to lock 1080p, set DSI_HDMI_FORCE_MODE=1920x1080 in
        // the systemd unit's Environment= and we'll honour it here.
        var forceMode = process.env.DSI_HDMI_FORCE_MODE || '';
        var hdmiArg   = forceMode ? '--mode ' + forceMode : '--auto';
        xUserCmd('xrandr --output ' + io.dsi  + ' --primary --auto ' +
                 '--output ' + io.hdmi + ' ' + hdmiArg + ' --right-of ' + io.dsi);

        var dump = xUserCmd('xrandr --query');
        var re   = new RegExp('^' + io.hdmi +
                              '\\s+connected\\s+(?:primary\\s+)?(\\d+)x(\\d+)\\+(\\d+)\\+(\\d+)',
                              'm');
        var m    = dump.match(re);
        if (!m) return { ok: true, hdmi: io.hdmi, dsi: io.dsi, geom: null };
        return {
            ok:   true,
            dsi:  io.dsi,
            hdmi: io.hdmi,
            geom: { w: +m[1], h: +m[2], x: +m[3], y: +m[4] }
        };
    }

// Keep every touchscreen on DSI-1: with HDMI extended X stretches it over
// both screens, so taps landed on the TV side (Kodi) and took the focus.
function pinTouchToDsi() {
    var names = xUserCmd('xinput list --name-only').split('\n').filter(function(n) {
        return /touch\s*screen/i.test(n);
    });
    names.filter(function(n, i) { return names.indexOf(n) === i; }).forEach(function(n) {
        // 'pointer:': the same name is also listed as a keyboard device.
        xUserCmd('xinput map-to-output ' + JSON.stringify('pointer:' + n.trim()) + ' DSI-1');
    });
}

// Kodi beside this UI: its controller input off over JSON-RPC (the
// controller drives this UI, which remotes Kodi). Retries every 2 s.
function kodiJoystickOff(tries) {
    var body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'Settings.SetSettingValue',
                                params: { setting: 'input.enablejoystick', value: false } });
    var headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    if (KODI_USER || KODI_PASS) headers.Authorization = 'Basic ' + Buffer.from(KODI_USER + ':' + KODI_PASS).toString('base64');
    var again = function() { if (tries > 1) setTimeout(function() { kodiJoystickOff(tries - 1); }, 2000); };
    var r = http.request({ hostname: KODI_HOST, port: KODI_PORT, path: '/jsonrpc', method: 'POST', headers: headers, timeout: 1500 },
        function(res) {
            var out = '';
            res.on('data', function(c) { out += c; });
            res.on('end', function() {
                if (/"result"\s*:\s*true/.test(out)) console.log('[tvmb] Kodi controller input off');
                else again();
            });
        });
    r.on('error', again);
    r.on('timeout', function() { r.destroy(); });
    r.end(body);
}

// Drop HDMI back off, leaving only DSI-1 active. Called from
// stopPreset() so closing Kodi returns you to your original
// "Only DSI-1" layout automatically.
function disableHdmiExtended() {
    var io = detectXOutputs();
    if (!io.hdmi) return;
    xUserCmd('xrandr --output ' + io.hdmi + ' --off' +
             (io.dsi ? ' --output ' + io.dsi + ' --primary --auto' : ''));
    pinTouchToDsi();
}

// Compose a shell command that:
//   1. Forces the HDMI screen on (extended right of DSI-1).
//   2. Tells SDL (Kodi's video backend) to fullscreen on display
//      index 1 (= HDMI; DSI-1 is index 0 as the primary).
//   3. Launches Kodi.
//   4. After Kodi exits, kicks HDMI back off so DSI-1 is alone again.
// Wrapped in `bash -c` so the `&&`/`||` chain survives `su -c`.
//
// We don't use `kodi-standalone` here because that variant tries to
// own the whole graphics stack (it's meant for X-less / DRM boots);
// regular `kodi` running under the existing Xfce X session is what
// you want when DSI-1 is hosting your control UI.
function buildKodiOnHdmiCmd() {
    return 'bash -c "'
        + 'export SDL_VIDEO_FULLSCREEN_DISPLAY=1; '   // 1 = secondary monitor
        + 'export SDL_VIDEO_FULLSCREEN_HEAD=1; '      // legacy SDL fallback
        + 'kodi --windowing=x11 --standalone=false; '
        + 'true"';
}

var TVMB_PRESET_CMD = {
    'Kodi TV':            asUserX(buildKodiOnHdmiCmd()),
    'On-screen Keyboard': asUserX('onboard &'),
    'Xfce Desktop':       asUserX('startxfce4')   // harmless if already running
};
// SIGTERM the preset's tracked child + reap any stray Kodi.
// Only flip HDMI off if WE enabled it on this run — otherwise
// the user came in with a pre-existing extended layout (their
// own xrandr setup) and we'd be ripping the rug out from under
// it. tvmbHdmiOwned is set true when enableHdmiExtended() actually
// reconfigures, false when it left an existing layout alone.
// ── YouTube TV on the TV, over Kodi ─────────────────────────────────────
// Started from the YouTube item in the Flipper One Kodi skin (Kali only):
// a separate Chromium (own profile, Ghostery) shows youtube.com/tv full-
// screen on HDMI. It says it is a TV (Cobalt, YouTube's TV app engine);
// an ordinary browser gets "download the app". The TV Media Box app is
// the remote: youtube-remote.py presses keys in the page over DevTools,
// so the Flipper UI keeps the controller. Closes with Kodi.
var YT_URL      = 'https://www.youtube.com/tv';
var YT_PROFILE  = '/home/' + MEDIA_USER + '/.config/flipper-youtube';
var YT_GHOSTERY = '/home/' + MEDIA_USER + '/.local/share/flipper-youtube/ghostery';
var YT_PORT     = 9224;
var YT_UA = 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
            'Chrome/139.0.0.0 Safari/537.36 Cobalt/25.lts.1-qa (unlike Gecko) v8/8.8.278.17-jit ' +
            'gles Starboard/15, RaspberryPi_RPi4_2024/Firmware (Raspberry, Pi4, Wired)';
var YT_KEYS = ['up', 'down', 'left', 'right', 'ok', 'back', 'playpause'];
var ytRemote = null;

// pgrep: true when it runs. A check that times out (busy Pi) counts as
// running: only pgrep's own "no match" (exit 1) means gone.
function procRunning(args) {
    try { require('child_process').execFileSync('pgrep', args, { timeout: 5000, stdio: 'ignore' }); return true; }
    catch (e) { return e.status === 1 ? false : true; }
}
function youtubeRunning() {
    // No shell: its own command line would match the pattern too.
    return procRunning(['-f', '--', '--user-data-dir=' + YT_PROFILE]);
}
var ytStartedAt = 0;

// HDMI output's place on the X screen: { x, y, w, h } or null.
function hdmiRect() {
    try {
        var out = execSync(asUserX('xrandr --current'), { timeout: 5000 }).toString();
        var m = out.match(/^HDMI-\d connected (?:primary )?(\d+)x(\d+)\+(\d+)\+(\d+)/m);
        if (m) return { w: +m[1], h: +m[2], x: +m[3], y: +m[4] };
    } catch (e) {}
    return null;
}

function youtubeStart() {
    if (Date.now() - ytStartedAt < 30000 || youtubeRunning()) return { success: true, already: true };
    var r = hdmiRect();
    if (!r) return { success: false, error: 'HDMI is not on' };
    var args = ['-u', MEDIA_USER, '--', 'env', 'DISPLAY=' + X_DISPLAY, 'XAUTHORITY=' + X_AUTHORITY,
        'HOME=/home/' + MEDIA_USER,
        // kali's sound server (PipeWire), else Chromium plays no sound
        'XDG_RUNTIME_DIR=/run/user/1000', 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus',
        'chromium',
        '--user-data-dir=' + YT_PROFILE, '--user-agent=' + YT_UA,
        '--kiosk', '--app=' + YT_URL,
        '--window-position=' + r.x + ',' + r.y, '--window-size=' + r.w + ',' + r.h,
        '--remote-debugging-port=' + YT_PORT, '--remote-debugging-address=127.0.0.1',
        '--no-first-run', '--noerrdialogs', '--disable-infobars', '--password-store=basic',
        '--disable-session-crashed-bubble', '--disable-features=Translate',
        '--autoplay-policy=no-user-gesture-required'];
    if (fs.existsSync(YT_GHOSTERY)) args.push('--load-extension=' + YT_GHOSTERY);
    // Own systemd scope: survives a restart of this server (Kodi does too).
    var child = spawn('systemd-run', ['--scope', '--quiet', '--collect', '--', 'runuser'].concat(args),
                      { detached: true, stdio: 'ignore' });
    child.unref();
    ytStartedAt = Date.now();
    ytRemote = spawn('python3', [path.join(__dirname, 'youtube-remote.py'), String(YT_PORT)],
                     { stdio: ['pipe', 'ignore', 'ignore'] });
    ytRemote.on('exit', function() { ytRemote = null; });
    ytRemote.stdin.on('error', function() {});
    console.log('[youtube] started on HDMI ' + r.w + 'x' + r.h + ' @ ' + r.x + ',' + r.y);
    return { success: true };
}

function youtubeKey(name) {
    if (YT_KEYS.indexOf(name) < 0) return false;
    if (!ytRemote && youtubeRunning()) {     // server restarted meanwhile
        ytRemote = spawn('python3', [path.join(__dirname, 'youtube-remote.py'), String(YT_PORT)],
                         { stdio: ['pipe', 'ignore', 'ignore'] });
        ytRemote.on('exit', function() { ytRemote = null; });
        ytRemote.stdin.on('error', function() {});
    }
    if (!ytRemote) return false;
    ytRemote.stdin.write(name + '\n');
    return true;
}

function youtubeStop() {
    try { require('child_process').execFileSync('pkill', ['-f', '--', '--user-data-dir=' + YT_PROFILE], { timeout: 3000 }); } catch (e) {}
    if (ytRemote) { try { ytRemote.kill(); } catch (e) {} ytRemote = null; }
}

// Sound goes with the picture: while Kodi (and YouTube over it) is on the
// TV, PipeWire's default output is the HDMI one; back to the output from
// before when the app closes. A Bluetooth speaker in use stays.
var TV_AUDIO_PREV = '/run/flipper-tv-audio-prev';
function tvAudioToHdmi() {
    try {
        var def = '';
        try { def = pactlSync(['get-default-sink']).trim(); } catch (e) {}
        if (/^bluez_output\./.test(def)) return;
        var hdmi = pulseSinks().filter(function(x) { return /hdmi/i.test(x.name); })[0];
        if (!hdmi || hdmi.name === def) return;
        if (def && !fs.existsSync(TV_AUDIO_PREV)) fs.writeFileSync(TV_AUDIO_PREV, def);
        pactlSync(['set-default-sink', hdmi.name]);
        console.log('[tvmb] sound to HDMI (' + hdmi.name + ')');
    } catch (e) { console.warn('[tvmb] sound to HDMI failed: ' + e.message); }
}
function tvAudioRestore() {
    try {
        if (!fs.existsSync(TV_AUDIO_PREV)) return;
        var prev = fs.readFileSync(TV_AUDIO_PREV, 'utf8').trim();
        fs.unlinkSync(TV_AUDIO_PREV);
        if (prev) { pactlSync(['set-default-sink', prev]); console.log('[tvmb] sound back to ' + prev); }
    } catch (e) { console.warn('[tvmb] sound restore failed: ' + e.message); }
}

// Kodi started by the TV Media Box app lives only while the app is open.
// The app asks /api/tvmb/status every 3 s; when that stops for 20 s (app
// closed without Back, page reloaded or crashed), stop Kodi, YouTube,
// HDMI and the TV sound. The flag in /run survives a server restart.
var TVMB_FLAG = '/run/flipper-tvmb-kodi';
var tvmbLastSeen = Date.now();
setInterval(function() {
    if (!fs.existsSync(TVMB_FLAG) || Date.now() - tvmbLastSeen < 20000) return;
    console.log('[tvmb] app no longer open, stopping its Kodi');
    stopPreset();
}, 5000);

function stopPreset() {
    try { fs.unlinkSync(TVMB_FLAG); } catch (e) {}
    console.log('[tvmb] stop: Kodi' + (youtubeRunning() ? ' and YouTube' : '') + ' closing, HDMI off');
    youtubeStop();
    if (tvmbPresetChild) {
        try { tvmbPresetChild.kill('SIGTERM'); } catch (e) {}
        tvmbPresetChild = null;
        tvmbPresetName  = null;
    }
    try { execSync('killall kodi.bin kodi', { timeout: 2000 }); } catch (e) {}
    // Wait (up to 8 s) until Kodi is gone, so the next one starts clean.
    try {
        execSync('for i in $(seq 1 40); do pgrep -x kodi.bin >/dev/null || exit 0; sleep 0.2; done',
                 { timeout: 10000, shell: '/bin/sh' });
    } catch (e) {}
    // Still there after 8 s (hung, e.g. stuck after an external program):
    // end it hard.
    try { execSync('pgrep -x kodi.bin >/dev/null && pkill -9 -x kodi.bin; true', { timeout: 3000, shell: '/bin/sh' }); } catch (e) {}
    // Kodi saved its settings to the shared Media partition as it closed:
    // put them on the card now, not up to 30 s later (a power cut in
    // between left an empty settings file).
    try { execSync('sync', { timeout: 15000 }); } catch (e) {}
    // Back to this UI alone: HDMI off, also when it was already on before
    // Kodi started (the Flipper UI runs with HDMI off, see flipper-session).
    try { disableHdmiExtended(); } catch (e) {}
    tvmbHdmiOwned = false;
    tvAudioRestore();
}


// Kali and LibreELEC share Kodi's guisettings.xml and addons on the Media
// partition (pi4/kodi-shared). Before Kodi starts here, put Kali's own
// values back: HDMI-2, PipeWire, the web server this app remotes Kodi by.
var KODI_PIN_SCRIPT = '/media/MEDIA/kodi/kodi-pin-settings.py';
function kodiPinSettings() {
    if (!fs.existsSync(KODI_PIN_SCRIPT)) return;
    try {
        var out = require('child_process').execFileSync('python3', [KODI_PIN_SCRIPT,
            '/home/' + MEDIA_USER + '/.kodi/userdata/guisettings.xml',
            '/media/MEDIA/kodi/pins-kali.txt'], { timeout: 30000 }).toString().trim();
        if (out) console.log('[tvmb] Kodi settings ' + out);
    } catch (e) { console.warn('[tvmb] Kodi settings pin failed: ' + e.message); }
}

function startPreset(presetName) {
    if (!TVMB_PRESET_CMD[presetName]) return { success: false, error: 'Unknown / unsupported preset: ' + presetName };
    // Stop what runs first: stopPreset() turns HDMI off again when this
    // server turned it on, so after the HDMI setup below it would undo it
    // and Kodi would start on DSI-1.
    stopPreset();
    // Auto-prep HDMI for the Kodi presets only. Other presets
    // (onboard, xfce) run on DSI-1 and don't need HDMI on.
    if (presetName === 'Kodi TV' || presetName === 'Kodi (standalone)') {
            // Snapshot whether HDMI was ALREADY extended before we
            // touched anything. If it was, enableHdmiExtended() will
            // leave it alone (its idempotent path); we then leave
            // tvmbHdmiOwned false so stopPreset() also won't touch it.
            var preProbe = detectXOutputs();
            var preDump  = xUserCmd('xrandr --query');
            var alreadyExtended = preProbe.hdmi
                && new RegExp('^' + preProbe.hdmi + '\\s+connected\\s+(?:primary\\s+)?\\d+x\\d+\\+\\d+\\+\\d+', 'm').test(preDump);

            var hdmi = enableHdmiExtended();
            if (!hdmi.ok) {
                return { success: false, error: 'HDMI setup: ' + hdmi.error };
            }
            tvmbHdmiOwned = !alreadyExtended;     // we own it only if WE turned it on
            pinTouchToDsi();
            tvAudioToHdmi();
            try { fs.writeFileSync(TVMB_FLAG, String(Date.now())); } catch (e) {}
            tvmbLastSeen = Date.now();
            console.log('[tvmb] HDMI ready at ' + hdmi.hdmi +
                        (hdmi.geom ? ' ' + hdmi.geom.w + 'x' + hdmi.geom.h +
                                     ' @ ' + hdmi.geom.x + ',' + hdmi.geom.y : '') +
                        (tvmbHdmiOwned ? ' (auto)' : ' (preserved user layout)'));
        }

    var cmd = TVMB_PRESET_CMD[presetName];
    if (/^Kodi/.test(presetName)) kodiPinSettings();
    try {
        var child = spawn('sh', ['-c', cmd], { detached: true, stdio: 'ignore' });
        child.unref();
        // If the child dies on its own (crash, missing binary,
        // user-side weston exits), clear our slot so a subsequent
        // Start request spawns fresh instead of being a silent no-op.
        child.on('exit', function() {
            if (tvmbPresetChild === child) {
                tvmbPresetChild = null;
                tvmbPresetName  = null;
            }
        });
        tvmbPresetChild = child;
        tvmbPresetName  = presetName;
        if (/^Kodi/.test(presetName)) {
            // Kodi takes the window focus when it opens (and again later while
            // it sets up); this UI reads the controller only while focused.
            // As long as this Kodi runs, hand the focus back whenever Kodi has
            // it: Kodi needs none, the app remotes it over JSON-RPC.
            spawn(path.join(__dirname, 'kodi-focus.sh'), [], {
                detached: true, stdio: 'ignore',
                env: { PATH: process.env.PATH, DISPLAY: X_DISPLAY, XAUTHORITY: X_AUTHORITY }
            }).unref();
            // Kodi turns its own controller input back on at start, so switch
            // it off over JSON-RPC once Kodi answers (tries for 40 s).
            kodiJoystickOff(20);
        }
        return { success: true, preset: presetName };
    } catch (e) {
        return { success: false, error: (e.message || String(e)) };
    }
}

// Current HDMI-CEC adapter state, parsed from `cec-ctl`'s settings
// dump. `installed`/`cecDevice` gate the dependency modal; `enabled`
// is true once the adapter has claimed a CEC logical address (i.e.
// it's configured as a playback device and live on the bus — which
// also requires HDMI to be connected). All probes are best-effort.
function getCecState() {
    var state = {
        installed: false, cecDevice: false, enabled: false,
        physicalAddress: null, device: null, kodiOwnsCec: false,
        via: null, missing: [], depsOk: false
    };
    state.missing = missingDeps();
    state.depsOk  = state.missing.length === 0;
    ['/usr/bin/cec-ctl', '/usr/local/bin/cec-ctl'].some(function(p) {
        try { fs.accessSync(p, fs.constants.X_OK); state.installed = true; return true; }
        catch (e) { return false; }
    });
    // Any /dev/cecN node counts as "present" — picker chooses
    // the right one. Older code only checked cec0.
    try {
        state.cecDevice = fs.readdirSync('/dev').some(function(n) { return /^cec\d+$/.test(n); });
    } catch (e) {}
    if (state.installed && state.cecDevice) {
        var dev = pickCecDevice();
        state.device = dev;
        try {
            var out = execSync('cec-ctl -d ' + dev, { encoding: 'utf8', timeout: 3000 });
            var mask = out.match(/Logical Address Mask\s*:\s*(0x[0-9a-fA-F]+)/);
            if (mask && parseInt(mask[1], 16) !== 0) state.enabled = true;
            var pa = out.match(/Physical Address\s*:\s*([0-9a-fA-F.]+)/);
            if (pa) state.physicalAddress = pa[1];
        } catch (e) { /* EBUSY when Kodi has the device — fall through */ }
    }
    // If we appear "not enabled" but Kodi is running, it's
    // because libCEC inside Kodi holds /dev/cecN exclusively.
    // That's CEC working — just not via us. Report it truthfully
    // so the UI can show "Kodi controlling CEC" instead of
    // popping the install/enable modal.
    if (!state.enabled) {
        try {
            execSync('pgrep -x kodi.bin', { stdio: 'ignore', timeout: 1000 });
            state.kodiOwnsCec = true;
            state.enabled    = true;
            state.via        = 'kodi';
        } catch (e) { /* kodi not running */ }
    }
    return state;
}

// Query the TV's CEC power state (TV = logical address 0). Returns
// 'on' | 'standby' | 'to-on' | 'to-standby', or null when the TV
// doesn't reply (off / no CEC / not enabled).
function getTvPower() {
    try {
        var out = execSync('cec-ctl -d ' + cecDev() + ' --to 0 --give-device-power-status 2>&1',
            { encoding: 'utf8', timeout: 4000 });
        var m = out.match(/pwr-state:\s*([a-z-]+)/i);
        if (m) return m[1];
    } catch (e) {}
    return null;
}

// "Is the TV on the CEC bus" probe. Reuses getTvPower's
// give-device-power-status query — only a real CEC device writes
// "pwr-state: …" to stdout, so a non-null return is a reliable
// "TV is on the bus" signal. PC monitors / non-CEC screens
// produce no such field.
function isTvPresent() {
    return getTvPower() !== null;
}

// Ask the CEC bus which device is currently the active source —
// the one whose HDMI input the TV is actually displaying. Returns
// the physical address ('1.0.0.0', '2.0.0.0', …) the active source
// broadcasts back. null if the TV doesn't reply (e.g. it's on its
// own tuner / smart-TV apps, or we already ARE the active source
// and no other device claims it).
function getActiveSource() {
    try {
        var out = execSync('cec-ctl -d ' + cecDev() + ' --request-active-source 2>&1',
            { encoding: 'utf8', timeout: 3000 });
        var m = out.match(/phys-addr:\s*([0-9a-fA-F.]+)/);
        if (m) return m[1];
    } catch (e) {}
    return null;
}

function playSoundFile(filename) {
    // Sanitize: only allow filenames, no path separators
    if (/[\/\\]/.test(filename)) return { success: false, error: 'Invalid filename' };
    // Extras take precedence — if the picked name is in our
    // override map, point sox at the bundled asset instead of
    // SOUND_DIR. Falls through to the device path otherwise.
    var extra    = EXTRA_SOUND_FILES[filename];
    var filePath = (extra && fs.existsSync(extra.path))
        ? extra.path
        : path.join(SOUND_DIR, filename);
    if (!fs.existsSync(filePath)) return { success: false, error: 'File not found' };

    // Kill any currently playing audio
    stopSound();

    var child = spawnPlayer(filePath, { reverse: !!(extra && extra.effects === 'reverse') });
    child.on('exit',  function() { if (audioChild === child) audioChild = null; });
    child.on('error', function() { if (audioChild === child) audioChild = null; });
    audioChild = child;

    return { success: true, file: filename };
}

// Promise that resolves when the last-killed `audioChild` has
// actually exited (and therefore released its ALSA handle).
// `playRecording` waits on this before spawning a new sox so
// the new process doesn't race the old one for the codec and
// die with EBUSY. Resolves immediately when nothing was killed.
var _audioChildExit = Promise.resolve();

// Build a promise that resolves once `child` has emitted `exit`
// or `error`. Includes a 500-ms safety-net timeout in case
// neither event fires (shouldn't happen, but the consequence
// of waiting forever is a hung playback).
function _trackChildExit(child) {
    return new Promise(function(resolve) {
        var done = false;
        function finish() { if (done) return; done = true; resolve(); }
        child.once('exit',  finish);
        child.once('error', finish);
        setTimeout(finish, 500);
    });
}

// Kill the current audio child (sox / mpg123 / aplay) and wait
// briefly for the kernel to release the ALSA device before
// returning. Without the wait, a fast restart can hit
// "Device or resource busy" because the old PCM handle is
// still being torn down.
function _killAudioChild() {
    if (!audioChild) return;
    var child = audioChild;
    audioChild = null;          // null first — exit handler is a no-op
    radioPlaying = false;
    try { child.kill('SIGTERM'); } catch (e) {}

    // Give it 250 ms to die cleanly, then SIGKILL.
    // execSync('sleep') is intentional: this function is called
    // from the very top of playRadioStream(), and we want the
    // new mpg123 to spawn *after* the device is free.
    var deadline = Date.now() + 250;
    while (Date.now() < deadline) {
        // Gone, or exited but not yet reaped (Z): ALSA is free.
        var stat = '';
        try { stat = fs.readFileSync('/proc/' + child.pid + '/stat', 'utf8'); }
        catch (e) { return; }
        if (/\) Z /.test(stat)) return;
        execSync('sleep 0.02');
    }
    try { child.kill('SIGKILL'); } catch (e) {}
    // One last small breath for the kernel to release the device.
    try { execSync('sleep 0.05'); } catch (e) {}
}

// The Pi uses ffmpeg where the Flipper uses sox.
// opts: { startMs, reverse }
function spawnPlayer(filePath, opts) {
    var args = ['-nostdin', '-loglevel', 'error'];
    if (opts && opts.startMs > 0) args.push('-ss', (opts.startMs / 1000).toFixed(3));
    args.push('-i', filePath, '-vn', '-ac', '2');
    if (opts && opts.reverse) args.push('-af', 'areverse');
    args.push('-f', 'alsa', outputDevice());
    var child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'], env: audioEnv() });
    child.stderr.on('data', function(d) { console.warn('[play] ' + String(d).trim()); });
    return child;
}

// Stop whatever is playing right now. Single source of truth,
// safe to call when nothing is playing.
function stopSound() {
    walkieActive = false;   // or the walkie-talkie loop starts the next round
    audioPlay = null;
    _killAudioChild();
    // Reap a stray mpg123 from an earlier run, which would block the device.
    try { execSync('pkill -TERM -x mpg123', { stdio: 'ignore', timeout: 500 }); }
    catch (e) { /* none running */ }
}

// ── Walkie Talkie audio loop ─────────────────────────────────────
// The Walkie Talkie scene wants 415_audio.wav playing on repeat
// for as long as the user is in the app. Playback applies the
// sox `reverse` effect — same trick the Sound > Play sound
// picker uses for the same file.
//
// Loops by respawning sox each time the previous child exits,
// guarded by `walkieActive` so an external stop (e.g. user picks
// another file in Play sound, or the scene's exit hook fires)
// breaks the cycle. Shares the global `audioChild` slot so the
// existing one-thing-at-a-time invariant the rest of the audio
// stack relies on still holds.
var walkieActive      = false;
var WALKIE_AUDIO_PATH = path.join(BASE, 'assets/apps/walkie_talkie/415_audio.wav');

function spawnWalkieOnce() {
    if (!walkieActive) return;
    if (!fs.existsSync(WALKIE_AUDIO_PATH)) {
        walkieActive = false;
        return;
    }
    var child = spawnPlayer(WALKIE_AUDIO_PATH, { reverse: true });
    function onLeave() {
        // Identity-guard: only null the global if we're still the
        // tracked child. Avoids stomping on a successor that some
        // other producer (Play sound, radio) installed in the
        // meantime.
        if (audioChild === child) audioChild = null;
        if (walkieActive) {
            // Brief gap so ALSA can release the device before the
            // next sox attempts to open it — without this, the
            // next spawn frequently hits "Device or resource busy"
            // and exits immediately, which would make the loop
            // race itself into a tight respawn storm.
            setTimeout(spawnWalkieOnce, 80);
        }
    }
    child.on('exit',  onLeave);
    child.on('error', onLeave);
    audioChild = child;
}

function startWalkieLoop() {
    if (walkieActive) return { success: true, already: true };
    if (!fs.existsSync(WALKIE_AUDIO_PATH)) {
        return { success: false, error: 'Walkie audio not found' };
    }
    // Free the codec first — any other producer (Play sound, a
    // radio stream) yields immediately. `stopSound()` flips
    // walkieActive off, so we re-arm it AFTER.
    stopSound();
    walkieActive = true;
    spawnWalkieOnce();
    return { success: true };
}

function stopWalkieLoop() {
    if (!walkieActive) return { success: true, already: true };
    // stopSound() resets walkieActive to false and kills the
    // current child; the exit handler then sees walkieActive
    // false and skips the respawn.
    stopSound();
    return { success: true };
}

// ── Microphone level monitor ─────────────────────────────────────
// Spawns arecord against hw:1,0 in S16_LE stereo 48 kHz, reads the
// raw PCM stream off stdout, and tracks the peak amplitude per
// channel as integer percentages 0..100. Clients poll
// /api/mic/level for the latest values to drive on-screen meters.
//
// arecord writes ~192 KB/s; we only ever inspect the chunks that
// arrive (no accumulation), so memory and CPU stay bounded. A
// trailing odd byte at the end of a chunk is dropped — the next
// chunk's leading byte will pair up naturally.
//var micChild         = null;
//var micLeft          = 0;
//var micRight         = 0;
// SSE subscribers receiving live level pushes. Populated by the
// /api/mic/level/stream handler; emptied as connections close.
// `_lastNotifyAt` rate-limits broadcasts to ~20 Hz even if
// arecord chunks arrive faster, so the network and the renderer
// stay calm.
//var micSubscribers   = [];
var micLastNotifyAt  = 0;
var MIC_NOTIFY_MIN_MS = 50;

function notifyMicSubscribers() {
    if (!micSubscribers.length) return;
    var now = Date.now();
    if (now - micLastNotifyAt < MIC_NOTIFY_MIN_MS) return;
    micLastNotifyAt = now;
    var payload = 'data: ' + JSON.stringify({ left: micLeft, right: micRight }) + '\n\n';
    // Iterate in reverse so a write-error splice doesn't skip a
    // neighbouring subscriber.
    for (var i = micSubscribers.length - 1; i >= 0; i--) {
        try { micSubscribers[i].write(payload); }
        catch (e) { micSubscribers.splice(i, 1); }
    }
}

// Lowest-CPU peak walker for the live meter:
//
//  1. `--period-size=2048` asks ALSA for ~43-ms periods so
//     stdout 'data' fires ~23×/sec instead of the default
//     ~200×/sec. Fewer event-loop wake-ups beats clever inner
//     loops every time.
//  2. The MIC_COMPUTE_MIN_MS throttle is a safety net in case
//     the device ignores the period hint and gives us small
//     chunks anyway — we short-circuit fast and skip the
//     peak walk.
//  3. Inside the walk we stride by MIC_DECIMATE_STRIDE frames
//     (32 bytes per step at 8× decimation). Peaks at audio
//     frequencies are sustained across many samples, so 1-in-8
//     reads chase the same envelope at a fraction of the JS
//     loop cost.
var MIC_COMPUTE_MIN_MS  = 45;
var MIC_DECIMATE_STRIDE = 32;   // bytes per inner-loop step = 8 stereo frames
var micLastComputeAt    = 0;

// Client-intent flag for the live mic-level monitor. The recorder
// temporarily kills arecord while sox owns the codec but leaves
// this flag alone, so the record-finalize callbacks know whether
// to bring the meter back up. /api/mic/level/start and
// /api/mic/level/stop are the only writers.
var micMonitorRequested = false;

// Low-level mic-monitor lifecycle — spawns / kills arecord
// without touching `micMonitorRequested`. Called from
// startRecording and the record-finalize paths, which swap the
// codec owner without flipping the client-visible intent.
function startMicLevelMonitorLowLevel() {
    if (micChild) return { success: true, already: true };
    // Apply the cached input gain so the on-screen meters
    // reflect whatever the slider was last set to, not whatever
    // mixer state the codec happens to be in.
    var gainCard = getCaptureCard();
    if (!gainCard) return { success: false, error: 'No microphone found' };
    applyInputGain(gainCard, inputGainDb);
    var spawn = require('child_process').spawn;
    try {
        // --buffer-size=4096 caps mic buffer at ~85 ms (2 periods
        // at 2048 frames / 48 kHz). ALSA's default buffer is 8+
        // periods (~340 ms+) which made the meter visibly lag the
        // codec — a gain change would fire instantly but the
        // bars would only react half a second later.
        micChild = spawn('arecord', [
            '-D', 'plughw:' + gainCard + ',0',   // plug: mono mics are copied to both channels
            '-f', 'S16_LE',
            '-r', '48000',
            '-c', '2',
            '--period-size=2048',
            '--buffer-size=4096'
        ], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
        micChild = null;
        return { success: false, error: String(e.message || e) };
    }

    micChild.stdout.on('data', function(chunk) {
        // Coarse throttle so a chatty device can't make us walk
        // chunks more often than we need to. The peak we
        // sample is at most 45 ms stale — invisible at meter
        // refresh rates.
        var now = Date.now();
        if (now - micLastComputeAt < MIC_COMPUTE_MIN_MS) return;
        micLastComputeAt = now;
        // Each interleaved stereo frame is 4 bytes: L low, L high,
        // R low, R high. Stride by MIC_DECIMATE_STRIDE bytes so
        // we only inspect 1-in-N frames; with N=8 this is ~60
        // reads per period at 2048 frames, plenty for a peak
        // meter while keeping the loop nearly free.
        var len = chunk.length - (chunk.length % 4);
        var pL  = 0, pR = 0;
        for (var i = 0; i + 3 < len; i += MIC_DECIMATE_STRIDE) {
            var sL = chunk.readInt16LE(i);
            var sR = chunk.readInt16LE(i + 2);
            if (sL < 0) sL = -sL;
            if (sR < 0) sR = -sR;
            if (sL > pL) pL = sL;
            if (sR > pR) pR = sR;
        }
        // 32767 is the max int16. Round to integer percent so the
        // JSON stays compact and the meter pixel math is clean.
        micLeft  = Math.round(pL * 100 / 32767);
        micRight = Math.round(pR * 100 / 32767);
        notifyMicSubscribers();
    });
    var onLeave = function() {
        if (micChild) micChild = null;
        micLeft = 0; micRight = 0;
    };
    micChild.on('exit',  onLeave);
    micChild.on('error', onLeave);
    return { success: true };
}

function stopMicLevelMonitorLowLevel() {
    if (!micChild) return { success: true, already: true };
    try { micChild.kill('SIGKILL'); } catch (e) {}
    micChild = null;
    micLeft  = 0;
    micRight = 0;
    return { success: true };
}

// API-facing wrappers — update the client-intent flag and
// delegate to the low-level lifecycle.
function startMicLevelMonitor() {
    micMonitorRequested = true;
    return startMicLevelMonitorLowLevel();
}
function stopMicLevelMonitor() {
    micMonitorRequested = false;
    return stopMicLevelMonitorLowLevel();
}

// ── UI input forwarding ──────────────────────────────────────
// Runs the python-evdev forwarder scripts under ../scripts that
// clone the Flipper One's key / touchpad evdev devices onto a
// uinput device on seat0. Start = detached background run
// (`nohup … &`) so the forwarder survives this request and the
// node server; stop = `pkill -f`; status = `pgrep -f`. These
// mirror the manual commands exactly:
//   sudo nohup python3 forward-keys.py > /dev/null 2>&1 &
//   sudo pkill -f forward-keys.py
var SCRIPTS_DIR = path.join(BASE, '..', 'scripts');

function forwardScriptName(kind) {
    var names = {
        keys:     'forward-keys.py',
        touchpad: 'forward-touchpad.py',
        remote:   'forward-remote.py'    // d-pad + OK + Back only
    };
    return names[kind] || null;
}

function startForward(kind) {
    var script = forwardScriptName(kind);
    if (!script) {
        return { success: false, error: 'Invalid kind' };
    }
    if (!fs.existsSync(path.join(SCRIPTS_DIR, script))) {
        return { success: false, error: 'Script not found' };
    }
    // Detached so it keeps running independently. cwd = scripts
    // dir so the bare script name resolves (matches the manual
    // command). Fire-and-forget — `&` makes the shell return at
    // once; the python process is reparented to init.
    exec('sudo nohup python3 ' + script + ' > /dev/null 2>&1 &',
        { cwd: SCRIPTS_DIR }, function() {});
    return { success: true };
}

function stopForward(kind) {
    var script = forwardScriptName(kind);
    if (!script) {
        return { success: false, error: 'Invalid kind' };
    }
    exec('sudo pkill -f ' + script, function() {});
    return { success: true };
}

// Is a forwarder currently running? Uses `pgrep -f` with the
// classic bracket trick on the first letter ([f]orward-…) so the
// pgrep command's own shell — whose argv contains the pattern —
// isn't counted as a match.
function isForwardRunning(kind, cb) {
    var script = forwardScriptName(kind);                    // forward-keys.py
    var pat    = '[' + script.charAt(0) + ']' + script.slice(1);  // [f]orward-keys.py
    exec('pgrep -f "' + pat + '"', function(err, stdout) {
        cb(!!(stdout && String(stdout).trim()));
    });
}

// ── UInput typer (synthetic key injection) ───────────────────
// A persistent uinput-type.py keyboard fed key specs on stdin —
// started when the TV Media Box keyboard view opens, stopped when
// it closes. Managed (not detached) so we can pipe keystrokes to
// its stdin; EOF on stdin makes it exit cleanly.
var typeProc = null;

function startType() {
    if (typeProc) return { success: true };
    if (!fs.existsSync(path.join(SCRIPTS_DIR, 'uinput-type.py'))) {
        return { success: false, error: 'Script not found' };
    }
    try {
        typeProc = spawn('sudo', ['python3', 'uinput-type.py'],
            { cwd: SCRIPTS_DIR, stdio: ['pipe', 'ignore', 'ignore'] });
        typeProc.on('error', function() { typeProc = null; });
        typeProc.on('exit',  function() { typeProc = null; });
    } catch (e) {
        typeProc = null;
        return { success: false, error: String((e && e.message) || e) };
    }
    return { success: true };
}

function stopType() {
    if (typeProc) {
        try { typeProc.stdin.end(); } catch (e) {}   // EOF -> clean exit
        try { typeProc.kill('SIGTERM'); } catch (e) {}
        typeProc = null;
    }
    exec('sudo pkill -f uinput-type.py', function() {});   // stray-daemon backstop
    return { success: true };
}

// One key spec to the typer's stdin. keyName must be a KEY_* evdev
// name; shift holds Left-Shift for the tap (uppercase / shifted).
function sendTypeKey(keyName, shift) {
    if (!typeProc || !typeProc.stdin || !typeProc.stdin.writable) {
        return { success: false, error: 'Typer not running' };
    }
    if (typeof keyName !== 'string' || !/^KEY_[A-Z0-9_]+$/.test(keyName)) {
        return { success: false, error: 'Bad key name' };
    }
    var line = (shift ? 'shift ' : '') + keyName + '\n';
    try { typeProc.stdin.write(line); }
    catch (e) { return { success: false, error: String((e && e.message) || e) }; }
    return { success: true };
}

// ── Boot default (extlinux) ──────────────────────────────────
// Parse /boot/extlinux/extlinux.conf for the DEFAULT entry. The
// profile a label boots is identified by the systemd target in
// its `append … systemd.unit=<X>.target` (e.g.
// tv-media-box.target); a label with no systemd.unit override
// boots the normal graphical/KDE default, reported as 'default'.
// Returns { defaultLabel, defaultName (its MENU LABEL),
// defaultTarget } — nulls if the file is missing / has no
// DEFAULT line. The Boot Menu maps defaultTarget → a profile and
// tags it "default".
var EXTLINUX_CONF = '/boot/extlinux/extlinux.conf';

function readExtlinuxDefault() {
    var out = { defaultLabel: null, defaultName: null, defaultTarget: null };
    try {
        if (!fs.existsSync(EXTLINUX_CONF)) return out;
        var txt = fs.readFileSync(EXTLINUX_CONF, 'utf8');
        var dm = txt.match(/^[ \t]*default[ \t]+(\S+)/im);
        if (!dm) return out;
        out.defaultLabel  = dm[1];
        out.defaultName   = dm[1];
        out.defaultTarget = 'default';   // graphical/KDE unless overridden
        // Walk to the DEFAULT label's block and read its MENU
        // LABEL + the systemd.unit in its append line. Stop at
        // the next LABEL.
        var lines = txt.split('\n');
        var inBlock = false;
        for (var i = 0; i < lines.length; i++) {
            var lm = lines[i].match(/^[ \t]*label[ \t]+(\S+)/i);
            if (lm) {
                if (inBlock) break;
                inBlock = (lm[1].toLowerCase() === out.defaultLabel.toLowerCase());
                continue;
            }
            if (inBlock) {
                var mm = lines[i].match(/^[ \t]*menu[ \t]+label[ \t]+(.+?)[ \t]*$/i);
                if (mm) out.defaultName = mm[1];
                var tm = lines[i].match(/systemd\.unit=(\S+)/i);
                if (tm) out.defaultTarget = tm[1];
            }
        }
    } catch (e) {
        out.error = String(e.message || e);
    }
    return out;
}

// Find the extlinux LABEL that boots `target`: the first block
// whose append carries `systemd.unit=<target>`, or — for the
// pseudo-target 'default' — the first block with no systemd.unit
// override (the normal graphical/KDE boot).
function findLabelForTarget(txt, target) {
    var lines    = txt.split('\n');
    var curLabel = null, curUnit = null, result = null;
    function consider() {
        if (curLabel === null || result !== null) return;
        if (target === 'default') { if (!curUnit) result = curLabel; }
        else if (curUnit === target) { result = curLabel; }
    }
    for (var i = 0; i < lines.length; i++) {
        var lm = lines[i].match(/^[ \t]*label[ \t]+(\S+)/i);
        if (lm) { consider(); curLabel = lm[1]; curUnit = null; continue; }
        var tm = lines[i].match(/systemd\.unit=(\S+)/i);
        if (tm) curUnit = tm[1];
    }
    consider();
    return result;
}

// Switch the running system to a systemd target right now
// (`systemctl isolate <target>`). The target is validated to a
// strict `<name>.target` shape so nothing arbitrary reaches the
// shell. Fire-and-forget: isolating may tear down the session
// running this UI, which is the intended mode switch.
function isolateTarget(target) {
    if (typeof target !== 'string' || !/^[a-z0-9][a-z0-9.\-]*\.target$/i.test(target)) {
        return { success: false, error: 'Invalid target' };
    }
    exec('sudo systemctl isolate ' + target, function() {});
    return { success: true, target: target };
}

// Which boot profile is running right now. Mirrors the Boot
// Menu's ISOLATE_TARGET map (profile → runtime target), checked
// in priority order: the most specific profile target wins.
// Desktop runs graphical.target; TV Media Box runs its own
// tv-media-box.target. They're mutually exclusive in practice,
// but tv-media-box is listed first so it's reported even if a
// build ever leaves graphical.target up alongside it. One
// `systemctl is-active a b` call prints one state line per unit
// in argument order, so a single exec covers both. The unit
// names are hard-coded constants — no user input reaches the
// shell. (Minimal system / multi-user.target isn't a profile yet.)
var TARGET_PROFILES = [
    { target: 'tv-media-box.target', profile: 'TV Media Box' },
    { target: 'router.target',       profile: 'Router' },
    { target: 'graphical.target',    profile: 'Desktop Computer' }
];
function currentTargetProfile(cb) {
    var args = TARGET_PROFILES.map(function(c) { return c.target; }).join(' ');
    exec('systemctl is-active ' + args, function(err, stdout) {
        var lines = String(stdout || '').split('\n');
        for (var i = 0; i < TARGET_PROFILES.length; i++) {
            if ((lines[i] || '').trim() === 'active') return cb(TARGET_PROFILES[i]);
        }
        cb(null);
    });
}

// Every systemd target known to the system — installed unit files
// merged with currently-loaded units — deduped. The Boot Menu uses
// this to decide which profiles are actually available (e.g. show
// "TV Media Box" only when tv-media-box.target exists) instead of
// assuming the targets are present. Both unit names are read from
// the first whitespace-delimited column of each output line.
function listTargets(cb) {
    var set = {};
    var harvest = function(out) {
        String(out || '').split('\n').forEach(function(line) {
            var m = line.trim().match(/^(\S+\.target)\b/);
            if (m) set[m[1]] = true;
        });
    };
    // list-unit-files → installed (may be inactive/never loaded);
    // list-units --all → loaded (active or not). Union covers both.
    exec('systemctl list-unit-files --type=target --no-legend --no-pager', function(e1, o1) {
        harvest(o1);
        exec('systemctl list-units --type=target --all --no-legend --no-pager --plain', function(e2, o2) {
            harvest(o2);
            cb(Object.keys(set));
        });
    });
}

// Rewrite the `default <label>` line so it points at the label
// that boots `target`. Only that one line is touched.
function setExtlinuxDefault(target) {
    if (!target) return { success: false, error: 'No target' };
    try {
        if (!fs.existsSync(EXTLINUX_CONF)) return { success: false, error: 'extlinux.conf not found' };
        var txt   = fs.readFileSync(EXTLINUX_CONF, 'utf8');
        var label = findLabelForTarget(txt, target);
        if (!label) return { success: false, error: 'No label for target ' + target };
        var newTxt = txt.replace(/^([ \t]*default[ \t]+)\S+/im, '$1' + label);
        if (newTxt === txt && !/^[ \t]*default[ \t]+/im.test(txt)) {
            return { success: false, error: 'No default line to rewrite' };
        }
        fs.writeFileSync(EXTLINUX_CONF, newTxt, 'utf8');
        return { success: true, label: label };
    } catch (e) {
        return { success: false, error: String(e.message || e) };
    }
}


// ── resolveStreamUrl(url, cb) ───────────────────────────────────
// Many "radio URLs" are really pointers to a PLS / M3U playlist
// (or an HLS manifest). mpg123 will fetch the playlist, find no
// MP3 frames, and exit code=0 within a second — which is the
// "code=0 signal=null right after spawn" footprint we just saw.
//
// This walks redirects, peeks at Content-Type, and if it's one
// of the playlist formats, parses out the first http(s) URL
// inside and returns *that*. Falls back to the original URL if
// it can't figure things out — mpg123 will still produce a
// useful error in that case.
function resolveStreamUrl(url, cb) {
    // Use curl — already installed, handles HTTPS + redirects in
    // one call without pulling node-fetch as a dependency.
    var cmd = 'curl -sIL --max-time 5 ' +
              "-A 'Mozilla/5.0 (compatible; flipctl/1.0)' " +
              "'" + url.replace(/'/g, "'\\''") + "'";
    exec(cmd, { timeout: 6000 }, function(err, stdout) {
        if (err) return cb(null, url);                       // network problem — let mpg123 surface it
        // Take the LAST set of headers (the end of redirect chain).
        var blocks = stdout.split(/\r?\n\r?\n/).filter(Boolean);
        var last   = blocks[blocks.length - 1] || '';
        var ctMatch = last.match(/^content-type:\s*([^\s;]+)/im);
        var ct = ctMatch ? ctMatch[1].toLowerCase() : '';
        // Find the final URL after redirects, if curl reported one.
        var finalUrl = url;
        var locs = stdout.match(/^location:\s*(\S+)/gim);
        if (locs && locs.length) finalUrl = locs[locs.length - 1]
                                              .replace(/^location:\s*/i, '').trim();

        // Direct MP3 / AAC / audio bytes — done.
        if (/^audio\/(mpeg|mp3|aac|aacp)$/.test(ct) || /^application\/octet-stream$/.test(ct)) {
            return cb(null, finalUrl);
        }
        // HLS — mpg123 can't play these. Tell the caller.
        if (/mpegurl|hls/i.test(ct)) {
            return cb(new Error('HLS streams not supported by mpg123 (use ffplay)'), null);
        }
        // PLS or M3U — fetch the body and extract first URL.
        if (/scpls|x-mpegurl|audio\/x-mpegurl|application\/pls/i.test(ct) ||
            /\.(pls|m3u8?)(\?|$)/i.test(finalUrl)) {
            var bodyCmd = "curl -sL --max-time 5 -A 'Mozilla/5.0' '" +
                          finalUrl.replace(/'/g, "'\\''") + "'";
            exec(bodyCmd, { timeout: 6000 }, function(err2, body) {
                if (err2 || !body) return cb(null, finalUrl);
                // PLS:  File1=http://...
                // M3U:  bare http(s) URL lines
                var m = body.match(/^\s*File\d+\s*=\s*(https?:\/\/\S+)/im)
                     || body.match(/^(https?:\/\/\S+)/im);
                cb(null, m ? m[1].trim() : finalUrl);
            });
            return;
        }
        // Unknown content-type — try as-is and let mpg123 complain.
        cb(null, finalUrl);
    });
}

// ── playRadioStream(url) ────────────────────────────────────────
// Hardened Pi/Kali version. Key differences vs. the original
// Flipper code:
//   • Plays through outputDevice(), the output picked in the UI.
//   • Uses spawn() with an argv array, not exec() with a shell
//     string — URLs with &, ?, = etc. can't be misparsed.
//   • stderr is captured & logged (last 4 KB kept in memory so
//     a follow-up GET /api/radio/status can include it).
//   • Child exit logs reason + code so we can see why mpg123
//     died on the next failure.
//   • radioPlaying tracks the live child — set on spawn,
//     cleared on exit. /api/radio/status now reflects reality.
function playRadioStream(url) {
    if (!url || typeof url !== 'string') {
        return { success: false, error: 'Missing URL' };
    }
    try { stopSound(); } catch (e) {}
    if (audioChild) {
        try { audioChild.kill('SIGKILL'); } catch (e) {}
        audioChild = null;
    }
    radioPlaying = false;

    // Resolve playlists/redirects to a real MP3 URL up-front so
    // mpg123 doesn't fetch a PLS, find no frames, and exit code=0.
    resolveStreamUrl(url, function(err, realUrl) {
        if (err) {
            console.error('[radio] resolve failed:', err.message);
            lastRadioErr = err.message;
            return;       // /api/radio/status will report playing:false + lastError
        }
        _spawnMpg123(realUrl, url);
    });
    return { success: true };       // optimistic — status endpoint is the truth
}

// Split the spawn into its own function so resolveStreamUrl can
// call it asynchronously without nesting half the file.
function _spawnMpg123(realUrl, originalUrl) {
    var dev  = outputDevice();
    var args = [
        '-a', dev,
        '-q',
        '--no-control',
        '-b', '8192',
        '-u', 'Mozilla/5.0 (compatible; flipctl/1.0)',  // some stations 403 on a plain UA
        realUrl
    ];
    console.log('[radio] mpg123', args.join(' '));
    if (realUrl !== originalUrl) {
        console.log('[radio] resolved playlist:', originalUrl, '→', realUrl);
    }

    try {
        audioChild = spawn('mpg123', args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: Object.assign(audioEnv(), {
                PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
            })
        });
    } catch (e) {
        console.error('[radio] spawn failed:', e.message);
        lastRadioErr = 'spawn failed: ' + e.message;
        audioChild = null;
        radioPlaying = false;
        return;
    }
    radioPlaying = true;
    radioUrl     = originalUrl;
    lastRadioErr = '';

    audioChild.stdout.on('data', function(b) {
        var s = b.toString().trim();
        if (s) console.log('[radio:out]', s);
    });
    audioChild.stderr.on('data', function(b) {
        var s = b.toString();
        lastRadioErr = (lastRadioErr + s).slice(-4096);
        console.error('[radio:err]', s.replace(/\n+$/, ''));
    });
    audioChild.on('exit', function(code, signal) {
        console.log('[radio] mpg123 exited code=' + code + ' signal=' + signal);
        // Quick clean-exit on a live stream → almost certainly a
        // playlist we failed to detect, or the source closed us
        // (often a transient HTTP 5xx). Surface it via lastError.
        if (signal === null && code === 0 && !lastRadioErr) {
            lastRadioErr = 'Stream ended immediately (URL may be a playlist or HLS manifest)';
        }
        radioPlaying = false;
        audioChild = null;
    });
    audioChild.on('error', function(err) {
        console.error('[radio] child error:', err.message);
        lastRadioErr = err.message;
        radioPlaying = false;
        audioChild = null;
    });
}

// ── Voice recorder ───────────────────────────────────────────────
// Captures the on-board NAU8822 codec to 16 kHz mono S16_LE WAV
// files via `sox`. arecord was tried first but its WAV header
// patching is broken on this build (placeholder sizes survive
// SIGINT/SIGTERM, files report ~18 hours long; mid-buffer stops
// also doubled the recorded duration). sox handles SIGINT
// cleanly + writes a valid header; the plug layer
// (`plughw:N,0`) transparently resamples the codec's native
// 48 kHz down to 16 kHz inside ALSA.
//
// `recordChild` and `recordState` are nulled together in the
// child's exit listener so a crash mid-recording can't desync
// them — every observer (status endpoint, the next start) sees
// "not recording" once the OS has actually torn the process down.

var recordChild    = null;            // sox ChildProcess while recording
var recordPaused   = false;           // true while SIGSTOPped via /api/record/pause
var recordState    = null;            // { file, startedAt: ms } while recording
// Peak amplitude over the most recent sox output chunk,
// normalised to 0..1. Updated synchronously by the sox-stdout
// data handler in `startRecording()` (no polling); reset to 0
// between recordings. Streamed to clients via the
// `/api/record/level` SSE endpoint.
var recordLevel    = 0;
try { fs.mkdirSync(RECORDINGS_DIR, { recursive: true }); } catch (e) {}

// ── Real-time level meter ──
// We pipe sox's RAW PCM stdout through Node — Node writes the
// WAV file AND computes the peak per chunk in the same pass.
// File-tail polling (the previous approach) was hostage to
// sox's stdio buffering: a recording that played back fine
// could still leave the on-disk size unchanged for hundreds of
// ms at a time, freezing the meter. Reading from sox.stdout
// gets us samples within tens of ms of capture and decouples
// the meter cadence from the file's flush schedule entirely.
//
// recordWavWriter holds the active fs.createWriteStream so the
// data handler can append to it; recordWavBytes tracks the
// total audio bytes written so we can patch the WAV header
// sizes on stop. Both are nulled together with recordChild.
var recordWavWriter = null;
var recordWavBytes  = 0;

function buildWavHeader(dataBytes, sampleRate, channels, bitsPerSample) {
    var byteRate   = sampleRate * channels * bitsPerSample / 8;
    var blockAlign = channels * bitsPerSample / 8;
    var buf = Buffer.alloc(44);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + dataBytes, 4);          // ChunkSize
    buf.write('WAVE', 8, 'ascii');
    buf.write('fmt ', 12, 'ascii');
    buf.writeUInt32LE(16, 16);                     // Subchunk1Size (PCM)
    buf.writeUInt16LE(1, 20);                      // AudioFormat = PCM
    buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(byteRate, 28);
    buf.writeUInt16LE(blockAlign, 32);
    buf.writeUInt16LE(bitsPerSample, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataBytes, 40);              // Subchunk2Size
    return buf;
}

// Patch the RIFF + data chunk size fields in a WAV file that
// was written with placeholder zeros. Called once on
// recording-stop, after the writer has fully drained.
function patchWavHeader(filePath, dataBytes) {
    try {
        var fd = fs.openSync(filePath, 'r+');
        var b  = Buffer.alloc(4);
        b.writeUInt32LE(36 + dataBytes, 0);
        fs.writeSync(fd, b, 0, 4, 4);              // RIFF ChunkSize
        b.writeUInt32LE(dataBytes, 0);
        fs.writeSync(fd, b, 0, 4, 40);             // data Subchunk2Size
        fs.closeSync(fd);
    } catch (e) { /* file may have been unlinked */ }
}

// Update `recordLevel` from a freshly-read S16LE chunk. Peak
// over the chunk → normalised to 0..1.
function updateLevelFromChunk(chunk) {
    var peak = 0;
    for (var i = 0; i + 1 < chunk.length; i += 2) {
        var s = chunk.readInt16LE(i);
        if (s < 0) s = -s;
        if (s > peak) peak = s;
    }
    recordLevel = peak / 32768;
    if (recordLevel > 1) recordLevel = 1;
}

// Mono-PCM sibling of the stereo peak walk in the mic-monitor
// stdout handler. Called from the recorder's data handlers
// while sox owns the codec — the live mic-monitor arecord is
// parked during recording, so without this the on-screen
// bars would freeze the moment Start is pressed.
function updateMicLevelFromRecordingChunk(chunk) {
    var now = Date.now();
    if (now - micLastComputeAt < MIC_COMPUTE_MIN_MS) return;
    micLastComputeAt = now;
    var len = chunk.length - (chunk.length % 2);
    if (len <= 0) return;
    var peak = 0;
    for (var i = 0; i + 1 < len; i += MIC_DECIMATE_STRIDE) {
        var s = chunk.readInt16LE(i);
        if (s < 0) s = -s;
        if (s > peak) peak = s;
    }
    var pct = Math.round(peak * 100 / 32767);
    micLeft  = pct;
    micRight = pct;
    notifyMicSubscribers();
}

// Reset the live level. Called from sox's `exit` / `error`
// handlers via `finalize()` so the meter snaps back to 0 the
// instant a recording ends — without this the last frame's
// peak would linger until something else updated it.
function stopLevelPoll() {
    recordLevel = 0;
}

// Strip everything that could turn a user-supplied filename
// into a path-traversal / weird-file-name footgun.
function sanitizeRecordingName(name) {
    var s = String(name == null ? '' : name);
    s = s.replace(/[\x00-\x1f]/g, '');
    s = s.replace(/[\/\\]/g, '');
    s = s.replace(/\.\./g, '');
    s = s.replace(/\.(wav|mp3|ogg)$/i, '');
    s = s.replace(/^\s+|\s+$/g, '');
    if (s.length > 128) s = s.slice(0, 128);
    return s;
}

// Is `filename` already present in the recordings directory?
// Wrapped so the collision walker below stays readable; uses
// `accessSync` rather than `existsSync` because the latter is
// deprecated in older Node versions on this image.
function recordingExists(filename) {
    try {
        fs.accessSync(path.join(RECORDINGS_DIR, filename), fs.constants.F_OK);
        return true;
    } catch (e) {
        return false;
    }
}

function buildRecordingFilename(ext, name) {
    var safeExt = ext || 'wav';
    var base;
    if (name) {
        var clean = sanitizeRecordingName(name);
        if (clean) base = clean;
    }
    if (!base) {
        // Server-side fallback when the client doesn't send a
        // name. Still sortable + unique-per-second.
        var d   = new Date();
        var pad = function(n) { return n < 10 ? '0' + n : String(n); };
        base = 'rec-'
             + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate())
             + '-'
             + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
    }
    // Preferred form is the bare base name. If it's free, take
    // it. Otherwise walk `-1`, `-2`, … and use the first free
    // slot — filling gaps so the suffix stays small and matches
    // how desktop file managers handle duplicates. Cap the walk
    // at 10 000 attempts and fall back to a unix-timestamp
    // suffix in the pathological case, so the API never spins
    // forever on a fully-stuffed directory.
    var candidate = base + '.' + safeExt;
    if (!recordingExists(candidate)) return candidate;
    for (var i = 1; i < 10000; i++) {
        candidate = base + '-' + i + '.' + safeExt;
        if (!recordingExists(candidate)) return candidate;
    }
    return base + '-' + Date.now() + '.' + safeExt;
}

// Cache of audio-file durations so listing the folder doesn't
// run ffprobe on every poll. Key is `name|mtime|size` so
// a file edited in place (e.g. truncated, overwritten) is
// recognised as new and re-probed automatically.
var durationCacheMs = Object.create(null);

function probeDurationMs(filePath) {
    // A failed probe (corrupt file) yields null; the client shows a dash.
    try {
        var out = require('child_process').execFileSync('ffprobe',
            ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
            { encoding: 'utf8', timeout: 3000 });
        var secs = parseFloat(out);
        if (!isFinite(secs) || secs <= 0) return null;
        return Math.round(secs * 1000);
    } catch (e) {
        return null;
    }
}

function getRecordings() {
    var files = [];
    try {
        var entries = fs.readdirSync(RECORDINGS_DIR);
        for (var i = 0; i < entries.length; i++) {
            if (!/\.(wav|mp3|ogg)$/i.test(entries[i])) continue;
            try {
                var full = path.join(RECORDINGS_DIR, entries[i]);
                var st   = fs.statSync(full);
                var key  = entries[i] + '|' + st.mtimeMs + '|' + st.size;
                var dur  = durationCacheMs[key];
                if (dur === undefined) {
                    dur = probeDurationMs(full);
                    durationCacheMs[key] = dur;
                }
                files.push({
                    name:       entries[i],
                    size:       st.size,
                    mtime:      st.mtimeMs,
                    durationMs: dur
                });
            } catch (e) { /* skip unreadable */ }
        }
        // Newest first — list view always lands on most-recent.
        files.sort(function(a, b) { return b.mtime - a.mtime; });
    } catch (e) {}
    return files;
}

// Single-knob input gain. The voice-recorder UI exposes one
// slider in [INPUT_GAIN_MIN_DB, INPUT_GAIN_MAX_DB] dB and POSTs
// every change here; recording start also re-applies the
// cached value so a take begins with the slider position the
// user can see. The "dB" units are nominal — they label the
// slider's UI range, not a calibrated codec dB. We map the
// position linearly onto each writable capture control's
// 0..100 % range for a smooth monotonic ramp without
// depending on amixer's per-build dB scaling.
var INPUT_GAIN_MIN_DB = -20;
var INPUT_GAIN_MAX_DB = 40;
var inputGainDb       = 25;   // 75% of the range: clear speech on a USB webcam
// Cache of amixer controls that responded on the first
// applyInputGain call. Until populated we fire the full
// discovery volley (~16 amixer calls / ~1 s of blocked event
// loop); once populated we fire only the 1-3 controls that
// actually exist, which keeps the slider responsive AND lets
// arecord stdout drain so the meter doesn't lag a second
// behind the codec.
//   { pctCtrls: [string,…], boostCtrls: [string,…] }
var inputGainCtrlCache = null;
var inputGainCtrlCard  = null;   // card the cache belongs to
var INPUT_GAIN_PCT_CANDIDATES = [
    'Capture PGA Volume',
    'Capture PGA',
    'PGA Volume',
    'PGA',
    'Capture',
    'Mic',
    'Input PGA',
    'Input PGA Volume',
    'Left Input PGA',
    'Right Input PGA',
    'Left Input PGA Volume',
    'Right Input PGA Volume'
];
var INPUT_GAIN_BOOST_CANDIDATES = [
    'Capture PGA Boost',
    'PGA Boost',
    'Mic Boost',
    'Capture Boost'
];

// Input source selection. Per the board's device-tree routing
// (`simple-audio-card,routing` on the NAU8822 node):
//
//   LMICP ← Internal Microphone
//   LMICN ← Internal Microphone
//   RMICP ← Headset Microphone
//
// so the built-in mic feeds the LEFT ADC channel (differential
// across LMICP/LMICN) and the 3.5-mm jack mic feeds the RIGHT
// ADC channel (single-ended on RMICP). The codec exposes those
// pins to the ADC through the `Left Input Mixer` /
// `Right Input Mixer` MicP / MicN switches — that's the real
// gate. The top-level `Internal Microphone` / `Headset
// Microphone` switches only toggle the upstream DAPM widgets,
// not the channel mixer, which is why simply flipping them
// leaves both mics hot on their respective ADC sides.
//
// Exclusive routing therefore has to operate at the input
// mixer:
//   builtin → Left Input Mixer MicP/MicN on,
//             Right Input Mixer MicP/MicN off
//   jack    → Left Input Mixer MicP/MicN off,
//             Right Input Mixer MicP/MicN on
// (the upstream Internal/Headset pin-switches are still toggled
// alongside so DAPM powers down the unused mic-bias / preamp.)
//
// Recording capture additionally uses sox's `remix` effect to
// take only the populated channel (channel 1 for builtin,
// channel 2 for jack) so the WAV gets the chosen mic at full
// scale instead of (signal + silence) / 2 ≈ -6 dB.
var INPUT_SOURCES = {
    builtin: {
        internal: 'on',  headset: 'off',
        leftMixer: 'on', rightMixer: 'off',
        soxChannel: 1
    },
    jack: {
        internal: 'off', headset: 'on',
        leftMixer: 'off', rightMixer: 'on',
        soxChannel: 2
    }
};
var inputSource = 'builtin';

function applyInputSource(card, source) {
    var trace = { source: null, calls: [] };
    if (!card) return trace;
    var route = INPUT_SOURCES[source];
    if (!route) return trace;
    inputSource  = source;
    trace.source = source;
    if (!isNau8822(card)) return trace;   // USB mics have a single input

    function run(ctrl, value) {
        var entry = { ctrl: ctrl, value: value, ok: false };
        try {
            execSync('amixer -c ' + card + ' -- set '
                   + JSON.stringify(ctrl) + ' ' + JSON.stringify(value)
                   + ' 2>/dev/null',
                   { encoding: 'utf8', timeout: 1500 });
            entry.ok = true;
        } catch (e) {
            entry.error = String(e.message || e).slice(0, 120);
        }
        trace.calls.push(entry);
    }
    run('Internal Microphone',     route.internal);
    run('Headset Microphone',      route.headset);
    run('Left Input Mixer MicP',   route.leftMixer);
    run('Left Input Mixer MicN',   route.leftMixer);
    run('Right Input Mixer MicP',  route.rightMixer);
    run('Right Input Mixer MicN',  route.rightMixer);
    return trace;
}

// Apply `db` to the NAU8822 capture chain. First call discovers
// which control names this driver build actually exposes (slow,
// ~16 amixer calls); subsequent calls fire only the cached
// winners (~1-3 calls, ~150 ms). Mic Boost is wired to the
// slider's upper half so even if no PGA name lands we still
// get a +20 dB step the user can feel.
function applyInputGain(card, db) {
    var trace = { db: null, calls: [], discovered: false };
    if (!card) return trace;
    if (db == null || isNaN(db)) db = inputGainDb;
    if (db < INPUT_GAIN_MIN_DB) db = INPUT_GAIN_MIN_DB;
    if (db > INPUT_GAIN_MAX_DB) db = INPUT_GAIN_MAX_DB;
    inputGainDb = db;
    trace.db    = db;

    var pct = Math.round(
        (db - INPUT_GAIN_MIN_DB) * 100 /
        (INPUT_GAIN_MAX_DB - INPUT_GAIN_MIN_DB)
    );
    var boostOn  = db >= ((INPUT_GAIN_MIN_DB + INPUT_GAIN_MAX_DB) / 2);
    var boostVal = boostOn ? 'on' : 'off';

    function run(ctrl, value) {
        var entry = { ctrl: ctrl, value: value, ok: false };
        try {
            execSync('amixer -c ' + card + ' -- set '
                   + JSON.stringify(ctrl) + ' ' + JSON.stringify(value)
                   + ' 2>/dev/null',
                   { encoding: 'utf8', timeout: 1500 });
            entry.ok = true;
        } catch (e) {
            entry.error = String(e.message || e).slice(0, 120);
        }
        trace.calls.push(entry);
        return entry.ok;
    }

    if (inputGainCtrlCard !== card) inputGainCtrlCache = null;
    if (inputGainCtrlCache) {
        var pctList   = inputGainCtrlCache.pctCtrls;
        var boostList = inputGainCtrlCache.boostCtrls;
        for (var p = 0; p < pctList.length;   p++) run(pctList[p],   pct + '%');
        for (var b = 0; b < boostList.length; b++) run(boostList[b], boostVal);
        return trace;
    }

    // Cold path: fire every candidate once, cache the winners.
    trace.discovered = true;
    var pctOk = [], boostOk = [];
    for (var i = 0; i < INPUT_GAIN_PCT_CANDIDATES.length; i++) {
        if (run(INPUT_GAIN_PCT_CANDIDATES[i], pct + '%')) {
            pctOk.push(INPUT_GAIN_PCT_CANDIDATES[i]);
        }
    }
    for (var j = 0; j < INPUT_GAIN_BOOST_CANDIDATES.length; j++) {
        if (run(INPUT_GAIN_BOOST_CANDIDATES[j], boostVal)) {
            boostOk.push(INPUT_GAIN_BOOST_CANDIDATES[j]);
        }
    }
    inputGainCtrlCache = { pctCtrls: pctOk, boostCtrls: boostOk };
    inputGainCtrlCard  = card;
    return trace;
}

// Per-format encoder pipeline metadata. Null `binary` = sox
// raw → Node WAV header (legacy). For MP3 / OGG we pipe sox's
// WAV stdout into the encoder via stdin; the encoder owns the
// file write end-to-end. Args use WAV-on-stdin so the encoder
// auto-detects rate/channels/bitdepth, dodging per-build
// CLI flag drift.
var RECORD_FORMATS = {
    wav: { ext: 'wav', binary: null, pkg: null },
    mp3: {
        ext: 'mp3',
        binary: 'lame',
        pkg:    'lame',
        buildArgs: function(filePath) {
            // lame autodetects WAV from stdin (no -r/-s needed).
            // -V 4 ≈ ~165 kbps VBR mono — voice transparency
            // with room to spare.
            return ['--quiet', '-V', '4', '-', filePath];
        }
    },
    ogg: {
        ext: 'ogg',
        binary: 'oggenc',
        pkg:    'vorbis-tools',
        buildArgs: function(filePath) {
            // oggenc autodetects WAV from stdin. -q 4 ≈
            // ~128 kbps target — same band as the lame default.
            return ['-Q', '-q', '4', '-o', filePath, '-'];
        }
    }
};
var recordEncoderChild     = null;
var recordEncoderAvailable = {};

function probeEncoder(binary) {
    if (!binary) return true;
    if (recordEncoderAvailable.hasOwnProperty(binary)) {
        return recordEncoderAvailable[binary];
    }
    var ok = false;
    try {
        execSync('which ' + binary, { timeout: 2000 });
        ok = true;
    } catch (e) { /* not installed */ }
    recordEncoderAvailable[binary] = ok;
    return ok;
}

function startRecording(format, name) {
    if (recordChild) {
        return { success: false, error: 'Already recording' };
    }
    var fmtId = (format || 'wav').toLowerCase();
    var fmt   = RECORD_FORMATS[fmtId];
    if (!fmt) {
        return { success: false, error: 'Unsupported format: ' + format };
    }
    if (fmt.binary && !probeEncoder(fmt.binary)) {
        return {
            success: false,
            error: fmt.binary + ' not installed',
            missingFormat:  fmtId,
            missingPackage: fmt.pkg
        };
    }
    var card = getCaptureCard();
    if (!card) {
        return { success: false, error: 'No microphone found' };
    }
    // Codec contention guard — if something is playing back
    // through the same codec, kill it before opening capture.
    // No inverse on the playback side; full-duplex hasn't been
    // exercised on this build so the safer bet is one-at-a-time.
    stopSound();
    // Same problem on the capture side: the mic-level monitor
    // holds hw:1,0 exclusively (ALSA hw: devices are single-
    // reader), so sox's open would fail silently and we'd get
    // a 44-byte header-only WAV. Release it at the LOW level
    // so the client-intent flag stays true — the finalize
    // callbacks bring the monitor back up once sox hands the
    // codec back.
    stopMicLevelMonitorLowLevel();

    var filename = buildRecordingFilename(fmt.ext, name);
    var filePath = path.join(RECORDINGS_DIR, filename);
    applyInputSource(card, inputSource);
    applyInputGain(card, inputGainDb);

    var device   = 'plughw:' + card + ',0';   // plug: mono mics are copied to both channels
    // ffmpeg writes 48 kHz mono S16LE to stdout. Filters: keep the channel
    // the mic is on, cut rumble below 80 Hz, add some gain. The limiter
    // keeps loud speech from clipping.
    var RECORD_GAIN_DB = 6;
    var micChannel     = (INPUT_SOURCES[inputSource] || INPUT_SOURCES.builtin).soxChannel - 1;
    var captureArgs = ['-nostdin', '-loglevel', 'error',
                       '-f', 'alsa', '-ac', '2', '-ar', '48000', '-i', device,
                       '-af', 'pan=mono|c0=c' + micChannel + ',highpass=f=80,volume='
                              + RECORD_GAIN_DB + 'dB,alimiter=limit=0.95:level=false',
                       '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', '-bitexact',
                       '-flush_packets', '1'];
    var spawn = require('child_process').spawn;

    // ── WAV legacy path ─────────────────────────────────────────
    // sox emits raw mono S16LE on stdout, Node writes the WAV
    // header + data and patches the size fields on stop.
    if (fmtId === 'wav') {
        var fileStream = null;
        try {
            fileStream = fs.createWriteStream(filePath);
            fileStream.write(buildWavHeader(0, 48000, 1, 16));
        } catch (e) {
            return { success: false, error: String(e.message || e) };
        }
        try {
            recordChild = spawn('ffmpeg', captureArgs.concat('-f', 's16le', '-'), { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
            try { fileStream.end(); } catch (e2) {}
            recordChild = null;
            return { success: false, error: String(e.message || e) };
        }
        recordWavWriter = fileStream;
        recordWavBytes  = 0;
        recordState     = { file: filename, startedAt: Date.now(), format: 'wav' };

        var wavSoxErr = '';
        if (recordChild.stderr) {
            recordChild.stderr.on('data', function(chunk) {
                wavSoxErr = (wavSoxErr + chunk.toString()).slice(-4096);
            });
        }
        recordChild.stdout.on('data', function(chunk) {
            // Drop file writes while paused — sox keeps running
            // (so the input-level meter, which reads from this
            // same stream, keeps updating), but the chunk
            // doesn't land in the WAV. That gives the user
            // both:
            //   1. A live meter while paused (the codec is still
            //      capturing; they can confirm the mic is hot).
            //   2. A gap-free output file — the seconds spent
            //      paused don't end up in the recording.
            // The level updates still fire so the meter reads
            // current mic activity.
            if (!recordPaused) {
                try {
                    if (recordWavWriter) recordWavWriter.write(chunk);
                } catch (e) { /* writer closed mid-flight */ }
                recordWavBytes += chunk.length;
            }
            updateLevelFromChunk(chunk);
            updateMicLevelFromRecordingChunk(chunk);
        });

        var wavFinalized = false;
        var wavFilePath  = filePath;
        function wavFinalize() {
            if (wavFinalized) return;
            wavFinalized = true;
            var path0  = wavFilePath;
            var bytes0 = recordWavBytes;
            if (recordWavWriter) {
                try {
                    recordWavWriter.end(function() {
                        patchWavHeader(path0, bytes0);
                    });
                } catch (e) {
                    patchWavHeader(path0, bytes0);
                }
            }
            if (bytes0 === 0) {
                console.warn('[record] empty WAV output',
                    JSON.stringify({
                        file:   path0,
                        soxErr: wavSoxErr.trim().slice(-512)
                    }));
            }
            recordChild     = null;
            recordState     = null;
            recordPaused    = false;
            recordWavWriter = null;
            recordWavBytes  = 0;
            stopLevelPoll();
            if (micMonitorRequested) {
                startMicLevelMonitorLowLevel();
            }
        }
        recordChild.on('exit',  wavFinalize);
        recordChild.on('error', wavFinalize);
        return { success: true, file: filename, format: 'wav' };
    }

    // ── MP3 / OGG piped path ────────────────────────────────────
    // sox writes a WAV stream to stdout; we pipe it into the
    // encoder's stdin. The encoder owns the file write end to
    // end (proper container header + footer). Both children
    // are tracked so stopRecording can finalize cleanly.
    try {
        recordChild = spawn('ffmpeg', captureArgs.concat('-f', 'wav', '-'), { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
        recordChild = null;
        return { success: false, error: String(e.message || e) };
    }
    try {
        recordEncoderChild = spawn(fmt.binary, fmt.buildArgs(filePath),
                                   { stdio: ['pipe', 'ignore', 'pipe'] });
    } catch (e) {
        try { recordChild.kill('SIGKILL'); } catch (e2) {}
        recordChild        = null;
        recordEncoderChild = null;
        return { success: false, error: String(e.message || e) };
    }
    recordChild.stdout.pipe(recordEncoderChild.stdin);
    recordEncoderChild.stdin.on('error', function() { /* swallow EPIPE */ });

    // stderr capture for diagnostics on both sides of the pipe.
    var soxErr = '';
    if (recordChild.stderr) {
        recordChild.stderr.on('data', function(chunk) {
            soxErr = (soxErr + chunk.toString()).slice(-4096);
        });
    }
    var encErr = '';
    if (recordEncoderChild.stderr) {
        recordEncoderChild.stderr.on('data', function(chunk) {
            encErr = (encErr + chunk.toString()).slice(-4096);
        });
    }

    // Tally piped bytes + drive the on-screen meter bars. sox
    // emits a WAV stream (44-byte RIFF prefix, then raw PCM),
    // so we skip the header before feeding the helper.
    var pipedBytes      = 0;
    var meterHeaderSeen = 0;
    recordChild.stdout.on('data', function(chunk) {
        pipedBytes += chunk.length;
        if (meterHeaderSeen < 44) {
            if (chunk.length + meterHeaderSeen <= 44) {
                meterHeaderSeen += chunk.length;
                return;
            }
            var skip = 44 - meterHeaderSeen;
            meterHeaderSeen = 44;
            updateMicLevelFromRecordingChunk(chunk.slice(skip));
            return;
        }
        updateMicLevelFromRecordingChunk(chunk);
    });

    recordState = { file: filename, startedAt: Date.now(), format: fmtId };

    var pipeFinalized = false;
    var pipedFilePath = filePath;
    function pipeFinalize() {
        if (recordChild        && recordChild.exitCode        === null) return;
        if (recordEncoderChild && recordEncoderChild.exitCode === null) return;
        if (pipeFinalized) return;
        pipeFinalized = true;
        var outSize = 0;
        try { outSize = fs.statSync(pipedFilePath).size; } catch (e) {}
        if (pipedBytes === 0 || outSize === 0) {
            console.warn('[record] empty pipeline output',
                JSON.stringify({
                    file:       pipedFilePath,
                    piped:      pipedBytes,
                    outputSize: outSize,
                    soxErr:     soxErr.trim().slice(-512),
                    encErr:     encErr.trim().slice(-512)
                }));
        }
        recordChild        = null;
        recordEncoderChild = null;
        recordState        = null;
        recordPaused       = false;
        stopLevelPoll();
        if (micMonitorRequested) {
            startMicLevelMonitorLowLevel();
        }
    }
    recordChild.on('exit',          pipeFinalize);
    recordChild.on('error',         pipeFinalize);
    recordEncoderChild.on('exit',   pipeFinalize);
    recordEncoderChild.on('error',  pipeFinalize);

    return { success: true, file: filename, format: fmtId };
}

function stopRecording() {
    if (!recordChild) {
        return { success: true, recording: false };
    }
    var file = recordState ? recordState.file : null;
    try {
        // SIGINT lets sox flush its WAV header cleanly and
        // closes its stdout so the encoder pipe (MP3 / OGG
        // path) sees EOF and finalizes a valid container.
        recordChild.kill('SIGINT');
    } catch (e) { /* already gone */ }
    // Safety net: force-kill the encoder if it doesn't exit
    // within a few seconds of sox closing (flushing a small
    // tail buffer is fast; longer means stuck).
    if (recordEncoderChild) {
        var encoderRef = recordEncoderChild;
        setTimeout(function() {
            try {
                if (encoderRef && encoderRef.exitCode === null) {
                    encoderRef.kill('SIGKILL');
                }
            } catch (e) { /* already gone */ }
        }, 3000);
    }
    return { success: true, recording: false, file: file };
}

function deleteRecording(filename) {
    if (typeof filename !== 'string') {
        return { success: false, error: 'Missing filename' };
    }
    if (/[\/\\]/.test(filename) || !/\.(wav|mp3|ogg)$/i.test(filename)) {
        return { success: false, error: 'Invalid filename' };
    }
    var filePath = path.join(RECORDINGS_DIR, filename);
    try {
        fs.unlinkSync(filePath);
        return { success: true };
    } catch (e) {
        return { success: false, error: String(e.message || e) };
    }
}

// Playback state for the voice-recorder player UI. Tracks
// which file is loaded, where we are in it, and whether the
// child is currently producing audio. Position is calculated
// on demand from `startedAt + startOffsetMs` while playing,
// or from `pausedAtMs` while paused — sox doesn't surface a
// live cursor so the elapsed-time math is the source of truth.
var audioPlay = null;
//   { file, durationMs, startedAt, startOffsetMs,
//     playing, paused, pausedAtMs, child }

// Compute the current playback position in ms. Returns 0 when
// no playback is loaded. When playback has stopped, the
// returned value depends on WHY it stopped: a natural
// end-of-file completion lands at durationMs (so the progress
// bar shows full); a failed spawn or early exit lands at the
// start offset (so the bar doesn't lie about where playback
// "got to"). The `completed` flag is set by the exec callback
// once it can tell whether the run went the distance.
function playbackPositionMs() {
    if (!audioPlay) return 0;
    if (audioPlay.paused) return audioPlay.pausedAtMs || 0;
    if (!audioPlay.playing) {
        return audioPlay.completed
            ? (audioPlay.durationMs || 0)
            : (audioPlay.startOffsetMs || 0);
    }
    var pos = audioPlay.startOffsetMs + (Date.now() - audioPlay.startedAt);
    if (audioPlay.durationMs > 0 && pos > audioPlay.durationMs) {
        pos = audioPlay.durationMs;
    }
    return pos;
}

function playRecording(filename, positionMs) {
    // Mirror playSoundFile but sourced from RECORDINGS_DIR. We
    // share the global audioChild so /api/sound/play and
    // /api/record/play can't end up dueling over the codec —
    // whichever fires last wins, and stopSound() cleanly kills
    // the predecessor.
    if (typeof filename !== 'string' || /[\/\\]/.test(filename)) {
        return { success: false, error: 'Invalid filename' };
    }
    var filePath = path.join(RECORDINGS_DIR, filename);
    if (!fs.existsSync(filePath)) {
        return { success: false, error: 'File not found' };
    }
    // stopSound first — it may kill an active audioChild and
    // update _audioChildExit. THEN capture the exit promise:
    // whichever child was killed most recently (either by us
    // just now, or by pausePlayback before resumePlayback
    // called us) is the one we have to wait on before spawning
    // new sox.
    stopSound();
    var prevExit = _audioChildExit;
    var startMs = Math.max(0, Number(positionMs) || 0);
    var dur = probeDurationMs(filePath) || 0;
    // Set audioPlay state synchronously so /status reflects
    // "playing" from the moment this function returns. The
    // actual sox spawn is deferred until the previous child
    // has fully exited (to avoid ALSA EBUSY races), but the
    // user-visible state shouldn't blink through a "nothing
    // is loaded" frame.
    var pendingState = {
        file:          filename,
        durationMs:    dur,
        startedAt:     Date.now(),
        startOffsetMs: startMs,
        playing:       true,
        paused:        false,
        pausedAtMs:    0,
        completed:     false,
        child:         null
    };
    audioPlay = pendingState;
    // Async: once the previous child has actually exited (and
    // released ALSA), spawn the new sox. Skip the spawn if
    // someone replaced or cleared audioPlay in the meantime
    // (e.g. user hit Stop before sox could start).
    prevExit.then(function() {
        if (audioPlay !== pendingState) return;
        var child;
        try {
            child = spawnPlayer(filePath, { startMs: startMs });
        } catch (e) { return; }
        // 60 s safety timeout — replaces the timeout option
        // that exec() carried. Cleared on natural exit.
        var hardTimeout = setTimeout(function() {
            try { child.kill('SIGKILL'); } catch (e) {}
        }, 60000);
        child.once('exit', function(code) {
            clearTimeout(hardTimeout);
            // `completed` distinguishes a healthy playthrough
            // from a failed spawn: the position reporter uses
            // it to pick between "park at the end" and "park
            // at the start offset".
            if (audioChild === child) audioChild = null;
            if (audioPlay && audioPlay.child === child) {
                var elapsed  = Date.now() - audioPlay.startedAt;
                var expected = (audioPlay.durationMs || 0)
                             - (audioPlay.startOffsetMs || 0);
                audioPlay.completed = code === 0 && expected > 0
                    && (elapsed + 500) >= expected;
                audioPlay.child   = null;
                audioPlay.playing = false;
            }
        });
        child.once('error', function() { clearTimeout(hardTimeout); });
        audioChild           = child;
        pendingState.child   = child;
        // Re-anchor startedAt at the actual spawn time so the
        // reported position doesn't drift forward during the
        // tiny window between API return and spawn firing.
        pendingState.startedAt = Date.now();
    });
    return {
        success:    true,
        file:       filename,
        positionMs: startMs,
        durationMs: dur
    };
}

function pausePlayback() {
    if (!audioPlay || !audioPlay.playing) {
        return { success: false, error: 'Not playing' };
    }
    var pos = playbackPositionMs();
    audioPlay.pausedAtMs = pos;
    audioPlay.paused     = true;
    audioPlay.playing    = false;
    // _killAudioChild captures the exit promise into
    // _audioChildExit, which the next playRecording (i.e.
    // resume) waits on before spawning new sox.
    _killAudioChild();
    audioPlay.child = null;
    return { success: true, positionMs: Math.round(pos) };
}

function resumePlayback() {
    if (!audioPlay || !audioPlay.paused) {
        return { success: false, error: 'Not paused' };
    }
    return playRecording(audioPlay.file, audioPlay.pausedAtMs || 0);
}

function seekPlayback(deltaMs) {
    if (!audioPlay) {
        return { success: false, error: 'Nothing loaded' };
    }
    var current = playbackPositionMs();
    var target  = current + (Number(deltaMs) || 0);
    if (target < 0) target = 0;
    if (audioPlay.durationMs > 0 && target > audioPlay.durationMs) {
        target = audioPlay.durationMs;
    }
    // Was paused: stay paused at new position (sox restart on
    // resume picks it up via trim).
    if (audioPlay.paused) {
        audioPlay.pausedAtMs = target;
        return { success: true, positionMs: Math.round(target), paused: true };
    }
    // Was playing: restart sox at the new position.
    return playRecording(audioPlay.file, target);
}

function getPlaybackStatus() {
    if (!audioPlay) {
        return {
            file:       null,
            playing:    false,
            paused:     false,
            positionMs: 0,
            durationMs: 0
        };
    }
    return {
        file:       audioPlay.file,
        playing:    !!audioPlay.playing,
        paused:     !!audioPlay.paused,
        positionMs: Math.round(playbackPositionMs()),
        durationMs: audioPlay.durationMs
    };
}

var selectedAlsaDevice = null; // e.g. "hw:3,0" — persists for this server session

function getAudioDevices() {
    var result = { devices: [], defaultDevice: selectedAlsaDevice };
    try {
        var out = execSync('aplay -l 2>/dev/null', { encoding: 'utf8', timeout: 3000 });
        var lines = out.split('\n');
        for (var i = 0; i < lines.length; i++) {
            // Match: card 3: NAU8822 [On-board Analog NAU8822], device 0: ...
            var m = lines[i].match(/^card (\d+): (\S+) \[([^\]]+)\], device (\d+): (.+)/);
            if (m) {
                var hwName = 'hw:' + m[1] + ',' + m[4];
                result.devices.push({
                    name: hwName,
                    cardName: m[2],
                    description: m[3],
                    device: m[4],
                    detail: m[5]
                });
            }
        }
    } catch (e) {}
    return result;
}

function setDefaultDevice(deviceName) {
    // Validate it's a real hw: device string
    if (!/^hw:\d+,\d+$/.test(deviceName)) {
        return { success: false, error: 'Invalid device name' };
    }
    selectedAlsaDevice = deviceName;
    return { success: true, device: deviceName };
}

// ── ALSA cards (Raspberry Pi) ────────────────────────────────────
// Read fresh on every call, so USB devices can come and go.
//   [{ num: '3', id: 'U20', driver: 'USB-Audio', name: 'USB PHY 2.0' }]
function alsaCards() {
    var txt = '';
    try { txt = fs.readFileSync('/proc/asound/cards', 'utf8'); } catch (e) {}
    var cards = [], re = /^\s*(\d+)\s+\[(\S+)\s*\]:\s*(\S+)\s+-\s+(.*)$/gm, m;
    while ((m = re.exec(txt))) cards.push({ num: m[1], id: m[2], driver: m[3], name: m[4] });
    return cards;
}
function cardHas(card, pcm) {
    return fs.existsSync('/proc/asound/card' + card.num + '/' + pcm);
}
function isNau8822(num) {
    return alsaCards().some(function(c) { return c.num === String(num) && /^NAU8822/.test(c.id); });
}
// Card number (string) of the first microphone, or null. The Pi has no
// mic of its own, so this is a USB sound card or webcam.
function getCaptureCard() {
    var c = alsaCards().filter(function(x) { return cardHas(x, 'pcm0c'); })[0];
    return c ? c.num : null;
}
// ALSA name that converts rate and channels. The Pi's HDMI only takes
// its own sample format, which needs the card's sysdefault.
function cardDevice(c) {
    return /^vc4hdmi/.test(c.id) ? 'sysdefault:CARD=' + c.id : 'plughw:CARD=' + c.id + ',DEV=0';
}
function hdmiConnected(c) {
    var port = '-HDMI-A-' + (parseInt(c.id.replace('vc4hdmi', ''), 10) + 1);
    try {
        return fs.readdirSync('/sys/class/drm').some(function(n) {
            return n.slice(-port.length) === port
                && fs.readFileSync('/sys/class/drm/' + n + '/status', 'utf8').trim() === 'connected';
        });
    } catch (e) { return false; }
}
// The card sound goes to: the picked one while it exists, else the
// headphone jack.
function outputCard() {
    var cards = alsaCards().filter(function(c) { return cardHas(c, 'pcm0p'); });
    var want = null;
    var hw = /^hw:(\d+),/.exec(selectedAlsaDevice || '');
    cards.forEach(function(c) {
        if (hw ? c.num === hw[1] : cardDevice(c) === selectedAlsaDevice) want = c;
    });
    return want || cards.filter(function(c) { return /^bcm2835/.test(c.driver); })[0] || cards[0] || null;
}
function outputDevice() {
    if (activeSink()) return 'pulse';           // ALSA's way into PipeWire
    var c = outputCard();
    return c ? cardDevice(c) : 'default';
}
// First playback volume control of a card ("PCM" on the headphone jack,
// often "Speaker" or "Headphone" on USB). HDMI has none.
function volumeControl(card) {
    try {
        var out = execSync('amixer -c ' + card.num + ' scontents', { encoding: 'utf8', timeout: 2000 });
        var blocks = out.split(/^(?=Simple mixer control)/m);
        for (var i = 0; i < blocks.length; i++) {
            if (/Capabilities:.*\bpvolume\b/.test(blocks[i])) {
                return { name: /'([^']+)'/.exec(blocks[i])[1], text: blocks[i] };
            }
        }
    } catch (e) {}
    return null;
}

// The API keeps Flipper's {speaker, headphone} shape; here both stand for
// the one volume control of the active output.
function getVolume() {
    var result = { speaker: null, headphone: null, speakerMuted: false, headphoneMuted: false };
    var sink = activeSink();
    if (sink) {
        var ch = sink.volume && sink.volume[Object.keys(sink.volume)[0]];
        result.speaker = result.headphone = ch ? parseInt(ch.value_percent, 10) : null;
        result.speakerMuted = result.headphoneMuted = !!sink.mute;
        return result;
    }
    var card = outputCard(), ctl = card && volumeControl(card);
    var m = ctl && /\[(\d+)%\]/.exec(ctl.text);
    if (m) {
        result.speaker = result.headphone = parseInt(m[1], 10);
        result.speakerMuted = result.headphoneMuted = /\[off\]/.test(ctl.text);
    }
    return result;
}

function setVolume(control, pct) {
    if (control !== 'Speaker' && control !== 'Headphone') {
        return { success: false, error: 'Invalid control' };
    }
    pct = Math.max(0, Math.min(100, parseInt(pct, 10)));
    var sink = activeSink();
    if (sink) {
        try {
            pactlSync(['set-sink-volume', sink.name, pct + '%']);
            pactlSync(['set-sink-mute', sink.name, pct === 0 ? '1' : '0']);
            return { success: true, volume: pct, muted: pct === 0 };
        } catch (e) { return { success: false, error: 'Speaker did not answer' }; }
    }
    var card = outputCard(), ctl = card && volumeControl(card);
    if (!ctl) return { success: false, error: 'This output has no volume control' };
    var args = ['-c', card.num, 'set', ctl.name, pct + '%'];
    if (/\bpswitch\b/.test(ctl.text)) args.push(pct === 0 ? 'mute' : 'unmute');
    try {
        require('child_process').execFileSync('amixer', args, { stdio: 'ignore', timeout: 2000 });
        return { success: true, volume: pct, muted: pct === 0 };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

// ── PipeWire, the sound session of the user ─────────────────────
// Bluetooth speakers exist only there. This server (root) talks to it over
// the session's socket; players reach it through ALSA's "pulse" device.
var AUDIO_FILE   = '/var/lib/flipper-ui/audio.json';
var selectedSink = null;      // Bluetooth speaker chosen as output (PipeWire sink name)
try {
    var savedAudio = JSON.parse(fs.readFileSync(AUDIO_FILE, 'utf8'));
    selectedSink = typeof savedAudio.sink === 'string' ? savedAudio.sink : null;
    if (typeof savedAudio.device === 'string') selectedAlsaDevice = savedAudio.device;
} catch (e) { /* nothing chosen yet */ }
function saveAudioChoice() {
    try {
        fs.mkdirSync(path.dirname(AUDIO_FILE), { recursive: true });
        fs.writeFileSync(AUDIO_FILE, JSON.stringify({ sink: selectedSink, device: selectedAlsaDevice }) + '\n');
    } catch (e) {}
}
var pulseUid = null;
function pulseEnv(sink) {
    try { pulseUid = pulseUid || execSync('id -u ' + MEDIA_USER, { encoding: 'utf8', timeout: 2000 }).trim(); } catch (e) {}
    var env = { PULSE_SERVER: 'unix:/run/user/' + pulseUid + '/pulse/native' };
    if (sink) env.PULSE_SINK = sink;
    return env;
}
function pactlSync(args) {
    return require('child_process').execFileSync('pactl', args,
        { env: Object.assign({}, process.env, pulseEnv()), encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
}
function pulseSinks() {
    try { return JSON.parse(pactlSync(['-f', 'json', 'list', 'sinks'])); } catch (e) { return []; }
}
function btSinks() { return pulseSinks().filter(function(x) { return /^bluez_output\./.test(x.name); }); }
/** The chosen Bluetooth speaker when it is connected, else null. */
function activeSink() {
    if (!selectedSink) return null;
    return btSinks().filter(function(x) { return x.name === selectedSink; })[0] || null;
}
/** Environment for a player: into PipeWire, to that speaker, when one is used. */
function audioEnv() {
    return Object.assign({}, process.env, activeSink() ? pulseEnv(selectedSink) : {});
}
/** Kodi and the Kali desktop follow PipeWire's default output. */
function setSystemOutput(card, sinkName) {
    var name = sinkName;
    if (!name && card) {
        var m = pulseSinks().filter(function(x) { return x.properties && String(x.properties['alsa.card']) === String(card.num); })[0];
        name = m && m.name;
    }
    if (name) try { pactlSync(['set-default-sink', name]); } catch (e) {}
}
/** A Bluetooth speaker just connected: this UI uses it too (a playing radio moves along). */
function speakerConnected(sink) {
    selectedSink = sink;
    saveAudioChoice();
    if (radioPlaying && radioUrl) playRadioStream(radioUrl);
}

// ── Audio outputs ────────────────────────────────────────────────
// What the "Audio device" pickers offer: the headphone jack, each USB
// sound card with an output, HDMI ports with a display attached, and
// connected Bluetooth speakers.
function getSoundOutputs() {
    var outputs = [], usb = 0, hdmi = 0;
    alsaCards().forEach(function(c) {
        if (!cardHas(c, 'pcm0p')) return;
        var label;
        if (/^bcm2835/.test(c.driver)) label = 'Headphone';
        else if (c.driver === 'USB-Audio') label = 'USB audio' + (usb++ ? ' ' + usb : '');
        else if (/^vc4hdmi/.test(c.id)) {
            if (!hdmiConnected(c)) return;
            label = 'HDMI' + (hdmi++ ? ' ' + hdmi : '');
        } else label = c.name;
        outputs.push({ id: c.id, label: label, device: cardDevice(c) });
    });
    var sinks = pulseSinks(), def = null;
    try { def = pactlSync(['get-default-sink']).trim(); } catch (e) {}
    var system = null;          // what Kodi and the desktop use (PipeWire's default)
    sinks.forEach(function(x) {
        if (/^bluez_output\./.test(x.name)) outputs.push({ id: 'bt:' + x.name, label: String(x.description || 'Bluetooth speaker'), device: 'pulse', bluetooth: true });
        if (x.name !== def) return;
        if (/^bluez_output\./.test(x.name)) system = 'bt:' + x.name;
        else {
            var card = alsaCards().filter(function(c) { return x.properties && String(x.properties['alsa.card']) === String(c.num); })[0];
            system = card ? card.id : null;
        }
    });
    var sink = activeSink(), cur = outputCard();
    return { outputs: outputs, current: sink ? 'bt:' + sink.name : cur ? cur.id : null, system: system };
}

function setSoundOutput(id, system) {
    var outs = getSoundOutputs().outputs;
    var match = null;
    for (var i = 0; i < outs.length; i++) if (outs[i].id === id) match = outs[i];
    if (!match) return { success: false, error: 'Unknown output' };
    if (match.bluetooth) {
        selectedSink = id.slice(3);
    } else {
        selectedSink = null;
        selectedAlsaDevice = match.device;
    }
    saveAudioChoice();
    // Settings > Audio: Kodi and the desktop use it too.
    if (system) setSystemOutput(match.bluetooth ? null : outputCard(), match.bluetooth ? selectedSink : null);
    return { success: true, id: id, device: match.device };
}

function restartAudioDriver() {
    try {
        var out = execSync(DRIVER_SCRIPT + ' 2>&1', { encoding: 'utf8', timeout: 15000 });
        return { success: true, output: out };
    } catch (e) {
        var output = (e.stdout || '') + (e.stderr || '');
        return { success: false, output: output || e.message };
    }
}


// Resolve the active CEC adapter for the current request.
// Picker is cached for the process lifetime; reset by
// /api/cec/enable so a fresh HDMI plug is picked up.
function cecDev() { return pickCecDevice() || '/dev/cec0'; }

// ── Wi-Spy spectrum stream ────────────────────────────────────────
// spectool_raw (package spectools) prints one line of dBm values per
// sweep. It runs only while a client is listening, because it holds the
// USB device. SSE: each sweep is "data: -97,-95,..."; a 'status' event
// carries a message for the screen when there is no data.
var SPECTOOL_BIN    = '/usr/bin/spectool_raw';
var spectrumClients = new Set();
var spectrumChild   = null;
var spectrumRetry   = null;

function spectrumSend(text) {
    spectrumClients.forEach(function(res) { res.write(text); });
}
function startSpectrum() {
    if (spectrumChild || !spectrumClients.size) return;
    if (!fs.existsSync(SPECTOOL_BIN)) {
        spectrumSend('event: status\ndata: Install the spectools package\n\n');
        return;
    }
    // stdbuf: without line buffering sweeps arrive in bursts of seconds.
    var child = spawn('stdbuf', ['-oL', SPECTOOL_BIN], { stdio: ['ignore', 'pipe', 'ignore'] });
    var rest = '';
    spectrumChild = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', function(chunk) {
        var lines = (rest + chunk).split('\n');
        rest = lines.pop();
        lines.forEach(function(line) {
            var m = line.match(/:((?:\s+-?\d+){20,})\s*$/);
            if (m) spectrumSend('data: ' + m[1].trim().split(/\s+/).join(',') + '\n\n');
        });
    });
    function ended() {
        if (spectrumChild !== child) return;
        spectrumChild = null;
        if (!spectrumClients.size) return;
        // Not plugged in, or unplugged: keep trying while someone watches.
        spectrumSend('event: status\ndata: Connect the Wi-Spy\n\n');
        clearTimeout(spectrumRetry);
        spectrumRetry = setTimeout(startSpectrum, 2000);
    }
    child.on('exit', ended);
    child.on('error', ended);
}
function stopSpectrum() {
    clearTimeout(spectrumRetry);
    var child = spectrumChild;
    spectrumChild = null;
    if (child) child.kill('SIGTERM');
}

// ── Sub-GHz (CC1101 on SPI) ──────────────────────────────────────
// subghz_ctl.py talks to the chip and only receives. One run at a time
// (one chip): analyzer, or read on one frequency. It runs while a client
// listens; each of its JSON lines goes out as an SSE "data:" line.
var SUBGHZ_CTL     = path.join(__dirname, 'subghz_ctl.py');
var subghzClients  = new Set();
var subghzChild    = null;
var subghzArgs     = null;
var subghzStoppedAt = 0;
var subghzSending   = false;

function subghzSend(text) {
    subghzClients.forEach(function(res) { res.write(text); });
}
// A received burst as a Flipper Zero .sub file (RAW: microseconds, on
// positive, off negative) in <media>/subghz, which the Files app shows.
var SUBGHZ_DIR = process.env.SUBGHZ_DIR || path.join(MEDIA_BASE, 'subghz');
function saveSubghz(data) {
    var mhz = Number(data && data.mhz), raw = data && data.raw;
    if (!(mhz >= 300 && mhz <= 928) || !Array.isArray(raw) || raw.length < 16 || raw.length > 20000
        || !raw.every(function(v) { return Number.isInteger(v) && v !== 0 && Math.abs(v) < 10000000; })) {
        return { success: false, error: 'Nothing to save' };
    }
    var d = new Date(), p = function(n) { return ('0' + n).slice(-2); };
    var named = subghzName(data.name);
    if (data.name && !named) return { success: false, error: 'Use letters, digits, - or _' };
    var model = String(data.model || 'Signal').replace(/[^A-Za-z0-9-]+/g, '_').slice(0, 24) || 'Signal';
    var stem = named || model + '_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
             + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
    if (named && fs.existsSync(path.join(SUBGHZ_DIR, stem + '.sub'))) {
        return { success: false, error: 'Name already exists' };
    }
    var lines = ['Filetype: Flipper SubGhz RAW File', 'Version: 1',
                 'Frequency: ' + Math.round(mhz * 1e6),
                 'Preset: FuriHalSubGhzPresetOok650Async', 'Protocol: RAW'];
    for (var i = 0; i < raw.length; i += 512) lines.push('RAW_Data: ' + raw.slice(i, i + 512).join(' '));
    try {
        fs.mkdirSync(SUBGHZ_DIR, { recursive: true });
        var name = stem + '.sub';
        for (var k = 2; fs.existsSync(path.join(SUBGHZ_DIR, name)); k++) name = stem + '-' + k + '.sub';
        fs.writeFileSync(path.join(SUBGHZ_DIR, name), lines.join('\n') + '\n');
        // The server runs as root; let the desktop user own the files.
        try {
            var own = fs.statSync('/home/' + MEDIA_USER);
            fs.chownSync(SUBGHZ_DIR, own.uid, own.gid);
            fs.chownSync(path.join(SUBGHZ_DIR, name), own.uid, own.gid);
        } catch (e) {}
        return { success: true, name: name };
    } catch (e) { return { success: false, error: e.message }; }
}
// A name the user typed, as a file stem the Flipper Zero takes too:
// letters, digits, - and _ (spaces become _), at most 40. Null if none left.
function subghzName(text) {
    var n = String(text || '').trim().replace(/\.sub$/i, '').replace(/\s+/g, '_')
        .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    return n || null;
}
function renameSubghz(data) {
    var from = String(data && data.from || '');
    var to = subghzName(data && data.to);
    if (!/^[A-Za-z0-9_-]+\.sub$/.test(from) || !fs.existsSync(path.join(SUBGHZ_DIR, from))) {
        return { success: false, error: 'File not found' };
    }
    if (!to) return { success: false, error: 'Use letters, digits, - or _' };
    var name = to + '.sub';
    if (name === from) return { success: true, name: name };
    if (fs.existsSync(path.join(SUBGHZ_DIR, name))) return { success: false, error: 'Name already exists' };
    try {
        fs.renameSync(path.join(SUBGHZ_DIR, from), path.join(SUBGHZ_DIR, name));
        return { success: true, name: name };
    } catch (e) { return { success: false, error: e.message }; }
}
function stopSubghz() {
    var child = subghzChild;
    subghzChild = null;
    subghzArgs = null;
    if (child) { child.kill('SIGTERM'); subghzStoppedAt = Date.now(); }
}
function startSubghz(args) {
    if (subghzChild && subghzArgs === args.join(' ')) return;
    // The Sensors app may have the chip: it steps aside first.
    if (sensors.running()) {
        sensors.pause(function() { if (subghzClients.size) startSubghz(args); });
        return;
    }
    stopSubghz();
    // Chat reads what to send from stdin.
    var child = spawn('python3', ['-u', SUBGHZ_CTL].concat(args),
                      { stdio: [args[0] === 'chat' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (child.stdin) child.stdin.on('error', function() {});
    var rest = '';
    subghzChild = child;
    subghzArgs = args.join(' ');
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', function(chunk) {
        var lines = (rest + chunk).split('\n');
        rest = lines.pop();
        lines.forEach(function(line) { if (line.trim()) subghzSend('data: ' + line.trim() + '\n\n'); });
    });
    child.stderr.on('data', function(d) { console.log('[subghz] ' + String(d).trim().slice(0, 300)); });
    function ended() {
        if (subghzChild !== child) return;
        subghzChild = null;
        subghzArgs = null;
    }
    child.on('exit', ended);
    child.on('error', ended);
}

// ── 2.4 GHz scanner (nRF24L01+ on SPI5) ──────────────────────────
// nrf24_ctl.py hops over the 126 channels and reports which had a signal;
// receive only. Runs while a client listens, JSON lines as SSE "data:".
var NRF24_CTL    = path.join(__dirname, 'nrf24_ctl.py');
var nrf24Clients = new Set();
var nrf24Child   = null;

function startNrf24() {
    if (nrf24Child || !nrf24Clients.size) return;
    var other = wifiChannel.running() ? 'Wi-Fi channel is measuring' : linkChild ? 'Wireless link is open' : null;
    if (other) {
        nrf24Clients.forEach(function(res) {
            res.write('data: {"type":"error","text":"' + other + '"}\n\n');
        });
        return;
    }
    var child = spawn('python3', ['-u', NRF24_CTL], { stdio: ['ignore', 'pipe', 'pipe'] });
    var rest = '';
    nrf24Child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', function(chunk) {
        var lines = (rest + chunk).split('\n');
        rest = lines.pop();
        lines.forEach(function(line) {
            if (line.trim()) nrf24Clients.forEach(function(res) { res.write('data: ' + line.trim() + '\n\n'); });
        });
    });
    child.stderr.on('data', function(d) { console.log('[nrf24] ' + String(d).trim().slice(0, 300)); });
    function ended() { if (nrf24Child === child) nrf24Child = null; }
    child.on('exit', ended);
    child.on('error', ended);
}
function stopNrf24() {
    var child = nrf24Child;
    nrf24Child = null;
    if (child) child.kill('SIGTERM');
}

// Wi-Fi channel advice: measures with the nRF24, not while the scanner runs.
var wifiChannel = require('./wifi_channel')({
    ctl: NRF24_CTL, busy: function() { return !!nrf24Child || !!linkChild; }
});

// ── Wireless link (nrf24_link.py): chat with a second nRF24 ──────
// Runs while the Wireless link screen has its stream open; messages to
// send go to the helper's stdin, what it reports goes to the screen.
var NRF24_LINK  = path.join(__dirname, 'nrf24_link.py');
var linkClients = new Set();
var linkChild   = null;
function linkSend(line) { linkClients.forEach(function(res) { res.write('data: ' + line + '\n\n'); }); }
function startLink() {
    if (linkChild || !linkClients.size) return;
    if (nrf24Child || wifiChannel.running()) {
        linkSend('{"type":"error","text":"The nRF24 is in use (2.4 GHz scanner or Wi-Fi channel)"}');
        return;
    }
    var child = linkChild = spawn('python3', ['-u', NRF24_LINK], { stdio: ['pipe', 'pipe', 'pipe'] });
    var rest = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', function(chunk) {
        var lines = (rest + chunk).split('\n');
        rest = lines.pop();
        lines.forEach(function(line) { if (line.trim()) linkSend(line.trim()); });
    });
    child.stderr.on('data', function(d) { console.log('[link] ' + String(d).trim().slice(0, 300)); });
    child.stdin.on('error', function() {});
    function ended() { if (linkChild === child) linkChild = null; }
    child.on('exit', ended);
    child.on('error', ended);
}
function stopLink() {
    var child = linkChild;
    linkChild = null;
    if (child) { try { child.stdin.end(); } catch (e) {} child.kill('SIGTERM'); }
}

// ── NFC (nfc_ctl.py): a USB reader (ACR122U) through pcscd ───────
// Runs while the NFC screen has its stream open. Tags seen go to the
// screen and into a short history (/var/lib/flipper-ui/nfc.json, the last
// 30, newest first); a write request goes to the helper's stdin.
var NFC_CTL = path.join(__dirname, 'nfc_ctl.py');
var NFC_FILE = '/var/lib/flipper-ui/nfc.json';
var nfcClients = new Set(), nfcChild = null, nfcLast = null, nfcReader = null;
var nfcHistory = [];
var NFC_DIR = process.env.NFC_DIR || path.join(MEDIA_BASE, 'nfc');
// A dump from nfc_ctl.py as <name>_<UID>.bin in media-box/nfc (a backup of
// the user's own tag; amiibo tools read this format), owned by the user.
function nfcSaveDump(d) {
    try {
        var fig = nfcLast && nfcLast.uid === d.uid && nfcLast.figure && nfcLast.figure.name;
        var stem = String(fig || d.kind || 'tag').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '') + '_' + d.uid;
        fs.mkdirSync(NFC_DIR, { recursive: true });
        var name = stem + '.bin';
        for (var k = 2; fs.existsSync(path.join(NFC_DIR, name)); k++) name = stem + '-' + k + '.bin';
        fs.writeFileSync(path.join(NFC_DIR, name), Buffer.from(d.hex, 'hex'));
        try {
            var own = fs.statSync('/home/' + MEDIA_USER);
            fs.chownSync(NFC_DIR, own.uid, own.gid);
            fs.chownSync(path.join(NFC_DIR, name), own.uid, own.gid);
        } catch (e) {}
        return { type: 'saved', ok: true, name: name, bytes: d.hex.length / 2 };
    } catch (e) { return { type: 'saved', ok: false, text: 'Could not save: ' + e.message }; }
}
try { nfcHistory = JSON.parse(fs.readFileSync(NFC_FILE, 'utf8')); } catch (e) {}
function nfcSend(line) { nfcClients.forEach(function(res) { res.write('data: ' + line + '\n\n'); }); }
function nfcRemember(t) {
    var first = !nfcHistory.some(function(h) { return h.uid === t.uid; });
    nfcHistory = nfcHistory.filter(function(h) { return h.uid !== t.uid; });
    nfcHistory.unshift({ uid: t.uid, kind: t.kind, at: Date.now(),
                         text: t.records && t.records[0] ? t.records[0].kind + ': ' + t.records[0].text : '' });
    nfcHistory = nfcHistory.slice(0, 30);
    try { fs.writeFileSync(NFC_FILE, JSON.stringify(nfcHistory)); } catch (e) {}
    return first;
}
function startNfc() {
    if (nfcChild || !nfcClients.size) return;
    var child = nfcChild = spawn('python3', ['-u', NFC_CTL], { stdio: ['pipe', 'pipe', 'pipe'] });
    var rest = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', function(chunk) {
        var lines = (rest + chunk).split('\n');
        rest = lines.pop();
        lines.forEach(function(line) {
            line = line.trim();
            if (!line) return;
            var d;
            try { d = JSON.parse(line); } catch (e) { return; }
            if (d.type === 'tag' && d.uid) { d.first = nfcRemember(d); nfcLast = d; }
            if (d.type === 'dump') d = d.ok ? nfcSaveDump(d) : { type: 'saved', ok: false, text: d.text };
            if (d.type === 'amiibo' && d.name) {
                if (nfcLast && nfcLast.uid === d.uid) nfcLast.figure = d;
                nfcHistory.forEach(function(h) { if (h.uid === d.uid) h.text = 'amiibo: ' + d.name; });
                try { fs.writeFileSync(NFC_FILE, JSON.stringify(nfcHistory)); } catch (e) {}
            }
            if (d.type === 'removed') nfcLast = null;
            if (d.type === 'reader') nfcReader = d.name;
            if (d.type === 'noreader') { nfcReader = null; nfcLast = null; }
            nfcSend(JSON.stringify(d));
        });
    });
    child.stderr.on('data', function(d) { console.log('[nfc] ' + String(d).trim().slice(0, 300)); });
    child.stdin.on('error', function() {});
    function ended() { if (nfcChild === child) { nfcChild = null; nfcLast = null; nfcReader = null; } }
    child.on('exit', ended);
    child.on('error', ended);
}
function stopNfc() {
    var child = nfcChild;
    nfcChild = null; nfcLast = null; nfcReader = null;
    if (child) { try { child.stdin.end(); } catch (e) {} child.kill('SIGTERM'); }
}

// ── RFID (rfid_ctl.py): a Velleman K8019 125 kHz EM4100 reader (USB serial) ──
// Reads tag UIDs on tap and manages the reader's own stored-card list (the
// allow-list that drives its relay). Runs while the RFID screen's stream is
// open; tags go to the screen and into a short history (last 30, newest first).
var RFID_CTL = path.join(__dirname, 'rfid_ctl.py');
var RFID_FILE = '/var/lib/flipper-ui/rfid.json';
var rfidClients = new Set(), rfidChild = null, rfidReader = null, rfidLast = null, rfidDb = null;
var rfidHistory = [];
try { rfidHistory = JSON.parse(fs.readFileSync(RFID_FILE, 'utf8')); } catch (e) {}
function rfidSend(line) { rfidClients.forEach(function(res) { res.write('data: ' + line + '\n\n'); }); }
function rfidRemember(t) {
    var first = !rfidHistory.some(function(h) { return h.uid === t.uid; });
    rfidHistory = rfidHistory.filter(function(h) { return h.uid !== t.uid; });
    rfidHistory.unshift({ uid: t.uid, kind: t.kind || 'EM4100', at: Date.now() });
    rfidHistory = rfidHistory.slice(0, 30);
    try { fs.writeFileSync(RFID_FILE, JSON.stringify(rfidHistory)); } catch (e) {}
    return first;
}
function startRfid() {
    if (rfidChild || !rfidClients.size) return;
    var child = rfidChild = spawn('python3', ['-u', RFID_CTL], { stdio: ['pipe', 'pipe', 'pipe'] });
    var rest = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', function(chunk) {
        var lines = (rest + chunk).split('\n');
        rest = lines.pop();
        lines.forEach(function(line) {
            line = line.trim();
            if (!line) return;
            var d;
            try { d = JSON.parse(line); } catch (e) { return; }
            if (d.type === 'tag' && d.uid) { d.first = rfidRemember(d); rfidLast = d; }
            if (d.type === 'db') rfidDb = d;
            if (d.type === 'reader') rfidReader = d.name;
            if (d.type === 'noreader') { rfidReader = null; rfidLast = null; rfidDb = null; }
            rfidSend(JSON.stringify(d));
        });
    });
    child.stderr.on('data', function(d) { console.log('[rfid] ' + String(d).trim().slice(0, 300)); });
    child.stdin.on('error', function() {});
    function ended() { if (rfidChild === child) { rfidChild = null; rfidReader = null; rfidLast = null; rfidDb = null; } }
    child.on('exit', ended);
    child.on('error', ended);
}
function stopRfid() {
    var child = rfidChild;
    rfidChild = null; rfidReader = null; rfidLast = null; rfidDb = null;
    if (child) { try { child.stdin.end(); } catch (e) {} child.kill('SIGTERM'); }
}

// ── Remote: send a saved .sub (subghz_ctl.py send) ──────────────
// The saved files with what Remote needs: frequency, preset, length,
// and whether this Flipper may send it (the EU 433 MHz band, AM only).
function subghzFiles() {
    var list = [];
    try { list = fs.readdirSync(SUBGHZ_DIR).filter(function(f) { return /^[A-Za-z0-9_-]+\.sub$/.test(f); }); } catch (e) {}
    return list.sort(function(a, b) { return a.toLowerCase() < b.toLowerCase() ? -1 : 1; }).map(function(f) {
        var txt = '', mhz = null, preset = '', us = 0;
        try { txt = fs.readFileSync(path.join(SUBGHZ_DIR, f), 'utf8'); } catch (e) {}
        txt.split('\n').forEach(function(l) {
            if (/^Frequency:/.test(l)) mhz = parseInt(l.split(':')[1], 10) / 1e6;
            else if (/^Preset:/.test(l)) preset = l.split(':')[1].trim();
            else if (/^RAW_Data:/.test(l)) l.split(':')[1].trim().split(/\s+/).forEach(function(v) { us += Math.abs(parseInt(v, 10)) || 0; });
        });
        var why = !mhz ? 'Not a RAW file'
                : !(mhz >= 433.05 && mhz <= 434.79) ? 'Not allowed here'
                : /FSK|MSK|FM/i.test(preset) ? 'FM: not yet'
                : us > 5e6 ? 'Too long' : null;
        return { file: f, mhz: mhz, ms: Math.round(us / 1000), ok: !why, why: why };
    });
}
// Send one file; cb(result). Other Sub-GHz use stops first; Sensors and
// Alerts pause (busy) and pick up again afterwards.
function sendSubghz(file, cb) {
    if (!/^[A-Za-z0-9_-]+\.sub$/.test(file || '') || !fs.existsSync(path.join(SUBGHZ_DIR, file))) {
        return cb({ success: false, error: 'File not found' });
    }
    if (subghzSending) return cb({ success: false, error: 'Still sending' });
    subghzSending = true;
    stopSubghz();
    sensors.pause(function() {
        // Let a stopped Read/analyzer let go of the chip first.
        setTimeout(function() {
            require('child_process').execFile('python3', ['-B', SUBGHZ_CTL, 'send', path.join(SUBGHZ_DIR, file)], { timeout: 15000 },
                function(err, out) {
                    subghzSending = false;
                    subghzStoppedAt = Date.now();
                    var r;
                    try { r = JSON.parse(String(out).trim().split('\n').pop()); } catch (e) {}
                    if (r && r.type === 'sent') {
                        console.log('[subghz] sent ' + file + ' on ' + r.mhz + ' MHz, ' + r.ms + ' ms, at most ' + r.late_us + ' us late');
                        return cb({ success: true, ms: r.ms, mhz: r.mhz });
                    }
                    cb({ success: false, error: (r && r.text) || (err ? 'Send failed' : 'No answer') });
                });
        }, subghzStoppedAt && Date.now() - subghzStoppedAt < 1500 ? 1500 : 200);
    });
}

// Sensors dashboard: shares the CC1101 with Sub-GHz, which goes first
// (and a moment after it stopped, so its process has let go of the chip).
// Alerts: saved .sub signals to watch for, heard through the same listener.
var alerts = require('./alerts')({
    file: '/var/lib/flipper-ui/alerts.json', dir: SUBGHZ_DIR, ctl: SUBGHZ_CTL
});
var sensors = require('./sensors')({
    file: '/var/lib/flipper-ui/sensors.json', ctl: SUBGHZ_CTL,
    busy: function() { return !!subghzChild || subghzSending || Date.now() - subghzStoppedAt < 2500; },
    alsoWanted: function() { return alerts.active(); },
    alsoMhz: function() { return alerts.listenMhz(); },     // a list
    onSignal: function(sig) { alerts.heard(sig); }
});
// No SIGTERM handler: a stop must always end the server at once (one hung
// for 90 s with one). Sensors saves every minute and on every change.
process.on('exit', function() { sensors.saveNow(); });

var wardrive = require('./wardrive')({
    dir: process.env.WARDRIVE_DIR || path.join(MEDIA_BASE, 'wardrive'),
    owner: MEDIA_USER, gpsdPort: process.env.GPSD_PORT
});

var wof = require('./wof')({
    dir: process.env.WOF_DIR || '/home/' + MEDIA_USER + '/Documents/Wall-of-Flippers'
});

var nmap = require('./nmap')({
    dir: process.env.NMAP_DIR || path.join(MEDIA_BASE, 'nmap'), owner: MEDIA_USER
});
var bluetooth = require('./bluetooth')();
var btDevices = require('./bt_devices')(MEDIA_USER, function(sink) { speakerConnected(sink); });
var wifiMonitor = require('./wifi_monitor')({ scanner: process.env.WIFI_SCANNER });
var satellites = require('./satellites')({ gpsdPort: process.env.GPSD_PORT });
var traffic = require('./traffic')({
    dir: process.env.TRAFFIC_DIR || path.join(MEDIA_BASE, 'traffic'), owner: MEDIA_USER
});
var bridge = require('./bridge')();
var router = require('./router')({ candidates: bridge.candidates, maker: function(mac) { return macMaker(mac); } });
var pihole = require('./pihole')();
var sshd = require('./ssh')({ user: MEDIA_USER });
var passport = require('./passport')();
var serialPorts = require('./serial')();
var macMaker = require('./mac_makers');
var files = require('./files')(MEDIA_USER, MEDIA_BASE);
var settingsInfo = require('./settings_info')({ repo: path.resolve(__dirname, '..'), user: MEDIA_USER, files: files, cpuTemp: function() { return getCpuTemp(); }, supply: function() { return getPowerUsage(); } });
var flipperRemote = require('./flipper_remote')();

// ── Webcam ───────────────────────────────────────────────────────
// ffmpeg passes the camera's own JPEGs through untouched; only the newest
// is kept. The camera starts on the first frame request and stops a few
// seconds after the last one. A photo is simply the newest frame.
var PHOTOS_DIR     = process.env.PHOTOS_DIR || path.join(MEDIA_BASE, 'photos');
var PHOTO_NAME     = /^photo_[\w-]+\.jpg$/;
var CAMERA_IDLE_MS = 4000;
var CAMERA_WAIT_MS = 8000;
var cameraChild    = null;
var cameraFrame    = null;    // newest complete JPEG
var cameraWaiting  = [];      // callbacks waiting for the next frame
var cameraIdle     = null;

function findCamera() {
    var dir = '/sys/class/video4linux';
    try {
        var names = fs.readdirSync(dir).sort();
        for (var i = 0; i < names.length; i++) {
            var base = dir + '/' + names[i];
            // index 0 is the picture node; a webcam also has a metadata node.
            if (path.basename(fs.realpathSync(base + '/device/driver')) === 'uvcvideo'
                && fs.readFileSync(base + '/index', 'utf8').trim() === '0') return '/dev/' + names[i];
        }
    } catch (e) {}
    return null;
}
// This webcam pads each JPEG to a multiple of 512 bytes with leftovers of
// older frames, which can hold JPEG markers too. Returns a copy that stops
// at the real end, or null if the picture is incomplete.
function trimJpeg(d) {
    if (d.length < 4 || d[0] !== 0xff || d[1] !== 0xd8) return null;
    var i = 2;
    while (i + 4 <= d.length && d[i] === 0xff) {
        var marker = d[i + 1];
        i += 2 + d.readUInt16BE(i + 2);
        if (marker === 0xda) {   // start of scan: picture data up to ff d9
            var end = d.indexOf(Buffer.from([0xff, 0xd9]), i);
            return end < 0 ? null : Buffer.from(d.subarray(0, end + 2));
        }
    }
    return null;
}
function cameraDeliver(err, frame) {
    var list = cameraWaiting;
    cameraWaiting = [];
    list.forEach(function(cb) { cb(err, frame); });
}
function stopCamera() {
    clearTimeout(cameraIdle);
    var child = cameraChild;
    cameraChild = null;
    cameraFrame = null;
    if (child) child.kill('SIGKILL');
}
function startCamera() {
    if (cameraChild) return null;
    var dev = findCamera();
    if (!dev) return 'No camera found';
    var child = spawn('ffmpeg', ['-nostdin', '-loglevel', 'error',
        '-f', 'v4l2', '-input_format', 'mjpeg', '-video_size', '1920x1080', '-i', dev,
        '-c:v', 'copy', '-flush_packets', '1', '-f', 'mpjpeg', '-'],
        { stdio: ['ignore', 'pipe', 'pipe'] });
    var buf = Buffer.alloc(0);
    cameraChild = child;
    child.stdout.on('data', function(chunk) {
        if (cameraChild !== child) return;
        buf = Buffer.concat([buf, chunk]);
        // mpjpeg puts the size in front of every frame. Searching for JPEG
        // start markers is not safe: see trimJpeg.
        for (;;) {
            var head = buf.indexOf('\r\n\r\n');
            if (head < 0) break;
            var m = /Content-length: (\d+)/i.exec(buf.toString('latin1', 0, head));
            var start = head + 4, end = start + (m ? parseInt(m[1], 10) : 0);
            if (buf.length < end) break;
            var frame = m && trimJpeg(buf.subarray(start, end));
            buf = buf.subarray(end);
            if (frame) {
                cameraFrame = frame;
                cameraDeliver(null, frame);
            }
        }
    });
    child.stderr.on('data', function(d) { console.warn('[camera] ' + String(d).trim()); });
    function ended() {
        if (cameraChild !== child) return;
        stopCamera();
        cameraDeliver('Camera stopped');
    }
    child.on('exit', ended);
    child.on('error', ended);
    return null;
}
// cb(error, jpeg) with the next new frame.
function nextCameraFrame(cb) {
    var err = startCamera();
    if (err) return cb(err);
    clearTimeout(cameraIdle);
    cameraIdle = setTimeout(stopCamera, CAMERA_IDLE_MS + CAMERA_WAIT_MS);
    var timer = setTimeout(function() {
        cameraWaiting.splice(cameraWaiting.indexOf(done), 1);
        cb('No picture from camera');
    }, CAMERA_WAIT_MS);
    function done(e, frame) {
        clearTimeout(timer);
        if (!e) {
            clearTimeout(cameraIdle);
            cameraIdle = setTimeout(stopCamera, CAMERA_IDLE_MS);
        }
        cb(e, frame);
    }
    cameraWaiting.push(done);
}
function savePhoto(cb) {
    nextCameraFrame(function(err, frame) {
        if (err) return cb({ success: false, error: err });
        try {
            fs.mkdirSync(PHOTOS_DIR, { recursive: true });
            var d = new Date();
            var p = function(n) { return ('0' + n).slice(-2); };
            var stem = 'photo_' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
                     + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds());
            var name = stem + '.jpg';
            for (var i = 2; fs.existsSync(path.join(PHOTOS_DIR, name)); i++) name = stem + '-' + i + '.jpg';
            fs.writeFileSync(path.join(PHOTOS_DIR, name), frame);
            // The server runs as root; let the desktop user own the photos.
            try {
                var own = fs.statSync('/home/' + MEDIA_USER);
                fs.chownSync(PHOTOS_DIR, own.uid, own.gid);
                fs.chownSync(path.join(PHOTOS_DIR, name), own.uid, own.gid);
            } catch (e) {}
            cb({ success: true, name: name });
        } catch (e) { cb({ success: false, error: e.message }); }
    });
}
function listPhotos() {
    try {
        return fs.readdirSync(PHOTOS_DIR).filter(function(n) { return PHOTO_NAME.test(n); })
            .sort().reverse();   // newest first
    } catch (e) { return []; }
}

// ── USB devices the apps need ────────────────────────────────────
// The SPI radio modules (README) are not USB: ask the chips themselves
// (spi_probe.py). Cached briefly, as the connect screen asks every second;
// a module whose app is running is there and is not probed.
var spiModules = { at: 0, value: { cc1101: false, nrf24: false } };
function spiRadios() {
    if (Date.now() - spiModules.at < 1500) return spiModules.value;
    var skip = [];
    if (subghzChild || subghzSending || sensors.running()) skip.push('cc1101');
    if (nrf24Child || linkChild || wifiChannel.running()) skip.push('nrf24');
    try {
        var outp = require('child_process').execFileSync('python3',
            [path.join(__dirname, 'spi_probe.py')].concat(skip.length ? ['--skip'].concat(skip) : []),
            { timeout: 4000, encoding: 'utf8' });
        spiModules.value = JSON.parse(outp);
    } catch (e) {}
    spiModules.at = Date.now();
    return spiModules.value;
}

function connectedDevices() {
    function names(dir) { try { return fs.readdirSync(dir); } catch (e) { return []; } }
    function read(file) { try { return fs.readFileSync(file, 'utf8').trim(); } catch (e) { return ''; } }
    var serial = names('/dev/serial/by-id'), usb = '/sys/bus/usb/devices/';
    return {
        gps:     serial.some(function(n) { return /u-blox|gps|gnss/i.test(n); }),
        flipper: serial.some(function(n) { return /^usb-Flipper_Devices/.test(n); }),
        // MetaGeek: 1781:083e is the first Wi-Spy, 1dd5 all later ones.
        wispy:   names(usb).some(function(n) {
            var id = read(usb + n + '/idVendor') + ':' + read(usb + n + '/idProduct');
            return id === '1781:083e' || /^1dd5:/.test(id);
        }),
        camera:  !!findCamera(),
        mic:     !!getCaptureCard(),
        cc1101:  spiRadios().cc1101,
        nrf24:   spiRadios().nrf24
    };
}

// ── Boot menu sessions (Raspberry Pi) ────────────────────────────
// pi4/flipper-session shows the UI, polls /api/session/claim for the
// user's choice, then runs it and returns to the menu when it ends.
var SESSION_DEFAULT_FILE = '/var/lib/flipper-ui/default-session';
var SESSION_PROFILES = [
    { id: 'kali',    name: 'Kali desktop',  bin: '/usr/bin/startxfce4' },
    // No 'kodi' here: Kodi alone took HDMI and left this device's screen black
    // without controls. Kodi runs from the TV Media Box app, on the TV beside
    // this UI (pi4/flipper-session still knows 'kodi').
    { id: 'flipper', name: 'Flipper One UI', bin: null },  // stays in this UI
    // Also in this UI: shares the internet over Wi-Fi and Ethernet (router.js)
    { id: 'router',  name: 'Router',        bin: null, needs: '/usr/sbin/hostapd' },
    // Systems of their own, on partitions of the boot card (pi4/multiboot.md).
    // Started once with the firmware's one-time partition reboot: the next
    // reboot or power-on is this system and this UI again.
    { id: 'rpios',     name: 'Raspberry Pi OS', part: 'rpios-boot' },
    { id: 'libreelec', name: 'TV Media Box',    part: 'libreelec-system', hdmi: true },   // LibreELEC: HDMI only
    { id: 'openwrt',   name: 'OpenWrt',         part: 'openwrt-boot' }
];

// The number of the partition named `label` (GPT name) on the disk this
// system runs from, or null. Only that disk: the firmware boots from it.
var bootDisk = null;
var VCMAILBOX = ['/usr/bin/vcmailbox', '/usr/local/bin/vcmailbox'].filter(function(f) { return fs.existsSync(f); })[0] || 'vcmailbox';
function partitionOf(label) {
    try {
        if (bootDisk === null) {
            var src = require('child_process').execFileSync('findmnt', ['-no', 'SOURCE', '/']).toString().trim();
            bootDisk = require('child_process').execFileSync('lsblk', ['-no', 'PKNAME', src]).toString().trim();
        }
        var dir = '/sys/class/block/' + bootDisk;
        var parts = fs.readdirSync(dir).filter(function(n) { return n.indexOf(bootDisk) === 0; });
        for (var i = 0; i < parts.length; i++) {
            var ev = fs.readFileSync(dir + '/' + parts[i] + '/uevent', 'utf8');
            var name = /^PARTNAME=(.*)$/m.exec(ev), num = /^PARTN=(\d+)$/m.exec(ev);
            if (name && num && name[1] === label) return Number(num[1]);
        }
    } catch (e) {}
    return null;
}
// The number autoboot.txt's boot_partition wants for a partition: on this
// Pi's GPT card the bootloader counts only the FAT partitions (tested:
// 2 started partition 2, 3 partition 4 and 4 partition 6).
function bootNumberOf(label) {
    var n = partitionOf(label);
    if (n === null) return null;
    try {
        var rows = require('child_process').execFileSync('lsblk',
            ['-nro', 'PARTN,FSTYPE', '/dev/' + bootDisk]).toString().trim().split('\n');
        var count = 0;
        rows.map(function(r) { return r.split(' '); })
            .filter(function(c) { return c[0] && c[1] === 'vfat'; })
            .sort(function(a, b) { return Number(a[0]) - Number(b[0]); })
            .some(function(c) { count++; return Number(c[0]) === n; });
        return count || null;
    } catch (e) { return null; }
}
function profileAvailable(p) {
    if (p.part) return partitionOf(p.part) !== null;
    return fs.existsSync(p.needs || p.bin || '/');
}
var sessionPending   = '';   // chosen id, until flipper-session claims it
var sessionLastClaim = 0;    // when flipper-session last polled
var sessionUiLoaded  = false; // has the menu page loaded since the last UI start

function sessionProfile(id) {
    return SESSION_PROFILES.filter(function(p) { return p.id === id; })[0] || null;
}
function sessionDefault() {
    try {
        var id = fs.readFileSync(SESSION_DEFAULT_FILE, 'utf8').trim();
        if (sessionProfile(id)) return id;
    } catch (e) { /* not set yet */ }
    return 'kali';
}
function setSessionDefault(id) {
    if (!sessionProfile(id)) return { success: false, error: 'Unknown profile' };
    if (sessionProfile(id).part) return { success: false, error: 'Starts once; this UI stays the default' };
    try {
        fs.mkdirSync(path.dirname(SESSION_DEFAULT_FILE), { recursive: true });
        fs.writeFileSync(SESSION_DEFAULT_FILE, id + '\n');
        return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
}
function requestSession(id) {
    var p = sessionProfile(id);
    if (p && p.part) {
        var n = bootNumberOf(p.part);
        if (n === null) return { success: false, error: p.name + ' is not on this card' };
        // Start partition n once with the firmware's tryboot: autoboot.txt
        // on the first FAT partition says partition 1 normally and n on a
        // tryboot start; the tryboot flag is set in the firmware and is
        // cleared by the next start. (A plain partition reboot,
        // --reboot-argument=N, lost its number on this Pi.)
        try {
            fs.writeFileSync('/boot/firmware/autoboot.txt',
                '# Written by the Flipper UI Boot menu (fake-flipctl2/server.js).\n' +
                '[all]\ntryboot_a_b=1\nboot_partition=1\n[tryboot]\nboot_partition=' + n + '\n');
            require('child_process').execFileSync('sync');
        } catch (e) { return { success: false, error: 'Cannot write autoboot.txt' }; }
        // After the answer is sent: set the tryboot flag and reboot. The
        // kernel also sets the flag for the 'tryboot' reboot argument.
        setTimeout(function() {
            var cp = require('child_process');
            cp.execFile(VCMAILBOX, ['0x00038064', '4', '0', '1'], function() {
                cp.execFile('systemctl', ['reboot', '--reboot-argument=' + n + ' tryboot']);
            });
        }, 800);
        return { success: true, reboot: n };
    }
    if (!p || !p.bin) return { success: false, error: 'Unknown profile' };
    if (!fs.existsSync(p.bin)) return { success: false, error: p.name + ' is not installed' };
    if (Date.now() - sessionLastClaim > 5000) {
        return { success: false, error: 'Boot manager not running' };
    }
    sessionPending = id;
    return { success: true };
}

function readJsonBody(req, callback) {
    var body = '';
    req.setEncoding('utf8');        // letters can be split over two chunks
    req.on('data', function(chunk) { body += chunk; });
    req.on('end', function() {
        try { callback(null, JSON.parse(body)); }
        catch (e) { callback(e, null); }
    });
}


function serveStatic(req, res) {
    var urlPath = req.url.split('?')[0];
    if (urlPath === '/') urlPath = '/index.html';

    // Prevent directory traversal
    var filePath = path.join(BASE, path.normalize(urlPath));
    if (filePath.indexOf(BASE) !== 0) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }

    var ext = path.extname(filePath);
    var mime = MIME[ext] || 'application/octet-stream';

    fs.readFile(filePath, function(err, data) {
        if (err) {
            res.writeHead(404);
            res.end('Not found');
            return;
        }
        // no-cache: after a deploy a plain reload of the kiosk gets the new
        // scripts (without it Chromium kept old ones until Ctrl+Shift+R).
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
        res.end(data);
    });
}

// Wi-Fi connection info.
//
// Previously parsed `nmcli dev wifi` (the scan list) and relied on the
// IN-USE `*` marker. That list is unstable — background rescans, roaming,
// and cache refreshes briefly drop the `*` row, which looked like
// disconnections in the UI.
//
// New approach: query the active connection state directly. `nmcli c show
// --active` reflects NetworkManager's state machine, not the scan list,
// so it doesn't flap during rescans. If an 802-11-wireless connection is
// activated, we're connected; then fetch signal via `iw dev link` which
// reads kernel-side link state (also not tied to scan cache).
var wifiCache = { connected: false, quality: 0, ssid: '', iface: '', ip4: [], ip6: [] };

async function refreshWifi() {
    var result = { connected: false, quality: 0, ssid: '', iface: '', ip4: [], ip6: [] };
    var actRes = await tryExec('nmcli -t -f NAME,TYPE,STATE c show --active',
        { encoding: 'utf8', timeout: 2000 });
    if (!actRes) { wifiCache = result; return; }

    var wifiName = null;
    var lines = actRes.stdout.split('\n');
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (!line) continue;
        var parts = line
            .replace(/\\:/g, '\x01')
            .split(':')
            .map(function(p) { return p.replace(/\x01/g, ':'); });
        if (parts[1] === '802-11-wireless' && parts[2] === 'activated') {
            wifiName = parts[0] || '';
            break;
        }
    }
    if (!wifiName) { wifiCache = result; return; }

    var ssid = wifiName;
    var quality = 0;
    var iface = null;
    var ip4 = [];
    var ip6 = [];

    var devRes = await tryExec(
        'nmcli -t -f GENERAL.DEVICE,GENERAL.TYPE,GENERAL.CONNECTION d show',
        { encoding: 'utf8', timeout: 2000 });
    if (devRes) {
        var blocks = devRes.stdout.split(/\n(?=GENERAL\.DEVICE:)/);
        var escName = wifiName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        for (var b = 0; b < blocks.length; b++) {
            if (/GENERAL\.TYPE:wifi/.test(blocks[b]) &&
                new RegExp('GENERAL\\.CONNECTION:' + escName).test(blocks[b])) {
                var m = blocks[b].match(/GENERAL\.DEVICE:([^\n]+)/);
                if (m) iface = m[1];
                break;
            }
        }
        if (iface) {
            var linkRes = await tryExec('iw dev ' + iface + ' link',
                { encoding: 'utf8', timeout: 1500 });
            if (linkRes) {
                var link = linkRes.stdout;
                var ssidM = link.match(/SSID:\s*(.+)/);
                if (ssidM) ssid = ssidM[1].trim();
                var sigM = link.match(/signal:\s*(-?\d+)\s*dBm/);
                if (sigM) {
                    var dbm = parseInt(sigM[1], 10);
                    quality = Math.max(0, Math.min(100, 2 * (dbm + 100)));
                }
            }
        }
    }

    if (iface) {
        var ipRes = await tryExec('nmcli -t device show ' + iface + ' 2>/dev/null',
            { encoding: 'utf8', timeout: 2000 });
        if (ipRes) {
            var ipLines = ipRes.stdout.split('\n');
            for (var li = 0; li < ipLines.length; li++) {
                var lp = ipLines[li].split(':');
                var key = lp[0];
                var val = lp.slice(1).join(':');
                if (key.match(/^IP4\.ADDRESS/))      ip4.push(val);
                else if (key.match(/^IP6\.ADDRESS/)) ip6.push(val);
            }
        }
    }

    if (quality === 0) {
        var scanRes = await tryExec('nmcli -t -f IN-USE,SSID,SIGNAL dev wifi',
            { encoding: 'utf8', timeout: 2000 });
        if (scanRes) {
            var sl = scanRes.stdout.split('\n');
            for (var j = 0; j < sl.length; j++) {
                if (!sl[j] || sl[j][0] !== '*') continue;
                var sp = sl[j].replace(/\\:/g, '\x01').split(':').map(
                    function(p) { return p.replace(/\x01/g, ':'); });
                var s = parseInt(sp[2], 10);
                if (!isNaN(s)) quality = Math.max(0, Math.min(100, s));
                if (sp[1]) ssid = sp[1];
                break;
            }
        }
    }

    wifiCache = {
        connected: true,
        quality: quality,
        ssid: ssid,
        iface: iface || '',
        ip4: ip4,
        ip6: ip6
    };
}

// ── /api/wifi/scan ──────────────────────────────────────────────
// Visible-networks list. `nmcli device wifi list` returns whatever
// scan results NetworkManager already has cached; we don't trigger
// a fresh `nmcli dev wifi rescan` here because that takes ~2-3 s
// and the polling cadence is enough to keep the list reasonably
// fresh on its own. Output is parsed into a deduplicated list of
// { ssid, signal (0-100), security } objects, sorted by signal.
// Hidden networks (empty SSID) and duplicate SSIDs (multiple BSSIDs
// for the same network) are collapsed.
// `ready` flips to true after the FIRST successful refresh that
// either has results OR follows a completed nmcli rescan.
// Subsequent failures keep the most recent successful list intact
// — the client distinguishes "scan in progress" (ready=false) from
// "scan finished, nothing visible" (ready=true, networks=[]) and
// shows a spinner only in the former case.
var wifiScanCache = { ready: false, networks: [] };
// Timestamp of the first successful `nmcli dev wifi rescan`. Until
// it's set we treat an empty list as "scan still in progress" and
// hold `ready` at false — otherwise the client would prematurely
// flip from spinner to "No networks" while NetworkManager is
// still warming up its scan cache.
var wifiRescanCompletedAt = 0;
// Server start time, used for a hard fallback: even if every
// rescan fails (e.g. no wifi adapter), we don't keep the spinner
// on forever — after this grace period an empty list is accepted
// as the genuine state.
var wifiScanStartedAt = Date.now();
var WIFI_SCAN_GRACE_MS = 30000;

async function triggerWifiRescan() {
    // Fire-and-await the rescan; nmcli blocks until the kernel-
    // initiated scan returns or times out. A 6 s ceiling protects
    // against driver hangs without forcing the loop to wait too
    // long between attempts.
    var r = await tryExec('nmcli dev wifi rescan',
        { encoding: 'utf8', timeout: 6000 });
    if (r && wifiRescanCompletedAt === 0) {
        wifiRescanCompletedAt = Date.now();
    }
}

async function refreshWifiScan() {
    var r = await tryExec(
        'nmcli -t -f SSID,SIGNAL,SECURITY device wifi list',
        { encoding: 'utf8', timeout: 3000 });
    // On failure, keep the previous cache as-is — clients keep
    // showing the most recent results rather than reverting to
    // "loading" mid-session.
    if (!r) return;
    var lines = r.stdout.split('\n');
    var byName = {};
    var nets = [];
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (!line) continue;
        // nmcli escapes ':' inside fields as '\:' — temporarily
        // substitute to a sentinel byte so split(':') doesn't
        // shred SSIDs containing colons, then restore.
        var parts = line.replace(/\\:/g, '\x01').split(':').map(
            function(p) { return p.replace(/\x01/g, ':'); });
        var ssid     = parts[0];
        var signal   = parseInt(parts[1], 10);
        var security = parts[2] || '';
        if (!ssid) continue;
        if (isNaN(signal)) signal = 0;
        if (byName[ssid] !== undefined) {
            // Same SSID seen on a stronger BSSID — promote it.
            if (signal > byName[ssid].signal) {
                byName[ssid].signal   = signal;
                byName[ssid].security = security;
            }
            continue;
        }
        var net = { ssid: ssid, signal: signal, security: security };
        byName[ssid] = net;
        nets.push(net);
    }
    nets.sort(function(a, b) { return b.signal - a.signal; });
    // Gate the `ready` flag so the client doesn't prematurely flip
    // from spinner to "No networks":
    //   - Empty list + no rescan completed yet + still in startup
    //     grace window → keep ready=false (spinner stays).
    //   - Otherwise (non-empty, OR a rescan finished, OR grace
    //     window elapsed) → ready=true.
    var inGrace = (Date.now() - wifiScanStartedAt) < WIFI_SCAN_GRACE_MS;
    var rescanDone = wifiRescanCompletedAt !== 0;
    if (nets.length === 0 && !rescanDone && inGrace) return;
    wifiScanCache = { ready: true, networks: nets };
}

// ── /api/wifi/power ─────────────────────────────────────────────
// Wi-Fi radio on/off, mirroring `nmcli radio wifi` state. POST to
// `/api/wifi/power` with `{ enabled: true|false }` to flip it.
// Optimistically writes the cache before the nmcli call returns
// so the client can poll back the new state immediately; the
// 3-second refresh loop reconciles if the actual state differs.
var wifiPowerCache = { enabled: true };

async function refreshWifiPower() {
    var r = await tryExec('nmcli -t -f WIFI radio',
        { encoding: 'utf8', timeout: 2000 });
    if (!r) return;   // keep last value on failure
    var line = r.stdout.split('\n').find(function(l) { return l; }) || '';
    wifiPowerCache = { enabled: line.trim() === 'enabled' };
}

function setWifiPower(enabled, cb) {
    exec('nmcli radio wifi ' + (enabled ? 'on' : 'off'),
        { encoding: 'utf8', timeout: 3000 },
        function(err) {
            if (err) cb({ ok: false, error: String(err.message || err) });
            else cb({ ok: true });
        });
}

var airplaneCache = { enabled: false };

async function refreshAirplane() {
    var r = await tryExec('nmcli -t -f WIFI,WWAN radio', { encoding: 'utf8', timeout: 2000 });
    if (!r) { airplaneCache = { enabled: false }; return; }
    var line = r.stdout.split('\n').find(function(l) { return l; }) || '';
    var parts = line.split(':');
    var wifi = parts[0] || '';
    var wwan = parts[1] || '';
    airplaneCache = { enabled: wifi === 'disabled' && wwan === 'disabled' };
}

function setAirplaneMode(enabled, cb) {
    exec('nmcli radio all ' + (enabled ? 'off' : 'on'),
        { encoding: 'utf8', timeout: 3000 },
        function(err) {
            if (err) cb({ ok: false, error: String(err.message || err) });
            else cb({ ok: true });
        });
}

var server = http.createServer(function(req, res) {
    if (req.url === '/api/wifi') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wifiCache));
        return;
    }
    if (req.url === '/api/wifi/scan') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wifiScanCache));
        return;
    }
    if (req.url === '/api/wifi/power' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wifiPowerCache));
        return;
    }
    if (req.url === '/api/wifi/power' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Invalid request' }));
                return;
            }
            var enabled = !!(data && data.enabled);
            // Optimistic write so the next GET reflects the
            // request immediately even before nmcli returns; the
            // 3-second refresh loop reconciles if the actual
            // radio state differs.
            wifiPowerCache = { enabled: enabled };
            setWifiPower(enabled, function(result) {
                refreshWifiPower();
                res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(Object.assign({ enabled: enabled }, result)));
            });
        });
        return;
    }
    if (req.url === '/api/wifi/disconnect' && req.method === 'POST') {
        // Disconnect from a Wi-Fi network without deleting the
        // saved profile. Body: { name }. Maps to
        // `nmcli connection down <name>`. Profile sticks around
        // for a future reconnect; only the active link drops.
        readJsonBody(req, function(err, data) {
            if (err || !data || !data.name) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Missing name' }));
                return;
            }
            var nameQ = JSON.stringify(String(data.name));
            exec('nmcli connection down ' + nameQ,
                { encoding: 'utf8', timeout: 10000 },
                function(execErr, stdout, stderr) {
                    if (execErr) {
                        var msg = String(stderr || execErr.message || execErr).trim();
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, error: msg }));
                        return;
                    }
                    refreshWifi();
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: true }));
                });
        });
        return;
    }
    if (req.url === '/api/wifi/connect' && req.method === 'POST') {
        // Join a Wi-Fi network. Body: { ssid, password }.
        // Password may be empty for open networks. Internally we
        // call `nmcli device wifi connect <ssid> [password <pwd>]`,
        // which CREATES a connection profile if none exists for
        // that SSID and brings the link up. On success, refresh
        // the wifi/scan caches so the next client poll already
        // reflects the new state without a 2 s lag.
        readJsonBody(req, function(err, data) {
            if (err || !data || !data.ssid) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Missing ssid' }));
                return;
            }
            var ssid = String(data.ssid);
            var pwd  = String(data.password || '');
            var ssidQ = JSON.stringify(ssid);
            // Build the nmcli invocation. Quoting via
            // JSON.stringify gets us proper shell-safe escaping
            // for SSIDs / passphrases that contain spaces or
            // shell-special characters.
            var cmd = 'nmcli device wifi connect ' + ssidQ;
            if (pwd) cmd += ' password ' + JSON.stringify(pwd);
            // Flip the wifi LED to "breathing blue" while the
            // connect runs. Cleared in every exit path so a
            // failed / timed-out attempt doesn't leave the LED
            // pulsing forever.
            ledWifiConnecting = true;
            applyLedsFromState();
            exec(cmd,
                { encoding: 'utf8', timeout: 30000 },
                function(execErr, stdout, stderr) {
                    ledWifiConnecting = false;
                    if (execErr) {
                        // nmcli writes the user-facing reason to
                        // stderr ("Secrets were required, but not
                        // provided", "No network with SSID '…'
                        // found", etc.). Pass it through verbatim
                        // so the client can surface it.
                        var msg = String(stderr || execErr.message || execErr).trim();
                        applyLedsFromState();
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, error: msg }));
                        return;
                    }
                    refreshWifi().then(function() { applyLedsFromState(); });
                    refreshWifiScan();
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: true, output: String(stdout || '').trim() }));
                });
        });
        return;
    }
    if (req.url === '/api/wifi/forget' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err || !data || !data.name) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Missing name' }));
                return;
            }
            // Quote the connection name so SSIDs containing spaces
            // / colons survive the shell. JSON.stringify gives us
            // a properly-escaped double-quoted form.
            var nameQ = JSON.stringify(String(data.name));
            exec('nmcli connection delete ' + nameQ,
                { encoding: 'utf8', timeout: 5000 },
                function(execErr) {
                    if (execErr) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({
                            ok: false,
                            error: String(execErr.message || execErr)
                        }));
                    } else {
                        // Refresh the wifi caches so the active
                        // connection / scan list update on the
                        // next GET.
                        refreshWifi();
                        refreshWifiScan();
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: true }));
                    }
                });
        });
        return;
    }
    if (req.url.indexOf('/api/wifi/connection') === 0 && req.method === 'GET') {
        // Read full settings for a Wi-Fi profile. Two modes:
        //   • No `name=` param → return the currently-active
        //     connection (back-compat with the old contract).
        //   • `name=<encoded>` → return THAT specific saved
        //     profile, regardless of whether it's active. Lets a
        //     single client component render verbose detail for
        //     both the live network and any saved one.
        // `secrets=1` adds the WPA passphrase via
        // `nmcli --show-secrets`. Server runs as root so the
        // lookup just works.
        var qs = req.url.indexOf('?') >= 0 ? req.url.substring(req.url.indexOf('?') + 1) : '';
        var withSecrets = qs.indexOf('secrets=1') >= 0;
        // Tiny query-string parser — pulls `name=<value>` out of
        // the qs (URL-decoded). Other params untouched.
        var qName = '';
        var pairs = qs.split('&');
        for (var qi = 0; qi < pairs.length; qi++) {
            var eq = pairs[qi].indexOf('=');
            if (eq < 0) continue;
            var k = pairs[qi].substring(0, eq);
            var v = pairs[qi].substring(eq + 1);
            if (k === 'name') {
                try { qName = decodeURIComponent(v.replace(/\+/g, ' ')); }
                catch (e) { qName = v; }
            }
        }
        var connName = qName || wifiCache.ssid;
        if (!connName) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ connected: false }));
            return;
        }
        var nameQ = JSON.stringify(String(connName));
        var cmd = 'nmcli ' + (withSecrets ? '--show-secrets ' : '')
            + '-t connection show ' + nameQ;
        exec(cmd, { encoding: 'utf8', timeout: 3000 }, function(execErr, stdout) {
            if (execErr) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: String(execErr.message || execErr) }));
                return;
            }
            // Parse field-per-line output. Same colon-escape
            // trick the other nmcli parsers use.
            var fields = {};
            var lines = stdout.split('\n');
            for (var i = 0; i < lines.length; i++) {
                var ln = lines[i];
                if (!ln) continue;
                var idx = ln.indexOf(':');
                if (idx < 0) continue;
                var k = ln.substring(0, idx);
                var v = ln.substring(idx + 1).replace(/\\:/g, ':');
                fields[k] = v;
            }
            function pickAddrs(prefix) {
                var addrs = [];
                for (var key in fields) {
                    if (key.indexOf(prefix) === 0) addrs.push(fields[key]);
                }
                return addrs;
            }
            var details = {
                connected: true,
                ssid:        connName,
                autoconnect: (fields['connection.autoconnect'] || '').toLowerCase() === 'yes',
                ipv4: {
                    method:    fields['ipv4.method']    || '',
                    gateway:   fields['ipv4.gateway']   || '',
                    dns:       fields['ipv4.dns']       || '',
                    addresses: pickAddrs('IP4.ADDRESS')
                },
                ipv6: {
                    method:    fields['ipv6.method']    || '',
                    gateway:   fields['ipv6.gateway']   || '',
                    dns:       fields['ipv6.dns']       || '',
                    addresses: pickAddrs('IP6.ADDRESS')
                }
            };
            if (withSecrets && fields['802-11-wireless-security.psk']) {
                details.password = fields['802-11-wireless-security.psk'];
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(details));
        });
        return;
    }
    if (req.url === '/api/wifi/saved' && req.method === 'GET') {
        // Return every saved Wi-Fi connection profile NetworkManager
        // knows about — i.e. networks the device has ever connected
        // to. Each entry: { name, ssid, security, autoconnect,
        // lastConnected }.
        //
        // First pass: list all 802-11-wireless connections via the
        // terse `nmcli -t -f NAME,TYPE connection show` form.
        // Second pass: per-profile `connection show <name>` to pull
        // the richer fields. We do these sequentially in a small
        // loop rather than firing N parallel nmcli calls — saved
        // networks tend to be a handful, and serial keeps load low.
        exec('nmcli -t -f NAME,TYPE connection show',
             { encoding: 'utf8', timeout: 4000 },
             function(listErr, listOut) {
            if (listErr) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ networks: [] }));
                return;
            }
            var lines = (listOut || '').split('\n');
            var names = [];
            for (var li = 0; li < lines.length; li++) {
                var ln = lines[li];
                if (!ln) continue;
                // Terse output is `NAME:TYPE`. NAME may itself
                // contain literal colons escaped as `\:`. Walk
                // back from the trailing TYPE field using the
                // last unescaped `:`.
                var idx = -1;
                for (var ci = ln.length - 1; ci >= 0; ci--) {
                    if (ln.charAt(ci) === ':' && (ci === 0 || ln.charAt(ci - 1) !== '\\')) {
                        idx = ci; break;
                    }
                }
                if (idx < 0) continue;
                var nm = ln.substring(0, idx).replace(/\\:/g, ':');
                var tp = ln.substring(idx + 1);
                if (tp !== '802-11-wireless') continue;
                // Skip internal device-managed profiles. These
                // are connection entries the firmware creates
                // for its own networking (e.g. the Flipper One's
                // 2.4 GHz / 5 GHz router profiles created during
                // factory provisioning) — not user-saved
                // networks. Easy to extend with more patterns if
                // new internal naming conventions show up.
                if (/^wifi-router/i.test(nm)) continue;
                if (/^flipper-/i.test(nm))    continue;
                names.push(nm);
            }
            // Resolve detail fields one connection at a time. As
            // each resolves, decrement `pending`; when the last
            // one lands, write the response.
            var results = [];
            var pending = names.length;
            if (pending === 0) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ networks: [] }));
                return;
            }
            names.forEach(function(name, i) {
                var quoted = JSON.stringify(String(name));
                exec('nmcli -t connection show ' + quoted,
                     { encoding: 'utf8', timeout: 3000 },
                     function(dErr, dOut) {
                    var fields = {};
                    if (!dErr && dOut) {
                        var dlines = dOut.split('\n');
                        for (var j = 0; j < dlines.length; j++) {
                            var dl = dlines[j];
                            if (!dl) continue;
                            var di = dl.indexOf(':');
                            if (di < 0) continue;
                            var k = dl.substring(0, di);
                            var v = dl.substring(di + 1).replace(/\\:/g, ':');
                            fields[k] = v;
                        }
                    }
                    var ts = parseInt(fields['connection.timestamp'] || '0', 10);
                    results[i] = {
                        name:          name,
                        ssid:          fields['802-11-wireless.ssid'] || name,
                        security:      fields['802-11-wireless-security.key-mgmt'] || '',
                        autoconnect:   (fields['connection.autoconnect'] || '').toLowerCase() === 'yes',
                        lastConnected: ts > 0 ? ts : null
                    };
                    if (--pending === 0) {
                        // Sort by last-connected descending so the
                        // most recently used profiles top the
                        // list. Nulls (never connected) sink to
                        // the bottom in name order.
                        results.sort(function(a, b) {
                            if (a.lastConnected && b.lastConnected) return b.lastConnected - a.lastConnected;
                            if (a.lastConnected) return -1;
                            if (b.lastConnected) return 1;
                            return a.name.localeCompare(b.name);
                        });
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ networks: results }));
                    }
                });
            });
        });
        return;
    }
    if (req.url === '/api/airplane' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(airplaneCache));
        return;
    }
    if (req.url === '/api/led/manual' && req.method === 'POST') {
        // Network-LED tuning takeover. When `enabled: true` the
        // periodic apply loop steps aside so direct /api/led/set
        // writes from the testing scene aren't trampled. When
        // `enabled: false` the auto state takes over again
        // immediately (fires applyLedsFromState() so the LEDs
        // snap back to their state-driven look without waiting
        // for the next tick).
        readJsonBody(req, function(err, data) {
            if (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Invalid request' }));
                return;
            }
            ledManualMode = !!(data && data.enabled);
            if (!ledManualMode) applyLedsFromState();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, enabled: ledManualMode }));
        });
        return;
    }
    if (req.url === '/api/led/set' && req.method === 'POST') {
        // Direct LED control — used by the Network LEDs testing
        // scene. Body: { led: 'wifi'|'eth0'|'eth1'|'link',
        //                 r, g, b, on }.  RGB values clamped to
        // 0-255. When on=false the LED is turned off (brightness
        // 0) regardless of the colour values. Effective only in
        // manual mode (the auto-loop will overwrite otherwise).
        readJsonBody(req, function(err, data) {
            if (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Invalid request' }));
                return;
            }
            var ledMap = {
                'wifi': 'flipper-one:rgb:wifi',
                'eth0': 'flipper-one:rgb:eth0',
                'eth1': 'flipper-one:rgb:eth1',
                'link': 'flipper-one:rgb:link'
            };
            var sysled = ledMap[(data && data.led) || ''];
            if (!sysled) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Unknown LED' }));
                return;
            }
            function clamp(v) {
                v = parseInt(v, 10);
                if (isNaN(v)) v = 0;
                if (v < 0)   v = 0;
                if (v > 255) v = 255;
                return v;
            }
            var r  = clamp(data.r);
            var g  = clamp(data.g);
            var b  = clamp(data.b);
            var on = !!(data && data.on);
            if (on) {
                applyLedTarget(sysled, {
                    trigger:         'none',
                    multi_intensity: r + ' ' + g + ' ' + b,
                    brightness:      '255'
                });
            } else {
                ledOff(sysled);
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, led: data.led, r: r, g: g, b: b, on: on }));
        });
        return;
    }
    if (req.url === '/api/led/link' && req.method === 'GET') {
        // Tiny status query so callers can confirm what they
        // last set without keeping their own bookkeeping.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ on: ledLinkOn, color: 'blue' }));
        return;
    }
    if (req.url === '/api/led/link' && req.method === 'POST') {
        // Hand-off endpoint for OTHER applications to control the
        // physical "Link" RGB LED. Body: `{ on: bool }`. Solid
        // blue at full brightness when on; off (brightness 0)
        // when off. Colour is hard-wired — callers don't pick.
        readJsonBody(req, function(err, data) {
            if (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Invalid request' }));
                return;
            }
            ledLinkOn = !!(data && data.on);
            applyLedsFromState();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, on: ledLinkOn }));
        });
        return;
    }
    if (req.url === '/api/airplane' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Invalid request' }));
                return;
            }
            setAirplaneMode(!!(data && data.enabled), function(result) {
                // Optimistically refresh the cache so the next GET reflects
                // the new state without waiting for the 3 s background poll.
                refreshAirplane();
                res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(Object.assign({ enabled: !!(data && data.enabled) }, result)));
            });
        });
        return;
    }
    if (req.url === '/api/power') {
        var power = getPowerInfo();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(power));
        return;
    }
    if (req.url === '/api/battery/temp') {
        var bt = getBatteryTemp();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(bt || { tempC: null }));
        return;
    }
    if (req.url === '/api/cpu/temp') {
        var ct = getCpuTemp();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ct || { tempC: null }));
        return;
    }
    if (req.url === '/api/system/stats') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(systemStats()));
        return;
    }
    if (req.url === '/api/power/usage') {
        var pu = getPowerUsage();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(pu || { watts: null }));
        return;
    }
    if (req.url === '/api/touchpad/xy') {
        // SSE messages are short (~15 B). With Nagle on the kernel
        // batches them up to ~40 ms — fatal for an interactive feed.
        req.socket.setNoDelay(true);
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        });
        res.flushHeaders();
        res.write('\n');
        touchpadClients.add(res);
        req.on('close', function() { touchpadClients.delete(res); });
        return;
    }
    if (req.url === '/api/modem') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(modemCache));
        return;
    }
    // ── /api/settings/system | power | disks ── GET, for the Settings screens
    // /api/update/source GET → {url, branch}, POST {url, branch} sets it;
    // /api/update/check GET → {source, current, commits, diverged, changed, error}; /api/update/apply POST
    if (/^\/api\/(settings\/(system|power|disks)|update\/(source|check|apply))$/.test(req.url)) {
        var sendSettings = function(d, status) {
            res.writeHead(status || (d && d.error && req.method === 'POST' ? 400 : 200), { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(d));
        };
        var what = req.url.split('/').pop();
        if (req.method === 'POST') {
            // Only this UI may change where updates come from or install them.
            if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')
                || req.headers.origin && req.headers.origin !== 'http://' + req.headers.host
                || !/^application\/json/.test(req.headers['content-type'] || '')) return sendSettings({ error: 'Not allowed' }, 403);
            if (what === 'source') return readJsonBody(req, function(err, data) { settingsInfo.setSource(data, sendSettings); });
            if (what === 'apply') return settingsInfo.apply(function(r) {
                sendSettings(r);
                // The new code runs after a restart; the page reloads by itself.
                if (r.success) require('child_process').spawn('systemd-run', ['--collect', '--no-block', 'sh', '-c',
                    'sleep 1; systemctl daemon-reload; systemctl restart flipper-ui.service'], { detached: true, stdio: 'ignore' }).unref();
            });
            return sendSettings({ error: 'Not allowed' }, 405);
        }
        if (what === 'source') return settingsInfo.updateSource(sendSettings);
        if (what === 'apply') return sendSettings({ error: 'Not allowed' }, 405);
        return settingsInfo[what](sendSettings);
    }
    if (req.url === '/api/routing') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(routingCache));
        return;
    }
    // ── /api/routing/check ── POST → {gateway, internet: ms or null, dns: bool}
    if (req.url === '/api/routing/check' && req.method === 'POST') {
        checkRouting(function(d) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(d));
        });
        return;
    }
    if (req.url === '/api/ethernet') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ethernetCache));
        return;
    }
    if (req.url === '/api/disk') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(diskCache));
        return;
    }
    if (req.url === '/api/hdmi') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(getHdmiStatus()));
        return;
    }
    // ── /api/cec/status ──────────────────────────────────────────
    // Reports whether the cec-ctl CLI (v4l-utils) needed to query the
    // TV over HDMI-CEC is installed, plus whether a CEC device node is
    // present. TV Media Box polls this on enter() and gates an install
    // modal behind a missing binary (mirrors /api/radio/status).
    if (req.url === '/api/cec/status' && req.method === 'GET') {
        // Auto-enable on first status call so the TV Media Box scene
        // doesn't read "not enabled" on a fresh boot. cec-ctl --playback
        // is idempotent; we only fire it once we've confirmed:
        //   • cec-ctl is installed AND a /dev/cecN node exists
        //   • the adapter has not already claimed a logical address
        //   • Kodi isn't already owning the device (would EBUSY)
        // Cheap to call — it's just one execSync — and turns the
        // user-visible "Enable CEC" button into a no-op on most flows.
        var st = getCecState();
        if (st.installed && st.cecDevice && !st.enabled && !st.kodiOwnsCec) {
            try {
                execSync('cec-ctl -d ' + cecDev() + ' --playback --osd-name "RPi" 2>&1',
                         { encoding: 'utf8', timeout: 5000 });
                st = getCecState();    // re-read after enable
            } catch (e) { /* swallow — keep returning the "not enabled" state */ }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(st));
        return;
    }
    // ── /api/cec/enable ──────────────────────────────────────────
    // Configure the adapter as a CEC Playback device (claims a logical
    // address) — equivalent to `cec-ctl -d /dev/cec0 --playback`. Runs
    // as root, no sudo. Idempotent: re-running just re-claims. Returns
    // the resulting `enabled` so the client can confirm immediately.
    if (req.url === '/api/cec/enable' && req.method === 'POST') {
        // Forget any cached adapter — user may have moved the HDMI
        // cable between ports since startup.
        resetCecDeviceCache();
        var enDev = cecDev();
        var enOk = false, enOut = '';
        try {
            enOut = execSync('cec-ctl -d ' + enDev + ' --playback --osd-name "RPi" 2>&1',
                             { encoding: 'utf8', timeout: 5000 });
            enOk = true;
        } catch (e) {
            enOut = (e.stdout || '') + (e.stderr || '') + (e.message || '');
        }
        var stAfter = getCecState();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            success:         enOk,
            enabled:         stAfter.enabled,
            device:          enDev,
            physicalAddress: stAfter.physicalAddress,
            output:          enOut.slice(-500)
        }));
        return;
    }
    // ── /api/cec/start-tv ────────────────────────────────────────
    // Wake the TV and switch it to our input over CEC:
    //   1. --to 0 --image-view-on   (TV is logical address 0 by CEC
    //                                 standard; this powers it on)
    //   2. --active-source phys-addr=<our PA>   (TV switches to our
    //                                 HDMI input). Our physical address
    //                                 is read LIVE from the adapter, not
    //                                 hardcoded — it changes with the
    //                                 HDMI port we're plugged into.
    if (req.url === '/api/cec/start-tv' && req.method === 'POST') {
            var st = getCecState();
            if (!st.enabled) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'CEC not enabled' }));
                return;
            }
            var tvOk = false, tvOut = '';
            var tvDev = cecDev();
            try {
                tvOut += execSync('cec-ctl -d ' + tvDev + ' --to 0 --image-view-on 2>&1',
                    { encoding: 'utf8', timeout: 5000 });
                var pa = st.physicalAddress;
                if (pa && /^[0-9a-fA-F.]+$/.test(pa) && pa !== 'f.f.f.f') {
                    tvOut += execSync('cec-ctl -d ' + tvDev + ' --active-source phys-addr=' + pa + ' 2>&1',
                        { encoding: 'utf8', timeout: 5000 });
                }
                tvOk = true;
            } catch (e) {
                tvOut += (e.stdout || '') + (e.stderr || '') + (e.message || '');
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: tvOk, physicalAddress: st.physicalAddress, output: tvOut.slice(-500) }));
            return;
        }
    // ── /api/cec/tv-off ──────────────────────────────────────────
    // Put the TV into standby via CEC: --to 0 --standby (0x36).
    if (req.url === '/api/cec/tv-off' && req.method === 'POST') {
        var ost = getCecState();
        if (!ost.enabled) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'CEC not enabled' }));
            return;
        }
        var offOk = false, offOut = '';
        try {
          offOut = execSync('cec-ctl -d ' + cecDev() + ' --to 0 --standby 2>&1',
              { encoding: 'utf8', timeout: 5000 });
            offOk = true;
        } catch (e) {
            offOut = (e.stdout || '') + (e.stderr || '') + (e.message || '');
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: offOk, output: offOut.slice(-500) }));
        return;
    }
    // ── /api/cec/tv-power ────────────────────────────────────────
    // Live TV power state over CEC: { power: 'on'|'standby'|'to-on'|
    // 'to-standby'|null }. Used to verify the TV woke after Start TV.
    if (req.url === '/api/cec/tv-power' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ power: getTvPower() }));
        return;
    }
    // ── /api/cec/active-source ───────────────────────────────────
    // Returns the TV's currently displayed source and our adapter's
    // physical address, plus a convenience boolean for whether we
    // are the active one. Used by the client to prompt the user
    // when the TV is showing something other than us.
    if (req.url === '/api/cec/active-source' && req.method === 'GET') {
        var asState = getCecState();
        var tvPa    = getActiveSource();
        var ourPa   = asState.physicalAddress;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            tvPhysicalAddress:  tvPa,
            ourPhysicalAddress: ourPa,
            isUs: !!(tvPa && ourPa && tvPa === ourPa)
        }));
        return;
    }
    // ── /api/cec/tv-present ──────────────────────────────────────
    // Cheap CEC bus ping → { present: bool }. ACK from logical
    // address 0 ⇒ TV is on the bus and supports CEC. Client polls
    // this during connect-time detection; once positive, support
    // is sticky for the HDMI session (no more probes needed).
    if (req.url === '/api/cec/tv-present' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ present: isTvPresent() }));
        return;
    }
    // ── /api/cec/install ─────────────────────────────────────────
    // Installs v4l-utils (provides cec-ctl) via apt-get. Same shape as
    // /api/radio/install: root server, noninteractive, lean, last 1000
    // chars of output returned so the client can surface failures.
    if (req.url === '/api/cec/install' && req.method === 'POST') {
        var pkgs = missingDeps();
        var cecOk = false;
        var cecOut = '';
        if (pkgs.length === 0) {
            cecOk = true;
            cecOut = 'already installed';
        } else {
            try {
                // All missing deps in a single apt-get transaction.
                cecOut = execSync(
                    'DEBIAN_FRONTEND=noninteractive apt-get install -y ' +
                    '--no-install-recommends ' + pkgs.join(' ') + ' 2>&1',
                    { encoding: 'utf8', timeout: 90000 });
                cecOk = true;
            } catch (e) {
                cecOut = (e.stdout || '') + (e.stderr || '') + (e.message || '');
            }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: cecOk, output: cecOut.slice(-1000) }));
        return;
    }

    // ── /api/kodi/rpc ───────────────────────────────────────────
        // POST body: { method: "Input.Up", params?: { ... } }
        // Proxies one JSON-RPC call to Kodi's HTTP endpoint. The UI
        // never speaks to Kodi directly — credentials (when present)
        // live in env vars on the server, the method allowlist lives
        // in KODI_ALLOWED, and the response is forwarded verbatim so
        // the client gets the real Kodi result/error shape.
        if (req.url === '/api/kodi/rpc' && req.method === 'POST') {
            readJsonBody(req, function(err, data) {
                var method = data && data.method;
                if (typeof method !== 'string' || !KODI_ALLOWED[method]) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        error: 'Method not allowed: ' + (method || '(none)')
                    }));
                    return;
                }
                var rpcBody = JSON.stringify({
                    jsonrpc: '2.0',
                    id:      Date.now() & 0x7fffffff,
                    method:  method,
                    params:  (data && data.params) || {}
                });
                var headers = {
                    'Content-Type':   'application/json',
                    'Content-Length': Buffer.byteLength(rpcBody)
                };
                if (KODI_USER || KODI_PASS) {
                    headers['Authorization'] = 'Basic ' +
                        Buffer.from(KODI_USER + ':' + KODI_PASS).toString('base64');
                }
                var kreq = http.request({
                    hostname: KODI_HOST,
                    port:     KODI_PORT,
                    path:     '/jsonrpc',
                    method:   'POST',
                    headers:  headers,
                    timeout:  5000
                }, function(kres) {
                    var chunks = '';
                    kres.on('data', function(c) { chunks += c; });
                    kres.on('end', function() {
                        // Forward Kodi's status code + body unchanged.
                        // Kodi uses 200 even for {"error":...} payloads,
                        // which is fine — the client checks .error.
                        res.writeHead(kres.statusCode || 502,
                                      { 'Content-Type': 'application/json' });
                        res.end(chunks);
                    });
                });
                kreq.on('error', function(e) {
                    // Typical causes: Kodi not running, web server off,
                    // or wrong port. Don't echo internals — give the UI
                    // a single clean string it can map to "Start Kodi
                    // first" / "Check settings → services".
                    res.writeHead(503, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        error:  'Kodi unreachable',
                        detail: e.code || e.message
                    }));
                });
                kreq.on('timeout', function() {
                    kreq.destroy();
                    // The 'error' handler above will fire with ECONNRESET.
                });
                kreq.write(rpcBody);
                kreq.end();
            });
            return;
        }

        // ── /api/kodi/status ────────────────────────────────────────
        // Quick liveness check for the scene to gate its UI on.
        // Reports:
        //   • reachable   — Kodi answers JSONRPC.Ping within 1 s
        //   • playing     — true if any active player is reported
        //   • volume      — 0..100 (null if not reachable)
        //   • muted       — boolean
        // Cheap enough to poll every 2 s while the scene is open.
        if (req.url === '/api/kodi/status' && req.method === 'GET') {
            var summary = { reachable: false, playing: false, volume: null, muted: null };
            var pingBody = JSON.stringify({
                jsonrpc: '2.0', id: 1, method: 'Application.GetProperties',
                params:  { properties: ['volume', 'muted'] }
            });
            var headers = {
                'Content-Type':   'application/json',
                'Content-Length': Buffer.byteLength(pingBody)
            };
            if (KODI_USER || KODI_PASS) {
                headers['Authorization'] = 'Basic ' +
                    Buffer.from(KODI_USER + ':' + KODI_PASS).toString('base64');
            }
            var done = false;
            var kreq = http.request({
                hostname: KODI_HOST, port: KODI_PORT, path: '/jsonrpc',
                method:   'POST', headers: headers, timeout: 1500
            }, function(kres) {
                var chunks = '';
                kres.on('data', function(c) { chunks += c; });
                kres.on('end', function() {
                    try {
                        var j = JSON.parse(chunks);
                        if (j && j.result) {
                            summary.reachable = true;
                            summary.volume    = j.result.volume;
                            summary.muted     = !!j.result.muted;
                        }
                    } catch (e) {}
                    // Second call: any active players?
                    var pBody = JSON.stringify({
                        jsonrpc: '2.0', id: 2, method: 'Player.GetActivePlayers'
                    });
                    var pHdrs = Object.assign({}, headers, {
                        'Content-Length': Buffer.byteLength(pBody)
                    });
                    var preq = http.request({
                        hostname: KODI_HOST, port: KODI_PORT, path: '/jsonrpc',
                        method:   'POST', headers: pHdrs, timeout: 1500
                    }, function(pres) {
                        var pchunks = '';
                        pres.on('data', function(c) { pchunks += c; });
                        pres.on('end', function() {
                            try {
                                var pj = JSON.parse(pchunks);
                                summary.playing = !!(pj && pj.result && pj.result.length);
                            } catch (e) {}
                            if (!done) {
                                done = true;
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify(summary));
                            }
                        });
                    });
                    preq.on('error', function() {
                        if (!done) {
                            done = true;
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify(summary));
                        }
                    });
                    preq.write(pBody);
                    preq.end();
                });
            });
            kreq.on('error', function() {
                if (!done) {
                    done = true;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(summary));
                }
            });
            kreq.on('timeout', function() { kreq.destroy(); });
            kreq.write(pingBody);
            kreq.end();
            return;
        }

        // ── /api/kodi/wake-tv ───────────────────────────────────────
        // Convenience endpoint: wake the TV via CEC (the one CEC trick
        // that works on a partial-CEC display) AND launch Kodi.
        // Returns success if EITHER the CEC wake or the Kodi launch
        // worked — the UI shouldn't fail just because the TV doesn't
        // ACK image-view-on but did actually wake.
        if (req.url === '/api/kodi/wake-tv' && req.method === 'POST') {
            var wakeOut = { cec: { tried: false, ok: false, msg: null },
                            kodi:{ tried: false, ok: false, msg: null } };
            // ① CEC fallback — try image-view-on if CEC is enabled
            try {
                var cs = getCecState();
                if (cs.enabled) {
                    wakeOut.cec.tried = true;
                    execSync('cec-ctl -d ' + cecDev() +
                             ' --to 0 --image-view-on 2>&1',
                             { encoding: 'utf8', timeout: 4000 });
                    if (cs.physicalAddress &&
                        /^[0-9a-fA-F.]+$/.test(cs.physicalAddress) &&
                        cs.physicalAddress !== 'f.f.f.f') {
                        execSync('cec-ctl -d ' + cecDev() +
                                 ' --active-source phys-addr=' +
                                 cs.physicalAddress + ' 2>&1',
                                 { encoding: 'utf8', timeout: 4000 });
                    }
                    wakeOut.cec.ok = true;
                } else {
                    wakeOut.cec.msg = 'CEC not enabled';
                }
            } catch (e) {
                wakeOut.cec.msg = (e.message || '').slice(0, 200);
            }
            // ② Launch Kodi (uses the existing preset machinery so HDMI
            //    extend + SDL_VIDEO_FULLSCREEN_DISPLAY are wired up).
            try {
                wakeOut.kodi.tried = true;
                var sp = startPreset('Kodi TV');
                wakeOut.kodi.ok  = !!(sp && sp.success);
                wakeOut.kodi.msg = sp && sp.error ? sp.error : null;
            } catch (e) {
                wakeOut.kodi.msg = (e.message || '').slice(0, 200);
            }
            var anyOk = wakeOut.cec.ok || wakeOut.kodi.ok;
            res.writeHead(anyOk ? 200 : 500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: anyOk, detail: wakeOut }));
            return;
        }

    // ── /api/tvmb/start ──────────────────────────────────────────
    // Spawn the binary for the requested preset (Kodi / weston / …)
    // and route its output to HDMI. Replaces any preset already
    // running. Returns { success, preset } on launch, or
    // { success: false, error } when the preset is unknown or the
    // spawn itself fails synchronously (e.g. /bin/sh missing).
    // A binary that's installed-but-missing-runtime-deps will spawn
    // OK here and die in the child; the exit handler clears state.
    // ── /api/youtube/* ── YouTube TV over Kodi (see youtubeStart).
    // start: from Kodi's skin on this device (curl), so localhost only.
    if (req.url === '/api/youtube/start' && req.method === 'POST') {
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')) {
            res.writeHead(403); res.end('{"success":false,"error":"Not allowed"}'); return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(youtubeStart()));
        return;
    }
    if (req.url === '/api/youtube/stop' && req.method === 'POST') {
        youtubeStop();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"success":true}');
        return;
    }
    if (req.url === '/api/youtube/key' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var ok = youtubeKey(data && data.key);
            res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: ok }));
        });
        return;
    }
    if (req.url === '/api/tvmb/start' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var preset = data && data.preset;
            var result = startPreset(preset);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
        });
        return;
    }
    // ── /api/tvmb/stop ───────────────────────────────────────────
    // SIGTERM whatever preset child we're currently tracking.
    // Idempotent — returns success even if nothing was running.
    if (req.url === '/api/tvmb/stop' && req.method === 'POST') {
        stopPreset();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
    }
    // ── /api/tvmb/kodi-send ──────────────────────────────────────
    // Body: { action }. Runs the EXACT shell command that works over
    // SSH — `kodi-send --action="<action>"` — via /bin/sh so PATH /
    // wrapper resolution matches the interactive shell. The action is
    // allowlisted (no ", $, `, \, ;, |, & …) and wrapped in double
    // quotes, so the parens stay literal and nothing can break out.
    if (req.url === '/api/tvmb/kodi-send' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var action = data && data.action;
            if (typeof action !== 'string' || !/^[A-Za-z0-9_.,():\- ]+$/.test(action)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid action' }));
                return;
            }
            var cmd = 'kodi-send --action="' + action + '"';
            exec(cmd, { timeout: 5000 }, function(e2, stdout, stderr) {
                if (e2) console.error('[kodi-send] failed:', e2.message,
                                      String(stderr || '').trim());
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        });
        return;
    }



    // ── /api/tvmb/status ─────────────────────────────────────────
    // { running, preset } — tells the client which preset (if any)
    // is currently spawned. Survives across HTTP requests because
    // the child handle lives in module scope.
    if (req.url === '/api/tvmb/status' && req.method === 'GET') {
        // kodiRunning is a *truthful* probe via `pgrep -a kodi`. The
        // tracked-child handle (tvmbPresetChild) misses Kodi instances
        // that get orphaned/reparented, so we ask the OS directly.
        // pgrep exits 0 when >=1 match, 1 when none (throws). The `-a`
        // only changes stdout formatting; we rely solely on exit code.
        tvmbLastSeen = Date.now();          // the app is open (watchdog)
        var kodiRunning = procRunning(['-x', 'kodi.bin']);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            running:     !!tvmbPresetChild,
            preset:      tvmbPresetName,
            kodiRunning: kodiRunning,
            youtubeRunning: youtubeRunning()
        }));
        return;
    }
    if (req.url === '/api/sound/files') {
        var soundFiles = getSoundFiles();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ files: soundFiles }));
        return;
    }
    if (req.url === '/api/sound/play' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err || !data || !data.file) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid request' }));
                return;
            }
            var playResult = playSoundFile(data.file);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(playResult));
        });
        return;
    }
    // ── /api/sound/test ── POST: a short test sound on the chosen output (Settings > Audio)
    if (req.url === '/api/sound/test' && req.method === 'POST') {
        var testFile = path.join(__dirname, '..', 'sound', 'audio_files', 'spk_stereo.wav');
        if (!fs.existsSync(testFile)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"success":false,"error":"Test sound missing"}'); return; }
        stopSound();
        var testChild = spawnPlayer(testFile, {});
        testChild.on('exit', function() { if (audioChild === testChild) audioChild = null; });
        testChild.on('error', function() { if (audioChild === testChild) audioChild = null; });
        audioChild = testChild;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"success":true}');
        return;
    }
    if (req.url === '/api/sound/stop' && req.method === 'POST') {
        stopSound();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
    }
    if (req.url === '/api/record/list' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            files:      getRecordings(),
            folderPath: RECORDINGS_DIR
        }));
        return;
    }
    if (req.url === '/api/record/status' && req.method === 'GET') {
        var st = { recording: !!recordChild, paused: recordPaused };
        if (recordState) {
            st.file      = recordState.file;
            st.format    = recordState.format;
            st.elapsedMs = Date.now() - recordState.startedAt;
            // Live file size — drives the client-side "how many
            // bytes per second is THIS take actually writing" so
            // the time-left estimate reflects the real codec
            // bitrate (which can differ from the nominal: VBR
            // encoders dip in silence, WAV stays flat).
            try {
                var sz = fs.statSync(path.join(RECORDINGS_DIR, recordState.file));
                st.bytes = sz.size;
            } catch (e) { /* file gone — leave bytes undefined */ }
        }
        // Free bytes on the recordings filesystem. statfsSync is
        // Node 18.15+; we're on 20, so it's safe. Bytes here so
        // the client can do GB / MB formatting itself rather
        // than us baking a precision choice in.
        try {
            var sf = fs.statfsSync(RECORDINGS_DIR);
            st.freeBytes  = sf.bavail * sf.bsize;
            st.totalBytes = sf.blocks * sf.bsize;
        } catch (e) { /* leave undefined — client falls back */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(st));
        return;
    }
    if (req.url === '/api/record/start' && req.method === 'POST') {
        // Body is optional — bare POSTs default to WAV with the
        // legacy "rec-YYYYMMDD-HHMMSS" filename pattern.
        readJsonBody(req, function(err, data) {
            var fmt  = (data && data.format) ? String(data.format) : 'wav';
            var name = data && data.name ? String(data.name) : null;
            var startResult = startRecording(fmt, name);
            // 409 when the dependency is missing — the client
            // distinguishes that from a real 500 (codec gone /
            // sox missing) to know whether to pop the install
            // modal vs. surface a hard error.
            var status = 200;
            if (!startResult.success) {
                status = startResult.missingPackage ? 409 : 500;
            }
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(startResult));
        });
        return;
    }
    if (req.url === '/api/record/stop' && req.method === 'POST') {
        var stopResult = stopRecording();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stopResult));
        return;
    }
    // ── /api/record/pause ───────────────────────────────────────
    // Two pause paths depending on the recording format:
    //
    //   WAV  — sox keeps running; the stdout handler stops
    //          writing chunks to the file while recordPaused
    //          is true. The input-level meter (which reads
    //          peak from the same chunks) keeps updating, so
    //          the user sees the mic is still live while
    //          paused.
    //   MP3 / OGG — sox writes through a piped encoder, so
    //          dropping writes mid-stream isn't trivial.
    //          Fall back to SIGSTOPping both processes; the
    //          kernel pauses them, ALSA capture overflows and
    //          drops samples, so the pause-window audio
    //          doesn't end up in the file. The meter freezes
    //          in this mode (no chunks flowing).
    if (req.url === '/api/record/pause' && req.method === 'POST') {
        if (!recordChild) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Not recording' }));
            return;
        }
        if (recordPaused) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, paused: true, already: true }));
            return;
        }
        var pauseFmt = recordState && recordState.format;
        if (pauseFmt !== 'wav') {
            try { recordChild.kill('SIGSTOP'); } catch (e) {}
            if (recordEncoderChild) {
                try { recordEncoderChild.kill('SIGSTOP'); } catch (e) {}
            }
        }
        recordPaused = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, paused: true }));
        return;
    }
    // ── /api/record/resume ──────────────────────────────────────
    // Mirror of pause. For WAV: just flip the flag and the
    // stdout handler starts writing again. For MP3 / OGG:
    // SIGCONT both processes so they resume reading from ALSA.
    if (req.url === '/api/record/resume' && req.method === 'POST') {
        if (!recordChild) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Not recording' }));
            return;
        }
        if (!recordPaused) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, paused: false, already: true }));
            return;
        }
        var resumeFmt = recordState && recordState.format;
        if (resumeFmt !== 'wav') {
            try { recordChild.kill('SIGCONT'); } catch (e) {}
            if (recordEncoderChild) {
                try { recordEncoderChild.kill('SIGCONT'); } catch (e) {}
            }
        }
        recordPaused = false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, paused: false }));
        return;
    }
    // ── /api/record/formats ─────────────────────────────────────
    // Lists every format with a live availability flag derived
    // from `which <binary>`. The client populates the Format
    // picker from this; selecting an unavailable format pops
    // the install modal.
    if (req.url === '/api/record/formats' && req.method === 'GET') {
        var formatsOut = [];
        var meta = [
            { id: 'wav', label: 'WAV' },
            { id: 'mp3', label: 'MP3' },
            { id: 'ogg', label: 'OGG' }
        ];
        for (var fi = 0; fi < meta.length; fi++) {
            var def = RECORD_FORMATS[meta[fi].id];
            if (!def) continue;
            var entry = {
                id:        meta[fi].id,
                label:     meta[fi].label,
                ext:       def.ext,
                available: !def.binary || probeEncoder(def.binary)
            };
            if (def.pkg) entry.package = def.pkg;
            formatsOut.push(entry);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ formats: formatsOut }));
        return;
    }
    // ── /api/record/install ─────────────────────────────────────
    // apt-get the encoder package — `lame` for MP3,
    // `vorbis-tools` for OGG. Mirrors /api/radio/install.
    if (req.url === '/api/record/install' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var fmtId = (data && data.id) ? String(data.id).toLowerCase() : '';
            var def   = RECORD_FORMATS[fmtId];
            if (!def || !def.pkg) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: false,
                    error:   'No installable package for format ' + fmtId
                }));
                return;
            }
            var instOk  = false;
            var instOut = '';
            try {
                instOut = execSync(
                    'DEBIAN_FRONTEND=noninteractive apt-get install -y ' +
                    '--no-install-recommends ' + def.pkg + ' 2>&1',
                    { encoding: 'utf8', timeout: 60000 });
                instOk = true;
            } catch (e) {
                instOut = (e.stdout || '') + (e.stderr || '') + (e.message || '');
            }
            // Invalidate the encoder probe so the next formats
            // poll picks up the new binary state.
            if (def.binary) delete recordEncoderAvailable[def.binary];
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                success: instOk,
                output:  instOut.slice(-1000)
            }));
        });
        return;
    }
    // ── /api/sound/input/gain ───────────────────────────────────
    // Single-knob input-gain endpoint for the Voice recorder.
    //   GET  → { db, min, max }
    //   POST → { db } applies the value; returns the clamped
    //          db + a trace of every amixer call attempted
    //          (which landed vs which failed).
    if (req.url === '/api/sound/input/gain' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            db:  inputGainDb,
            min: INPUT_GAIN_MIN_DB,
            max: INPUT_GAIN_MAX_DB
        }));
        return;
    }
    if (req.url === '/api/sound/input/gain' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var db = data ? Number(data.db) : NaN;
            if (err || !isFinite(db)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid request' }));
                return;
            }
            var gainCard = getCaptureCard();
            if (!gainCard) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'No microphone found' }));
                return;
            }
            var trace = applyInputGain(gainCard, db);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                success: true,
                db:      inputGainDb,
                min:     INPUT_GAIN_MIN_DB,
                max:     INPUT_GAIN_MAX_DB,
                trace:   trace
            }));
        });
        return;
    }
    // ── /api/sound/input/source ─────────────────────────────────
    // Pick which physical mic feeds the ADC.
    //   GET  → { source }                  ('builtin' | 'jack')
    //   POST → { source } sets it; returns the value and a trace
    //          of every amixer call attempted. The two NAU8822
    //          switches are toggled exclusively so only the
    //          selected path is hot.
    if (req.url === '/api/sound/input/source' && req.method === 'GET') {
        // `cardPresent` lets the client lock the input-device
        // picker when the NAU8822 isn't enumerable — without
        // the codec there's nothing to switch between, so the
        // row should read as "Not found" and stop accepting
        // cycle / pick input.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            source:      inputSource,
            cardPresent: !!getCaptureCard(),
            // Set for mics with a single input: nothing to switch between.
            name:        getCaptureCard() && !isNau8822(getCaptureCard()) ? 'USB mic' : null
        }));
        return;
    }
    if (req.url === '/api/sound/input/source' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var src = data && data.source;
            if (err || !INPUT_SOURCES[src]) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid source' }));
                return;
            }
            var srcCard = getCaptureCard();
            if (!srcCard) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'No microphone found' }));
                return;
            }
            var trace = applyInputSource(srcCard, src);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                success: true,
                source:  inputSource,
                trace:   trace
            }));
        });
        return;
    }
    // ── /api/sound/input/controls ───────────────────────────────
    // Diagnostic-only: returns raw `amixer scontents` output for
    // the NAU8822 card so we can see which controls actually
    // exist on this driver build when the gain slider seems
    // inert.
    if (req.url === '/api/sound/input/controls' && req.method === 'GET') {
        var ctlCard = getCaptureCard();
        if (!ctlCard) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'No microphone found' }));
            return;
        }
        var ctlOut = '';
        try {
            ctlOut = execSync('amixer -c ' + ctlCard + ' scontents 2>&1',
                              { encoding: 'utf8', timeout: 3000 });
        } catch (e) {
            ctlOut = String(e.message || e);
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(ctlOut);
        return;
    }
    // ── /api/record/rename ──────────────────────────────────────
    // POST { from, to } — rename `from` → `to.<originalExt>` in
    // RECORDINGS_DIR. `to` is sanitized via the same filter
    // start uses; the original extension is preserved (the
    // recording's bytes don't change just because the user
    // wants a new label). Collisions get the same `-1`, `-2`,
    // … suffix walker that buildRecordingFilename uses so the
    // request can't accidentally overwrite another take.
    if (req.url === '/api/record/rename' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err || !data || !data.from || !data.to) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid request' }));
                return;
            }
            var from = String(data.from);
            // Guard against path-traversal in the source name.
            if (/[\/\\]/.test(from) || from.indexOf('..') !== -1) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid source' }));
                return;
            }
            var fromPath = path.join(RECORDINGS_DIR, from);
            if (!recordingExists(from)) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'File not found' }));
                return;
            }
            // Don't rename a take that's currently being written
            // — sox still has the file open and an in-flight
            // rename would orphan the writer.
            if (recordState && recordState.file === from) {
                res.writeHead(409, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Recording in progress' }));
                return;
            }
            var cleanTo = sanitizeRecordingName(String(data.to));
            if (!cleanTo) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Empty name' }));
                return;
            }
            // Build the exact target name and refuse to rename
            // if anything else is already using it. Renames are
            // an explicit user action — silently appending a
            // `-1` would hide the collision from the user.
            // (The CREATE path in startRecording still auto-
            // suffixes; only rename is strict.)
            var extMatch  = from.match(/\.(wav|mp3|ogg)$/i);
            var ext       = extMatch ? extMatch[1].toLowerCase() : 'wav';
            var targetName = cleanTo + '.' + ext;
            if (targetName === from) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, file: from, unchanged: true }));
                return;
            }
            if (recordingExists(targetName)) {
                res.writeHead(409, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: false,
                    error:   'duplicate',
                    file:    targetName
                }));
                return;
            }
            var toPath = path.join(RECORDINGS_DIR, targetName);
            try {
                fs.renameSync(fromPath, toPath);
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: false,
                    error: String(e.message || e).slice(0, 200)
                }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                success: true,
                from:    from,
                file:    targetName
            }));
        });
        return;
    }
    if (req.url === '/api/record/delete' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err || !data || !data.file) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid request' }));
                return;
            }
            var delResult = deleteRecording(data.file);
            res.writeHead(delResult.success ? 200 : 400,
                          { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(delResult));
        });
        return;
    }
    if (req.url === '/api/record/play' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err || !data || !data.file) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid request' }));
                return;
            }
            // Optional `positionMs` lets the client start
            // playback at an offset (used after a seek; also
            // useful for "resume from where it was" flows).
            var positionMs = (typeof data.positionMs === 'number')
                ? data.positionMs : 0;
            var playResult = playRecording(data.file, positionMs);
            res.writeHead(playResult.success ? 200 : 400,
                          { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(playResult));
        });
        return;
    }
    // ── /api/record/play/status ─────────────────────────────────
    // Polled by the player overlay to drive the progress bar
    // and toggle button labels. Returns the live position in
    // ms (computed on demand from startedAt + elapsed) so the
    // client never has to track playback timing itself.
    if (req.url === '/api/record/play/status' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(getPlaybackStatus()));
        return;
    }
    // ── /api/record/play/pause ──────────────────────────────────
    // Stops the sox child and remembers the current position so
    // /resume can pick it up via the same `trim` machinery.
    if (req.url === '/api/record/play/pause' && req.method === 'POST') {
        var pauseResult = pausePlayback();
        res.writeHead(pauseResult.success ? 200 : 400,
                      { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(pauseResult));
        return;
    }
    // ── /api/record/play/resume ─────────────────────────────────
    // Re-spawns sox at the previously-paused position. No body.
    if (req.url === '/api/record/play/resume' && req.method === 'POST') {
        var resumeResult = resumePlayback();
        res.writeHead(resumeResult.success ? 200 : 400,
                      { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(resumeResult));
        return;
    }
    // ── /api/record/play/seek ───────────────────────────────────
    // POST { deltaMs } — relative seek (negative goes back).
    // If playing, sox is re-spawned at the new position; if
    // paused, the saved position shifts but playback stays
    // off until /resume.
    if (req.url === '/api/record/play/seek' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var delta = data && typeof data.deltaMs === 'number'
                ? data.deltaMs : 0;
            var seekResult = seekPlayback(delta);
            res.writeHead(seekResult.success ? 200 : 400,
                          { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(seekResult));
        });
        return;
    }
    if (req.url === '/api/record/level' && req.method === 'GET') {
        // Server-Sent Events stream of the current peak level
        // (0..1). Clients (the RecordingScene VU meter) subscribe
        // while a recording is active; we push every 100 ms in
        // lockstep with the level poller's update cadence.
        // When no recording is active `recordLevel` is 0, so the
        // stream still works (just shows silence) without
        // additional gating.
        res.writeHead(200, {
            'Content-Type':  'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection':    'keep-alive'
        });
        var sendLevel = function() {
            try { res.write('data: ' + recordLevel.toFixed(4) + '\n\n'); }
            catch (e) { /* socket gone — interval gets cleared on close */ }
        };
        var levelInt = setInterval(sendLevel, 100);
        sendLevel();   // emit one immediately so the meter doesn't sit at 0
        req.on('close', function() { clearInterval(levelInt); });
        return;
    }
    if (req.url === '/api/sound/devices') {
        var audioDevs = getAudioDevices();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(audioDevs));
        return;
    }
    if (req.url === '/api/sound/device' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err || !data || !data.device) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid request' }));
                return;
            }
            var setResult = setDefaultDevice(data.device);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(setResult));
        });
        return;
    }
    if (req.url === '/api/sound/volume' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err || !data || data.volume === undefined || !data.control) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid request' }));
                return;
            }
            var volResult = setVolume(data.control, data.volume);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(volResult));
        });
        return;
    }
    if (req.url === '/api/sound/volume' && req.method === 'GET') {
        var vol = getVolume();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(vol));
        return;
    }
    // ── /api/sound/outputs ──────────────────────────────────────
    // High-level outputs for the radio app's picker — see
    // getSoundOutputs() for the rationale (Speaker / Headphone
    // are split out of the NAU8822 card; HDMI / DP appear when
    // present; Loopback is hidden).
    if (req.url === '/api/sound/outputs' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(getSoundOutputs()));
        return;
    }
    if (req.url === '/api/sound/output' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err || !data || !data.id) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid request' }));
                return;
            }
            var outResult = setSoundOutput(data.id, !!data.system);
            res.writeHead(outResult.success ? 200 : 400,
                          { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(outResult));
        });
        return;
    }
    if (req.url === '/api/sound/restart-driver' && req.method === 'POST') {
        var driverResult = restartAudioDriver();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(driverResult));
        return;
    }
    // ── /api/radio/status ───────────────────────────────────────
    // Reports whether the mpg123 binary needed for internet-radio
    // streaming is installed. The Internet radio scene polls this
    // on `enter()` and gates the rest of the app behind an
    // install modal when the binary is missing.
    if (req.url === '/api/radio/status' && req.method === 'GET') {
        // Detection notes — why this is more than a one-liner:
        //  • `which` was removed from debianutils in Debian Bookworm/
        //    Trixie (and therefore current Kali), so the old check
        //    threw "command not found" and falsely reported "not
        //    installed" even when mpg123 was on disk.
        //  • `sudo` resets PATH to secure_path; spawning a child with
        //    a wiped env elsewhere can hide the binary from a PATH
        //    lookup. Checking known paths first sidesteps both.
        //  • `command -v` is a POSIX shell built-in (always present
        //    when /bin/sh exists), so it's a safe fallback.
        var mpg123Installed = false;
        var knownPaths = ['/usr/bin/mpg123', '/usr/local/bin/mpg123', '/bin/mpg123'];
        for (var i = 0; i < knownPaths.length; i++) {
            try { fs.accessSync(knownPaths[i], fs.constants.X_OK); mpg123Installed = true; break; }
            catch (e) { /* try next */ }
        }
        if (!mpg123Installed) {
            try {
                execSync('command -v mpg123', {
                    stdio:   'ignore',
                    shell:   '/bin/bash',
                    timeout: 2000,
                    // Hard-set PATH so a stripped sudo env can't hide it.
                    env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' }
                });
                mpg123Installed = true;
            } catch (e) { /* really not installed */ }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ mpg123Installed: mpg123Installed, playing: radioPlaying }));
        return;
    }
    // ── /api/radio/play ─────────────────────────────────────────
    // Starts streaming the given URL via mpg123. Shares the same
    // audioChild slot as /api/sound/play, so kicking off a radio
    // stream stops any file playback that's already in flight
    // (and vice-versa) — exactly the existing one-thing-at-a-
    // time invariant the rest of the audio stack assumes.
    if (req.url === '/api/radio/play' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (err || !data || !data.url) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid request' }));
                return;
            }
            var radioResult = playRadioStream(data.url);
            res.writeHead(radioResult.success ? 200 : 400,
                          { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(radioResult));
        });
        return;
    }
    // ── /api/radio/stop ─────────────────────────────────────────
    // Same code path as /api/sound/stop — the radio stream is
    // just another `audioChild`, and `stopSound()` doesn't care
    // which producer started it.
    if (req.url === '/api/radio/stop' && req.method === 'POST') {
        stopSound();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
    }
    // ── /api/walkie/play ────────────────────────────────────────
    // Start the Walkie Talkie audio loop. The scene's enter()
    // hits this once on open; the server then keeps respawning
    // sox on each child exit until /api/walkie/stop (or any
    // other stopSound() caller) breaks the loop.
    if (req.url === '/api/walkie/play' && req.method === 'POST') {
        var wResult = startWalkieLoop();
        res.writeHead(wResult.success ? 200 : 400,
                      { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wResult));
        return;
    }
    // ── /api/walkie/stop ────────────────────────────────────────
    // Stop the loop. Idempotent — safe to call from exit() even
    // if the scene never managed to start the loop.
    if (req.url === '/api/walkie/stop' && req.method === 'POST') {
        var wsResult = stopWalkieLoop();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wsResult));
        return;
    }
    // ── /api/mic/level/start ─────────────────────────────────────
    // Spawns arecord on hw:1,0 so subsequent /api/mic/level GETs
    // return live peak values for both channels. Idempotent.
    if (req.url === '/api/mic/level/start' && req.method === 'POST') {
        var mlsResult = startMicLevelMonitor();
        res.writeHead(mlsResult.success ? 200 : 400,
                      { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mlsResult));
        return;
    }
    // ── /api/mic/level/stop ──────────────────────────────────────
    // Kill the arecord child. Idempotent — safe to call on scene
    // exit even if the monitor was never started.
    if (req.url === '/api/mic/level/stop' && req.method === 'POST') {
        var mlxResult = stopMicLevelMonitor();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mlxResult));
        return;
    }
    // ── /api/mic/level ───────────────────────────────────────────
    // Latest peak amplitudes (0..100 integer percent) for both
    // stereo channels. Returns 0/0 when the monitor isn't running.
    if (req.url === '/api/mic/level' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ left: micLeft, right: micRight }));
        return;
    }
    // ── /api/mic/level/stream ────────────────────────────────────
    // Server-Sent Events stream — one persistent connection, the
    // server pushes `data: {"left":N,"right":N}\n\n` lines every
    // time arecord delivers a chunk (rate-limited to ~20 Hz inside
    // notifyMicSubscribers). Replaces the 50-ms polling loop the
    // scene used to run: one HTTP transaction instead of N per
    // second, so the Node event loop stays free for other things
    // (e.g. the touchpad event stream).
    if (req.url === '/api/mic/level/stream' && req.method === 'GET') {
        res.writeHead(200, {
            'Content-Type':  'text/event-stream',
            'Cache-Control': 'no-store, no-transform',
            'Connection':    'keep-alive',
            // Disable proxy buffering for environments that
            // honour this hint (nginx, etc.). Harmless otherwise.
            'X-Accel-Buffering': 'no'
        });
        // Seed the client with the current state so the meters
        // don't sit at 0 until the next arecord chunk arrives.
        res.write('data: ' + JSON.stringify({ left: micLeft, right: micRight }) + '\n\n');
        micSubscribers.push(res);
        // Cleanup on either side closing the socket. Both events
        // can fire; the indexOf-guard makes the splice idempotent.
        var drop = function() {
            var idx = micSubscribers.indexOf(res);
            if (idx >= 0) micSubscribers.splice(idx, 1);
        };
        req.on('close', drop);
        req.on('error', drop);
        res.on('close', drop);
        res.on('error', drop);
        return;
    }
    // ── /api/spectrum/stream ────────────────────────────────────
    if (req.url === '/api/spectrum/stream' && req.method === 'GET') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });
        res.write('\n');
        spectrumClients.add(res);
        req.on('close', function() {
            spectrumClients.delete(res);
            if (!spectrumClients.size) stopSpectrum();
        });
        startSpectrum();
        return;
    }
    // ── /api/sensors ── GET → state (and keeps it listening);
    // POST background { on }, name { key, name }, forget { key }
    if (req.url === '/api/sensors' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(sensors.state()));
        return;
    }
    if (/^\/api\/sensors\/(background|name|forget)$/.test(req.url) && req.method === 'POST') {
        var sact = req.url.split('/').pop();
        readJsonBody(req, function(err, data) {
            data = data || {};
            var ok = sact === 'background' ? (sensors.setBackground(data.on), true)
                   : sact === 'name' ? sensors.rename(data.key, data.name)
                   : sensors.forget(data.key);
            res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(ok ? { success: true } : { success: false, error: 'Unknown sensor' }));
        });
        return;
    }
    // ── /api/nrf24/link ── GET stream (SSE) while the chat is open;
    // POST /api/nrf24/link/send { text } → the helper sends it
    if (req.url === '/api/nrf24/link' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
        res.write('\n');
        linkClients.add(res);
        req.on('close', function() {
            linkClients.delete(res);
            if (!linkClients.size) stopLink();
        });
        startLink();
        return;
    }
    if (req.url === '/api/nrf24/link/send' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var text = String((data || {}).text || '').slice(0, 31);
            var ok = !!linkChild && text.length > 0;
            if (ok) linkChild.stdin.write(JSON.stringify({ send: text }) + '\n');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(ok ? { success: true } : { success: false, error: linkChild ? 'Nothing to send' : 'Link not open' }));
        });
        return;
    }
    // ── /api/nfc ── GET stream (SSE) while the NFC screen is open;
    // GET /api/nfc/history; POST /api/nfc/write { kind, value|ssid|... }
    if (req.url === '/api/nfc' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
        res.write('\n');
        nfcClients.add(res);
        if (nfcReader) res.write('data: ' + JSON.stringify({ type: 'reader', name: nfcReader }) + '\n\n');
        if (nfcLast) res.write('data: ' + JSON.stringify(nfcLast) + '\n\n');
        req.on('close', function() {
            nfcClients.delete(res);
            if (!nfcClients.size) stopNfc();
        });
        startNfc();
        return;
    }
    // the amber picture of an amiibo figure, kept by nfc_ctl.py
    var amiiboPic = /^\/api\/nfc\/amiibo\/([0-9A-F]{16})\.png$/.exec(req.url);
    if (amiiboPic && req.method === 'GET') {
        fs.readFile('/var/lib/flipper-ui/amiibo/' + amiiboPic[1] + '.png', function(err, buf) {
            if (err) { res.writeHead(404); res.end(); return; }
            res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' });
            res.end(buf);
        });
        return;
    }
    if (req.url === '/api/nfc/history' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(nfcHistory));
        return;
    }
    if (req.url === '/api/nfc/dump' && req.method === 'POST') {
        if (nfcChild) nfcChild.stdin.write('{"dump":true}\n');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(nfcChild ? { success: true } : { success: false, error: 'NFC not open' }));
        return;
    }
    if (req.url === '/api/nfc/write' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            data = data || {};
            // Build a sanitised NDEF write spec: a known kind and its string
            // fields, each a single line and length-capped. nfc_ctl.py turns
            // it into the record (text, link, Wi-Fi, contact, app, ...).
            var KINDS = { text: 1, url: 1, wifi: 1, email: 1, phone: 1, sms: 1, geo: 1, contact: 1, app: 1 };
            var clean = function(s) { return String(s || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 700); };
            var spec = { kind: KINDS[data.kind] ? data.kind : 'text' };
            ['value', 'ssid', 'password', 'auth', 'name', 'phone', 'email'].forEach(function(f) {
                if (data[f] !== undefined && data[f] !== null) spec[f] = clean(data[f]);
            });
            var has = spec.value || spec.ssid || spec.name || spec.phone || spec.email;
            var ok = !!nfcChild && !!has;
            if (ok) nfcChild.stdin.write(JSON.stringify({ write: spec }) + '\n');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(ok ? { success: true } : { success: false, error: nfcChild ? 'Nothing to write' : 'NFC not open' }));
        });
        return;
    }
    // ── /api/rfid ── SSE stream while the RFID screen is open; GET history;
    // POST /api/rfid/db (re-read list), /add, /remove, /clear { uid }
    if (req.url === '/api/rfid' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
        res.write('\n');
        rfidClients.add(res);
        if (rfidReader) res.write('data: ' + JSON.stringify({ type: 'reader', name: rfidReader }) + '\n\n');
        if (rfidDb) res.write('data: ' + JSON.stringify(rfidDb) + '\n\n');
        if (rfidLast) res.write('data: ' + JSON.stringify(rfidLast) + '\n\n');
        req.on('close', function() {
            rfidClients.delete(res);
            if (!rfidClients.size) stopRfid();
        });
        startRfid();
        return;
    }
    if (req.url === '/api/rfid/history' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rfidHistory));
        return;
    }
    if ((req.url === '/api/rfid/db' || req.url === '/api/rfid/clear') && req.method === 'POST') {
        if (rfidChild) rfidChild.stdin.write((req.url.endsWith('clear') ? '{"clear":true}' : '{"db":true}') + '\n');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rfidChild ? { success: true } : { success: false, error: 'RFID not open' }));
        return;
    }
    if ((req.url === '/api/rfid/add' || req.url === '/api/rfid/remove') && req.method === 'POST') {
        var rfidRemove = req.url.endsWith('remove');
        readJsonBody(req, function(err, data) {
            data = data || {};
            var uid = String(data.uid || '').toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 10);
            var ok = !!rfidChild && uid.length === 10;
            if (ok) rfidChild.stdin.write(JSON.stringify(rfidRemove ? { remove: uid } : { add: uid }) + '\n');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(ok ? { success: true } : { success: false, error: rfidChild ? 'Bad UID' : 'RFID not open' }));
        });
        return;
    }
    // ── /api/wifichannel ── GET → state; POST start / stop
    if (req.url === '/api/wifichannel' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wifiChannel.state()));
        return;
    }
    if ((req.url === '/api/wifichannel/start' || req.url === '/api/wifichannel/stop') && req.method === 'POST') {
        var wr = req.url.endsWith('start') ? wifiChannel.start() : (wifiChannel.stop(), { success: true });
        res.writeHead(wr.success ? 200 : 409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wr));
        return;
    }
    // ── /api/subghz/chat/send ── POST { text }: to the open chat
    if (req.url === '/api/subghz/chat/send' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var text = String((data || {}).text || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
            var ok = !!subghzChild && /^chat /.test(subghzArgs || '') && !!subghzChild.stdin && text.length > 0;
            if (ok) subghzChild.stdin.write(JSON.stringify({ send: text }) + '\n');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(ok ? { success: true } : { success: false, error: 'Chat not open' }));
        });
        return;
    }
    // ── /api/subghz/files ── GET → saved .sub files for Remote;
    // /api/subghz/send ── POST { file } → { success, ms } once sent
    if (req.url === '/api/subghz/files' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(subghzFiles()));
        return;
    }
    if (req.url === '/api/subghz/send' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            sendSubghz(String((data || {}).file || ''), function(r) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(r));
            });
        });
        return;
    }
    // ── /api/alerts ── GET → files and events; GET events?since=id;
    // POST watch { file, on }, clear
    if (req.url === '/api/alerts' && req.method === 'GET') {
        var sst = sensors.alertsState();
        var ast = alerts.state(sst.listening ? sst.mhz : null);
        ast.listening = sst.listening;
        ast.paused = sst.paused;
        ast.error = sst.error;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ast));
        return;
    }
    if (req.url.split('?')[0] === '/api/alerts/events' && req.method === 'GET') {
        var since = parseInt(new URL(req.url, 'http://x').searchParams.get('since'), 10) || 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(alerts.events(since)));
        return;
    }
    if (req.url === '/api/alerts/watch' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            data = data || {};
            alerts.watch(String(data.file || ''), !!data.on, function(e) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(e ? { success: false, error: e } : { success: true }));
            });
        });
        return;
    }
    if (req.url === '/api/alerts/clear' && req.method === 'POST') {
        alerts.clear();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"success":true}');
        return;
    }
    // ── /api/nrf24/stream ──────────────────────────────────────
    if (req.url === '/api/nrf24/stream' && req.method === 'GET') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });
        res.write('\n');
        nrf24Clients.add(res);
        req.on('close', function() {
            nrf24Clients.delete(res);
            if (!nrf24Clients.size) stopNrf24();
        });
        startNrf24();
        return;
    }
    // ── /api/subghz/rename { from, to } → { success, name } ──
    if (req.url === '/api/subghz/rename' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var r = renameSubghz(data);
            res.writeHead(r.success ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    // ── /api/subghz/save { mhz, raw, model, name? } → { success, name } ──
    if (req.url === '/api/subghz/save' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var r = saveSubghz(data);
            res.writeHead(r.success ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    // ── /api/subghz/stream?mode=analyzer | waterfall | read&mhz=433.92[,315] | beacon&mhz=433.92 ──
    if (req.url.split('?')[0] === '/api/subghz/stream' && req.method === 'GET') {
        var sq = new URL(req.url, 'http://x').searchParams;
        // One frequency, or up to 6 with commas to hop between.
        var smhz = String(sq.get('mhz') || '').split(',').map(parseFloat)
            .filter(function(m) { return m >= 300 && m <= 928; }).slice(0, 6);
        var smode = sq.get('mode');
        // beacon: Signal test's test signal, only where sending is allowed.
        var sargs = smode === 'read' ? ['read', smhz.length ? smhz.join(',') : '433.92']
            : smode === 'beacon' ? ['beacon', String(smhz[0] >= 433.05 && smhz[0] <= 434.79 ? smhz[0] : 433.92)]
            // chat: with Flipper Zeros running "subghz chat <Hz>".
            : smode === 'chat' ? ['chat', String(smhz[0] >= 433.05 && smhz[0] <= 434.79 ? smhz[0] : 433.92), 'FlipperOne']
            : sq.get('mode') === 'waterfall' ? ['waterfall'] : ['analyzer'];
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });
        res.write('\n');
        subghzClients.add(res);
        req.on('close', function() {
            subghzClients.delete(res);
            if (!subghzClients.size) stopSubghz();
        });
        startSubghz(sargs);
        return;
    }
    // ── /api/wardrive ───────────────────────────────────────────
    // GET [?map=1] → state; POST log { on } → state;
    // POST adapter { adapter: both | usb | builtin } → state
    if (req.url.split('?')[0] === '/api/wardrive' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wardrive.state(/[?&]map=1/.test(req.url))));
        return;
    }
    if (req.url === '/api/wardrive/adapter' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var ok = !!data && wardrive.setAdapter(data.adapter);
            res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(wardrive.state(false)));
        });
        return;
    }
    if (req.url === '/api/wardrive/log' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            if (data) wardrive.setLogging(data.on === true);
            res.writeHead(data ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(wardrive.state(false)));
        });
        return;
    }
    // ── /api/wof ── Wall of Flippers; scans while this is polled
    if (req.url === '/api/wof' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        bluetooth.stop();   // only one can use the adapter
        res.end(JSON.stringify(wof.state()));
        return;
    }
    // ── /api/traffic ── measures while this is polled; POST save { adapters }; POST stop
    if (req.url === '/api/traffic' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(traffic.state()));
        return;
    }
    if ((req.url === '/api/traffic/save' || req.url === '/api/traffic/stop') && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var r = /stop$/.test(req.url) ? traffic.stopSaving() : traffic.save(data && data.adapters);
            res.writeHead(r.success ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    // ── /api/files ── GET → places; ?path=…[&admin=1] → contents of that folder
    // /api/files/job GET → current or last action; POST {op, paths, to, name, conflict, admin} starts one
    // /api/files/stop POST; /api/files/mount, /eject, /forget POST {device}: USB disk or network folder
    // /api/files/hosts POST; /api/files/shares, /connect POST {host, user, password[, share]}
    if (/^\/api\/files(\/job|\/stop|\/mount|\/eject|\/forget|\/hosts|\/shares|\/connect)?(\?|$)/.test(req.url)) {
        var filesUrl = new URL(req.url, 'http://localhost'), filesQuery = filesUrl.searchParams;
        var sendFiles = function(d, status) {
            res.writeHead(status || 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(d));
        };
        // Only this UI: web pages opened in a browser here must not reach the files.
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')
            || req.headers.origin && req.headers.origin !== 'http://' + req.headers.host
            || req.method === 'POST' && !/^application\/json/.test(req.headers['content-type'] || '')) return sendFiles({ error: 'Not allowed' }, 403);
        if (req.method === 'POST' && filesUrl.pathname === '/api/files/job') readJsonBody(req, function(err, data) { sendFiles(files.start(data)); });
        else if (req.method === 'POST' && filesUrl.pathname === '/api/files/stop') sendFiles(files.stop());
        else if (req.method === 'POST' && /\/(mount|eject|forget|hosts|shares|connect)$/.test(filesUrl.pathname)) readJsonBody(req, function(err, data) {
            var what = filesUrl.pathname.split('/').pop();
            files[what](/^(mount|eject|forget)$/.test(what) ? String(data && data.device) : data, sendFiles);
        });
        else if (req.method !== 'GET') sendFiles({ error: 'Not allowed' }, 405);
        else if (filesUrl.pathname === '/api/files/job') sendFiles(files.job());
        else if (filesQuery.has('path')) files.list(filesQuery.get('path'), filesQuery.get('admin') === '1', sendFiles);
        else files.places(function(list) { sendFiles({ places: list }); });
        return;
    }

    // ── /api/bridge ── GET → state; POST start | stop → state. Stays on until stopped
    // ── /api/mac-makers?m=aa:bb:..,cc:dd:.. ── { mac: maker } for up to 64 addresses
    if (/^\/api\/mac-makers\?m=[0-9a-fA-F:,]{0,1300}$/.test(req.url) && req.method === 'GET') {
        var makers = {};
        req.url.split('m=')[1].split(',').slice(0, 64).forEach(function(m) { if (m) makers[m.toLowerCase()] = macMaker(m); });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(makers));
        return;
    }
    // ── /api/serial ── GET ?since=N → ports, output after N, firmware job; POST {cmd,...}
    if (/^\/api\/serial(\?since=\d+)?$/.test(req.url) && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(serialPorts.state((req.url.split('since=')[1]) || 0)));
        return;
    }
    if (req.url === '/api/serial' && req.method === 'POST') {
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')
            || req.headers.origin && req.headers.origin !== 'http://' + req.headers.host
            || !/^application\/json/.test(req.headers['content-type'] || '')) { res.writeHead(403); res.end('{"error":"Not allowed"}'); return; }
        readJsonBody(req, function(err, data) {
            var r = serialPorts.command(data);
            res.writeHead(r.error ? 400 : 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    if (req.url === '/api/bridge/ports' && req.method === 'POST') {
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')
            || req.headers.origin && req.headers.origin !== 'http://' + req.headers.host
            || !/^application\/json/.test(req.headers['content-type'] || '')) { res.writeHead(403); res.end('{"error":"Not allowed"}'); return; }
        readJsonBody(req, function(err, data) {
            var r = bridge.choose(data && data.ports);
            res.writeHead(r.error ? 400 : 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    if (req.url === '/api/bridge' && req.method === 'GET'
        || (req.url === '/api/bridge/start' || req.url === '/api/bridge/stop') && req.method === 'POST') {
        var bridgeBusy = /start$/.test(req.url) && router.running();      // both use the Ethernet ports
        if (/start$/.test(req.url) && !bridgeBusy) bridge.start();
        if (/stop$/.test(req.url)) bridge.stop();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(Object.assign(bridge.state(), bridgeBusy ? { error: 'Router is on: stop it first' } : {})));
        return;
    }
    // ── /api/router ── GET → state; POST start | stop → state; POST settings {ssid,password,wifi,country,ports}
    if (/^\/api\/router(\/(start|stop|settings))?$/.test(req.url) && (req.method === 'POST') === (req.url !== '/api/router')) {
        var localRouter = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '');
        var sendRouter = function(extra, code) {
            var st = Object.assign(router.state(), extra || {});
            if (!localRouter) delete st.settings.password;      // the Wi-Fi password only on this device's screen
            res.writeHead(code || 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(st));
        };
        if (req.method === 'GET') return sendRouter();
        if (!localRouter || req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) { res.writeHead(403); res.end('{"error":"Not allowed"}'); return; }
        if (/start$/.test(req.url)) {
            if (bridge.running()) return sendRouter({ error: 'Bridge is on: stop it first' });
            router.start();
            return sendRouter();
        }
        if (/stop$/.test(req.url)) { router.stop(); return sendRouter(); }
        if (!/^application\/json/.test(req.headers['content-type'] || '')) { res.writeHead(403); res.end('{"error":"Not allowed"}'); return; }
        readJsonBody(req, function(err, data) {
            var r = router.change(data);
            sendRouter(r.error ? { note: r.error } : {}, r.error ? 400 : 200);
        });
        return;
    }
    // ── /api/passport ── GET → level, XP, mood; POST deed {app} (an app was opened) | pet
    if (/^\/api\/passport(\/(deed|pet))?$/.test(req.url) && (req.method === 'POST') === (req.url !== '/api/passport')) {
        var sendPassport = function(body, code) {
            res.writeHead(code || 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') return sendPassport(passport.state());
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')
            || req.headers.origin && req.headers.origin !== 'http://' + req.headers.host
            || !/^application\/json/.test(req.headers['content-type'] || '')) { res.writeHead(403); res.end('{"error":"Not allowed"}'); return; }
        if (/pet$/.test(req.url)) return sendPassport(passport.pet());
        readJsonBody(req, function(err, data) {
            var app = data && typeof data.app === 'string' ? data.app.trim().slice(0, 40) : '';
            if (err || !app) return sendPassport({ error: 'Bad request' }, 400);
            sendPassport(passport.deed(app));
        });
        return;
    }
    // ── /api/ssh ── GET → state; POST {on: true|false} turns the SSH server on or off (also at boot)
    if (req.url === '/api/ssh' && (req.method === 'GET' || req.method === 'POST')) {
        var sendSsh = function(extra, code) {
            sshd.state(function(st) {
                res.writeHead(code || 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify(Object.assign(st, extra || {})));
            });
        };
        if (req.method === 'GET') return sendSsh();
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')
            || req.headers.origin && req.headers.origin !== 'http://' + req.headers.host
            || !/^application\/json/.test(req.headers['content-type'] || '')) { res.writeHead(403); res.end('{"error":"Not allowed"}'); return; }
        readJsonBody(req, function(err, data) {
            if (err || !data || typeof data.on !== 'boolean') { res.writeHead(400); res.end('{"error":"Bad request"}'); return; }
            sshd.set(data.on, function(r) { sendSsh(r, r.error ? 500 : 200); });
        });
        return;
    }
    // ── /api/pihole ── GET → today's numbers; POST pause {seconds} (0: until resumed, null: block again)
    if (req.url === '/api/pihole' && req.method === 'GET') {
        pihole.state(function(st) {
            // Its web admin, at this device's address in the home network.
            var nets = os.networkInterfaces(), ip = null;
            Object.keys(nets).sort().forEach(function(n) {
                (nets[n] || []).forEach(function(a) {
                    if (!ip && a.family === 'IPv4' && !a.internal && n !== 'frt0') ip = a.address;
                });
            });
            if (st.running && ip) st = Object.assign({ admin: 'http://' + ip + '/admin' }, st);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(st));
        });
        return;
    }
    if (req.url === '/api/pihole/pause' && req.method === 'POST') {
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')
            || req.headers.origin && req.headers.origin !== 'http://' + req.headers.host
            || !/^application\/json/.test(req.headers['content-type'] || '')) { res.writeHead(403); res.end('{"error":"Not allowed"}'); return; }
        readJsonBody(req, function(err, data) {
            var sec = data && 'seconds' in data ? data.seconds : undefined;
            if (sec !== null && !(sec >= 0)) { res.writeHead(400); res.end('{"error":"Bad seconds"}'); return; }
            pihole.pause(sec, function(r) {
                res.writeHead(r.error ? 502 : 200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(r));
            });
        });
        return;
    }
    // ── /api/satellites ── what the GPS receiver hears
    if (req.url === '/api/satellites' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(satellites.state()));
        return;
    }
    // ── /api/wifimon ── runs while this is polled. ?stay=<channel> keeps listening there
    if (/^\/api\/wifimon(\?|$)/.test(req.url) && req.method === 'GET') {
        var stay = +new URL(req.url, 'http://x').searchParams.get('stay');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wifiMonitor.state(stay >= 1 && stay <= 13 ? Math.floor(stay) : 0)));
        return;
    }
    // ── /api/bt/devices ── GET → own devices and nearby ones (Settings > Bluetooth);
    // POST {cmd: power|search|pair|connect|disconnect|forget, on, address}
    if (req.url === '/api/bt/devices') {
        var sendBt = function(d, status) { res.writeHead(status || 200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
        if (req.method === 'GET') { bluetooth.stop(); return sendBt(btDevices.state()); }
        if (req.method !== 'POST') return sendBt({ error: 'Not allowed' }, 405);
        // Only this UI may pair or connect devices.
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')
            || req.headers.origin && req.headers.origin !== 'http://' + req.headers.host
            || !/^application\/json/.test(req.headers['content-type'] || '')) return sendBt({ error: 'Not allowed' }, 403);
        return readJsonBody(req, function(err, data) { var r = btDevices.command(data); sendBt(r, r.error ? 400 : 200); });
    }
    // ── /api/bluetooth ── devices nearby; scans while this is polled. ?find=<address> follows one closely
    if (/^\/api\/bluetooth(\?|$)/.test(req.url) && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        wof.stop();
        btDevices.stop();
        res.end(JSON.stringify(bluetooth.state(new URL(req.url, 'http://x').searchParams.get('find') || '')));
        return;
    }
    // ── /api/flipper/* ── Flipper Zero screen and buttons over USB
    if (req.url === '/api/flipper/stream' && req.method === 'GET') {
        flipperRemote.connect(req, res);
        return;
    }
    if (req.url === '/api/flipper/input' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            res.writeHead(flipperRemote.input(data) ? 204 : 400);
            res.end();
        });
        return;
    }
    // ── /api/nmap ── GET → state; POST start { target, scan, ports, speed }; POST stop
    if (req.url === '/api/nmap' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(nmap.state()));
        return;
    }
    if ((req.url === '/api/nmap/start' || req.url === '/api/nmap/stop') && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var r = /stop$/.test(req.url) ? nmap.stop() : nmap.start(data || {});
            res.writeHead(r.success ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    // ── /api/devices ── which USB devices are plugged in
    if (req.url === '/api/devices' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(connectedDevices()));
        return;
    }
    // ── /api/camera/* ───────────────────────────────────────────
    // GET frame → JPEG, GET photos → { photos }, GET photo/<name> → JPEG,
    // POST photo → { success, name }, POST delete { name }
    if (req.url === '/api/camera/frame' && req.method === 'GET') {
        nextCameraFrame(function(err, frame) {
            res.writeHead(err ? 503 : 200, {
                'Content-Type': err ? 'application/json' : 'image/jpeg',
                'Cache-Control': 'no-store'
            });
            res.end(err ? JSON.stringify({ error: err }) : frame);
        });
        return;
    }
    if (req.url === '/api/camera/photo' && req.method === 'POST') {
        savePhoto(function(r) {
            res.writeHead(r.success ? 200 : 503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    if (req.url === '/api/camera/photos' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ photos: listPhotos() }));
        return;
    }
    if (req.url.indexOf('/api/camera/photo/') === 0 && req.method === 'GET') {
        var photo = req.url.slice('/api/camera/photo/'.length);
        fs.readFile(path.join(PHOTOS_DIR, PHOTO_NAME.test(photo) ? photo : '-'), function(err, data) {
            res.writeHead(err ? 404 : 200, { 'Content-Type': err ? 'text/plain' : 'image/jpeg' });
            res.end(err ? 'Not found' : data);
        });
        return;
    }
    if (req.url === '/api/camera/delete' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var r = { success: false, error: 'Unknown photo' };
            if (data && PHOTO_NAME.test(data.name)) {
                try { fs.unlinkSync(path.join(PHOTOS_DIR, data.name)); r = { success: true }; }
                catch (e) { r.error = e.message; }
            }
            res.writeHead(r.success ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    // ── /api/session/* ──────────────────────────────────────────
    // GET  profiles → { profiles: [{id, name, available}], default }
    // POST boot {id} / default {id} → { success, error }
    // POST claim → the pending id as plain text (empty when none)
    // POST ui-starting / GET ui-loaded → lets flipper-session notice a
    // browser that hangs before the menu appears
    if (req.url === '/api/session/ui-starting' && req.method === 'POST') {
        sessionUiLoaded = false;
        sessionPending  = '';
        res.writeHead(204);
        res.end();
        return;
    }
    if (req.url === '/api/session/ui-loaded' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(sessionUiLoaded ? '1' : '0');
        return;
    }
    if (req.url === '/api/session/profiles' && req.method === 'GET') {
        sessionUiLoaded = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            profiles: SESSION_PROFILES.map(function(p) {
                return { id: p.id, name: p.name, available: profileAvailable(p), once: !!p.part, hdmi: !!p.hdmi };
            }),
            default: sessionDefault()
        }));
        return;
    }
    if (req.url === '/api/session/claim' && req.method === 'POST') {
        sessionLastClaim = Date.now();
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(sessionPending);
        sessionPending = '';
        return;
    }
    if ((req.url === '/api/session/boot' || req.url === '/api/session/default')
        && req.method === 'POST') {
        // Only this device's own screen may switch systems or set the default.
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')
            || req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
            res.writeHead(403); res.end('{"success":false,"error":"Not allowed"}'); return;
        }
        readJsonBody(req, function(err, data) {
            var id = data && data.id;
            var r = req.url === '/api/session/boot' ? requestSession(id) : setSessionDefault(id);
            res.writeHead(r.success ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    // ── /api/boot/default ───────────────────────────────────────
    // GET  → the extlinux DEFAULT entry + its systemd target.
    // POST { target } → rewrite the DEFAULT line to the label that
    //        boots that target ('Select as default' from the
    //        Boot Menu).
    if (req.url === '/api/boot/default' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(readExtlinuxDefault()));
        return;
    }
    if (req.url === '/api/boot/default' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var r = setExtlinuxDefault(data && data.target);
            res.writeHead(r.success ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    // ── /api/boot/isolate ───────────────────────────────────────
    // POST { target } → `systemctl isolate <target>` (switch the
    // running system to that target now). Used when a Boot Menu
    // profile is selected with OK.
    if (req.url === '/api/boot/isolate' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var r = isolateTarget(data && data.target);
            res.writeHead(r.success ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(r));
        });
        return;
    }
    // ── /api/boot/target-active ─────────────────────────────────
    // GET ?target=<x>.target → `systemctl is-active <target>`.
    // Returns { target, state, active }. The Boot Menu polls this
    // while its "Starting…" spinner is up, closing it once the
    // target reaches 'active'.
    if (req.method === 'GET' && req.url.indexOf('/api/boot/target-active') === 0) {
        var qm = req.url.split('?')[1] || '';
        var tmatch = qm.match(/(?:^|&)target=([^&]+)/);
        var qTarget = tmatch ? decodeURIComponent(tmatch[1]) : '';
        if (!/^[a-z0-9][a-z0-9.\-]*\.target$/i.test(qTarget)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ active: false, error: 'Invalid target' }));
            return;
        }
        // is-active exits non-zero when not active, but still
        // prints the state on stdout — read it regardless of err.
        exec('systemctl is-active ' + qTarget, function(err, stdout) {
            var state = String(stdout || '').trim();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ target: qTarget, state: state, active: state === 'active' }));
        });
        return;
    }
    // ── /api/boot/targets ───────────────────────────────────────
    // GET → { targets: [...] }: every systemd target known to the
    // system (installed unit files + loaded units). The Boot Menu
    // checks this to gate profiles on their target's presence rather
    // than hardcoding which targets exist.
    if (req.url === '/api/boot/targets' && req.method === 'GET') {
        listTargets(function(targets) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ targets: targets }));
        });
        return;
    }
    // ── /api/target/current ─────────────────────────────────────
    // Which boot profile is active right now (TV Media Box /
    // Desktop Computer / Minimal system). The Desktop dashboard
    // shows this above the hostname. Returns { target, profile }
    // (both null if none of the known profile targets are active).
    if (req.url === '/api/target/current' && req.method === 'GET') {
        currentTargetProfile(function(c) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                target:  c ? c.target  : null,
                profile: c ? c.profile : null
            }));
        });
        return;
    }
    // ── /api/forward/status ─────────────────────────────────────
    // Which forwarders are actually running (pgrep-based).
    if (req.url === '/api/forward/status' && req.method === 'GET') {
        var st = {};
        var pending = 2;
        var finish = function(kind, running) {
            st[kind] = running;
            if (--pending === 0) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(st));
            }
        };
        isForwardRunning('keys',     function(r) { finish('keys', r); });
        isForwardRunning('touchpad', function(r) { finish('touchpad', r); });
        return;
    }
    // ── /api/forward/start ──────────────────────────────────────
    // Body: { kind: 'keys'|'touchpad' }. Launches the matching
    // forwarder script detached (nohup &).
    if (req.url === '/api/forward/start' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var kind = data && data.kind;
            var fr = startForward(kind);
            res.writeHead(fr.success ? 200 : 400,
                          { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(fr));
        });
        return;
    }
    // ── /api/forward/stop ───────────────────────────────────────
    // Body: { kind: 'keys'|'touchpad' }. Kills that forwarder.
    if (req.url === '/api/forward/stop' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var kind = data && data.kind;
            var sr = stopForward(kind);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(sr));
        });
        return;
    }
    // ── /api/type/start ─────────────────────────────────────────
    // Launch the persistent uinput-type.py keyboard (managed child,
    // fed via stdin). Idempotent.
    if (req.url === '/api/type/start' && req.method === 'POST') {
        var tStart = startType();
        res.writeHead(tStart.success ? 200 : 500,
                      { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(tStart));
        return;
    }
    // ── /api/type/stop ──────────────────────────────────────────
    if (req.url === '/api/type/stop' && req.method === 'POST') {
        var tStop = stopType();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(tStop));
        return;
    }
    // ── /api/type/key ───────────────────────────────────────────
    // Body: { key: 'KEY_A', shift: bool }. Taps it on the typer.
    if (req.url === '/api/type/key' && req.method === 'POST') {
        readJsonBody(req, function(err, data) {
            var kr = sendTypeKey(data && data.key, !!(data && data.shift));
            res.writeHead(kr.success ? 200 : 400,
                          { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(kr));
        });
        return;
    }
    // ── /api/radio/install ──────────────────────────────────────
    // Installs mpg123 via apt-get. The node server runs as root
    // (it already invokes audio-driver-restart.sh which requires
    // root), so plain apt-get works — no sudo wrapper needed.
    // DEBIAN_FRONTEND=noninteractive avoids any debconf prompt
    // that would otherwise hang the request; --no-install-recommends
    // keeps the install lean. Synchronous: the package is small
    // and the transaction fits inside the 60 s timeout.

    if (req.url === '/api/radio/install' && req.method === 'POST') {
            // Cheap re-check — if mpg123 is already on disk, just say yes.
            // Mirrors the detection used by /api/radio/status above.
            var already = false;
            var knownPaths = ['/usr/bin/mpg123', '/usr/local/bin/mpg123', '/bin/mpg123'];
            for (var i = 0; i < knownPaths.length; i++) {
                try { fs.accessSync(knownPaths[i], fs.constants.X_OK); already = true; break; }
                catch (e) {}
            }
            if (already) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, output: 'mpg123 already installed' }));
                return;
            }
            // Actually install. apt indexes may be stale on a fresh Kali image —
            // refresh first. fuser-loop waits politely for any other apt process
            // (unattended-upgrades on first boot) to release the dpkg lock.
            var installCmd =
                'set -e; '
              + 'while fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1; do sleep 1; done; '
              + 'DEBIAN_FRONTEND=noninteractive apt-get update -y; '
              + 'DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends mpg123';
            var instOk  = false;
            var instOut = '';
            try {
                instOut = execSync(installCmd, {
                    encoding: 'utf8',
                    timeout:  280000,        // under the client's 300 s
                    maxBuffer: 4 * 1024 * 1024,
                    shell:    '/bin/bash'
                });
                instOk = true;
            } catch (e) {
                instOut = (e.stdout || '') + (e.stderr || '') + (e.message || '');
            }
            // Re-probe — don't trust apt's exit code alone; the binary may
            // already exist from a prior partial run that returned non-zero.
            for (var j = 0; j < knownPaths.length; j++) {
                try { fs.accessSync(knownPaths[j], fs.constants.X_OK); instOk = true; break; }
                catch (e) {}
            }
            res.writeHead(instOk ? 200 : 500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: instOk, output: instOut.slice(-1000) }));
            return;
        }
        if (req.url === '/api/hostname' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ hostname: os.hostname() }));
        return;
    }
    if (req.url === '/api/version' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ id: SERVER_ID }));
        return;
    }
    if (req.url === '/api/system/reboot' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));

        // Detach the reboot into a transient unit so the OS can
        // tear our process down without killing the command
        // mid-flight (the same trick /api/switch/flipctl uses for
        // its restart). systemd-run --collect --no-block runs
        // outside our cgroup; unref keeps node from waiting on it.
        var sysSpawn = require('child_process').spawn;
        sysSpawn('systemd-run', ['--collect', '--no-block', 'sh', '-c', 'sudo reboot'], {
            detached: true,
            stdio: 'ignore'
        }).unref();
        return;
    }
    if (req.url === '/api/switch/flipctl' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));

        // Swap the variant symlink and restart ourselves. Client-side JS is
        // polling /api/version and will reload the page when SERVER_ID changes
        // — so no cog restart is needed. systemd-run keeps the pipeline in
        // a transient unit outside our own cgroup, so it survives the restart.
        // daemon-reload picks up any .service file change that landed via a
        // prior OTA pull — otherwise systemd warns "changed on disk" and may
        // keep running the old unit.
        var cmd = 'ln -sfn /flipperone-testing/fake-flipctl /flipperone-testing/active-flipctl' +
                  ' && systemctl daemon-reload' +
                  ' && systemctl restart fake-flipctl-node-server.service';
        var spawn = require('child_process').spawn;
        spawn('systemd-run', ['--collect', '--no-block', 'sh', '-c', cmd], {
            detached: true,
            stdio: 'ignore'
        }).unref();
        return;
    }

        serveStatic(req, res);
    });
    server.listen(PORT, BIND, function() {

    console.log('flipctl server listening on http://' + BIND + ':' + PORT);
    if (process.platform === 'linux') {
        try { startTouchpadStream(); }
        catch (e) { console.warn('[touchpad] startup failed: ' + e.message); }

        // Background refreshers keep per-endpoint snapshots fresh without
        // ever blocking the main loop. Periods match the previous client
        // poll rates so perceived freshness is unchanged. HTTP handlers
        // just read the cached objects.
        startRefreshLoop('modem',    refreshModem,    1000);
        startRefreshLoop('wifi',         refreshWifi,        2000);
        startRefreshLoop('wifi-rescan',  triggerWifiRescan, 20000);
        startRefreshLoop('wifi-scan',    refreshWifiScan,    5000);
        startRefreshLoop('wifi-power',   refreshWifiPower,   3000);
        startRefreshLoop('ethernet', refreshEthernet, 2000);
        startRefreshLoop('routing',  refreshRouting,  5000);
        startRefreshLoop('airplane', refreshAirplane, 3000);
        startRefreshLoop('disk',     refreshDisk,    30000);
        // Network LEDs refresher — diff-applies the current
        // target state every second. Cheap (no shell call when
        // nothing changed) and keeps the LEDs in sync with the
        // wifi / ethernet caches even if a refresh cycle skips
        // a beat.
        startRefreshLoop('network-leds', applyLedsFromState, 1000);
    }
});
