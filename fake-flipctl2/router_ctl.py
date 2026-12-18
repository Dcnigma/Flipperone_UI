"""Router mode: shares this device's internet with its own network: a Wi-Fi
access point and chosen Ethernet ports (say the TV on the USB adapter), all in
one bridge, frt0, with DHCP and NAT. DNS for that network comes from Pi-hole
(which asks Unbound), else from a small dnsmasq that asks Unbound.

Started by router.js as root. Reads its settings as one JSON line on stdin,
prints one JSON line per second, and undoes everything on SIGTERM or when stdin
closes. `router_ctl.py clean` only undoes.

The Pi has one Wi-Fi chip. Its access point (fap0) runs beside the Wi-Fi
connection (wlan0), which only works on the channel wlan0 uses: when wlan0
moves, the access point follows.
"""
import json
import os
import re
import select
import signal
import subprocess
import sys
import time

from bridge_ctl import NOT_PORTS, driver, ipv6, read, run

LAN, AP, STA = 'frt0', 'fap0', 'wlan0'
NET = '10.77.0'
ADDR = NET + '.1'
RUN_DIR = '/run/flipper-router'
NETWORKD = '/run/systemd/network/05-flipper-router.network'     # gone after a reboot
NM_NOTE = '# NetworkManager had: '
NFT_TABLE = 'flipper_router'
MAX_CLIENTS = 30


def ip_json(*args):
    try:
        return json.loads(run('ip', '-j', *args).stdout or '[]')
    except ValueError:
        return []


def must(*command):
    r = run(*command)
    if r.returncode:
        raise OSError(r.stderr.strip() or ' '.join(command))


def active(service):
    return run('systemctl', 'is-active', '--quiet', service).returncode == 0


def write(path, text, mode=0o644):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, 'w') as f:
        f.write(text)


