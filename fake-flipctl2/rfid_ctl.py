#!/usr/bin/env python3
"""RFID: EM4100 125 kHz tags with a Velleman K8019 USB reader (CDC-ACM serial).

Reads the UID of any EM4100 tag on tap, and manages the reader's own stored
card list (up to 250 allowed cards + a mastercard) that drives its relay.

The K8019 speaks a small binary protocol (not text): each packet is
    0x42  <size>  <cmd>  0xff  [data...]
<size> is the length of the whole packet. The reader auto-sends a "card
swiped" packet (cmd 0x01) with the 5-byte UID on every tap, once DTR is up.

stdin, one JSON object per line:
    {"db": true}            read the reader's stored card list
    {"add": "770020a032"}   add a card to the list (10 hex chars / 5 bytes)
    {"remove": "770020a032"} drop a card from the list
    {"clear": true}         empty the list
stdout, one JSON object per line:
    {"type":"reader","name":...,"port":...} / {"type":"noreader"}
    {"type":"tag","uid":"770020a032","kind":"EM4100","bytes":5,"known":bool}
    {"type":"db","master":idx,"cards":["..",..]}
    {"type":"added","ok":bool,"uid":..} / {"type":"removed","ok":bool,"uid":..}
    {"type":"cleared","ok":bool}
    {"type":"error","text":...}
"""
import fcntl, glob, json, os, select, struct, sys, termios, threading, time

VENDOR, PRODUCT = '10cf', '8019'          # Velleman K8019
STX, MARK = 0x42, 0xff
# command bytes (0x01 swipe is what the device really sends; the datasheet's
# 0x07 is the "add card" command sent to it)
C_SWIPE, C_READ_DB, C_XFER_START, C_DB_CARD, C_XFER_DONE = 0x01, 0x02, 0x03, 0x04, 0x05
C_UPDATE_START, C_ADD, C_ADDED, C_UPDATE_END = 0x06, 0x07, 0x08, 0x09
_out_lock = threading.Lock()


def out(**kw):
    try:
        with _out_lock:
            sys.stdout.write(json.dumps(kw) + '\n')
            sys.stdout.flush()
    except BrokenPipeError:
        os._exit(0)


def find_port():
    """The /dev/ttyACM* whose USB ids are the Velleman K8019, or None."""
    for dev in sorted(glob.glob('/dev/ttyACM*')):
        base = os.path.basename(dev)
        syspath = '/sys/class/tty/%s/device' % base
        # walk up the USB device tree looking for idVendor/idProduct
        try:
            p = os.path.realpath(syspath)
        except OSError:
            continue
        for _ in range(6):
            try:
                with open(os.path.join(p, 'idVendor')) as f:
                    v = f.read().strip()
                with open(os.path.join(p, 'idProduct')) as f:
                    pr = f.read().strip()
                if v == VENDOR and pr == PRODUCT:
                    return dev
                break
            except OSError:
                p = os.path.dirname(p)
    return None


