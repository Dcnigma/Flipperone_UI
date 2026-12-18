"""Network bridge: passes everything between the two Ethernet ports, so this
device can sit unseen between the router and, say, a TV. Started by bridge.js
as root; prints one JSON line per second. Ends on SIGTERM or when stdin closes
and then puts the ports back to normal use. `bridge_ctl.py clean` only does that.

A bridge between two ports of the same network makes traffic circle for ever
and takes the whole network down. So:
  - test frames go out of each port all the time; one coming back in on the
    other port means a loop. The bridge is then not made, or removed at once.
  - STP is on: a port passes nothing until FORWARD_S * 2 seconds after its
    cable is plugged in, which gives the test frames the time to find a loop.
"""
import ctypes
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

BRIDGE, STATE = 'fbr0', '/run/flipper-bridge.json'      # STATE is read by traffic_mon.py
NETWORKD = '/run/systemd/network/05-flipper-bridge.network'     # gone after a reboot
NM_NOTE = '# NetworkManager had: '                         # to give back only those
PROBE_TYPE, PROBE_S = 0x88b5, 0.25                      # type reserved for experiments
CLEAR_S = 3                                             # no loop for this long: safe
FORWARD_S = 2                                           # the lowest the kernel takes
OUTGOING = 4
MAX_DEVICES = 20


def run(*command):
    return subprocess.run(command, capture_output=True, text=True)


def ip_json(*args):
    try:
        return json.loads(run('ip', '-j', *args).stdout or '[]')
    except ValueError:
        return []


def read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


# Phones and modems that share internet look like Ethernet too, but are not ports.
NOT_PORTS = ('ipheth', 'rndis_host', 'qmi_wwan', 'cdc_mbim', 'huawei_cdc_ncm')


def driver(name):
    return os.path.basename(os.path.realpath('/sys/class/net/%s/device/driver' % name))


def find_ports():
    """The two ports chosen on the screen (BRIDGE_USE), else the first two real Ethernet adapters."""
    if os.environ.get('BRIDGE_PORTS'):                  # for tests
        names = os.environ['BRIDGE_PORTS'].split(',')
        return [n for n in names if os.path.exists('/sys/class/net/' + n)]
    if os.environ.get('BRIDGE_USE'):
        names = [n for n in os.environ['BRIDGE_USE'].split(',') if re.match(r'^(eth|en)[\w.-]*$', n)][:2]
        return [n for n in names if os.path.exists('/sys/class/net/%s/device' % n) and driver(n) not in NOT_PORTS]
    return sorted(p.split('/')[4] for p in glob.glob('/sys/class/net/*/device')
                  if read(p[:-6] + 'type') == '1' and not os.path.exists(p[:-6] + 'phy80211')
                  and re.match(r'(eth|en)', p.split('/')[4]) and driver(p.split('/')[4]) not in NOT_PORTS)[:2]


def listener(port):
    """Socket that gets only test frames and ARP, also from a port of a bridge."""
    s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, 0)
    code = struct.pack('=' + 'HBBI' * 5, 0x28, 0, 0, 12,             # load the frame type
                       0x15, 1, 0, PROBE_TYPE, 0x15, 0, 1, 0x0806,
                       0x06, 0, 0, 256, 0x06, 0, 0, 0)          # take it, or not
    buf = ctypes.create_string_buffer(code)
    s.setsockopt(socket.SOL_SOCKET, 26, struct.pack('HL', 5, ctypes.addressof(buf)))    # SO_ATTACH_FILTER
    s.bind((port, 3))
    s.setblocking(False)
    return s


def mac(b):
    return ':'.join('%02x' % x for x in b)


