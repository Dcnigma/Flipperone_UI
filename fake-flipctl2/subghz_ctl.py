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
SRES, SRX, SIDLE = 0x30, 0x34, 0x36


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


def decode(pulses, mhz):
    """rtl_433's own decoders first; else its pulse analyzer and a flex decoder."""
    fd, path = tempfile.mkstemp(suffix='.ook')
    try:
        with os.fdopen(fd, 'w') as f:
            f.write(to_ook(pulses, mhz))
        found, _ = rtl433(path)
        if found:
            return {'decoded': found[0]}
        _, text = rtl433(path, ['-A'])
        mod = re.search(r'Guessing modulation: (.+)', text)
        flex = re.search(r"-X '([^']+)'", text)
        res = {'decoded': None, 'modulation': mod.group(1).strip() if mod else None}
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


def read(mhz):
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
    out(type='ready', version=chip.version, mhz=mhz)

    req = gpiod.request_lines('/dev/gpiochip0', consumer='subghz',
                              event_buffer_size=4096,
                              config={GDO0: gpiod.LineSettings(edge_detection=Edge.BOTH,
                                                               bias=Bias.PULL_DOWN)})
    lock = threading.Lock()
    edges = []          # (t_ns, rising)
    state = {'floor': None, 'active': False, 'start': 0, 'last': 0, 'peak': -200.0}
    HANG_NS, PRE_NS = 25_000_000, 3_000_000
    bursts = []

    def level_loop():
        n = 0
        hist = []
        while True:
            r = chip.rssi()
            now = time.monotonic_ns()
            if state['floor'] is None:
                hist.append(r)
                if len(hist) >= 50:
                    state['floor'] = sorted(hist)[len(hist) // 2]
                time.sleep(0.003)
                continue
            thr = state['floor'] + 10
            if r > thr:
                if not state['active']:
                    state['active'], state['start'], state['peak'] = True, now, r
                state['last'] = now
                state['peak'] = max(state['peak'], r)
            else:
                # Slowly follow the noise floor while nothing is received.
                if not state['active']:
                    state['floor'] = state['floor'] * 0.995 + r * 0.005
                elif now - state['last'] > HANG_NS:
                    state['active'] = False
                    with lock:
                        bursts.append((state['start'] - PRE_NS, state['last'] + PRE_NS, state['peak']))
            n += 1
            if n % 33 == 0:
                out(type='level', rssi=round(r, 1), floor=round(state['floor'], 1))
            time.sleep(0.003)

    threading.Thread(target=level_loop, daemon=True).start()

    def handle(start, end, peak):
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
        elif len(sys.argv) >= 3 and sys.argv[1] == 'read':
            read(float(sys.argv[2]))
        else:
            out(type='error', text='usage: analyzer | read <MHz>')
            sys.exit(2)
    except (KeyboardInterrupt, BrokenPipeError):
        pass