def log(name):
    """A fresh log file for a helper program: a pipe nobody reads would fill up and stop it."""
    return open(os.open('%s/%s.log' % (RUN_DIR, name), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w')


def is_port(name):
    return (re.match(r'^(eth|en)[\w.-]*$', name) and os.path.exists('/sys/class/net/%s/device' % name)
            and not os.path.exists('/sys/class/net/%s/phy80211' % name) and driver(name) not in NOT_PORTS)


def uplink():
    """The adapter with this device's best default route, not our own network."""
    routes = [r for r in ip_json('route', 'show', 'default') if r.get('dev') not in (LAN, AP) and 'dev' in r]
    routes.sort(key=lambda r: r.get('metric', 0))
    return routes[0]['dev'] if routes else None


def station_channel():
    """wlan0's channel and frequency, or None when it is not connected."""
    out = run('iw', 'dev', STA, 'info').stdout
    m = re.search(r'channel (\d+) \((\d+) MHz\)', out)
    return (int(m.group(1)), int(m.group(2))) if m and 'ssid' in out else None


class Router:
    def __init__(self, settings):
        self.s = settings
        self.ports = []                 # Ethernet ports in our network now
        self.hostapd = self.dnsmasq = self.iperf = None
        self.channel = None             # (channel, MHz) the access point runs on
        self.ap_error = None
        self.ap_tries = 0
        self.ap_started = 0
        self.born = time.time()
        self.dns = ''
        self.up = False

    # ── Making it ──
    def make(self):
        os.makedirs(RUN_DIR, mode=0o700, exist_ok=True)
        if not os.path.exists(RUN_DIR + '/forward'):
            write(RUN_DIR + '/forward', read('/proc/sys/net/ipv4/ip_forward') or '0')
        run('ip', 'link', 'del', LAN)
        must('ip', 'link', 'add', LAN, 'type', 'bridge', 'stp_state', '0', 'mcast_snooping', '0')
        must('ip', 'addr', 'add', ADDR + '/24', 'dev', LAN)
        ipv6(LAN, False)                # clients get IPv4 only, and reach this device only as below
        must('ip', 'link', 'set', LAN, 'up')
        self.unmanage()
        self.nat(True)
        self.up = True
        self.start_dhcp()
        if self.s.get('wifi', True) and not self.station_wait():
            self.start_ap()
        if os.path.exists('/usr/bin/iperf3'):
            # Speed tests from the devices in our network, as on Flipper One's router target.
            self.iperf = subprocess.Popen(['iperf3', '-s', '-B', ADDR], stdin=subprocess.DEVNULL,
                                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                          preexec_fn=lambda: (os.setgid(65534), os.setuid(65534)))

    def unmanage(self):
        """NetworkManager and networkd must leave our ports and access point alone."""
        names = [AP] + self.wanted_ports()
        states = dict(l.split(':', 1) for l in run('nmcli', '-t', '-f', 'DEVICE,STATE', 'device').stdout.splitlines() if ':' in l)
        old = read(NETWORKD)
        nm = old.split('\n')[0].replace(NM_NOTE, '').split() if old else []
        nm += [p for p in names if states.get(p, 'unmanaged') != 'unmanaged' and p not in nm]
        os.makedirs(os.path.dirname(NETWORKD), exist_ok=True)
        write(NETWORKD, '%s%s\n[Match]\nName=%s\n\n[Link]\nUnmanaged=yes\n' % (NM_NOTE, ' '.join(nm), ' '.join(names)))
        run('networkctl', 'reload')
        for p in names:
            if p in states:
                run('nmcli', 'device', 'set', p, 'managed', 'no')

    def wanted_ports(self):
        up = uplink()
        return [p for p in self.s.get('ports', []) if is_port(p) and p != up]

    def watch_ports(self):
        """Adds chosen ports that are plugged in later; unplugged ones leave by themselves."""
        self.ports = [p for p in self.ports if os.path.exists('/sys/class/net/%s/brport' % p)]
        for p in self.wanted_ports():
            if p not in self.ports:
                if read(NETWORKD) is None or p not in read(NETWORKD).split('Name=')[1].split('\n')[0].split():
                    self.unmanage()
                run('ip', 'addr', 'flush', 'dev', p)
                ipv6(p, False)
                if run('ip', 'link', 'set', p, 'master', LAN).returncode == 0:
                    run('ip', 'link', 'set', p, 'up')
                    self.ports.append(p)
                    # A device plugged in before may have given up asking for an
                    # address: resetting the link, as if replugged, makes it ask again.
                    if read('/sys/class/net/%s/carrier' % p) == '1':
                        run('ethtool', '-r', p)

    def nat(self, on):
        run('nft', 'delete', 'table', 'ip', NFT_TABLE)
        if not on:
            return
        rules = '''
table ip %(t)s {
    chain postrouting {
        type nat hook postrouting priority srcnat; policy accept;
        ip saddr %(net)s.0/24 oifname != "%(lan)s" masquerade
    }
    chain input {
        type filter hook input priority filter; policy accept;
        iifname "%(lan)s" udp dport { 53, 67 } accept
        iifname "%(lan)s" tcp dport { 53, 5201 } accept
        iifname "%(lan)s" icmp type { echo-request } accept
        iifname "%(lan)s" ct state established,related accept
        iifname "%(lan)s" drop
    }
    chain forward {
        type filter hook forward priority filter; policy accept;
        iifname "%(lan)s" tcp flags syn tcp option maxseg size set rt mtu
        iifname "%(lan)s" accept
        oifname "%(lan)s" ct state established,related accept
        oifname "%(lan)s" drop
    }
}
''' % {'t': NFT_TABLE, 'net': NET, 'lan': LAN}
        r = subprocess.run(['nft', '-f', '-'], input=rules, capture_output=True, text=True)
        if r.returncode:
            raise OSError('nftables: ' + r.stderr.strip()[:60])
        with open('/proc/sys/net/ipv4/ip_forward', 'w') as f:
            f.write('1')

    def start_dhcp(self):
        pihole = active('pihole-FTL')
        args = ['dnsmasq', '--keep-in-foreground', '--conf-file=/dev/null', '--interface=' + LAN,
                '--bind-interfaces', '--except-interface=lo', '--dhcp-authoritative',
                '--dhcp-range=%s.50,%s.199,255.255.255.0,12h' % (NET, NET),
                '--dhcp-option=option:router,' + ADDR, '--dhcp-option=option:dns-server,' + ADDR,
                '--dhcp-leasefile=' + RUN_DIR + '/leases', '--quiet-dhcp']
        if pihole:
            args.append('--port=0')                 # Pi-hole answers names
        elif active('unbound'):
            args += ['--no-resolv', '--server=127.0.0.1#5335']
        self.dns = 'Pi-hole' if pihole else 'Unbound' if active('unbound') else 'dnsmasq'
        with log('dnsmasq') as out:
            self.dnsmasq = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=out)

    # ── Access point ──
    def country(self):
        c = str(self.s.get('country') or '').upper()
        return c if re.match(r'^[A-Z]{2}$', c) and c != 'EU' else None

    def start_ap(self):
        self.stop_ap()
        self.ap_tries += 1
        self.ap_started = time.time()
        here = station_channel()
        channel, mhz = here or (6, 2437)
        if 5260 <= mhz <= 5720:
            self.ap_error = 'Home Wi-Fi is on a radar channel (%d)' % channel
            return
        country = self.country()
        if mhz > 5000 and not country:
            self.ap_error = 'Set the Wi-Fi country in Setup'
            return
        if not os.path.exists('/sys/class/net/' + AP):
            mac = (read('/sys/class/net/%s/address' % STA) or '02:00:00:00:00:00').split(':')
            mac[0] = '%02x' % (int(mac[0], 16) | 2)         # made-up address, the chip needs its own
            mac[5] = '%02x' % ((int(mac[5], 16) + 1) & 255)
            r = run('iw', 'dev', STA, 'interface', 'add', AP, 'type', '__ap', 'addr', ':'.join(mac))
            if r.returncode:
                self.ap_error = 'No access point: ' + r.stderr.strip()[:40]
                return
            run('nmcli', 'device', 'set', AP, 'managed', 'no')
        conf = [
            'interface=' + AP, 'bridge=' + LAN, 'driver=nl80211', 'ssid=' + self.s['ssid'],
            'hw_mode=' + ('a' if mhz > 5000 else 'g'), 'channel=%d' % channel,
            'ieee80211n=1', 'wmm_enabled=1', 'auth_algs=1', 'ignore_broadcast_ssid=0',
            'wpa=2', 'wpa_key_mgmt=WPA-PSK', 'rsn_pairwise=CCMP', 'wpa_passphrase=' + self.s['password'],
            'ctrl_interface=' + RUN_DIR + '/hostapd',
        ]
        if country:
            conf += ['country_code=' + country, 'ieee80211d=1']
        write(RUN_DIR + '/hostapd.conf', '\n'.join(conf) + '\n', 0o600)
        with log('hostapd') as out:
            self.hostapd = subprocess.Popen(['hostapd', RUN_DIR + '/hostapd.conf'], stdin=subprocess.DEVNULL,
                                            stdout=out, stderr=subprocess.STDOUT)
        self.channel = (channel, mhz)
        self.ap_error = None

    def station_wait(self):
        """Just after power-on wlan0 may still be joining its network. An access
        point started now would take another channel and keep it from joining."""
        if station_channel() or time.time() - self.born > 25:
            return False
        states = dict(l.split(':', 1) for l in run('nmcli', '-t', '-f', 'DEVICE,STATE', 'device').stdout.splitlines() if ':' in l)
        return states.get(STA, 'unavailable') not in ('unavailable', 'unmanaged')

    def stop_ap(self):
        if self.hostapd:
            self.hostapd.terminate()
            try:
                self.hostapd.wait(5)
            except subprocess.TimeoutExpired:
                self.hostapd.kill()
            self.hostapd = None

    def watch_ap(self):
        if not self.s.get('wifi', True):
            return
        now = time.time()
        if self.hostapd and self.hostapd.poll() is not None:
            lines = [l for l in (read(RUN_DIR + '/hostapd.log') or '').splitlines()
                     if l.strip() and not re.search(r'deinit|DISABLED|TERMINATING', l)]
            self.hostapd = None
            self.ap_error = 'Access point failed' + (': ' + lines[-1][:40] if lines else '')
            print('\n'.join(lines[-5:]), file=sys.stderr)
        if self.hostapd and now - self.ap_started > 60:
            self.ap_tries = 0               # ran fine for a while
        here = station_channel()
        moved = here and self.channel and here[0] != self.channel[0]
        # Follow wlan0 to its new channel; after a failure try again twice, 10 s apart.
        if moved:
            self.ap_tries = 0
            self.start_ap()
        elif (not self.hostapd and self.ap_tries < 3 and now - self.ap_started > 10
              and not self.ap_error_final() and not self.station_wait()):
            self.start_ap()

    def ap_error_final(self):
        return self.ap_error and ('radar' in self.ap_error or 'country' in self.ap_error)

    # ── State ──
    def clients(self):
        now, out = time.time(), {}
        for line in (read(RUN_DIR + '/leases') or '').splitlines():
            f = line.split()
            if len(f) >= 4:
                out[f[1].lower()] = {'mac': f[1].lower(), 'ip': f[2], 'name': '' if f[3] == '*' else f[3][:24]}
        sides = {}
        for e in json.loads(run('bridge', '-j', 'fdb', 'show', 'br', LAN).stdout or '[]'):
            if e.get('state') != 'permanent' and e.get('ifname') and 'mac' in e:
                sides[e['mac'].lower()] = e['ifname']
        for n in ip_json('neigh', 'show', 'dev', LAN):
            if 'lladdr' in n and '.' in n.get('dst', '') and n.get('state', ['?'])[0] != 'FAILED':
                c = out.setdefault(n['lladdr'].lower(), {'mac': n['lladdr'].lower(), 'name': ''})
                c['ip'] = n['dst']
        stations = re.findall(r'Station ([0-9a-f:]{17})', run('iw', 'dev', AP, 'station', 'dump').stdout) if self.hostapd else []
        result = []
        for mac, c in out.items():
            via = 'Wi-Fi' if mac in stations else sides.get(mac)
            if via == AP:
                via = 'Wi-Fi'
            c.update(via=via or '', online=bool(via))
            result.append(c)
        result.sort(key=lambda c: (not c['online'], c.get('ip', '')))
        return result[:MAX_CLIENTS]

    def report(self):
        up = uplink()
        wifi = {'on': bool(self.s.get('wifi', True)), 'ssid': self.s['ssid'], 'error': self.ap_error,
                'running': bool(self.hostapd and time.time() - self.ap_started > 3)}
        if self.channel:
            wifi.update(channel=self.channel[0], band='5 GHz' if self.channel[1] > 5000 else '2.4 GHz')
        ports = [{'name': p, 'link': read('/sys/class/net/%s/carrier' % p) == '1',
                  'speed': max(0, int(read('/sys/class/net/%s/speed' % p) or 0))} for p in self.wanted_ports()]
        return {'state': 'on', 'address': ADDR, 'uplink': up, 'wifi': wifi, 'ports': ports,
                'clients': self.clients(), 'dns': self.dns, 'iperf': bool(self.iperf)}

    def loop(self):
        self.make()
        while True:
            self.watch_ports()
            self.watch_ap()
            if self.dnsmasq.poll() is not None:
                raise OSError('DHCP failed: ' + ((read(RUN_DIR + '/dnsmasq.log') or 'stopped').splitlines() or ['stopped'])[-1][:50])
            print(json.dumps(self.report()), flush=True)
            if 0 in select.select([0], [], [], 1)[0] and not os.read(0, 64):
                return

    def end(self):
        self.stop_ap()
        for p in (self.dnsmasq, self.iperf):
            if p and p.poll() is None:
                p.terminate()
        restore()


def restore():
    run('nft', 'delete', 'table', 'ip', NFT_TABLE)
    forward = read(RUN_DIR + '/forward')
    if forward in ('0', '1'):
        with open('/proc/sys/net/ipv4/ip_forward', 'w') as f:
            f.write(forward)
    run('pkill', '-f', 'hostapd ' + RUN_DIR + '/hostapd.conf')
    run('pkill', '-f', 'dnsmasq.*--interface=' + LAN)
    run('pkill', '-f', 'iperf3 -s -B ' + ADDR)
    note = read(NETWORKD)
    names = note.split('Name=')[1].split('\n')[0].split() if note and 'Name=' in note else []
    run('iw', 'dev', AP, 'del')
    run('ip', 'link', 'set', LAN, 'down')
    run('ip', 'link', 'del', LAN)
    for p in names:
        if p != AP:
            ipv6(p, True)
    if note is not None:
        nm = note.split('\n')[0].replace(NM_NOTE, '').split()
        os.remove(NETWORKD)
        run('networkctl', 'reload')
        for p in names:
            if p == AP:
                continue
            if p in nm:
                run('nmcli', 'device', 'set', p, 'managed', 'yes')
            else:
                run('networkctl', 'reconfigure', p)
    for f in ('hostapd.conf', 'hostapd.log', 'dnsmasq.log', 'leases', 'forward'):
        try:
            os.remove(RUN_DIR + '/' + f)
        except OSError:
            pass


def main():
    if sys.argv[1:] == ['clean']:
        restore()
        return
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        settings = json.loads(sys.stdin.readline())
    except ValueError:
        settings = None
    if not settings or not settings.get('ssid') or len(settings.get('password') or '') < 8:
        print(json.dumps({'state': 'failed', 'error': 'Bad settings'}), flush=True)
        return
    router = Router(settings)
    try:
        router.loop()
    except OSError as e:
        print(json.dumps({'state': 'failed', 'error': str(e)[:80]}), flush=True)
        print(repr(e), file=sys.stderr)
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        router.end()


if __name__ == '__main__':
    main()
