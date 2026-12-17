"""Screen and buttons of a Flipper Zero over USB, using its RPC protocol
(protobuf messages over the serial port, the same way qFlipper does it).

stdin:  one JSON list of [key, type] per line, e.g. [["ok","press"]]
stdout: one JSON object per line: {name}, {error} or
        {frame: base64 of 1024 bytes, flip: bool}
Started by flipper_remote.js; ends when stdin closes.
"""
import base64
import glob
import json
import os
import select
import sys

import serial

PORTS = '/dev/serial/by-id/usb-Flipper_Devices_Inc.*'
KEYS = {'up': 0, 'down': 1, 'right': 2, 'left': 3, 'ok': 4, 'back': 5}
TYPES = {'press': 0, 'release': 1, 'short': 2, 'long': 3, 'repeat': 4}
# Field numbers in flipper.proto, message Main.
STOP_SESSION, START_STREAM, STOP_STREAM, FRAME, INPUT = 19, 20, 21, 22, 23


def out(**data):
    print(json.dumps(data), flush=True)


def varint(n):
    b = bytearray()
    while n > 127:
        b.append(n & 127 | 128)
        n >>= 7
    b.append(n)
    return bytes(b)


def read_varint(buf, i):
    n = shift = 0
    while i < len(buf):
        n |= (buf[i] & 127) << shift
        shift += 7
        i += 1
        if buf[i - 1] < 128:
            return n, i
    return None, i


def fields(buf):
    """Yield (field number, value) for one protobuf message."""
    i = 0
    while i < len(buf):
        tag, i = read_varint(buf, i)
        if tag & 7 == 0:
            value, i = read_varint(buf, i)
        elif tag & 7 == 2:
            size, i = read_varint(buf, i)
            value, i = buf[i:i + size], i + size
        else:
            return
        yield tag >> 3, value


class Flipper:
    def __init__(self, port):
        self.port = serial.Serial(port, timeout=3, write_timeout=2, exclusive=True)
        self.id = 0
        self.buf = b''
        self.down = set()
        if not self.port.read_until(b'>: ').endswith(b'>: '):
            raise RuntimeError('No answer from Flipper')
        self.port.write(b'start_rpc_session\r')
        self.port.read_until(b'\n')
        self.port.timeout = 0
        self.send(START_STREAM)

    def send(self, field, body=b''):
        self.id += 1
        m = b'\x08' + varint(self.id) + varint(field << 3 | 2) + varint(len(body)) + body
        self.port.write(varint(len(m)) + m)

    def key(self, key, kind):
        if kind == 'press':
            self.down.add(key)
        elif key not in self.down:
            return
        self.send(INPUT, b'\x08' + varint(KEYS[key]) + b'\x10' + varint(TYPES[kind]))
        if kind == 'release':
            self.down.discard(key)

    def messages(self):
        self.buf += self.port.read(65536)
        while True:
            size, i = read_varint(self.buf, 0)
            if size is None or len(self.buf) < i + size:
                return
            m, self.buf = self.buf[i:i + size], self.buf[i + size:]
            yield m

    def close(self):
        for key in list(self.down):
            self.key(key, 'release')
        self.send(STOP_STREAM)
        self.send(STOP_SESSION)
        self.port.flush()
        self.port.close()


def main():
    ports = glob.glob(PORTS)
    if not ports:
        out(error='No Flipper found on USB')
        return
    out(name=ports[0].split('Inc._')[1].split('_flip_')[0].replace('Flipper_', ''))
    flipper = Flipper(ports[0])
    commands, last = b'', None
    try:
        while True:
            ready = select.select([flipper.port, sys.stdin.buffer.raw], [], [])[0]
            if flipper.port in ready:
                frame = None
                for m in flipper.messages():
                    for number, value in fields(m):
                        if number == FRAME:
                            frame = dict(fields(value))
                # Only the newest, and only when something changed.
                if frame and frame != last and len(frame.get(1, b'')) == 1024:
                    last = frame
                    out(frame=base64.b64encode(frame[1]).decode(), flip=frame.get(2, 0) == 1)
            if sys.stdin.buffer.raw in ready:
                data = os.read(0, 4096)
                if not data:
                    break
                *lines, commands = (commands + data).split(b'\n')
                for line in lines:
                    for key, kind in json.loads(line):
                        flipper.key(key, kind)
    finally:
        try:
            flipper.close()
        except (OSError, serial.SerialException):
            pass


if __name__ == '__main__':
    try:
        main()
    except (OSError, serial.SerialException, RuntimeError) as e:
        out(error=str(e) if isinstance(e, RuntimeError) else 'Flipper disconnected')
        print(repr(e), file=sys.stderr)
        sys.exit(1)
