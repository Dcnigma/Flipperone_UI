#!/usr/bin/env python3
"""Wireless link: short messages between the Pi's nRF24L01+ and a second
one (the ESP32 sketch in pi4/esp32/flipper_link). Same wiring as
nrf24_ctl.py: SPI5 (/dev/spidev5.0), CE on GPIO22, IRQ not used.

Radio: channel 76 (2476 MHz), 250 kbps for range, 16-bit CRC, dynamic
payloads, auto acknowledge with up to 15 retries, RF_SETUP power -6 dBm
(the PA board makes that well under the EU's 100 mW at 2.4 GHz).
The Pi listens on address FONE1 and sends to FONE2; the ESP32 the other
way round. A payload is up to 32 bytes: 1 byte sequence number, text.

stdin, one JSON object per line:  {"send": "text"}
stdout, one JSON object per line:
  {"type":"error","text":...}
  {"type":"ready","channel":76}
  {"type":"rx","seq":n,"text":...}
  {"type":"tx","seq":n,"ok":true|false,"retries":n}
"""
import json, os, select, sys, time

SPI_BUS, SPI_CS, CE = 5, 0, 22
CHANNEL = 76
ME, PEER = b'FONE1', b'FONE2'

# Registers and commands
CONFIG, EN_AA, EN_RXADDR, SETUP_AW, SETUP_RETR, RF_CH, RF_SETUP, STATUS = 0, 1, 2, 3, 4, 5, 6, 7
OBSERVE_TX, RX_ADDR_P0, RX_ADDR_P1, TX_ADDR, FIFO_STATUS, DYNPD, FEATURE = 8, 0x0A, 0x0B, 0x10, 0x17, 0x1C, 0x1D
R_RX_PL_WID, R_RX_PAYLOAD, W_TX_PAYLOAD, FLUSH_TX, FLUSH_RX = 0x60, 0x61, 0xA0, 0xE1, 0xE2
RX_DR, TX_DS, MAX_RT = 0x40, 0x20, 0x10
CFG_RX, CFG_TX = 0x0F, 0x0E        # CRC on, 2 bytes, power up; PRIM_RX 1 / 0


def out(**kw):
    try:
        sys.stdout.write(json.dumps(kw) + '\n')
        sys.stdout.flush()
    except BrokenPipeError:
        os._exit(0)


def main():
    try:
        import spidev, gpiod
        from gpiod.line import Direction, Value
    except Exception as e:
        out(type='error', text='Missing module: %s' % e)
        sys.exit(1)
    try:
        spi = spidev.SpiDev()
        spi.open(SPI_BUS, SPI_CS)
    except Exception:
        out(type='error', text='No SPI5: add dtoverlay=spi5-1cs')
        sys.exit(1)
    spi.max_speed_hz = 4000000
    spi.mode = 0

    def cmd(c, data=()):
        return spi.xfer2([c] + list(data))

    def write(reg, val):
        if isinstance(val, (bytes, bytearray, list)):
            cmd(0x20 | reg, val)
        else:
            cmd(0x20 | reg, [val])

    def read(reg):
        return cmd(reg & 0x1F, [0xFF])[1]

    if read(SETUP_AW) != 0x03:
        out(type='error', text='nRF24 not found, check the wiring')
        sys.exit(1)

    req = gpiod.request_lines('/dev/gpiochip0', consumer='nrf24-link',
                              config={CE: gpiod.LineSettings(direction=Direction.OUTPUT,
                                                             output_value=Value.INACTIVE)})
    ce = lambda on: req.set_value(CE, Value.ACTIVE if on else Value.INACTIVE)

    def listen():
        ce(False)
        write(RX_ADDR_P0, PEER)       # pipe 0 hears the peer's acknowledgements
        write(RX_ADDR_P1, ME)
        write(CONFIG, CFG_RX)
        ce(True)

    def send(seq, text):
        data = bytes([seq & 0xFF]) + text.encode('utf-8')[:31]
        ce(False)
        write(CONFIG, CFG_TX)
        write(TX_ADDR, PEER)
        write(RX_ADDR_P0, PEER)
        cmd(FLUSH_TX)
        write(STATUS, TX_DS | MAX_RT)
        cmd(W_TX_PAYLOAD, data)
        time.sleep(0.0002)            # TX settling after the mode change
        ce(True)
        time.sleep(0.00002)           # a CE pulse of at least 10 us starts it
        ce(False)
        ok, deadline = False, time.monotonic() + 0.2
        while time.monotonic() < deadline:
            st = cmd(0xFF)[0]         # NOP returns STATUS
            if st & TX_DS:
                ok = True
                break
            if st & MAX_RT:
                break
            time.sleep(0.0005)
        retries = read(OBSERVE_TX) & 0x0F
        write(STATUS, TX_DS | MAX_RT)
        if not ok:
            cmd(FLUSH_TX)
        listen()
        out(type='tx', seq=seq, ok=ok, retries=retries)

    try:
        ce(False)
        write(CONFIG, 0x00)
        write(EN_AA, 0x03)            # auto acknowledge on pipes 0 and 1
        write(EN_RXADDR, 0x03)
        write(SETUP_AW, 0x03)         # 5 byte addresses
        write(SETUP_RETR, 0x5F)       # 1500 us apart, 15 retries (250 kbps needs >= 500 us)
        write(RF_CH, CHANNEL)
        write(RF_SETUP, 0x24)         # 250 kbps, -6 dBm
        write(FEATURE, 0x04)          # dynamic payload length
        write(DYNPD, 0x03)
        cmd(FLUSH_RX)
        cmd(FLUSH_TX)
        write(STATUS, RX_DR | TX_DS | MAX_RT)
        listen()
        time.sleep(0.005)
        out(type='ready', channel=CHANNEL, mhz=2400 + CHANNEL)

        seq, buf = 0, b''
        while True:
            # Something to send from the server?
            r, _, _ = select.select([sys.stdin], [], [], 0.005)
            if r:
                chunk = os.read(sys.stdin.fileno(), 4096)
                if not chunk:
                    break             # the server went away
                buf += chunk
                while b'\n' in buf:
                    line, buf = buf.split(b'\n', 1)
                    try:
                        m = json.loads(line)
                    except Exception:
                        continue
                    if isinstance(m.get('send'), str):
                        seq = (seq + 1) & 0xFF
                        send(seq, m['send'])
            # Anything received?
            while not (read(FIFO_STATUS) & 0x01):        # RX_EMPTY
                n = cmd(R_RX_PL_WID, [0xFF])[1]
                if n < 1 or n > 32:
                    cmd(FLUSH_RX)
                    break
                data = bytes(cmd(R_RX_PAYLOAD, [0xFF] * n)[1:])
                out(type='rx', seq=data[0], text=data[1:].decode('utf-8', 'replace'))
            write(STATUS, RX_DR)
    finally:
        try:
            ce(False)
            write(CONFIG, 0x00)       # power down
        except Exception:
            pass
        req.release()
        spi.close()


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
