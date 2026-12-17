/**
 * UPSPack Standard V3 / V3P: the board sends its status over the Pi's
 * serial pins (9600 baud), about once a second:
 *   $ SmartUPS V3.2P,Vin GOOD,BATCAP 87,Vout 5250 $
 * Vin GOOD = power adapter connected, BATCAP in percent, Vout in mV.
 *
 * state() gives the latest values, or null without a UPS. The serial port
 * must be enabled on the Pi; until it exists this only checks for it.
 */
var fs = require('fs'), childProcess = require('child_process');

var CHECK_MS = 10000, FRESH_MS = 10000;
var LINE = /SmartUPS\s+([^,]+),\s*Vin\s+(\w+),\s*BATCAP\s+(\d+),\s*Vout\s+(\d+)/;

module.exports = function(opts) {
    var port = opts.port || '/dev/serial0';
    var reader = null, last = null;

    function open() {
        if (reader || !fs.existsSync(port)) return;
        var buf = '', c = reader = childProcess.spawn('sh',
            ['-c', 'stty -F "$0" 9600 raw -echo && exec cat "$0"', port], { stdio: ['ignore', 'pipe', 'ignore'] });
        c.stdout.setEncoding('latin1');
        c.stdout.on('data', function(d) {
            buf = (buf + d).slice(-500);
            var lines = buf.split('$');
            buf = lines.pop();
            lines.forEach(function(l) {
                var m = LINE.exec(l);
                if (m) last = { at: Date.now(), model: m[1], plugged: m[2] === 'GOOD',
                                capacity: Math.min(100, +m[3]), voltage: +m[4] / 1000 };
            });
        });
        function ended() { if (reader === c) reader = null; }
        c.on('exit', ended);
        c.on('error', ended);
    }
    open();
    setInterval(open, CHECK_MS).unref();

    return { state: function() { return last && Date.now() - last.at < FRESH_MS ? last : null; } };
};
