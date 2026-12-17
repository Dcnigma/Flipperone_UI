"""Wi-Fi monitor: listens on 2.4 GHz with a USB adapter in monitor mode and
prints one JSON line per second. Started by wifi_monitor.js as root.

Only receives, never sends. Looks at who talks to whom, not at the contents.
The adapter goes back to normal use when this ends (SIGTERM or stdin closed).
Reads from stdin: a channel to stay on, or an empty line to visit them all.
"""
import collections
import glob
import json
import os
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import time

HOP = (1, 6, 11, 2, 7, 12, 3, 8, 13, 4, 9, 5, 10)
BUSY_S, QUIET_S = 0.35, 0.15        # time on a channel with and without networks
NETWORK_S, CLIENT_S = 120, 300      # forgotten after this long
WINDOW_S = 10                       # alerts look at this period
DEAUTHS = 10                        # a normal disconnect is one or a few
ZYDAS_OFFSET = 97                   # measured against the Pi's own Wi-Fi
NEW_NETWORKS, SETTLE_S = 40, 30     # a flood of made-up networks; at first all are new


def mac(b):
    return ':'.join('%02x' % x for x in b)


def radiotap(d):
    """(start of the frame, its end, signal in dBm or None), or None if damaged."""
    if len(d) < 8:
        return None
    length, present = struct.unpack_from('<HI', d, 2)
    pos, word = 8, present
    while word & 1 << 31:           # more presence words
        word, = struct.unpack_from('<I', d, pos)
        pos += 4
    end, rssi = len(d), None
    for bit, size, align in ((0, 8, 8), (1, 1, 1), (2, 1, 1), (3, 4, 2), (4, 2, 1), (5, 1, 1)):
        if present & 1 << bit:
            pos = (pos + align - 1) // align * align
            if bit == 1:
                if d[pos] & 0x40:   # checksum wrong
                    return None
                if d[pos] & 0x10:   # checksum included
                    end -= 4
            elif bit == 5:
                rssi = struct.unpack_from('b', d, pos)[0]
                if rssi >= 0:       # ZyDAS adapters use their own scale
                    rssi -= ZYDAS_OFFSET
            pos += size
    return length, end, rssi


def elements(b):
    i = 0
    while i + 2 <= len(b) and i + 2 + b[i + 1] <= len(b):
        yield b[i], b[i + 2:i + 2 + b[i + 1]]
        i += 2 + b[i + 1]


def rsn_security(e):
    """WPA2 or newer: depends on the ways to log in that it lists."""
    try:
        at = 6 + 2 + 4 * struct.unpack_from('<H', e, 6)[0]
        count, = struct.unpack_from('<H', e, at)
        kinds = {e[at + 5 + 4 * i] for i in range(count)}
    except (IndexError, struct.error):
        return 'WPA2'
    if kinds & {8, 9, 24, 25}:
        return 'WPA2/3' if kinds & {2, 6} else 'WPA3'
    return 'OWE' if 18 in kinds else 'WPA2'


