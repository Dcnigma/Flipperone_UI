"""Serial ports and ESP32 firmware. Started by serial.js as root.

  serial_ctl.py ports                  JSON list of serial ports
  serial_ctl.py term PORT BAUD         terminal: JSON lines on stdin
                                       ({"send": text}, {"reset": 1}), the port's
                                       output as {"data": text} lines on stdout
  serial_ctl.py check PORT             chip, flash size, MAC and the firmware that
                                       fits it: the newest Marauder builds, and what
                                       lies in a Firmware folder (see FOLDERS)
  serial_ctl.py flash PORT SOURCE DIR [erase]
                                       back up the whole flash to DIR, optionally
                                       erase it, then write SOURCE: marauder:<build>
                                       or file:<path> from check's list

check and flash print one JSON line per step: {"step", "pct", "text"}, then
{"done": {...}} or {"error": text}. Ends on SIGTERM or when stdin closes.
"""
import json
import os
import re
import select
import signal
import subprocess
import sys
import pwd
import struct
import time
import urllib.request

import serial
from serial.tools import list_ports

REPO = 'justcallmekoko/ESP32Marauder'
RAW = 'https://raw.githubusercontent.com/%s/master/FlashFiles/' % REPO
CACHE = '/var/lib/flipper-ui/marauder'
FLASH_BAUD = '460800'
# Debian's esptool lacks the flasher stub (slow, no flash size): pi4/install.sh
# puts the official one in /opt/esptool.
ESPTOOL = '/opt/esptool/bin/esptool.py' if os.path.exists('/opt/esptool/bin/esptool.py') else 'esptool'
# Per chip: the builds that fit a board without its own screen first, the folder
# with the bootloader and partition table, and where the bootloader goes.
# Where the bootloader goes; everything not listed: 0x0.
BOOT_AT = {'ESP32': 0x1000, 'ESP32-S2': 0x1000, 'ESP32-C5': 0x2000, 'ESP32-P4': 0x2000}
# Chip id in an image's extended header.
CHIP_IDS = {0: 'ESP32', 2: 'ESP32-S2', 5: 'ESP32-C3', 9: 'ESP32-S3', 12: 'ESP32-C2', 13: 'ESP32-C6',
            16: 'ESP32-H2', 18: 'ESP32-P4', 23: 'ESP32-C5'}
CHIPS = {
    'ESP32': {'builds': [('esp32_lddb', 'ESP32 without screen'), ('old_hardware', 'Marauder with screen')],
              'files': 'MarauderV4', 'boot': '0x1000'},
    'ESP32-S2': {'builds': [('flipper', 'Flipper Wi-Fi dev board')], 'files': 'FlipperZeroDevBoard', 'boot': '0x1000'},
    'ESP32-S3': {'builds': [('multiboardS3', 'Multiboard S3')], 'files': 'FlipperZeroMultiBoardS3', 'boot': '0x0'},
}


def out(**kw):
    print(json.dumps(kw), flush=True)


def label(p):
    d = p.description if p.description and p.description != 'n/a' else os.path.basename(p.device)
    half = d.split(' - ')
    return half[0] if len(half) == 2 and half[0] == half[1] else d


def ports():
    return [{'port': p.device, 'name': label(p),
             'usb': '%04x:%04x' % (p.vid, p.pid) if p.vid else None, 'maker': p.manufacturer}
            for p in sorted(list_ports.comports(), key=lambda p: p.device)
            if p.vid or re.search(r'tty(AMA|S0)', p.device)]


def valid_port(port):
    if not any(p['port'] == port for p in ports()):
        raise SystemExit(out(error='No such serial port') or 2)


# ── Terminal ──
def reset(s):
    """The boards' usual reset: RTS low then high. Restarts an ESP32 or Arduino."""
    s.dtr = False
    s.rts = True
    time.sleep(0.1)
    s.rts = False


def term(port, baud):
    s = serial.Serial(port, baud, timeout=0)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    reset(s)                            # so it shows what it is and which version
    buf = b''
    while True:
        ready = select.select([s.fileno(), 0], [], [], 0.05)[0]
        if s.fileno() in ready:
            try:
                buf += s.read(4096)
            except serial.SerialException:
                out(error='Device unplugged')
                return
        if buf and (s.fileno() not in ready or len(buf) > 2048):
            out(data=buf.decode('utf8', 'replace'))
            buf = b''
        if 0 in ready:
            line = sys.stdin.readline()
            if not line:
                return
            try:
                cmd = json.loads(line)
            except ValueError:
                continue
            if 'send' in cmd:
                s.write(str(cmd['send']).encode('utf8')[:1024])
            if cmd.get('reset'):
                reset(s)