class Bridge:
    def __init__(self):
        self.id = os.urandom(8)
        self.sockets = {}
        self.up, self.error, self.clear_since, self.looped = False, None, None, 0
        self.gateways, self.gateway_macs = set(), set()
        self.router, self.devices = None, {}
        self.nudge = False              # reset the link to the device once

    # ── Ports and loops ──
    def watch(self, ports):
        for port in [p for p in self.sockets if p not in ports]:
            self.sockets.pop(port).close()
        for port in ports:
            if port not in self.sockets:
                run('ip', 'link', 'set', port, 'up')
                self.sockets[port] = listener(port)
                self.clear_since = None

    def probe(self):
        for port, s in self.sockets.items():
            source = bytes.fromhex((read('/sys/class/net/%s/address' % port) or '00' * 6).replace(':', ''))
            try:
                s.send(b'\xff' * 6 + source + struct.pack('>H', PROBE_TYPE) + self.id + port.encode().ljust(40, b'\0'))
            except OSError:
                pass                    # no cable

    def receive(self, port, now):
        for _ in range(100):
            try:
                d, addr = self.sockets[port].recvfrom(256)
            except BlockingIOError:
                return
            except OSError:             # adapter unplugged
                self.sockets.pop(port).close()
                return
            if addr[2] == OUTGOING:
                continue
            if struct.unpack_from('>H', d, 12)[0] == PROBE_TYPE:
                if d[14:22] == self.id and d[22:62].rstrip(b'\0').decode() != port:
                    self.looped, self.clear_since = now, None
                    if self.up:
                        self.remove()
            elif len(d) >= 42:
                self.arp(port, mac(d[22:28]), socket.inet_ntoa(d[28:32]), now)

    def arp(self, port, address, ip, now):
        if address in self.gateway_macs or ip in self.gateways:
            self.gateway_macs.add(address)
            self.set_router(port)
        if ip != '0.0.0.0' and not ip.startswith('169.254.') and (ip in self.devices or len(self.devices) < 200):
            self.devices[ip] = {'port': port, 'mac': address, 'seen': now}

    # ── Which side is the router? ──
    def learn_gateways(self):
        for r in ip_json('route', 'show', 'default'):
            if 'gateway' in r:
                self.gateways.add(r['gateway'])
                if r.get('dev') in self.sockets and not self.up:
                    self.router = self.router or r['dev']
        for n in ip_json('neigh'):
            if n.get('dst') in self.gateways and 'lladdr' in n:
                self.gateway_macs.add(n['lladdr'])

    def set_router(self, port):
        if self.router != port:
            self.router = port
            self.write()

    def learn_sides(self):
        """The bridge remembers behind which port it saw each address."""
        out = run('bridge', '-j', 'fdb', 'show', 'br', BRIDGE).stdout
        for e in json.loads(out or '[]'):
            if e.get('mac') in self.gateway_macs and e.get('state') != 'permanent' and e.get('ifname') in self.sockets:
                self.set_router(e['ifname'])

    # ── Making and removing the bridge ──
    def make(self):
        ports = list(self.sockets)
        self.learn_gateways()
        if not os.environ.get('BRIDGE_PORTS'):
            # Nobody else may use the ports: they would fetch an address for them.
            states = dict(l.split(':', 1) for l in run('nmcli', '-t', '-f', 'DEVICE,STATE', 'device').stdout.splitlines() if ':' in l)
            nm = [p for p in ports if states.get(p, 'unmanaged') != 'unmanaged']
            os.makedirs(os.path.dirname(NETWORKD), exist_ok=True)
            with open(NETWORKD, 'w') as f:
                f.write('%s%s\n[Match]\nName=%s\n\n[Link]\nUnmanaged=yes\n' % (NM_NOTE, ' '.join(nm), ' '.join(ports)))
            run('networkctl', 'reload')
            for p in nm:
                run('nmcli', 'device', 'set', p, 'managed', 'no')
        self.must('ip', 'link', 'add', BRIDGE, 'type', 'bridge', 'stp_state', '1', 'forward_delay', str(FORWARD_S * 100),
                  'hello_time', '100', 'max_age', '600', 'mcast_snooping', '0')
        for p in ports:
            run('ip', 'addr', 'flush', 'dev', p)
            ipv6(p, False)
            self.must('ip', 'link', 'set', p, 'master', BRIDGE)
            run('ip', 'link', 'set', p, 'up')
        ipv6(BRIDGE, False)
        # Never answer address questions on the bridge: the router would then
        # send this device's Wi-Fi traffic down the bridge cable.
        try:
            with open('/proc/sys/net/ipv4/conf/%s/arp_ignore' % BRIDGE, 'w') as f:
                f.write('8')
        except OSError:
            pass
        self.must('ip', 'link', 'set', BRIDGE, 'up')
        self.up, self.error = True, None
        self.router = self.router or ports[0]
        self.nudge = True
        self.write()

    def wake_device(self):
        """A device that was plugged in before the bridge was on got no address and
        may have given up. Resetting its link, as if replugged, makes it ask again."""
        device = next((p for p in self.sockets if p != self.router), None)
        if read('/sys/class/net/%s/brport/state' % self.router) != '3' or not device:
            return
        self.nudge = False
        if read('/sys/class/net/%s/carrier' % device) == '1':
            run('ethtool', '-r', device)

    def must(self, *command):
        r = run(*command)
        if r.returncode:
            raise OSError(r.stderr.strip() or ' '.join(command))

    def write(self):
        if not self.up:
            return
        other = next((p for p in self.sockets if p != self.router), None)
        with open(STATE + '.new', 'w') as f:
            json.dump({'router': self.router, 'device': other}, f)
        os.replace(STATE + '.new', STATE)

    def remove(self):
        self.up = False
        restore(list(self.sockets) or find_ports())

    # ── State ──
    def report(self, ports, now):
        info = [{
            'name': p, 'link': read('/sys/class/net/%s/carrier' % p) == '1',
            'speed': max(0, int(read('/sys/class/net/%s/speed' % p) or 0)),
            'passing': self.up and read('/sys/class/net/%s/brport/state' % p) == '3',
            'router': self.up and p == self.router,
        } for p in ports]
        state = 'missing' if len(ports) < 2 else 'on' if self.up else 'loop' if now - self.looped < CLEAR_S else 'checking'
        devices = [dict(ip=ip, mac=d['mac'], age=round(now - d['seen'])) for ip, d in self.devices.items()
                   if self.up and d['port'] != self.router and now - d['seen'] < 600]
        return {'state': state, 'error': self.error, 'ports': info,
                'devices': sorted(devices, key=lambda d: d['age'])[:MAX_DEVICES]}

    def loop(self):
        probe_at = report_at = 0
        while True:
            now = time.time()
            if now >= probe_at:
                probe_at = now + PROBE_S
                self.probe()
            if now >= report_at:
                report_at = now + 1
                ports = find_ports()
                if self.up and len(ports) < 2:
                    self.remove()
                self.watch(ports)
                if self.up:
                    self.learn_sides()
                    if self.nudge:
                        self.wake_device()
                print(json.dumps(self.report(ports, now)), flush=True)
            if len(self.sockets) == 2 and not self.up and now >= self.looped + CLEAR_S:
                self.clear_since = self.clear_since or now
                if now - self.clear_since > CLEAR_S:
                    self.devices.clear()
                    self.router = None
                    self.make()
            ready = select.select(list(self.sockets.values()) + [0], [], [], max(0, probe_at - time.time()))[0]
            if 0 in ready and not os.read(0, 64):
                return
            for port in [p for p, s in self.sockets.items() if s in ready]:
                if port in self.sockets:
                    self.receive(port, time.time())