class Monitor:
    def __init__(self, prefixes=None):
        self.networks, self.clients, self.alerts = {}, {}, {}
        self.deauths, self.fresh = collections.deque(), collections.deque()
        self.prefixes, self.started = prefixes or {}, time.time()

    def maker(self, m):
        return '' if int(m[1], 16) & 2 else self.prefixes.get(m.replace(':', '')[:6].upper(), '')

    def handle(self, d, channel, now):
        head = radiotap(d)
        if not head:
            return
        start, end, rssi = head
        f = d[start:end]
        if len(f) < 16:
            return
        kind, sub, flags = f[0] >> 2 & 3, f[0] >> 4, f[1]
        a1, a2 = f[4:10], f[10:16]
        if kind == 1:
            # Sent in a way old adapters understand, also by fast devices.
            if sub in (8, 9, 10, 11):
                self.talk(a1, bytes([a2[0] & 0xfe]) + a2[1:], rssi, now)
        elif len(f) < 24:
            return
        elif kind == 2:
            if flags & 3 in (1, 2):     # to or from an access point
                self.talk(a1, a2, rssi, now)
        elif kind == 0 and sub in (5, 8):
            self.beacon(f, rssi, channel, now)
        elif kind == 0 and sub in (10, 12) and not flags & 8:   # 8: repeated
            self.deauths.append((now, mac(f[16:22])))

    def talk(self, to, sender, rssi, now):
        """One side is a known access point: the other is its client."""
        a, b = mac(to), mac(sender)
        if a in self.networks and b not in self.networks and not sender[0] & 1:
            network, client, heard = a, b, rssi
        elif b in self.networks and a not in self.networks and not to[0] & 1:
            network, client, heard = b, a, None
        else:
            return
        c = self.clients.setdefault(client, {'frames': 0, 'rssi': None})
        c.update(network=network, last=now, frames=c['frames'] + 1)
        if heard is not None:
            c['rssi'] = heard if c['rssi'] is None else c['rssi'] + 0.3 * (heard - c['rssi'])

    def beacon(self, f, rssi, channel, now):
        if len(f) < 36:
            return
        bssid, ssid, security, load = mac(f[16:22]), '', None, None
        for number, e in elements(f[36:]):
            if number == 0:
                ssid = e.decode('utf-8', 'replace').strip('\0')
            elif number == 3 and e:
                channel = e[0]
            elif number == 11 and len(e) >= 3:
                load = round(e[2] / 2.55)
            elif number == 48:
                security = rsn_security(e)
            elif number == 221 and e[:4] == b'\x00\x50\xf2\x01' and not security:
                security = 'WPA'
        n = self.networks.get(bssid)
        if n is None:
            n = self.networks[bssid] = {'ssid': '', 'rssi': rssi, 'first': now}
            self.fresh.append(now)
        if rssi is not None:
            n['rssi'] = rssi if n['rssi'] is None else n['rssi'] + 0.3 * (rssi - n['rssi'])
        n.update(ssid=ssid or n['ssid'], channel=channel, last=now, load=load,
                 security=security or ('WEP' if f[34] & 0x10 else 'Open'))

    def alert(self, kind, key, text, now, count):
        a = self.alerts.setdefault(kind + key, {'kind': kind, 'first': now, 'count': 0})
        a.update(text=text, last=now, count=max(count, a['count']))

    def check(self, now):
        for q, at in ((self.deauths, lambda x: x[0]), (self.fresh, lambda x: x)):
            while q and now - at(q[0]) > WINDOW_S:
                q.popleft()
        for bssid, count in collections.Counter(b for _, b in self.deauths).items():
            if count >= DEAUTHS:
                n = self.networks.get(bssid)
                self.alert('deauth', bssid, 'Deauth attack: ' + ((n and n['ssid']) or bssid), now, count)
        if now - self.started > SETTLE_S and len(self.fresh) >= NEW_NETWORKS:
            self.alert('flood', '', 'Flood of fake networks', now, len(self.fresh))
        self.networks = {k: n for k, n in self.networks.items() if now - n['last'] < NETWORK_S}
        self.clients = {k: c for k, c in self.clients.items() if now - c['last'] < CLIENT_S and c['network'] in self.networks}

    def report(self, now):
        self.check(now)
        clients = collections.defaultdict(list)
        for m, c in self.clients.items():
            if c['frames'] > 1:
                clients[c['network']].append({
                    'mac': m, 'maker': self.maker(m), 'private': bool(int(m[1], 16) & 2),
                    'rssi': c['rssi'] and round(c['rssi']), 'age': round(now - c['last'])})
        return {
            'networks': [{
                'mac': m, 'ssid': n['ssid'], 'channel': n['channel'], 'rssi': n['rssi'] and round(n['rssi']),
                'security': n['security'], 'load': n['load'], 'age': round(now - n['last']), 'maker': self.maker(m),
                'clients': sorted(clients[m], key=lambda c: c['age'] // 10),
            } for m, n in self.networks.items()],
            'alerts': list(self.alerts.values()),
        }


def run(*command):
    r = subprocess.run(command, capture_output=True, text=True)
    return r.returncode == 0


def find_adapter():
    """A USB adapter that can monitor. The Pi's own chip crashes when asked to."""
    for path in sorted(glob.glob('/sys/class/net/*/phy80211')):
        name = path.split('/')[4]
        if '/usb' not in os.path.realpath('/sys/class/net/%s/device' % name):
            continue
        with open(path + '/name') as f:
            info = subprocess.run(['iw', 'phy', f.read().strip(), 'info'], capture_output=True, text=True).stdout
        if re.search(r'^\s+\* monitor$', info, re.M):
            return name
    return None


def load_prefixes():
    try:
        with open('/usr/share/nmap/nmap-mac-prefixes', encoding='utf-8', errors='replace') as f:
            return {p[0]: p[1].strip() for p in (line.split(' ', 1) for line in f) if len(p[0]) == 6 and len(p) == 2}
    except OSError:
        return {}


def set_type(name, kind):
    return run('ip', 'link', 'set', name, 'down') and run('iw', 'dev', name, 'set', 'type', kind) \
        and run('ip', 'link', 'set', name, 'up')


def listen(name):
    s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3))
    s.bind((name, 0))
    s.setblocking(False)
    monitor = Monitor(load_prefixes())
    stay, step, channel, until, report_at = None, 0, None, 0, 0
    while True:
        now = time.time()
        if now >= until and channel != (stay or HOP[step % len(HOP)]):
            channel = stay or HOP[step % len(HOP)]
            if not run('iw', 'dev', name, 'set', 'channel', str(channel)):
                raise OSError('cannot set channel %d' % channel)
            now = time.time()
        if now >= until:
            step += 1
            used = any(n['channel'] == channel for n in monitor.networks.values())
            until = now + (BUSY_S if used else QUIET_S)
        if now >= report_at:
            report_at = now + 1
            print(json.dumps(dict(monitor.report(now), channel=channel, stay=stay, adapter=name)), flush=True)
        ready = select.select([s, 0], [], [], max(0, min(until, report_at) - now))[0]
        if 0 in ready:
            line = os.read(0, 64).decode()
            if not line:
                return
            wanted = line.strip().split('\n')[-1]
            stay, until = int(wanted) if wanted.isdigit() and int(wanted) in HOP else None, 0
        if s in ready:
            for _ in range(200):
                try:
                    monitor.handle(s.recv(4096), channel, now)
                except BlockingIOError:
                    break
                except (IndexError, struct.error):
                    pass                # damaged frame


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    name = find_adapter()
    if not name:
        print(json.dumps({'adapter': None}), flush=True)
        os.read(0, 1)                   # wait; started again later
        return
    try:
        run('nmcli', 'device', 'set', name, 'managed', 'no')
        if not set_type(name, 'monitor'):
            raise OSError('no monitor mode')
        listen(name)
    finally:
        if os.path.exists('/sys/class/net/' + name):
            set_type(name, 'managed')
            run('nmcli', 'device', 'set', name, 'managed', 'yes')


if __name__ == '__main__':
    main()