# ── Firmware ──
def esptool(port, *args, step=None, base=0, part=100):
    """Runs esptool; reports its "(nn %)" progress as base..base+part."""
    p = subprocess.Popen([ESPTOOL, '--port', port, '--baud', FLASH_BAUD] + list(args),
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
    lines, last = [], -1
    buf = ''
    while True:
        c = p.stdout.read(1)
        if not c:
            break
        if c in '\r\n':
            if buf.strip():
                lines.append(buf.strip())
                m = re.search(r'\((\d+) ?%\)', buf)
                if m and step and int(m.group(1)) != last:
                    last = int(m.group(1))
                    out(step=step, pct=base + part * last // 100)
            buf = ''
        else:
            buf += c
    if p.wait():
        tail = [l for l in lines if re.search(r'error|fatal|failed', l, re.I)] or lines[-1:]
        raise RuntimeError((tail[-1] if tail else 'esptool failed')[:90])
    return '\n'.join(lines)


def chip_info(port):
    text = esptool(port, 'flash_id')
    # "ESP32-S3", "ESP32-C3" are other chips; "ESP32-D0WDQ6" is the classic ESP32.
    family = r'(ESP32(?:-(?:S\d|C\d+|H\d+|P\d+))?)'
    chip = re.search(r'Chip is ' + family, text) or re.search(r'Detecting chip type\.*\s*' + family, text)
    size = re.search(r'Detected flash size: (\d+)MB', text)
    macm = re.search(r'MAC: ([0-9a-f:]{17})', text)
    if not chip:
        raise RuntimeError('Not an ESP32, or it does not answer')
    return {'chip': chip.group(1), 'flash': int(size.group(1)) if size else None, 'mac': macm.group(1) if macm else None}


def latest():
    req = urllib.request.Request('https://api.github.com/repos/%s/releases/latest' % REPO,
                                 headers={'User-Agent': 'flipper-ui', 'Accept': 'application/vnd.github+json'})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.load(r)


def asset_for(release, build):
    """The newest file of the release for this build (a release can hold two dates)."""
    found = [a for a in release.get('assets', []) if re.match(r'esp32_marauder_v[\d_]+_\d{8}_%s\.bin$' % re.escape(build), a['name'])]
    return sorted(found, key=lambda a: a['name'])[-1] if found else None


# ── Firmware from folders ──
def user():
    try:
        return pwd.getpwuid(1000)
    except KeyError:
        return None


def folders(backups):
    """~/Firmware of the normal user, a Firmware folder on each USB stick, and the backups."""
    u, found = user(), []
    if u:
        home = os.path.join(u.pw_dir, 'Firmware')
        if not os.path.isdir(home):
            try:
                os.makedirs(home)
                os.chown(home, u.pw_uid, u.pw_gid)
            except OSError:
                pass
        found.append(home)
        media = '/media/' + u.pw_name
        if os.path.isdir(media):
            found += [os.path.join(media, d, n) for d in sorted(os.listdir(media))
                      for n in ('Firmware', 'firmware') if os.path.isdir(os.path.join(media, d, n))]
    found.append(backups)
    return found


def image_chip(data, at):
    """Chip of the image header at `at`, or None if there is none."""
    if len(data) < at + 16 or data[at] != 0xE9:
        return None
    return CHIP_IDS.get(struct.unpack_from('<H', data, at + 12)[0], '?')


def read_head(path):
    with open(path, 'rb') as f:
        return f.read(0x9000)


def analyse_bin(path):
    """A whole-flash image (bootloader + partition table at 0x8000, written at 0x0)
    or an app image (written at 0x10000, keeps the bootloader and partitions)."""
    data, size = read_head(path), os.path.getsize(path)
    if len(data) >= 0x8002 and data[0x8000:0x8002] == b'\xaa\x50':
        chip = next((image_chip(data, at) for at in (0, 0x1000, 0x2000) if image_chip(data, at)), None)
        if chip:
            return {'kind': 'whole flash', 'chip': chip, 'files': [(0, path)], 'size': size}
    if image_chip(data, 0) and size >= 0x10000:
        return {'kind': 'app', 'chip': image_chip(data, 0), 'files': [(0x10000, path)], 'size': size}
    return None


def analyse_dir(path):
    """An ESP-IDF build (flasher_args.json) or an Arduino export (bootloader,
    partitions, boot_app0 and the app)."""
    names = os.listdir(path)
    if 'flasher_args.json' in names:
        with open(os.path.join(path, 'flasher_args.json')) as f:
            fa = json.load(f)
        files = [(int(o, 16), os.path.join(path, n)) for o, n in fa.get('flash_files', {}).items()]
        chip = (fa.get('extra_esptool_args') or {}).get('chip', '')
        chip = re.sub(r'^esp32-?', 'ESP32-', chip.lower()).upper().rstrip('-') if chip else None
        if files and all(os.path.isfile(f) for _, f in files):
            return {'kind': 'build', 'chip': chip or image_chip(read_head(files[0][1]), 0), 'files': sorted(files), 'size': None}
        return None
    boot = [n for n in names if n.endswith('.bootloader.bin') or n == 'bootloader.bin']
    parts = [n for n in names if n.endswith('.partitions.bin') or n in ('partitions.bin', 'partition-table.bin')]
    apps = [n for n in names if n.endswith('.bin') and n not in boot + parts + ['boot_app0.bin'] and 'merged' not in n]
    if len(boot) == 1 and len(parts) == 1 and len(apps) == 1:
        chip = image_chip(read_head(os.path.join(path, boot[0])), 0)
        files = [(BOOT_AT.get(chip, 0), boot[0]), (0x8000, parts[0]), (0x10000, apps[0])]
        if 'boot_app0.bin' in names:
            files.append((0xe000, 'boot_app0.bin'))
        return {'kind': 'build', 'chip': chip, 'files': sorted((o, os.path.join(path, n)) for o, n in files), 'size': None}
    return None


def local_firmware(chip, backups):
    """Everything in the firmware folders that fits this chip."""
    found = []
    for folder in folders(backups):
        try:
            entries = sorted(os.listdir(folder))
        except OSError:
            continue
        for n in entries:
            p = os.path.join(folder, n)
            try:
                a = analyse_dir(p) if os.path.isdir(p) else analyse_bin(p) if n.lower().endswith('.bin') else None
            except (OSError, ValueError):
                a = None
            if a and a['chip'] in (chip, '?', None):
                m = re.match(r'esp32-\w+-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)\d\d\.bin$', n) if folder == backups else None
                if m:
                    name = 'Backup %s-%s-%s %s:%s (whole flash)' % m.groups()
                else:
                    name = '%s (%s%s)' % (n, a['kind'], ', USB' if folder.startswith('/media/') else '')
                found.append({'id': 'file:' + p, 'name': name})
    return found


def resolve(source, info, backups):
    """What to write for a source of check's list: (title, [(offset, path)], esptool mode args)."""
    if source.startswith('marauder:'):
        build = source[9:]
        chip = CHIPS.get(info['chip'])
        if not chip or build not in [b for b, _ in chip['builds']]:
            raise RuntimeError('This build does not fit an %s' % info['chip'])
        out(step='Downloading Marauder', pct=0)
        rel = latest()
        asset = asset_for(rel, build)
        if not asset:
            raise RuntimeError('No %s file in %s' % (build, rel['tag_name']))
        folder = os.path.join(CACHE, chip['files'])
        os.makedirs(folder, exist_ok=True)
        app = download(asset['browser_download_url'], os.path.join(CACHE, asset['name']), asset['size'])
        boot = download(RAW + chip['files'] + '/esp32_marauder.ino.bootloader.bin', os.path.join(folder, 'bootloader.bin'))
        parts = download(RAW + chip['files'] + '/esp32_marauder.ino.partitions.bin', os.path.join(folder, 'partitions.bin'))
        app0 = download(RAW + chip['files'] + '/boot_app0.bin', os.path.join(folder, 'boot_app0.bin'))
        if os.path.getsize(parts) != 3072 or os.path.getsize(app0) != 8192 or os.path.getsize(boot) < 8192:
            raise RuntimeError('Downloaded flash files look wrong')
        files = [(int(chip['boot'], 16), boot), (0x8000, parts), (0xe000, app0), (0x10000, app)]
        return 'Marauder ' + rel['tag_name'], files, ['--flash_mode', 'dio', '--flash_freq', '80m', '--flash_size', 'detect']
    if source.startswith('file:'):
        path = os.path.realpath(source[5:])
        if not any(path.startswith(os.path.realpath(f) + '/') for f in folders(backups)):
            raise RuntimeError('Not in a firmware folder')
        a = analyse_dir(path) if os.path.isdir(path) else analyse_bin(path)
        if not a:
            raise RuntimeError('Not an ESP32 firmware image')
        if a['chip'] not in (info['chip'], '?', None):
            raise RuntimeError('Made for an %s, this is an %s' % (a['chip'], info['chip']))
        if a['size'] and info['flash'] and a['files'][0][0] + a['size'] > info['flash'] * 1024 * 1024:
            raise RuntimeError('Bigger than the board\'s flash')
        # Keep the flash settings each image was built with.
        return os.path.basename(path), a['files'], ['--flash_mode', 'keep', '--flash_freq', 'keep', '--flash_size', 'keep']
    raise RuntimeError('Unknown firmware')


def check(port, backups):
    info = chip_info(port)
    chip = CHIPS.get(info['chip'])
    builds = [{'id': 'marauder:' + b, 'name': 'Marauder: ' + n} for b, n in chip['builds']] if chip else []
    try:
        rel = latest()
        info['latest'] = rel['tag_name']
        builds = [b for b in builds if asset_for(rel, b['id'][9:])]
        for b in builds:
            b['name'] = b['name'].replace('Marauder:', 'Marauder ' + rel['tag_name'] + ':')
    except Exception as e:
        info['latest'], info['offline'] = None, str(e)[:60]
        builds = []
    info['builds'] = builds + local_firmware(info['chip'], backups)
    u = user()
    info['folder'] = '~/Firmware' if u else None
    out(done=info)


def download(url, path, size=None):
    if os.path.exists(path) and (size is None or os.path.getsize(path) == size):
        return path
    req = urllib.request.Request(url, headers={'User-Agent': 'flipper-ui'})
    with urllib.request.urlopen(req, timeout=30) as r, open(path + '.part', 'wb') as f:
        while True:
            b = r.read(65536)
            if not b:
                break
            f.write(b)
    if size is not None and os.path.getsize(path + '.part') != size:
        os.remove(path + '.part')
        raise RuntimeError('Download incomplete: ' + os.path.basename(path))
    os.replace(path + '.part', path)
    return path


def flash(port, source, backups, erase):
    out(step='Checking the board', pct=0)
    info = chip_info(port)
    title, files, mode = resolve(source, info, backups)

    size = (info['flash'] or 4) * 1024 * 1024
    os.makedirs(backups, exist_ok=True)
    backup = os.path.join(backups, 'esp32-%s-%s.bin' % ((info['mac'] or 'unknown').replace(':', ''), time.strftime('%Y%m%d-%H%M%S')))
    out(step='Backing up the old firmware', pct=0, text=backup)
    esptool(port, 'read_flash', '0', hex(size), backup, step='Backing up the old firmware')
    if os.path.getsize(backup) != size:
        raise RuntimeError('Backup incomplete, nothing was written')

    if erase:
        out(step='Erasing the flash', pct=0)
        esptool(port, 'erase_flash')
    out(step='Writing ' + title, pct=0)
    args = []
    for offset, path in files:
        args += [hex(offset), path]
    esptool(port, '--before', 'default_reset', '--after', 'hard_reset', 'write_flash', '-z', *mode, *args,
            step='Writing ' + title)
    out(done={'version': title, 'backup': backup})


def main():
    a = sys.argv[1:]
    if a == ['ports']:
        return print(json.dumps(ports()))
    if len(a) >= 2:
        valid_port(a[1])
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        if a[0] == 'term' and len(a) == 3:
            return term(a[1], int(a[2]))
        if a[0] == 'check' and len(a) == 3:
            return check(a[1], a[2])
        if a[0] == 'flash' and len(a) in (4, 5) and re.match(r'^(marauder:\w+|file:/.+)$', a[2]):
            return flash(a[1], a[2], a[3], a[4:] == ['erase'])
    except (RuntimeError, OSError, ValueError, serial.SerialException) as e:
        msg = str(e)
        if 'Failed to connect' in msg or 'No serial data received' in msg:
            msg = 'No answer: hold BOOT (IO0), tap RESET, then try again'
        return out(error=msg[:90])
    out(error='Usage: see the top of serial_ctl.py')


if __name__ == '__main__':
    main()
