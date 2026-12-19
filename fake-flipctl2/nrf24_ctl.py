#!/usr/bin/env python3
"""2.4 GHz channel scanner with an nRF24L01+ (PA+LNA board): receive only.

Wiring (README): SPI5 (dtoverlay=spi5-1cs, /dev/spidev5.0) on GPIO12-15,
CE on GPIO22. The nRF24's RPD bit says whether a channel had a signal
above about -64 dBm; hopping over all 126 channels (2400-2525 MHz) many
times a second shows how busy each one is.

Writes one JSON object per line on stdout:
  {"type":"error","text":...}
  {"type":"ready","channels":126}
  {"type":"sweep","hits":"0010..."}   one character per channel, 1 = signal
"""
import json, os, sys, time

SPI_BUS, SPI_CS, CE = 5, 0, 22
CHANNELS = 126


def out(**kw):
    try:
        sys.stdout.write(json.dumps(kw) + '\n')
        sys.stdout.flush()
    except BrokenPipeError:
        os._exit(0)          # the server stopped listening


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

    def write(reg, val):
        spi.xfer2([0x20 | reg, val])

    def read(reg):
        return spi.xfer2([reg & 0x1F, 0xFF])[1]

    # SETUP_AW and RF_CH have fixed values after power-up: 3 and 2.
    if read(0x03) != 0x03:
        out(type='error', text='nRF24 not found, check the wiring')
        sys.exit(1)

    req = gpiod.request_lines('/dev/gpiochip0', consumer='nrf24',
                              config={CE: gpiod.LineSettings(direction=Direction.OUTPUT,
                                                             output_value=Value.INACTIVE)})
    try:
        write(0x00, 0x00)          # CONFIG: power down while setting up
        write(0x01, 0x00)          # EN_AA: no auto acknowledge
        write(0x02, 0x00)          # EN_RXADDR: no pipes, nothing is received
        write(0x04, 0x00)          # SETUP_RETR: no retransmits
        write(0x06, 0x0F)          # RF_SETUP: 2 Mbps, LNA on
        write(0x00, 0x03)          # CONFIG: power up, receiver
        time.sleep(0.005)
        out(type='ready', channels=CHANNELS)
        while True:
            hits = []
            for ch in range(CHANNELS):
                write(0x05, ch)                       # RF_CH
                req.set_value(CE, Value.ACTIVE)       # listen
                time.sleep(0.00025)                   # 130 us settle + 40 us for RPD
                req.set_value(CE, Value.INACTIVE)
                hits.append('1' if read(0x09) & 1 else '0')
            out(type='sweep', hits=''.join(hits))
    finally:
        try:
            req.set_value(CE, Value.INACTIVE)
            write(0x00, 0x00)      # power down
        except Exception:
            pass
        req.release()
        spi.close()


if __name__ == '__main__':
    try:
        main()
    except (KeyboardInterrupt, BrokenPipeError):
        pass
