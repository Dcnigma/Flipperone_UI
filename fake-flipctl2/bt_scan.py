"""Bluetooth scanner: one JSON line every half second with the devices nearby.

Started by bluetooth.js. Uses BlueZ, so the controller and other connected
devices keep working. Only listens, except that a classic Bluetooth scan asks
devices in range to say who they are; it never connects to or pairs with one.
Reads addresses from stdin: the device to find, or an empty line for none. The
adapter then skips the other kind of Bluetooth, which else pauses the signal.
bt_makers.tsv: the Bluetooth SIG's company numbers, taken from Wireshark.
"""
import json
import os
import sys
import time

import dbus
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

BLUEZ, DEVICE, ADAPTER = 'org.bluez', 'org.bluez.Device1', 'org.bluez.Adapter1'
OUT_MS, RETRY_S, FORGET_S = 500, 3, 120
SMOOTH = 0.3            # weight of a new reading; the signal jumps a lot

SERVICES = {            # short UUID -> (what the device is, name of the service)
    '180d': ('Heart rate monitor', 'Heart rate'), '1812': ('Keyboard/mouse/remote', 'Input device'),
    '180f': (None, 'Battery level'), '180a': (None, 'Device information'),
    '1816': ('Bike sensor', 'Cycling speed'), '1818': ('Bike sensor', 'Cycling power'),
    '1826': ('Fitness machine', 'Fitness machine'), '181a': ('Sensor', 'Environment sensor'),
    '1809': ('Thermometer', 'Thermometer'), '181d': ('Scale', 'Weight'), '1810': ('Blood pressure meter', 'Blood pressure'),
    '184e': ('Audio', 'LE audio'), '110b': ('Audio', 'Audio receiver'), '110a': (None, 'Audio source'),
    '111e': ('Headset', 'Hands-free'), '1108': ('Headset', 'Headset'), '1124': ('Keyboard/mouse/remote', 'Input device'),
    '1101': (None, 'Serial port'), '1105': (None, 'File transfer'), '1200': (None, 'Device ID'),
    'fe2c': (None, 'Google Fast Pair'), 'fd6f': (None, 'Exposure notification'), 'feaa': ('Beacon', 'Eddystone beacon'),
    'fff6': ('Smart home (Matter)', 'Matter'), 'fe95': (None, 'Xiaomi'), 'fef3': (None, 'Google Nearby'),
    'fd5a': ('Samsung SmartTag', 'SmartTag'), 'feed': ('Tile tracker', 'Tile'), 'feec': ('Tile tracker', 'Tile'),
    'fd84': ('Tile tracker', 'Tile'), 'fcb2': ('Tracker tag', 'Tracker'),
}
TRACKERS = ('fd5a', 'feed', 'feec', 'fd84', 'fcb2')
ICONS = {
    'audio-headset': 'Headset', 'audio-headphones': 'Headphones', 'audio-card': 'Audio', 'input-gaming': 'Game controller',
    'input-keyboard': 'Keyboard', 'input-mouse': 'Mouse', 'input-tablet': 'Tablet pen', 'phone': 'Phone',
    'computer': 'Computer', 'camera-photo': 'Camera', 'camera-video': 'Camera', 'printer': 'Printer',
    'video-display': 'TV/display', 'multimedia-player': 'Media player', 'network-wireless': 'Network device',
}
APPLE = {0x02: 'iBeacon', 0x07: 'AirPods/Beats', 0x09: 'Apple TV/AirPlay'}


def load_makers():
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'bt_makers.tsv'), encoding='utf-8') as f:
        return {int(n): name for n, name in (line.rstrip('\n').split('\t', 1) for line in f if '\t' in line)}


def load_prefixes():
    """First half of a real (not random) address -> maker."""
    try:
        with open('/usr/share/nmap/nmap-mac-prefixes', encoding='utf-8', errors='replace') as f:
            return {p[0]: p[1].strip() for p in (line.split(' ', 1) for line in f) if len(p[0]) == 6 and len(p) == 2}
    except OSError:
        return {}


MAKERS, PREFIXES = load_makers(), load_prefixes()


def short(uuid):
    """'0000180d-0000-1000-8000-00805f9b34fb' -> '180d', None for a maker's own."""
    uuid = str(uuid).lower()
    return uuid[4:8] if uuid.startswith('0000') and uuid.endswith('-0000-1000-8000-00805f9b34fb') else None


def apple_types(data):
    """Apple packs one or more messages as type, length, content."""
    i = 0
    while i + 1 < len(data):
        yield data[i]
        i += 2 + data[i + 1]


