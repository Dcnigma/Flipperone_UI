"""Network traffic of this device: one JSON line per second with the speed per
adapter and who it talks to. Started by traffic.js as root.

With the bridge on (bridge_ctl.py) the two Ethernet ports are replaced by
"bridge": the traffic of the device behind it, measured at its port. What that
device sends comes in there, so in and out are swapped.

Speeds and totals come from the kernel. The rest is read from the headers of
the packets; of the contents only names are used (DNS answers and the server
name at the start of an HTTPS connection). Nothing is stored here.
"""
import collections
import glob
import ipaddress
import json
import os
import re
import socket
import struct
import subprocess
import threading
import time

HISTORY, MAX_HOSTS, SEND_HOSTS = 60, 2000, 60
LOOK_S = 3                          # adapters and programs are looked up this often
SNAP = 4096
OUTGOING = 4                        # PACKET_OUTGOING
BRIDGE_STATE = '/run/flipper-bridge.json'

PORTS = {
    20: 'FTP', 21: 'FTP', 22: 'SSH', 23: 'Telnet', 25: 'Mail', 53: 'DNS', 67: 'DHCP', 68: 'DHCP', 80: 'HTTP',
    110: 'Mail', 123: 'Time (NTP)', 137: 'Windows names', 138: 'Windows names', 139: 'File sharing', 143: 'Mail',
    443: 'HTTPS', 445: 'File sharing', 465: 'Mail', 546: 'DHCP', 547: 'DHCP', 554: 'Video (RTSP)', 587: 'Mail',
    853: 'DNS (encrypted)', 993: 'Mail', 995: 'Mail', 1883: 'MQTT', 1900: 'Device search', 3389: 'Remote desktop',
    3702: 'Device search', 5353: 'Device search', 5355: 'Device search', 5900: 'VNC', 8080: 'HTTP', 8883: 'MQTT (encrypted)',
    51820: 'WireGuard',
}
READABLE = {'FTP', 'Telnet', 'HTTP', 'DNS', 'MQTT'}     # others on the way can read it


def dns_names(d):
    """(address, name asked for) pairs from a DNS answer."""
    if len(d) < 12 or not d[2] & 0x80:
        return
    questions, answers = struct.unpack_from('>HH', d, 4)
    pos, labels = 12, []
    if questions != 1:
        return
    while d[pos]:
        if d[pos] & 0xc0:
            return
        labels.append(d[pos + 1:pos + 1 + d[pos]].decode('ascii', 'replace'))
        pos += 1 + d[pos]
    pos += 5
    for _ in range(answers):
        while d[pos] and not d[pos] & 0xc0:
            pos += 1 + d[pos]
        pos += 2 if d[pos] & 0xc0 else 1
        kind, _, _, length = struct.unpack_from('>HHIH', d, pos)
        pos += 10
        if kind in (1, 28) and length == (4 if kind == 1 else 16) and pos + length <= len(d):
            yield str(ipaddress.ip_address(d[pos:pos + length])), '.'.join(labels)
        pos += length


def server_name(d):
    """The name in the first message of an HTTPS connection, or None."""
    if len(d) < 44 or d[0] != 0x16 or d[5] != 1:
        return None
    pos = 43
    pos += 1 + d[pos]
    pos += 2 + struct.unpack_from('>H', d, pos)[0]
    pos += 1 + d[pos]
    pos += 2
    while pos + 4 <= len(d):
        kind, length = struct.unpack_from('>HH', d, pos)
        pos += 4
        if kind == 0:
            size, = struct.unpack_from('>H', d, pos + 3)
            name = d[pos + 5:pos + 5 + size].decode('ascii', 'replace')
            return name if re.fullmatch(r'[\w.-]+', name) else None
        pos += length
    return None


class Traffic:
    def __init__(self):
        self.hosts, self.names, self.kinds = {}, {}, {}
        self.programs = {}          # (protocol, own port, address) -> program
        self.lock = threading.Lock()

    def handle(self, d, size, outgoing, iface, now):
        kind, = struct.unpack_from('>H', d, 12)
        if kind == 0x0806:
            return self.count(iface, 'Address search (ARP)', size)
        if kind == 0x0800:
            start, proto = 14 + (d[14] & 15) * 4, d[23]
            src, dst = d[26:30], d[30:34]
            if struct.unpack_from('>H', d, 20)[0] & 0x1fff:
                proto = -1          # later part of a split packet: no ports
        elif kind == 0x86dd:
            start, proto = 54, d[20]
            src, dst = d[22:38], d[38:54]
            while proto in (0, 43, 60) and start + 8 <= len(d):
                proto, start = d[start], start + 8 + d[start + 1] * 8
        else:
            return self.count(iface, 'Other', size)
        other = str(ipaddress.ip_address(dst if outgoing else src))
        service, own = 'Other', None
        if proto in (6, 17) and start + 8 <= len(d):
            a, b = struct.unpack_from('>HH', d, start)
            own, far = (a, b) if outgoing else (b, a)
            # The other side's port says what it is, unless it connected to us.
            service = PORTS.get(far) or PORTS.get(own) or ('Other TCP' if proto == 6 else 'Other UDP')
            if proto == 17:
                if service == 'HTTPS':
                    service = 'HTTPS (QUIC)'
                elif far == 53 and not outgoing:
                    for address, name in dns_names(d[start + 8:]):
                        self.names[address] = name
            elif far == 443 and outgoing:
                name = server_name(d[start + (d[start + 12] >> 4) * 4:])
                if name:
                    self.names[other] = name
        elif proto in (1, 58):
            service = 'Ping/control'
        self.count(iface, service, size)
        h = self.hosts.get((iface, other))
        if h is None:
            if len(self.hosts) >= MAX_HOSTS:
                del self.hosts[min(self.hosts, key=lambda k: self.hosts[k]['last'])]
            h = self.hosts[iface, other] = {'rx': 0, 'tx': 0, 'services': {}, 'programs': [], 'recent': 0}
        h['tx' if outgoing else 'rx'] += size
        h['services'][service] = h['services'].get(service, 0) + size
        h['recent'] += size
        h['last'] = now
        if own and iface != 'bridge':
            program = self.programs.get(('tcp' if proto == 6 else 'udp', own, other))
            if program and program not in h['programs']:
                h['programs'].append(program)

    def count(self, iface, kind, size):
        self.kinds[iface, kind] = self.kinds.get((iface, kind), 0) + size

    def report(self, now, seconds):
        """Call with the lock held."""
        top = sorted(self.hosts.items(), key=lambda x: -x[1]['rx'] - x[1]['tx'])[:SEND_HOSTS]
        hosts = []
        for (iface, address), h in top:
            hosts.append({
                'iface': iface, 'ip': address, 'name': self.names.get(address), 'rx': h['rx'], 'tx': h['tx'],
                'rate': round(h['recent'] / seconds), 'age': round(now - h['last']), 'place': place(address),
                'programs': h['programs'], 'services': sorted(h['services'], key=lambda s: -h['services'][s])})
        for h in self.hosts.values():
            h['recent'] = 0
        kinds = [{'iface': i, 'name': k, 'bytes': n, 'readable': k in READABLE} for (i, k), n in self.kinds.items()]
        return {'hosts': hosts, 'kinds': kinds}


