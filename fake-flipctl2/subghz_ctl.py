#!/usr/bin/env python3
"""Sub-GHz with a CC1101 on the Pi's SPI bus: receive only, never transmits.

Wiring (pi4 README): CC1101 on SPI0 CE1 (/dev/spidev0.1), GDO0 on GPIO25.

  subghz_ctl.py analyzer        sweep common frequencies, report the strongest
  subghz_ctl.py read <MHz>      receive OOK there, decode bursts with rtl_433

Writes one JSON object per line on stdout:
  {"type":"error","text":...}               no chip, missing tool, ...
  {"type":"ready","version":20,...}         chip found and set up
  {"type":"sweep","rssi":[...],"peak":{...}} analyzer: one pass over FREQS
  {"type":"level","rssi":-84.5,"floor":-90} read: about 10 times a second
  {"type":"signal","decoded":{...}|null,"code":...,"pulses":n,...} read: a burst
"""
import json, os, re, subprocess, sys, tempfile, threading, time

SPI_BUS, SPI_CS, GDO0 = 0, 1, 25
XTAL = 26e6

# The Flipper Zero's frequency analyzer list. The module's antenna network is
# made for 433 MHz, so other bands are much less sensitive.
FREQS = [300.00, 302.757, 303.875, 304.25, 307.00, 307.50, 307.80, 309.00,
         310.00, 312.00, 312.10, 313.00, 313.85, 314.00, 314.35, 314.98,
         315.00, 318.00, 330.00, 345.00, 348.00, 387.00, 390.00, 418.00,
         430.00, 431.00, 431.50, 433.075, 433.22, 433.42, 433.657, 433.889,
         433.92, 434.075, 434.177, 434.19, 434.39, 434.42, 434.62, 434.775,
         438.90, 440.175, 464.00, 779.00, 868.35, 868.40, 868.80, 868.95,
         906.40, 915.00, 925.00, 928.00]

# OOK, 650 kHz receive bandwidth, data straight out on GDO0 (asynchronous
# serial mode): the Flipper Zero's "AM650" preset.
OOK_650 = [
    (0x02, 0x0D),  # IOCFG0: GDO0 = async serial data out
    (0x03, 0x07),  # FIFOTHR
    (0x08, 0x32),  # PKTCTRL0: async serial, infinite length
    (0x0B, 0x06),  # FSCTRL1: IF
    (0x10, 0x17),  # MDMCFG4: RX bandwidth 650 kHz
    (0x11, 0x32),  # MDMCFG3
    (0x12, 0x30),  # MDMCFG2: ASK/OOK, no sync word
    (0x13, 0x00), (0x14, 0x00),
    (0x15, 0x47),  # DEVIATN
    (0x18, 0x18),  # MCSM0: calibrate when going IDLE -> RX
    (0x19, 0x18),  # FOCCFG
    (0x1B, 0x07),  # AGCCTRL2
    (0x1C, 0x00),  # AGCCTRL1
    (0x1D, 0x91),  # AGCCTRL0
    (0x20, 0xFB),  # WORCTRL
    (0x21, 0xB6),  # FREND1
    (0x22, 0x11),  # FREND0
    (0x23, 0xE9), (0x24, 0x2A), (0x25, 0x00), (0x26, 0x1F),  # FSCAL3..0
    (0x2C, 0x81), (0x2D, 0x35), (0x2E, 0x09),               # TEST2..0
]
SRES, SRX, SIDLE, STX = 0x30, 0x34, 0x36, 0x35

# Sending: only in the EU's 433 MHz band for short range devices, where
# 10 mW is allowed; this sends at about +5 dBm (3 mW). No 315 MHz.
TX_BANDS = [(433.05, 434.79)]
TX_PA = 0x84            # PATABLE value for about +5 dBm at 433 MHz
TX_MAX_US = 5_000_000   # at most 5 s of signal per send


def out(**kw):
    try:
        sys.stdout.write(json.dumps(kw) + '\n')
        sys.stdout.flush()
    except BrokenPipeError:
        os._exit(0)          # the server stopped listening