def describe(p):
    """What is known about a device from its BlueZ properties."""
    mac, name = str(p['Address']), str(p.get('Name', '')).strip()
    random = p.get('AddressType') == 'random'
    codes = []
    for u in list(p.get('UUIDs', [])) + list(p.get('ServiceData', {})):
        u = short(u)
        if u and u not in codes:
            codes.append(u)
    kind, tracker, maker = None, any(c in TRACKERS for c in codes), ''
    for number, data in p.get('ManufacturerData', {}).items():
        maker = MAKERS.get(int(number), '')
        if number == 0x004C:
            types = list(apple_types(bytes(data)))
            if 0x12 in types:
                # AirTags, but also other makers' tags and Apple devices that are offline.
                kind, tracker = 'Find My device/AirTag', True
            else:
                kind = next((APPLE[t] for t in types if t in APPLE), 'Apple device')
        elif number == 0x0006 and bytes(data)[:1] == b'\x01':
            kind = 'Windows device'
    if not maker and not random:
        maker = PREFIXES.get(mac.replace(':', '')[:6].upper(), '')
    kind = ICONS.get(str(p.get('Icon', ''))) or next((SERVICES[c][0] for c in codes if SERVICES.get(c, (None,))[0]), None) or kind
    return {
        'mac': mac, 'name': name, 'maker': maker, 'kind': kind or '', 'random': random, 'tracker': tracker,
        'paired': bool(p.get('Paired')), 'connected': bool(p.get('Connected')),
        'services': [SERVICES[c][1] for c in codes if c in SERVICES],
    }


class Scan:
    def __init__(self):
        self.bus = dbus.SystemBus()
        self.props, self.seen = {}, {}      # path -> BlueZ properties, path -> signal
        self.adapter = self.error = None
        self.retry_at = 0
        self.transport = 'auto'
        self.bus.add_signal_receiver(self.added, 'InterfacesAdded', 'org.freedesktop.DBus.ObjectManager', BLUEZ)
        self.bus.add_signal_receiver(self.changed, 'PropertiesChanged', 'org.freedesktop.DBus.Properties',
                                     BLUEZ, path_keyword='path')

    def start(self):
        """(Re)starts the scan when it is not running. Another program may be using Bluetooth."""
        self.retry_at = time.time() + RETRY_S
        try:
            objects = dbus.Interface(self.bus.get_object(BLUEZ, '/'), 'org.freedesktop.DBus.ObjectManager').GetManagedObjects()
            adapters = sorted(p for p, i in objects.items() if ADAPTER in i)
            if not adapters:
                self.error = 'No Bluetooth adapter'
                return
            if not objects[adapters[0]][ADAPTER]['Powered']:
                self.error = 'Bluetooth is off'
                return
            for path, interfaces in objects.items():
                self.added(path, interfaces)
            self.filter(adapters[0]).StartDiscovery()
            self.adapter, self.error = adapters[0], None
        except dbus.DBusException as e:
            print(e, file=sys.stderr, flush=True)
            self.error = 'Bluetooth is busy' if 'InProgress' in str(e.get_dbus_name()) else 'Bluetooth scan failed'

    def filter(self, adapter):
        a = dbus.Interface(self.bus.get_object(BLUEZ, adapter), ADAPTER)
        a.SetDiscoveryFilter({'Transport': self.transport, 'DuplicateData': dbus.Boolean(True)})
        return a

    def find(self, mac):
        p = next((p for p in self.props.values() if str(p['Address']) == mac), None)
        # Only classic Bluetooth has a device class.
        transport = 'auto' if p is None or 'Class' in p else 'le'
        if transport == self.transport:
            return
        self.transport = transport
        try:
            if self.adapter:
                self.filter(self.adapter)
        except dbus.DBusException as e:
            print(e, file=sys.stderr, flush=True)

    def added(self, path, interfaces):
        if DEVICE in interfaces:
            self.props[path] = dict(interfaces[DEVICE])
            if 'RSSI' in interfaces[DEVICE]:
                self.heard(path, int(interfaces[DEVICE]['RSSI']))

    def changed(self, interface, values, _gone, path=None):
        if interface == ADAPTER and path == self.adapter and not values.get('Discovering', True):
            self.adapter = None             # stopped by something else: start() tries again
        if interface != DEVICE or path not in self.props:
            return
        self.props[path].update(values)
        if 'RSSI' in values:
            self.heard(path, int(values['RSSI']))
        elif path in self.seen and ('ManufacturerData' in values or 'ServiceData' in values):
            self.seen[path]['last'] = time.time()   # same signal as before

    def heard(self, path, rssi):
        now, s = time.time(), self.seen.get(path)
        if s is None or now - s['last'] > 15:
            self.seen[path] = {'rssi': rssi, 'first': s['first'] if s else now, 'last': now}
        else:
            s['rssi'] += SMOOTH * (rssi - s['rssi'])
            s['last'] = now

    def report(self):
        now, devices = time.time(), []
        if not self.adapter and now > self.retry_at:
            self.start()
        for path, p in list(self.props.items()):
            s, connected = self.seen.get(path), p.get('Connected')
            if s and now - s['last'] > FORGET_S:
                del self.seen[path]
                s = None
            if not s and not connected:
                continue                    # known from before, not here now
            d = describe(p)
            d.update(rssi=round(s['rssi']) if s else None, age=round(now - s['last'], 1) if s else 0,
                     since=round(now - s['first']) if s else None)
            devices.append(d)
        print(json.dumps({'scanning': bool(self.adapter), 'error': self.error, 'devices': devices}), flush=True)
        return True


if __name__ == '__main__':
    DBusGMainLoop(set_as_default=True)
    scan = Scan()
    GLib.timeout_add(OUT_MS, scan.report)

    def command(_source, _condition):
        line = sys.stdin.readline()
        if line:
            scan.find(line.strip())
        return bool(line)
    GLib.io_add_watch(0, GLib.IO_IN | GLib.IO_HUP, command)
    GLib.MainLoop().run()                   # BlueZ ends the scan when this process ends
