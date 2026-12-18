/** Maker of a network or Bluetooth address, from nmap's OUI list. */
var fs = require('fs');
var table = null;

function load() {
    table = {};
    try {
        fs.readFileSync('/usr/share/nmap/nmap-mac-prefixes', 'utf8').split('\n').forEach(function(l) {
            if (l[6] === ' ') table[l.slice(0, 6)] = l.slice(7).trim();
        });
    } catch (e) {}
}

/** 'random' for made-up (locally administered) addresses, '' when unknown. */
module.exports = function maker(mac) {
    mac = String(mac || '').toLowerCase();
    if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(mac)) return '';
    if (parseInt(mac[1], 16) & 2) return 'random';
    if (!table) load();
    return table[mac.replace(/:/g, '').slice(0, 6).toUpperCase()] || '';
};