def open_port(dev):
    fd = os.open(dev, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    a = termios.tcgetattr(fd)
    a[0] = 0; a[1] = 0
    a[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
    a[3] = 0
    a[4] = termios.B9600; a[5] = termios.B9600
    a[6][termios.VMIN] = 0; a[6][termios.VTIME] = 0
    termios.tcsetattr(fd, termios.TCSANOW, a)
    # raise DTR + RTS; the K8019 only sends once DTR is up
    fcntl.ioctl(fd, termios.TIOCMBIS, struct.pack('I', 0x002 | 0x004))
    return fd


def packet(cmd, data=b''):
    return bytes([STX, 4 + len(data), cmd, MARK]) + bytes(data)


def unhex(uid):
    try:
        b = bytes.fromhex(uid)
        return b if len(b) == 5 else None
    except ValueError:
        return None


class Frames(object):
    """Collects bytes and yields (cmd, data) for each 42 <size> <cmd> ff ... packet."""
    def __init__(self):
        self.buf = b''

    def feed(self, chunk):
        self.buf += chunk
        while True:
            i = self.buf.find(bytes([STX]))
            if i < 0:
                self.buf = b''; return
            if len(self.buf) - i < 4:
                self.buf = self.buf[i:]; return
            size = self.buf[i + 1]
            if self.buf[i + 3] != MARK or size < 4 or size > 32:
                self.buf = self.buf[i + 1:]; continue        # resync
            if len(self.buf) - i < size:
                self.buf = self.buf[i:]; return               # wait for the rest
            yield self.buf[i + 2], self.buf[i + 4:i + size]
            self.buf = self.buf[i + size:]


def main():
    fd, frames = None, Frames()
    port = last_port = None
    db_cards, master, reading = [], 0, None     # reading: list being filled by a DB read

    while True:
        port = find_port()
        if port != last_port:
            if fd is not None:
                try: os.close(fd)
                except OSError: pass
                fd = None
            if port:
                try:
                    fd = open_port(port)
                    frames = Frames()
                    out(type='reader', name='Velleman K8019', port=port)
                    time.sleep(0.1); os.write(fd, packet(C_READ_DB))   # so 'known' is set
                except OSError as e:
                    out(type='error', text='Cannot open %s: %s' % (port, e))
                    port = None
            if not port:
                out(type='noreader')
            last_port = port

        waits = [sys.stdin] + ([fd] if fd is not None else [])
        ready, _, _ = select.select(waits, [], [], 0.4)

        if fd is not None and fd in ready:
            try:
                chunk = os.read(fd, 256)
            except (BlockingIOError, OSError):
                chunk = b''
            if chunk:
                for cmd, data in frames.feed(chunk):
                    if cmd == C_SWIPE and len(data) >= 5:
                        uid = data[:5].hex()
                        out(type='tag', uid=uid, kind='EM4100', bytes=5, known=uid in db_cards)
                    elif cmd == C_XFER_START:
                        reading = []; master = data[0] if data else 0
                    elif cmd == C_DB_CARD and reading is not None and len(data) >= 5:
                        reading.append(data[:5].hex())
                    elif cmd == C_XFER_DONE and reading is not None:
                        db_cards = reading; reading = None
                        out(type='db', master=master, cards=db_cards)

        if sys.stdin in ready:
            line = sys.stdin.readline()
            if not line:
                return
            try:
                c = json.loads(line)
            except ValueError:
                continue
            if fd is None:
                out(type='error', text='No reader connected.')
                continue
            if c.get('db'):
                os.write(fd, packet(C_READ_DB))
            elif c.get('add'):
                b = unhex(c['add'])
                if not b:
                    out(type='added', ok=False, uid=c.get('add'))
                else:
                    # The K8019 only persists cards written inside an update
                    # transaction, so rewrite the list with the new card added.
                    uid = b.hex()
                    newlist = db_cards + ([uid] if uid not in db_cards else [])
                    _rewrite(fd, master, newlist)
                    out(type='added', ok=True, uid=uid)
                    time.sleep(0.1); os.write(fd, packet(C_READ_DB))      # refresh
            elif c.get('remove'):
                b = unhex(c['remove'])
                if not b or b.hex() not in db_cards:
                    out(type='removed', ok=False, uid=c.get('remove'))
                else:
                    keep = [x for x in db_cards if x != b.hex()]
                    _rewrite(fd, master, keep)
                    out(type='removed', ok=True, uid=b.hex())
                    time.sleep(0.1); os.write(fd, packet(C_READ_DB))
            elif c.get('clear'):
                _rewrite(fd, master, [])
                out(type='cleared', ok=True)
                time.sleep(0.1); os.write(fd, packet(C_READ_DB))


def _rewrite(fd, master, cards):
    """Clear the list and write `cards` back (the K8019 has no single-delete)."""
    os.write(fd, packet(C_UPDATE_START, bytes([master & 0xff])))
    time.sleep(0.05)
    for uid in cards:
        b = unhex(uid)
        if b:
            os.write(fd, packet(C_ADD, b)); time.sleep(0.05)
    os.write(fd, packet(C_UPDATE_END))


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
