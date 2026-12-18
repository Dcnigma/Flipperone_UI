#!/usr/bin/env python3
"""
Bluetooth devices to use (speaker, mouse, controller, keyboard): pair,
connect, disconnect, forget. Runs while Settings > Bluetooth is open.

Commands come as JSON lines on stdin:
  {"cmd": "power", "on": true}   {"cmd": "search", "on": true}
  {"cmd": "pair" | "connect" | "disconnect" | "forget", "address": "AA:BB:.."}
The state goes to stdout as one JSON line whenever it changes.

Pairing is only accepted for the device the user chose on the screen,
within a minute; other devices that ask are refused.
"""
import json
import re
import sys
import time

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

BLUEZ = 'org.bluez'
ADAPTER = 'org.bluez.Adapter1'
DEVICE = 'org.bluez.Device1'
BATTERY = 'org.bluez.Battery1'
PROPS = 'org.freedesktop.DBus.Properties'
AGENT_PATH = '/flipper/agent'
ADDRESS = re.compile(r'^[0-9A-F]{2}(:[0-9A-F]{2}){5}$')

DBusGMainLoop(set_as_default=True)
bus = dbus.SystemBus()
loop = GLib.MainLoop()

state = {'powered': False, 'searching': False, 'devices': [], 'busy': None, 'passkey': None, 'error': None, 'adapter': True}
wanted = {'address': None, 'until': 0}        # the device the user is pairing


def objects():
    return dbus.Interface(bus.get_object(BLUEZ, '/'), 'org.freedesktop.DBus.ObjectManager').GetManagedObjects()


def adapter_path():
    for path, ifaces in objects().items():
        if ADAPTER in ifaces:
            return path
    return None


def device_path(address):
    for path, ifaces in objects().items():
        d = ifaces.get(DEVICE)
        if d and str(d.get('Address', '')).upper() == address:
            return path
    return None


def kind(icon, cls):
    icon = str(icon or '')
    if icon.startswith('audio') or icon in ('multimedia-player',):
        return 'audio'
    if icon == 'input-mouse' or icon == 'input-tablet':
        return 'mouse'
    if icon == 'input-keyboard':
        return 'keyboard'
    if icon == 'input-gaming':
        return 'gamepad'
    if icon == 'phone':
        return 'phone'
    if icon == 'computer':
        return 'computer'
    return 'other'


def refresh():
    try:
        objs = objects()
    except dbus.DBusException as e:
        state['error'] = 'Bluetooth service not running'
        send()
        return
    ap = None
    devices = []
    for path, ifaces in objs.items():
        if ADAPTER in ifaces and ap is None:
            ap = ifaces[ADAPTER]
        d = ifaces.get(DEVICE)
        if not d:
            continue
        name = d.get('Alias') or d.get('Name')
        paired = bool(d.get('Paired', False))
        # Unnamed devices nearby are mostly beacons, not something to use.
        if not paired and not d.get('Name'):
            continue
        rssi = d.get('RSSI')
        devices.append({
            'address': str(d.get('Address', '')),
            'name': str(name or d.get('Address', '')),
            'kind': kind(d.get('Icon'), d.get('Class')),
            'paired': paired,
            'connected': bool(d.get('Connected', False)),
            'trusted': bool(d.get('Trusted', False)),
            'battery': int(ifaces[BATTERY]['Percentage']) if BATTERY in ifaces else None,
            'rssi': int(rssi) if rssi is not None else None,
        })
    # Paired first (connected on top), then nearby, strongest first.
    devices.sort(key=lambda x: (not x['paired'], not x['connected'], -(x['rssi'] or -999), x['name'].lower()))
    state['adapter'] = ap is not None
    state['powered'] = bool(ap and ap.get('Powered', False))
    state['searching'] = bool(ap and ap.get('Discovering', False))
    state['devices'] = devices
    send()


last = None


def send():
    global last
    line = json.dumps(state, sort_keys=True)
    if line != last:
        last = line
        sys.stdout.write(line + '\n')
        sys.stdout.flush()