class CC1101:
    def __init__(self):
        import spidev
        self.spi = spidev.SpiDev()
        self.spi.open(SPI_BUS, SPI_CS)
        self.spi.max_speed_hz = 2000000
        self.spi.mode = 0
        self.lock = threading.Lock()
        self.strobe(SRES)
        time.sleep(0.01)
        self.version = self.status(0x31)

    def strobe(self, s):
        with self.lock:
            self.spi.xfer2([s])

    def write(self, addr, val):
        with self.lock:
            self.spi.xfer2([addr, val])

    def status(self, addr):
        with self.lock:
            return self.spi.xfer2([addr | 0xC0, 0])[1]

    def burst(self, addr, vals):
        with self.lock:
            self.spi.xfer2([addr | 0x40] + list(vals))

    def setup_ook(self):
        self.strobe(SIDLE)
        for a, v in OOK_650:
            self.write(a, v)

    def tune(self, mhz):
        """Go to mhz and start receiving (calibrates on the way)."""
        f = int(round(mhz * 1e6 / XTAL * 65536))
        self.strobe(SIDLE)
        self.write(0x0D, (f >> 16) & 0xFF)
        self.write(0x0E, (f >> 8) & 0xFF)
        self.write(0x0F, f & 0xFF)
        self.strobe(SRX)

    def rssi(self):
        v = self.status(0x34)
        return (v - 256 if v > 127 else v) / 2.0 - 74

    def close(self):
        try:
            self.strobe(SIDLE)
            self.spi.close()
        except Exception:
            pass


def open_chip():
    try:
        chip = CC1101()
    except Exception as e:
        out(type='error', text='No SPI: %s' % e)
        sys.exit(1)
    if chip.version not in (0x04, 0x14):
        out(type='error', text='CC1101 not found, check the wiring')
        sys.exit(1)
    chip.setup_ook()
    return chip


