"""Runs Wall of Flippers (github.com/K3YOMI/Wall-of-Flippers) without its
terminal screen: same detection, same db/Flipper.json, one JSON line per scan.

Started by wof.js as root, with WoF's own virtualenv and WoF's folder as the
working directory. Only listens: WoF's advertiser and chat are not used.
"""
import json
import os
import shutil
import signal
import sys
from collections import Counter

sys.path.insert(0, os.getcwd())
import utils.wof_cache as cache        # noqa: E402
import utils.wof_library as library    # noqa: E402
from bluepy.btle import Scanner        # noqa: E402

SCAN_SECONDS = 4
DB, BACKUP = 'db/Flipper.json', 'db/Backup.json'


def out(**data):
    print(json.dumps(data), flush=True)


def load():
    """Read the database; fall back to WoF's backup if it is damaged."""
    try:
        with open(DB, encoding='utf-8') as f:
            data = json.load(f)
        shutil.copyfile(DB, BACKUP)
    except ValueError:
        shutil.copyfile(BACKUP, DB)
        with open(DB, encoding='utf-8') as f:
            data = json.load(f)
    return data


def known():
    live = {(f['MAC'], f['Name']) for f in cache.wof_data['live_flippers']}
    return sorted(({
        'name': f['Name'].replace('Flipper ', ''), 'mac': f['MAC'], 'rssi': int(f['RSSI']),
        'color': f.get('Type', 'UNK'), 'detection': f['Detection Type'],
        'first': f['unixFirstSeen'], 'last': f['unixLastSeen'],
        'online': (f['MAC'], f['Name']) in live,
    } for f in load()), key=lambda f: (not f['online'], -f['last']))


def alerts():
    """WoF's two rules: many known spam packets, or one packet from many addresses."""
    d, attack, suspicious = cache.wof_data, None, 0
    if len(d['forbidden_packets_found']) > d['ble_threshold']:
        kinds = Counter(p['Type'] for p in d['forbidden_packets_found'])
        attack = {'type': kinds.most_common(1)[0][0], 'packets': len(d['forbidden_packets_found'])}
    senders = {}
    for p in d['all_packets_found']:
        senders.setdefault(p['PCK'], set()).add(p['MAC'])
    if senders:
        most = max(len(s) for s in senders.values())
        suspicious = most if most > 5 else 0
    return attack, suspicious


def scan(iface):
    for key in ('live_flippers', 'forbidden_packets_found', 'all_packets_found', 'nearbyWof'):
        cache.wof_data[key] = []
    cache.wof_data['base_flippers'] = load()
    devices = list(Scanner(iface).scan(SCAN_SECONDS))
    limited = library.ble2Sort([library.flipper2Validation(d, 'posix') for d in devices])[4]
    attack, suspicious = alerts()
    out(devices=len(devices), flippers=known(), attack=attack, suspicious=suspicious,
        spoofing=bool(limited))


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    library.required2files()
    out(flippers=known())
    adapters = sorted(a for a in os.listdir('/sys/class/bluetooth') if a.startswith('hci') and ':' not in a) \
        if os.path.isdir('/sys/class/bluetooth') else []
    if not adapters:
        out(error='No Bluetooth adapter')
        return
    while True:
        scan(int(adapters[0][3:]))


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        out(error='Bluetooth is off' if 'owered' in str(e) else 'Bluetooth scan failed')
        print(repr(e), file=sys.stderr)
        sys.exit(1)