def pairable(on):
    try:
        ap = adapter_path()
        if ap:
            dbus.Interface(bus.get_object(BLUEZ, ap), PROPS).Set(ADAPTER, 'Pairable', bool(on))
    except dbus.DBusException:
        pass


def fail(message):
    pairable(False)
    state['busy'] = None
    state['passkey'] = None
    state['error'] = message
    refresh()


def friendly(e):
    name = e.get_dbus_name() if isinstance(e, dbus.DBusException) else ''
    msg = str(e)
    if 'AuthenticationFailed' in name or 'Authentication' in msg:
        return 'Pairing was refused'
    if 'AlreadyExists' in name:
        return None
    if 'InProgress' in name:
        return 'Already busy'
    if 'NotReady' in name:
        return 'Bluetooth is off'
    if 'page-timeout' in msg or 'Timeout' in name or 'NoReply' in name or 'timeout' in msg.lower():
        return 'Device did not answer: is it on and close by?'
    if 'br-connection-profile-unavailable' in msg or 'profile-unavailable' in msg:
        return 'No sound or input support for this device'
    return 'Failed'


class Agent(dbus.service.Object):
    """Answers the questions of pairing, only for the device being paired."""

    def allowed(self, device):
        p = device_path(wanted['address']) if wanted['address'] else None
        return p is not None and str(device) == p and time.time() < wanted['until']

    def check(self, device):
        if not self.allowed(device):
            raise dbus.DBusException('org.bluez.Error.Rejected', 'Not asked for on the screen')

    @dbus.service.method('org.bluez.Agent1', in_signature='', out_signature='')
    def Release(self):
        pass

    @dbus.service.method('org.bluez.Agent1', in_signature='os', out_signature='')
    def AuthorizeService(self, device, uuid):
        # Services of devices that are paired (and so chosen by the user) may connect.
        try:
            props = dbus.Interface(bus.get_object(BLUEZ, device), PROPS)
            if props.Get(DEVICE, 'Paired') or self.allowed(device):
                return
        except dbus.DBusException:
            pass
        raise dbus.DBusException('org.bluez.Error.Rejected', 'Not paired')

    @dbus.service.method('org.bluez.Agent1', in_signature='o', out_signature='s')
    def RequestPinCode(self, device):
        self.check(device)
        return '0000'                   # old devices without a keypad

    @dbus.service.method('org.bluez.Agent1', in_signature='o', out_signature='u')
    def RequestPasskey(self, device):
        self.check(device)
        return dbus.UInt32(0)

    @dbus.service.method('org.bluez.Agent1', in_signature='ouq', out_signature='')
    def DisplayPasskey(self, device, passkey, entered):
        # A keyboard: type this number on it, then Enter.
        if self.allowed(device):
            state['passkey'] = '%06d' % passkey
            send()

    @dbus.service.method('org.bluez.Agent1', in_signature='os', out_signature='')
    def DisplayPinCode(self, device, pincode):
        if self.allowed(device):
            state['passkey'] = str(pincode)
            send()

    @dbus.service.method('org.bluez.Agent1', in_signature='ou', out_signature='')
    def RequestConfirmation(self, device, passkey):
        self.check(device)

    @dbus.service.method('org.bluez.Agent1', in_signature='o', out_signature='')
    def RequestAuthorization(self, device):
        self.check(device)

    @dbus.service.method('org.bluez.Agent1', in_signature='', out_signature='')
    def Cancel(self):
        state['passkey'] = None
        send()


def device(address):
    p = device_path(address)
    if not p:
        raise LookupError
    return bus.get_object(BLUEZ, p)


def connect(address):
    state['busy'] = {'address': address, 'what': 'connecting'}
    state['error'] = None
    send()

    def done():
        state['busy'] = None
        refresh()

    def failed(e):
        m = friendly(e)
        fail(m) if m else done()
    try:
        dbus.Interface(device(address), DEVICE).Connect(reply_handler=done, error_handler=failed, timeout=45)
    except LookupError:
        fail('Device is gone')