def ipv6(port, on):
    """Off: this device gets no address of its own on the bridge."""
    try:
        with open('/proc/sys/net/ipv6/conf/%s/disable_ipv6' % port, 'w') as f:
            f.write('0' if on else '1')
    except OSError:
        pass


def restore(ports):
    run('ip', 'link', 'set', BRIDGE, 'down')
    run('ip', 'link', 'del', BRIDGE)
    if os.path.exists(STATE):
        os.remove(STATE)
    for p in ports:
        ipv6(p, True)
    if os.environ.get('BRIDGE_PORTS'):
        return
    note = read(NETWORKD)
    if note is not None:
        nm = note.split('\n')[0].replace(NM_NOTE, '').split()
        os.remove(NETWORKD)
        run('networkctl', 'reload')
        for p in ports:
            if p in nm:
                run('nmcli', 'device', 'set', p, 'managed', 'yes')
            else:
                run('networkctl', 'reconfigure', p)


def main():
    if sys.argv[1:] == ['clean']:
        restore(find_ports())
        return
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    bridge = Bridge()
    try:
        bridge.loop()
    except OSError as e:
        print(json.dumps({'state': 'failed', 'error': str(e)[:80], 'ports': [], 'devices': []}), flush=True)
        print(repr(e), file=sys.stderr)
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        if os.path.exists('/sys/class/net/' + BRIDGE) or os.path.exists(NETWORKD):
            restore(list(bridge.sockets) or find_ports())


if __name__ == '__main__':
    main()
