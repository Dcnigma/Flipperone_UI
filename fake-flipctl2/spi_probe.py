#!/usr/bin/env python3
"""Which SPI radio modules answer: prints {"cc1101": bool, "nrf24": bool}.

Only reads registers that never change, so it does not disturb a module in
use: the CC1101's VERSION (0x14 or 0x04, SPI0 CE1) and the nRF24's SETUP_AW
(3 after power-up, untouched by nrf24_ctl.py; SPI5 CE0). With nothing on
the bus these read 0x00 or 0xFF. Skip one with --skip cc1101 / nrf24 (in use).
"""
import json, sys


def probe(bus, cs, msg, ok):
    try:
        import spidev
        s = spidev.SpiDev()
        s.open(bus, cs)
        s.max_speed_hz = 500000
        s.mode = 0
        try:
            return ok(s.xfer2(msg)[1])
        finally:
            s.close()
    except Exception:
        return False


skip = sys.argv[sys.argv.index('--skip') + 1:] if '--skip' in sys.argv else []
print(json.dumps({
    'cc1101': 'cc1101' in skip or probe(0, 1, [0x31 | 0xC0, 0], lambda v: v in (0x04, 0x14)),
    'nrf24':  'nrf24' in skip or probe(5, 0, [0x03, 0xFF], lambda v: v == 0x03),
}))