def pair(address):
    try:
        obj = device(address)
    except LookupError:
        return fail('Device is gone, search again')
    wanted['address'] = address
    wanted['until'] = time.time() + 60
    state['busy'] = {'address': address, 'what': 'pairing'}
    state['passkey'] = None
    state['error'] = None
    send()
    pairable(True)              # some mice and keyboards connect back while pairing

    def paired():
        wanted['address'] = None
        state['passkey'] = None
        pairable(False)
        try:
            dbus.Interface(obj, PROPS).Set(DEVICE, 'Trusted', True)   # reconnects by itself later
        except dbus.DBusException:
            pass
        connect(address)

    def failed(e):
        wanted['address'] = None
        m = friendly(e)
        if m is None:               # was paired already
            return paired()
        fail(m)
    dbus.Interface(obj, DEVICE).Pair(reply_handler=paired, error_handler=failed, timeout=60)


def command(c):
    cmd = c.get('cmd')
    address = str(c.get('address') or '').upper()
    if cmd in ('pair', 'connect', 'disconnect', 'forget') and not ADDRESS.match(address):
        return fail('Not a device address')
    ap_path = adapter_path()
    if not ap_path:
        return fail('No Bluetooth adapter')
    ap = bus.get_object(BLUEZ, ap_path)
    state['error'] = None
    try:
        if cmd == 'power':
            dbus.Interface(ap, PROPS).Set(ADAPTER, 'Powered', bool(c.get('on')))
        elif cmd == 'search':
            if c.get('on'):
                dbus.Interface(ap, ADAPTER).StartDiscovery()
            else:
                dbus.Interface(ap, ADAPTER).StopDiscovery()
        elif cmd == 'pair':
            return pair(address)
        elif cmd == 'connect':
            return connect(address)
        elif cmd == 'disconnect':
            dbus.Interface(device(address), DEVICE).Disconnect(timeout=15)
        elif cmd == 'forget':
            p = device_path(address)
            if p:
                dbus.Interface(ap, ADAPTER).RemoveDevice(p)
    except LookupError:
        return fail('Device is gone')
    except dbus.DBusException as e:
        m = friendly(e)
        if m and 'InProgress' not in e.get_dbus_name():
            return fail(m)
    refresh()


def read_stdin(source, condition):
    line = sys.stdin.readline()
    if not line:                # the server went away
        loop.quit()
        return False
    try:
        command(json.loads(line))
    except (ValueError, AttributeError):
        pass
    return True


def main():
    agent = Agent(bus, AGENT_PATH)
    manager = dbus.Interface(bus.get_object(BLUEZ, '/org/bluez'), 'org.bluez.AgentManager1')
    try:
        manager.RegisterAgent(AGENT_PATH, 'KeyboardDisplay')
        manager.RequestDefaultAgent(AGENT_PATH)
    except dbus.DBusException:
        pass
    for signal in ('InterfacesAdded', 'InterfacesRemoved'):
        bus.add_signal_receiver(lambda *a: GLib.idle_add(refresh_once), signal, 'org.freedesktop.DBus.ObjectManager')
    bus.add_signal_receiver(lambda *a, **k: GLib.idle_add(refresh_once), 'PropertiesChanged', PROPS, BLUEZ)
    GLib.io_add_watch(sys.stdin, GLib.IO_IN | GLib.IO_HUP, read_stdin)
    GLib.timeout_add_seconds(3, lambda: (refresh(), True)[1])
    refresh()
    try:
        loop.run()
    finally:
        # Leave no search running and no agent behind.
        try:
            ap = adapter_path()
            if ap and state['searching']:
                dbus.Interface(bus.get_object(BLUEZ, ap), ADAPTER).StopDiscovery()
        except dbus.DBusException:
            pass
        pairable(False)
        try:
            manager.UnregisterAgent(AGENT_PATH)
        except dbus.DBusException:
            pass


pending = [False]


def refresh_once():
    # Many signals arrive at once while searching: one refresh for all of them.
    if not pending[0]:
        pending[0] = True
        GLib.timeout_add(150, lambda: (pending.__setitem__(0, False), refresh(), False)[2])
    return False


if __name__ == '__main__':
    import signal
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, lambda: (loop.quit(), False)[1])
    main()