# ── Frequency analyzer ───────────────────────────────────────────────
def analyzer():
    chip = open_chip()
    out(type='ready', version=chip.version, freqs=FREQS)
    floor = None
    try:
        while True:
            levels = []
            for mhz in FREQS:
                chip.tune(mhz)
                time.sleep(0.0015)
                levels.append(round(chip.rssi(), 1))
            srt = sorted(levels)
            med = srt[len(srt) // 2]
            floor = med if floor is None else floor * 0.9 + med * 0.1
            best = max(range(len(levels)), key=lambda i: levels[i])
            peak = None
            if levels[best] > floor + 12:
                # Close in on it with a narrow (58 kHz) receive filter, like
                # the Flipper Zero: +-300 kHz in 10 kHz steps. With the wide
                # filter the top is flat and lands tens of kHz off.
                chip.strobe(SIDLE)
                chip.write(0x10, 0xF7)
                fine = []
                for k in range(-30, 31):
                    m = FREQS[best] + k * 0.01
                    chip.tune(m)
                    time.sleep(0.0012)
                    fine.append((chip.rssi(), m))
                chip.strobe(SIDLE)
                chip.write(0x10, 0x17)
                r, m = max(fine)
                peak = {'mhz': round(m, 3), 'rssi': round(r, 1)}
            out(type='sweep', rssi=levels, floor=round(floor, 1), peak=peak)
    finally:
        chip.close()


# ── Waterfall ────────────────────────────────────────────────────────
# 433.020-434.820 MHz: 433.42, 433.92 and 434.42 fall on the grid.
WF_START, WF_STEP, WF_N = 433.020, 0.025, 73


def waterfall():
    """Sweep the 433 MHz band again and again with a narrow (58 kHz)
    filter: one RSSI per 25 kHz, about 7 sweeps a second. Two readings
    per point, the higher one: a remote sends in pulses, one reading
    often falls between them."""
    chip = open_chip()
    chip.strobe(SIDLE)
    chip.write(0x10, 0xF7)
    out(type='ready', version=chip.version, start=WF_START, step=WF_STEP, n=WF_N)
    floor = None
    try:
        while True:
            levels = []
            for i in range(WF_N):
                chip.tune(WF_START + i * WF_STEP)
                time.sleep(0.0012)
                a = chip.rssi()
                time.sleep(0.0004)
                levels.append(round(max(a, chip.rssi()), 1))
            med = sorted(levels)[WF_N // 2]
            floor = med if floor is None else floor * 0.9 + med * 0.1
            out(type='sweep', rssi=levels, floor=round(floor, 1))
    finally:
        chip.close()


# ── Signature of a saved .sub ────────────────────────────────────────
def sub_signature(path):
    """Decode a Flipper RAW .sub file as read() decodes a live burst, so
    Alerts can compare the two. Prints {mhz, decoded | code, ...}."""
    mhz, vals, preset = None, [], ''
    with open(path) as f:
        for line in f:
            if line.startswith('Preset:'):
                preset = line.split(':', 1)[1].strip()
            elif line.startswith('Frequency:'):
                mhz = int(line.split(':', 1)[1]) / 1e6
            elif line.startswith('RAW_Data:'):
                vals += [int(v) for v in line.split(':', 1)[1].split()]
    if not mhz or len(vals) < 16:
        out(type='error', text='Not a RAW .sub file')
        return
    # Same-sign neighbours belong together; then (on, off) pairs.
    merged = []
    for v in vals:
        if merged and (v > 0) == (merged[-1] > 0):
            merged[-1] += v
        else:
            merged.append(v)
    pulses, hi = [], None
    for v in merged:
        if v > 0:
            hi = v
        elif hi is not None:
            pulses.append((hi, -v))
            hi = None
    if hi is not None:
        pulses.append((hi, 10000))
    out(type='signature', mhz=round(mhz, 3), preset=preset, **decode(pulses, mhz))


# ── Send a saved .sub ────────────────────────────────────────────────
def read_sub(path):
    """(MHz, preset, [durations]) of a Flipper RAW .sub: positive = on."""
    mhz, vals, preset = None, [], ''
    with open(path) as f:
        for line in f:
            if line.startswith('Preset:'):
                preset = line.split(':', 1)[1].strip()
            elif line.startswith('Frequency:'):
                mhz = int(line.split(':', 1)[1]) / 1e6
            elif line.startswith('RAW_Data:'):
                vals += [int(v) for v in line.split(':', 1)[1].split()]
    return mhz, preset, vals


def send(path):
    """Transmit a RAW .sub once, like the Flipper Zero's Send: the CC1101
    in asynchronous OOK transmit, GDO0 driven from here with the timings."""
    mhz, preset, vals = read_sub(path)
    if not mhz or len(vals) < 2:
        out(type='error', text='Not a RAW .sub file'); return
    if not any(lo <= mhz <= hi for lo, hi in TX_BANDS):
        out(type='error', text='Not allowed to send on %.2f MHz here' % mhz); return
    if re.search(r'FSK|MSK|FM', preset or '', re.I):
        out(type='error', text='FM signals cannot be sent yet'); return
    total = sum(abs(v) for v in vals)
    if total > TX_MAX_US:
        out(type='error', text='Too long to send (%.1f s)' % (total / 1e6)); return
    tx = tx_open(mhz)
    if not tx:
        return
    try:
        late = tx_play(tx, vals)
    finally:
        tx_close(tx)
    out(type='sent', mhz=round(mhz, 3), ms=round(total / 1000), late_us=late)


def tx_open(mhz):
    """The CC1101 ready to send OOK on mhz, GDO0 ours: (chip, req) or None."""
    try:
        import gpiod
        from gpiod.line import Direction, Value
    except Exception as e:
        out(type='error', text='No gpiod: %s' % e); return None
    chip = open_chip()
    chip.write(0x02, 0x2F)              # IOCFG0: GDO0 is our input now
    chip.burst(0x3E, [0x00, TX_PA])     # PATABLE: off, on (FREND0 PA index 1)
    f = int(round(mhz * 1e6 / XTAL * 65536))
    chip.strobe(SIDLE)
    chip.write(0x0D, (f >> 16) & 0xFF)
    chip.write(0x0E, (f >> 8) & 0xFF)
    chip.write(0x0F, f & 0xFF)
    req = gpiod.request_lines('/dev/gpiochip0', consumer='subghz-tx',
                              config={GDO0: gpiod.LineSettings(direction=Direction.OUTPUT,
                                                               output_value=Value.INACTIVE)})
    try:
        os.sched_setaffinity(0, {3})    # one core for exact timing
    except Exception:
        pass
    return chip, req


def tx_play(tx, vals):
    """Send durations (us, positive = on). Real-time priority and no garbage
    collection while it plays. Returns how late an edge was at most (us)."""
    import gc
    from gpiod.line import Value
    chip, req = tx
    try:
        os.sched_setscheduler(0, os.SCHED_FIFO, os.sched_param(50))
    except Exception:
        pass
    gc.disable()
    late = 0
    try:
        chip.strobe(STX)
        time.sleep(0.001)               # calibrate and settle
        t = time.perf_counter_ns()
        for v in vals:
            req.set_value(GDO0, Value.ACTIVE if v > 0 else Value.INACTIVE)
            t += abs(v) * 1000
            while True:
                now = time.perf_counter_ns()
                if now >= t:
                    break
            late = max(late, (now - t) // 1000)
        req.set_value(GDO0, Value.INACTIVE)
    finally:
        gc.enable()
        try:
            os.sched_setscheduler(0, os.SCHED_OTHER, os.sched_param(0))
        except Exception:
            pass
        chip.strobe(SIDLE)
    return late


def tx_close(tx):
    chip, req = tx
    chip.strobe(SIDLE)
    req.release()
    chip.close()


# ── Chat with a Flipper Zero (its "subghz chat <Hz>") ─────────────────
# The Flipper Zero's SubGhzTxRxWorker: preset GFSK 9.99 kb (registers as
# in its firmware, lib/subghz/devices/cc1101_configs.c), variable length
# packets with CRC, at most 60 bytes each. On top of the chip's defaults
# after a reset, like the Flipper loads it.
CHAT_REGS = [
    (0x02, 0x06),  # IOCFG0: asserts at sync word, deasserts at packet end
    (0x03, 0x47),  # FIFOTHR
    (0x08, 0x05),  # PKTCTRL0: CRC, variable length
    (0x0B, 0x06),  # FSCTRL1
    (0x04, 0x46), (0x05, 0x4C),  # SYNC1, SYNC0: "FL"
    (0x09, 0x00), (0x06, 0x00),  # ADDR, PKTLEN
    (0x10, 0xC8), (0x11, 0x93),  # MDMCFG4/3: 9.99 kbaud
    (0x12, 0x12),  # MDMCFG2: GFSK, 16/16 sync bits
    (0x15, 0x34),  # DEVIATN: 19 kHz
    (0x18, 0x18),  # MCSM0: calibrate from IDLE
    (0x19, 0x16),  # FOCCFG
    (0x1B, 0x43), (0x1C, 0x40), (0x1D, 0x91),  # AGCCTRL2..0
    (0x20, 0xFB),  # WORCTRL
]
CHAT_PA = 0x84          # +5 dBm (the Flipper sends +10)
CHAT_MAX = 60           # bytes per packet, as the Flipper
SFRX, SFTX = 0x3A, 0x3B
ANSI = re.compile(r'\x1b\[[0-9;]*[A-Za-z]')


def chat(mhz, name):
    """Talk with Flipper Zeros running "subghz chat <Hz>". stdin: one JSON
    object per line, {"send": text}. stdout: {"type":"rx","text":...} per
    line received (colour codes removed), {"type":"tx","ok":...}."""
    if not any(lo <= mhz <= hi for lo, hi in TX_BANDS):
        out(type='error', text='Not allowed to send on %.2f MHz here' % mhz); return
    import select, signal

    def stop(*a):
        raise KeyboardInterrupt         # so "left chat" still goes out
    signal.signal(signal.SIGTERM, stop)
    chip = open_chip()                  # reset: the chip's defaults
    chip.strobe(SRES)
    time.sleep(0.01)
    for a, v in CHAT_REGS:
        chip.write(a, v)
    chip.burst(0x3E, [CHAT_PA])         # PATABLE[0]: FREND0 default uses index 0
    f = int(round(mhz * 1e6 / XTAL * 65536))
    chip.write(0x0D, (f >> 16) & 0xFF)
    chip.write(0x0E, (f >> 8) & 0xFF)
    chip.write(0x0F, f & 0xFF)

    def rx_on():
        chip.strobe(SIDLE)
        chip.strobe(SFRX)
        chip.strobe(SRX)

    def rxbytes():
        # Read twice until equal: the datasheet's advice for live counters.
        while True:
            a, b = chip.status(0x3B), chip.status(0x3B)
            if a == b:
                return a

    def send_line(text):
        data = text.encode('utf-8')
        ok = True
        for i in range(0, len(data), CHAT_MAX):
            part = data[i:i + CHAT_MAX]
            chip.strobe(SIDLE)
            chip.strobe(SFTX)
            chip.burst(0x3F, [len(part)] + list(part))   # length byte, then data
            chip.strobe(STX)
            t = time.monotonic() + 0.5
            while time.monotonic() < t:
                if chip.status(0x35) & 0x1F == 0x01:      # MARCSTATE IDLE: sent
                    break
                time.sleep(0.002)
            else:
                ok = False
            time.sleep(0.02)
        rx_on()
        out(type='tx', ok=ok)

    rx_on()
    out(type='ready', version=chip.version, mhz=mhz)
    who = '\x1b[0;33m%s\x1b[0m: ' % name
    send_line('\x1b[0;34m%s joined chat.\x1b[0m\r\n' % name)
    pending, buf = b'', b''
    try:
        while True:
            r, _, _ = select.select([sys.stdin], [], [], 0.005)
            if r:
                chunk = os.read(sys.stdin.fileno(), 4096)
                if not chunk:
                    break
                buf += chunk
                while b'\n' in buf:
                    line, buf = buf.split(b'\n', 1)
                    try:
                        m = json.loads(line)
                    except Exception:
                        continue
                    if isinstance(m.get('send'), str) and m['send'].strip():
                        send_line(who + m['send'].strip() + '\r\n')
            n = rxbytes()
            if n & 0x80:                                  # overflow
                rx_on()
                continue
            if n:
                # A whole packet: length, data, then 2 status bytes (RSSI, LQI|CRC_OK).
                with chip.lock:
                    size = chip.spi.xfer2([0xBF, 0])[1]   # one byte from the RX FIFO
                if size < 1 or size > 61:
                    rx_on()
                    continue
                t = time.monotonic() + 0.3
                while rxbytes() & 0x7F < size + 2 and time.monotonic() < t:
                    time.sleep(0.002)
                with chip.lock:
                    got = chip.spi.xfer2([0xFF] + [0] * (size + 2))[1:]
                data, rssi_raw, lqi = bytes(got[:size]), got[size], got[size + 1]
                rx_on()
                if not lqi & 0x80:
                    continue                              # CRC wrong
                rssi = (rssi_raw - 256 if rssi_raw > 127 else rssi_raw) / 2.0 - 74
                pending += data
                while b'\n' in pending:
                    line, pending = pending.split(b'\n', 1)
                    text = ANSI.sub('', line.decode('utf-8', 'replace')).strip()
                    if text:
                        out(type='rx', text=text, rssi=round(rssi, 1))
            else:
                time.sleep(0.003)
    finally:
        try:
            send_line('\x1b[0;31m%s left chat.\x1b[0m\r\n' % name)
        except Exception:
            pass
        chip.close()


# ── Test signal (Signal test > Send) ─────────────────────────────────
BEACON_TE = 350                 # us, Princeton (PT2262) timing unit
BEACON_PERIOD = 2.0             # s; 3 frames of 45 ms = 6.7 % of the time


def princeton(key, bits=24):
    """One Princeton frame: 1 = 3 on 1 off, 0 = 1 on 3 off, then sync."""
    te, vals = BEACON_TE, []
    for i in range(bits - 1, -1, -1):
        vals += [3 * te, -te] if (key >> i) & 1 else [te, -3 * te]
    return vals + [te, -31 * te]


def beacon(mhz):
    """Every 2 s three frames of key F1A0nn, nn counting up: read it with a
    Flipper Zero (Princeton) to see strength and missed ones."""
    if not any(lo <= mhz <= hi for lo, hi in TX_BANDS):
        out(type='error', text='Not allowed to send on %.2f MHz here' % mhz); return
    tx = tx_open(mhz)
    if not tx:
        return
    out(type='ready', version=tx[0].version, mhz=mhz)
    n = 0
    try:
        while True:
            start = time.monotonic()
            key = 0xF1A000 | (n & 0xFF)
            late = tx_play(tx, princeton(key) * 3)
            out(type='beacon', n=n, key='%06X' % key, late_us=late)
            n += 1
            time.sleep(max(0.0, BEACON_PERIOD - (time.monotonic() - start)))
    finally:
        tx_close(tx)


# ── Read ─────────────────────────────────────────────────────────────
def to_ook(pulses, mhz):
    lines = ['%d %d' % pg for pg in pulses]
    return (';pulse data\n;version 1\n;timescale 1us\n;freq1 %d\n;ook %d pulses\n%s\n;end\n'
            % (int(mhz * 1e6), len(lines), '\n'.join(lines)))


def rtl433(path, extra=()):
    try:
        r = subprocess.run(['rtl_433', '-r', path, '-F', 'json'] + list(extra),
                           capture_output=True, text=True, timeout=15)
    except Exception:
        return [], ''
    found = []
    for line in r.stdout.splitlines():
        line = line.strip()
        if line.startswith('{'):
            try:
                found.append(json.loads(line))
            except ValueError:
                pass
    return found, r.stdout + r.stderr


# Signals rtl_433 does not know, by a piece of their bit pattern:
# (name, flex decoder, hex that must be in a row).
KNOWN = [
    # Tesla charge port opener (public: TeslaChargeDoorOpener), 400 us PCM.
    # rtl_433 alone calls it an Oregon Scientific CM180i.
    ('Tesla charge port', 'n=Tesla,m=OOK_PCM,s=400,l=400,r=10000', '8acb32cccccb4d2d4ad34cab4b'),
]


def split_repeats(pulses):
    """A burst sent with "hold to repeat" is the same frame many times over,
    with a longer pause between them. Returns (one frame, how many)."""
    gaps = sorted(g for _, g in pulses[:-1])
    if len(gaps) < 16:
        return pulses, 1
    limit = max(gaps[len(gaps) // 2] * 4, 2000)
    frames, cur = [], []
    for hi, gap in pulses:
        cur.append((hi, gap))
        if gap > limit:
            frames.append(cur)
            cur = []
    if cur:
        frames.append(cur)
    frames = [f for f in frames if len(f) >= 8]
    if len(frames) < 2:
        return pulses, 1
    # The most common frame length is the real frame; take one from the middle.
    sizes = {}
    for f in frames:
        sizes[len(f)] = sizes.get(len(f), 0) + 1
    n = max(sizes, key=lambda k: (sizes[k], k))
    same = [f for f in frames if len(f) == n]
    frame = list(same[len(same) // 2])
    frame[-1] = (frame[-1][0], 10000)
    return frame, len(same)


def decode(pulses, mhz):
    """Known extras, then rtl_433's own decoders on the whole burst; else its
    pulse analyzer and a flex decoder on one repeat."""
    fd, path = tempfile.mkstemp(suffix='.ook')
    try:
        with os.fdopen(fd, 'w') as f:
            f.write(to_ook(pulses, mhz))
        for name, spec, pattern in KNOWN:
            found, _ = rtl433(path, ['-R', '0', '-X', spec])
            rows = [r for d in found for r in d.get('rows', [])]
            hits = [r for r in rows if pattern in (r.get('data') or '')]
            if hits:
                return {'decoded': {'model': name, 'repeats': len(hits)}}
        found, _ = rtl433(path)
        if found:
            return {'decoded': found[0]}
        frame, repeats = split_repeats(pulses)
        with open(path, 'w') as f:
            f.write(to_ook(frame, mhz))
        _, text = rtl433(path, ['-A'])
        mod = re.search(r'Guessing modulation: (.+)', text)
        flex = re.search(r"-X '([^']+)'", text)
        res = {'decoded': None, 'modulation': mod.group(1).strip() if mod else None,
               'repeats': repeats}
        if flex:
            spec = re.sub(r'^n=[^,]*', 'n=Unknown', flex.group(1))
            m = dict(kv.split('=', 1) for kv in spec.split(',') if '=' in kv)
            res['timing'] = {k: int(float(m[k])) for k in ('s', 'l') if k in m}
            found, _ = rtl433(path, ['-R', '0', '-X', spec])
            if found and found[0].get('rows'):
                rows = [r for r in found[0]['rows'] if r.get('len')]
                if rows:
                    best = max(rows, key=lambda r: r['len'])
                    res['code'] = best.get('data')
                    res['bits'] = best.get('len')
                    res['rows'] = len(rows)
        return res
    finally:
        os.unlink(path)


def read(mhzs):
    """Receive and decode. mhzs: one frequency, or several to hop between
    (like the Flipper Zero's Hopping): a few ms on each, measuring only the
    signal strength; when one has a signal it stays there for the rest of
    the press (remotes repeat their frame for up to a second) and a moment
    after, then hops on."""
    if not isinstance(mhzs, list):
        mhzs = [mhzs]
    mhz = mhzs[0]
    try:
        import gpiod
        from gpiod.line import Edge, Bias
    except Exception as e:
        out(type='error', text='No gpiod: %s' % e)
        sys.exit(1)
    if subprocess.run(['which', 'rtl_433'], capture_output=True).returncode:
        out(type='error', text='Install the rtl-433 package')
        sys.exit(1)
    chip = open_chip()
    chip.tune(mhz)
    out(type='ready', version=chip.version, mhz=mhz, mhzs=mhzs)

    req = gpiod.request_lines('/dev/gpiochip0', consumer='subghz',
                              event_buffer_size=4096,
                              config={GDO0: gpiod.LineSettings(edge_detection=Edge.BOTH,
                                                               bias=Bias.PULL_DOWN)})
    lock = threading.Lock()
    edges = []          # (t_ns, rising)
    hop = len(mhzs) > 1
    # Per frequency: its noise floor (and samples until there is one).
    floors = {m: None for m in mhzs}
    hists = {m: [] for m in mhzs}
    state = {'active': False, 'start': 0, 'last': 0, 'peak': -200.0, 'mhz': mhz, 'stay': 0}
    HANG_NS, PRE_NS = 25_000_000, 3_000_000
    STAY_NS = 600_000_000       # after a burst: stay for more presses
    bursts = []

    def level_loop():
        n = 0
        cur = 0
        while True:
            m = mhzs[cur]
            r = chip.rssi()
            if hop:
                # A pulse may fall between two readings: take the higher.
                time.sleep(0.0004)
                r = max(r, chip.rssi())
            now = time.monotonic_ns()
            if floors[m] is None:
                hists[m].append(r)
                if len(hists[m]) >= (20 if hop else 50):
                    floors[m] = sorted(hists[m])[len(hists[m]) // 2]
            else:
                floor = floors[m]
                if r > floor + 10:
                    if not state['active']:
                        state.update(active=True, start=now, peak=r, mhz=m)
                    state['last'] = now
                    state['peak'] = max(state['peak'], r)
                else:
                    # Slowly follow the noise floor while nothing is received.
                    if not state['active']:
                        floors[m] = floor * (0.98 if hop else 0.995) + r * (0.02 if hop else 0.005)
                    elif now - state['last'] > HANG_NS:
                        state['active'] = False
                        state['stay'] = now + STAY_NS
                        with lock:
                            bursts.append((state['start'] - PRE_NS, state['last'] + PRE_NS,
                                           state['peak'], state['mhz']))
            n += 1
            if n % (33 if not hop else 40) == 0:
                out(type='level', rssi=round(r, 1), floor=round(floors[m] or r, 1), mhz=m)
            if hop and not state['active'] and now > state['stay']:
                cur = (cur + 1) % len(mhzs)
                chip.tune(mhzs[cur])
                time.sleep(0.0015)       # settle before the RSSI means something
            else:
                time.sleep(0.003)

    threading.Thread(target=level_loop, daemon=True).start()

    def handle(start, end, peak, mhz):
        with lock:
            ev = [e for e in edges if start <= e[0] <= end]
            # Keep only what may still matter.
            del edges[:len([e for e in edges if e[0] <= end])]
        pulses, hi = [], None
        last_t, last_rise = None, None
        for t, rising in ev:
            if rising:
                if last_rise is not None and hi is not None:
                    pulses.append((hi, max(1, (t - last_t) // 1000)))
                last_rise = t
            elif last_rise is not None:
                hi = max(1, (t - last_rise) // 1000)
            last_t = t
        if last_rise is not None and hi is not None:
            pulses.append((hi, 10000))
        # Too short to be anything, or plain noise.
        if len(pulses) < 8:
            return
        # Every burst, also one too weak to decode: Signal test's meter.
        out(type='burst', mhz=mhz, rssi=round(peak, 1), ms=round((end - start) / 1e6), pulses=len(pulses))
        res = decode(pulses, mhz)
        # One line per burst in the server log (journalctl -u flipper-ui).
        sys.stderr.write('burst %.0f ms, %d edges, %d pulses, peak %.1f dBm: %s\n' % (
            (end - start) / 1e6, len(ev), len(pulses), peak,
            (res.get('decoded') or {}).get('model') or '%s bits %s' % (res.get('bits'), res.get('modulation'))))
        sys.stderr.flush()
        # Noise that happened to cross the threshold: nothing decodes.
        if not res.get('decoded') and (res.get('bits') or 0) < 8:
            return
        # The burst as Flipper RAW data (us, on positive, off negative), so
        # the UI can save it as a .sub file the Flipper Zero sends as is.
        raw = []
        for hi, gap in pulses[:10000]:
            raw += [int(hi), -int(gap)]
        out(type='signal', time=time.strftime('%H:%M:%S'), mhz=mhz, rssi=round(peak, 1),
            pulses=len(pulses), raw=raw, **res)

    try:
        while True:
            if req.wait_edge_events(0.05):
                evs = req.read_edge_events(1024)
                with lock:
                    for e in evs:
                        edges.append((e.timestamp_ns, e.event_type == e.Type.RISING_EDGE))
                    # Nothing older than 2 s is needed (a burst is shorter).
                    if len(edges) > 200000 or (edges and edges[-1][0] - edges[0][0] > 2_000_000_000):
                        cut = edges[-1][0] - 2_000_000_000
                        edges[:] = [e for e in edges if e[0] >= cut]
            with lock:
                todo, bursts[:] = bursts[:], []
            for b in todo:
                handle(*b)
    finally:
        req.release()
        chip.close()


if __name__ == '__main__':
    try:
        if len(sys.argv) >= 2 and sys.argv[1] == 'analyzer':
            analyzer()
        elif len(sys.argv) >= 3 and sys.argv[1] == 'chat':
            chat(float(sys.argv[2]), sys.argv[3] if len(sys.argv) >= 4 else 'FlipperOne')
        elif len(sys.argv) >= 3 and sys.argv[1] == 'beacon':
            beacon(float(sys.argv[2]))
        elif len(sys.argv) >= 3 and sys.argv[1] == 'send':
            send(sys.argv[2])
        elif len(sys.argv) >= 3 and sys.argv[1] == 'signature':
            sub_signature(sys.argv[2])
        elif len(sys.argv) >= 2 and sys.argv[1] == 'waterfall':
            waterfall()
        elif len(sys.argv) >= 3 and sys.argv[1] == 'read':
            # One frequency, or several with commas to hop between.
            read([float(x) for x in sys.argv[2].split(',') if x])
        else:
            out(type='error', text='usage: analyzer | waterfall | read <MHz>[,<MHz>...] | signature <file.sub> | send <file.sub> | beacon <MHz> | chat <MHz> [name]')
            sys.exit(2)
    except (KeyboardInterrupt, BrokenPipeError):
        pass