def place(address):
    a = ipaddress.ip_address(address)
    if a.is_multicast or address == '255.255.255.255':
        return 'group'
    return 'local' if a.is_private or a.is_link_local else 'internet'


def read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def adapters():
    """Label -> port. Real network adapters, not in monitor mode (then the type is 803)."""
    found = {p.split('/')[4]: p.split('/')[4] for p in glob.glob('/sys/class/net/*/device') if read(p[:-6] + 'type') == '1'}
    try:
        with open(BRIDGE_STATE) as f:
            sides = json.load(f)
    except (OSError, ValueError):
        return found
    if sides['device'] in found:
        found.pop(sides['router'], None)
        found['bridge'] = found.pop(sides['device'])
    return found


def find_programs():
    out = subprocess.run(['ss', '-tunapH'], capture_output=True, text=True).stdout
    found = {}
    for line in out.splitlines():
        p = line.split()
        m = re.search(r'\(\("([^"]+)"', line)
        if len(p) > 5 and m:
            far = re.sub(r'%\w+', '', p[5].rsplit(':', 1)[0].strip('[]')).replace('::ffff:', '')
            found[p[0], int(p[4].rsplit(':', 1)[1]), far] = m[1].replace('sshd-session', 'sshd')
    return found


def listen(traffic, name, port, wanted):
    """Until the adapter disappears or gets another role."""
    try:
        s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3))
        s.bind((port, 0))
        s.settimeout(1)
        s.setsockopt(socket.SOL_SOCKET, 33, 4 << 20)    # SO_RCVBUFFORCE
        buf = bytearray(SNAP)
        while wanted.get(name) == port:
            try:
                # MSG_TRUNC: the real size, also when it does not fit.
                size, addr = s.recvfrom_into(buf, SNAP, socket.MSG_TRUNC)
            except socket.timeout:
                continue
            with traffic.lock:
                try:
                    traffic.handle(bytes(buf[:min(size, SNAP)]), size,
                                   (addr[2] == OUTGOING) != (name == 'bridge'), name, time.time())
                except (IndexError, struct.error, ValueError):
                    pass            # damaged or cut off
    except OSError:
        pass


def main():
    traffic, meters, threads, found = Traffic(), {}, {}, {}
    look_at, before = 0, time.time()
    while True:
        now = time.time()
        if now >= look_at:
            look_at = now + LOOK_S
            new = adapters()
            for name in list(meters):
                if found.get(name) != new.get(name):
                    del meters[name]
            found.clear()
            found.update(new)
            for name, port in found.items():
                if name not in meters:
                    meters[name] = {'port': port, 'wifi': os.path.exists('/sys/class/net/%s/phy80211' % port), 'start': None, 'history': collections.deque(maxlen=HISTORY)}
                if (name, port) not in threads or not threads[name, port].is_alive():
                    threads[name, port] = threading.Thread(target=listen, args=(traffic, name, port, found), daemon=True)
                    threads[name, port].start()
            programs = find_programs()
            with traffic.lock:
                traffic.programs = programs
        seconds, before = max(0.2, now - before), now
        shown = []
        for name, m in meters.items():
            base = '/sys/class/net/%s/' % m['port']
            counts = [int(read(base + 'statistics/%s_bytes' % x) or 0) for x in (('tx', 'rx') if name == 'bridge' else ('rx', 'tx'))]
            if m['start'] is None or counts[0] < m['last'][0]:
                m['start'] = m['last'] = counts
            m['history'].append([round((c - l) / seconds) for c, l in zip(counts, m['last'])])
            m['last'] = counts
            shown.append({'name': name, 'port': m['port'], 'wifi': m['wifi'], 'up': read(base + 'operstate') == 'up',
                          'rx': counts[0] - m['start'][0], 'tx': counts[1] - m['start'][1], 'history': list(m['history'])})
        with traffic.lock:
            data = traffic.report(now, seconds)
        print(json.dumps(dict(data, adapters=sorted(shown, key=lambda a: a['name']))), flush=True)
        time.sleep(max(0, 1 - (time.time() - now)))


if __name__ == '__main__':
    main()
