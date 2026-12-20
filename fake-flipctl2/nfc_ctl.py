#!/usr/bin/env python3
"""NFC: read and write 13.56 MHz tags with a USB PC/SC reader (ACS ACR122U),
through pcscd and pyscard (python3-pyscard).

Reads every tag: type, UID and, for NTAG / MIFARE Ultralight, the size and
the NDEF records on it (text, link, Wi-Fi, other). Writes one NDEF record
(text or link) to an NTAG / Ultralight tag that allows it, then reads it
back. MIFARE Classic sectors need keys: only the UID and type are shown.
No key cracking, no copying of cards.

stdin, one JSON object per line:  {"write": {"kind": "text"|"url", "value": "..."}} or {"dump": true}
stdout, one JSON object per line:
  {"type":"error","text":...}
  {"type":"reader","name":...} / {"type":"noreader"}
  {"type":"tag","uid":"04A1..","kind":..,"atr":..,"size":n,"writable":bool,"records":[{"kind":..,"text":..}],"note":..}
  {"type":"removed"}
  {"type":"written","ok":bool,"text":..}
  {"type":"dump","ok":true,"uid":..,"kind":..,"pages":n,"hex":..} / {"type":"dump","ok":false,"text":..}
  {"type":"amiibo","uid":..,"id":..,"name":..,"series":..,"game":..,"image":bool}
"""
import json, os, select, sys, threading, time

POLL = 0.35
# amiibo names and pictures: looked up once at amiiboapi.org, kept here
AMIIBO_DIR = '/var/lib/flipper-ui/amiibo'
AMIIBO_API = 'https://www.amiiboapi.org/api/amiibo/?head=%s&tail=%s'
_out_lock = threading.Lock()


def out(**kw):
    try:
        with _out_lock:
            sys.stdout.write(json.dumps(kw) + '\n')
            sys.stdout.flush()
    except BrokenPipeError:
        os._exit(0)


def amber_png(data, path, size=104):
    """The figure's picture, fit in size x size, in the UI's amber (dark = brown/black)."""
    from PIL import Image
    import io
    im = Image.open(io.BytesIO(data)).convert('RGBA')
    im.thumbnail((size, size), Image.LANCZOS)
    px = im.load()
    for y in range(im.height):
        for x in range(im.width):
            r, g, b, a = px[x, y]
            L = (r * 299 + g * 587 + b * 114) / 1000
            if L <= 200: t = L / 200; c = (round(255 * t), round(171 * t), round(61 * t))
            else: t = (L - 200) / 55; c = (255, round(171 + 59 * t), round(61 + 129 * t))
            px[x, y] = c + (a,)
    im.save(path)


def amiibo_lookup(uid, fid):
    """Name, series and game for a figure ID (cached), then {"type":"amiibo"}."""
    import urllib.request, urllib.error
    os.makedirs(AMIIBO_DIR, exist_ok=True)
    cache = os.path.join(AMIIBO_DIR, fid + '.json')
    info = None
    try:
        with open(cache) as f: info = json.load(f)
    except Exception:
        try:
            # The ID as it sits on the tag (big-endian), as amiiboapi.org has
            # it; if not found, once more with head and tail byte-swapped (an
            # ID read as two little-endian numbers somewhere else).
            def swap(h): return bytes.fromhex(h)[::-1].hex().upper()
            found = []
            for head, tail in ((fid[:8], fid[8:]), (swap(fid[:8]), swap(fid[8:]))):
                req = urllib.request.Request(AMIIBO_API % (head, tail), headers={'User-Agent': 'flipper-one-ui'})
                try:
                    with urllib.request.urlopen(req, timeout=8) as r:
                        found = json.load(r).get('amiibo') or []
                except urllib.error.HTTPError as e:
                    if e.code != 404: raise
                if found: break
            a = found[0] if found else {}
            info = {'name': a.get('name', ''), 'series': a.get('amiiboSeries', ''), 'game': a.get('gameSeries', ''),
                    'figtype': a.get('type', ''), 'image': False}
            if a.get('image'):
                try:
                    req = urllib.request.Request(a['image'], headers={'User-Agent': 'flipper-one-ui'})
                    with urllib.request.urlopen(req, timeout=8) as r:
                        amber_png(r.read(), os.path.join(AMIIBO_DIR, fid + '.png'))
                    info['image'] = True
                except Exception:
                    pass
            if info['name']:
                with open(cache, 'w') as f: json.dump(info, f)
        except Exception:
            info = None
    if info and info.get('name'):
        out(type='amiibo', uid=uid, id=fid, **info)
    else:
        out(type='amiibo', uid=uid, id=fid, name='', error='Not found (offline?)')


# ATR of a contactless card from a PC/SC reader: bytes 13-14 name the card.
CARD_NAMES = {
    0x0001: 'MIFARE Classic 1K', 0x0002: 'MIFARE Classic 4K', 0x0003: 'MIFARE Ultralight',
    0x0026: 'MIFARE Mini', 0x003A: 'MIFARE Ultralight C', 0x0036: 'MIFARE Plus 2K',
    0x0037: 'MIFARE Plus 4K', 0xF004: 'Topaz', 0xF011: 'FeliCa 212K', 0xF012: 'FeliCa 424K',
}
NTAG = {0x0F: ('NTAG213', 144), 0x11: ('NTAG215', 504), 0x13: ('NTAG216', 888),
        0x0B: ('Ultralight EV1', 48), 0x0E: ('Ultralight EV1', 128)}
PAGES = {0x0F: 45, 0x11: 135, 0x13: 231, 0x0B: 20, 0x0E: 41}     # all pages, for a dump
URI_PREFIX = ['', 'http://www.', 'https://www.', 'http://', 'https://', 'tel:', 'mailto:',
              'ftp://anonymous:anonymous@', 'ftp://ftp.', 'ftps://', 'sftp://', 'smb://', 'nfs://',
              'ftp://', 'dav://', 'news:', 'telnet://', 'imap:', 'rtsp://', 'urn:', 'pop:', 'sip:',
              'sips:', 'tftp:', 'btspp://', 'btl2cap://', 'btgoep://', 'tcpobex://', 'irdaobex://',
              'file://', 'urn:epc:id:', 'urn:epc:tag:', 'urn:epc:pat:', 'urn:epc:raw:', 'urn:epc:',
              'urn:nfc:']


class Tag:
    def __init__(self, conn):
        self.c = conn

    def apdu(self, cmd):
        data, sw1, sw2 = self.c.transmit(list(cmd))
        return bytes(data), (sw1 << 8) | sw2

    def uid(self):
        d, sw = self.apdu([0xFF, 0xCA, 0x00, 0x00, 0x00])
        return d.hex().upper() if sw == 0x9000 else ''

    def thru(self, raw):
        """A raw command to the tag through the ACR122U's PN532 (InCommunicateThru)."""
        body = [0xD4, 0x42] + list(raw)
        d, sw = self.apdu([0xFF, 0x00, 0x00, 0x00, len(body)] + body)
        if sw != 0x9000 or len(d) < 3 or d[0] != 0xD5 or d[2] != 0x00:
            return None
        return d[3:]

    def read4(self, page):
        """16 bytes from page (4 pages)."""
        d, sw = self.apdu([0xFF, 0xB0, 0x00, page, 0x10])
        return d if sw == 0x9000 and len(d) == 16 else None

    def write_page(self, page, four):
        d, sw = self.apdu([0xFF, 0xD6, 0x00, page, 0x04] + list(four))
        return sw == 0x9000

    def ulc_protected(self):
        """True if this is an Ultralight C whose pages sit behind a 3DES key
        (it answers the 0x1A auth with an 8-byte challenge). No key is tried."""
        d = self.thru([0x1A, 0x00])
        return bool(d and len(d) >= 9 and d[0] == 0xAF)


def parse_ndef(msg):
    """NDEF records (short and long) to [{kind, text}]."""
    recs, i = [], 0
    while i < len(msg):
        h = msg[i]; i += 1
        tnf, sr, il = h & 7, h & 0x10, h & 0x08
        if i >= len(msg): break
        tlen = msg[i]; i += 1
        if sr:
            plen = msg[i]; i += 1
        else:
            plen = int.from_bytes(msg[i:i + 4], 'big'); i += 4
        idlen = 0
        if il:
            idlen = msg[i]; i += 1
        rtype = msg[i:i + tlen]; i += tlen + idlen
        pl = msg[i:i + plen]; i += plen
        if tnf == 1 and rtype == b'T' and pl:
            lang = pl[0] & 0x3F
            enc = 'utf-16' if pl[0] & 0x80 else 'utf-8'
            recs.append({'kind': 'Text', 'text': pl[1 + lang:].decode(enc, 'replace')})
        elif tnf == 1 and rtype == b'U' and pl:
            pre = URI_PREFIX[pl[0]] if pl[0] < len(URI_PREFIX) else ''
            uri = pre + pl[1:].decode('utf-8', 'replace')
            low = uri.lower()
            if low.startswith('mailto:'): recs.append({'kind': 'Email', 'text': uri[7:]})
            elif low.startswith('tel:'): recs.append({'kind': 'Phone', 'text': uri[4:]})
            elif low.startswith('sms:'): recs.append({'kind': 'SMS', 'text': uri[4:]})
            elif low.startswith('geo:'): recs.append({'kind': 'Location', 'text': uri[4:]})
            else: recs.append({'kind': 'Link', 'text': uri})
        elif tnf == 2 and rtype == b'text/vcard':
            name = ''
            for ln in pl.decode('utf-8', 'replace').splitlines():
                if ln.upper().startswith('FN:'): name = ln[3:].strip()
            recs.append({'kind': 'Contact', 'text': name or '(card)'})
        elif tnf == 2 and rtype == b'application/vnd.wfa.wsc':
            ssid, j = '', 0
            while j + 4 <= len(pl):
                t, l = int.from_bytes(pl[j:j + 2], 'big'), int.from_bytes(pl[j + 2:j + 4], 'big')
                if t == 0x1045: ssid = pl[j + 4:j + 4 + l].decode('utf-8', 'replace')
                j += 4 + (l if t != 0x100E else 0)      # step into the credential
            recs.append({'kind': 'Wi-Fi', 'text': ssid or '(network)'})
        elif tnf == 2:
            recs.append({'kind': 'Data', 'text': rtype.decode('ascii', 'replace')})
        elif tnf == 4 and rtype == b'android.com:pkg':
            recs.append({'kind': 'App', 'text': pl.decode('utf-8', 'replace')})
        elif tnf == 4:
            recs.append({'kind': 'App', 'text': rtype.decode('ascii', 'replace')})
        elif tnf != 0:
            recs.append({'kind': 'Other', 'text': '%d bytes' % len(pl)})
        if h & 0x40:                                    # ME: last record
            break
    return recs


def ndef_tlv(mem):
    """The NDEF message out of the TLVs in the user memory."""
    i = 0
    while i < len(mem):
        t = mem[i]
        if t == 0x00: i += 1; continue                  # NULL TLV
        if t == 0xFE: return None                       # terminator
        if i + 1 >= len(mem): return None
        l = mem[i + 1]; i += 2
        if l == 0xFF:
            l = int.from_bytes(mem[i:i + 2], 'big'); i += 2
        if t == 0x03: return mem[i:i + l]
        i += l
    return None


def read_tag(tag, atr):
    info = {'uid': tag.uid(), 'atr': atr.hex().upper(), 'kind': 'Unknown', 'size': None,
            'writable': False, 'records': [], 'note': ''}
    code = (atr[13] << 8 | atr[14]) if len(atr) > 14 else None
    info['kind'] = CARD_NAMES.get(code, 'Tag (ATR %s)' % info['atr'][-8:])
    if code in (0x0001, 0x0002, 0x0026):
        info['note'] = 'Sectors need keys: UID only.'
        return info
    if code not in (0x0003, 0x003A):
        return info
    ver = tag.thru([0x60])                              # GET_VERSION (NTAG, EV1)
    info['pages'] = 16                                  # a plain Ultralight
    if ver and len(ver) >= 7 and ver[6] in NTAG:
        info['kind'], info['size'] = NTAG[ver[6]]
        info['pages'] = PAGES[ver[6]]
    head = tag.read4(0)
    if not head:
        info['note'] = 'Could not read it.'
        return info
    # An Ultralight C with its pages locked behind a 3DES key: readable UID
    # and first pages, but page 4 up refuses a plain read. Report it plainly;
    # no key is guessed or cracked.
    if code == 0x003A and info['pages'] <= 16 and tag.read4(4) is None:
        info['kind'] = 'MIFARE Ultralight C'
        info['size'] = 144
        info['note'] = ('Protected: pages locked with a 3DES key.' if tag.ulc_protected()
                        else 'Could not read its pages.')
        return info
    cc = head[12:16]                                    # page 3
    if bytes(cc) == bytes([0xF1, 0x10, 0xFF, 0xEE]) and info['kind'] == 'NTAG215':
        # A Nintendo amiibo: its figure ID sits readable on pages 21-22;
        # the rest is encrypted and locked (left alone).
        d = tag.read4(21)
        info['kind'] = 'amiibo (NTAG215)'
        info['note'] = 'Nintendo amiibo, figure ' + (d[:8].hex().upper() if d else '?')
        info['records'] = [{'kind': 'Figure', 'text': d[:8].hex().upper() if d else '?'}]
        if d:
            info['amiibo'] = d[:8].hex().upper()
            threading.Thread(target=amiibo_lookup, args=(info['uid'], info['amiibo']), daemon=True).start()
        return info
    if cc[0] == 0xE1:
        info['size'] = info['size'] or cc[2] * 8
        info['writable'] = (cc[3] & 0xF0) == 0x00
    else:
        info['note'] = 'Not formatted for NDEF.'
        info['writable'] = False
        return info
    mem = b''
    for page in range(4, 4 + (info['size'] or 48) // 4, 4):
        d = tag.read4(page)
        if not d: break
        mem += d
    msg = ndef_tlv(mem)
    info['records'] = parse_ndef(msg) if msg else []
    if not info['records']: info['note'] = 'Empty.'
    return info


# Wi-Fi Simple Config (WSC) auth and encryption codes, per network type.
WIFI_AUTH = {'open': 0x0001, 'wep': 0x0002, 'wpa': 0x0002, 'wpa2': 0x0020, 'wpa3': 0x0020}
WIFI_ENC = {'open': 0x0001, 'wep': 0x0002, 'wpa': 0x0004, 'wpa2': 0x0008, 'wpa3': 0x0008}
URI_SCHEME = {'email': 'mailto:', 'phone': 'tel:', 'sms': 'sms:', 'geo': 'geo:'}


def _wsc(t, v):
    """One WSC TLV: 2-byte type, 2-byte length, value."""
    return t.to_bytes(2, 'big') + len(v).to_bytes(2, 'big') + v


def wifi_wsc(ssid, password, auth):
    auth = auth if auth in WIFI_AUTH else 'wpa2'
    cred = (_wsc(0x1026, b'\x01')                                     # network index
            + _wsc(0x1045, ssid.encode('utf-8'))                     # SSID
            + _wsc(0x1003, WIFI_AUTH[auth].to_bytes(2, 'big'))       # auth type
            + _wsc(0x100F, WIFI_ENC[auth].to_bytes(2, 'big'))        # encryption
            + _wsc(0x1027, (b'' if auth == 'open' else password.encode('utf-8')))   # key
            + _wsc(0x1020, b'\x00' * 6))                             # MAC: any
    return _wsc(0x100E, cred)                                         # credential wrapper


def uri_payload(uri):
    """A URI record payload with the known-prefix byte compressed out."""
    prefix = 0
    for k, p in enumerate(URI_PREFIX):
        if p and uri.startswith(p) and len(p) > len(URI_PREFIX[prefix]): prefix = k
    return bytes([prefix]) + uri[len(URI_PREFIX[prefix]):].encode('utf-8')


def ndef_record(tnf, rtype, payload):
    """One NDEF record, the only one in the message (MB and ME set)."""
    if len(payload) < 256:
        return bytes([0xD0 | 0x10 | tnf, len(rtype), len(payload)]) + rtype + payload
    return bytes([0xD0 | tnf, len(rtype)]) + len(payload).to_bytes(4, 'big') + rtype + payload


def build_ndef(spec):
    """An NDEF message (as a type-3 TLV) from a write spec dict with a 'kind'."""
    kind = spec.get('kind', 'text')
    if kind == 'url':
        rec = ndef_record(1, b'U', uri_payload(spec.get('value', '')))
    elif kind in URI_SCHEME:                                          # email, phone, sms, geo
        val = spec.get('value', '')
        sch = URI_SCHEME[kind]
        if val.lower().startswith(sch): val = val[len(sch):]
        rec = ndef_record(1, b'U', uri_payload(sch + val))
    elif kind == 'wifi':
        rec = ndef_record(2, b'application/vnd.wfa.wsc',
                          wifi_wsc(spec.get('ssid', ''), spec.get('password', ''), spec.get('auth', 'wpa2')))
    elif kind == 'contact':
        lines = ['BEGIN:VCARD', 'VERSION:3.0']
        if spec.get('name'): lines.append('FN:' + spec['name'])
        if spec.get('phone'): lines.append('TEL:' + spec['phone'])
        if spec.get('email'): lines.append('EMAIL:' + spec['email'])
        lines.append('END:VCARD')
        rec = ndef_record(2, b'text/vcard', ('\r\n'.join(lines) + '\r\n').encode('utf-8'))
    elif kind == 'app':
        rec = ndef_record(4, b'android.com:pkg', spec.get('value', '').encode('utf-8'))
    else:                                                             # text
        rec = ndef_record(1, b'T', bytes([2]) + b'en' + spec.get('value', '').encode('utf-8'))
    tlv = bytes([0x03, len(rec)]) if len(rec) < 255 else bytes([0x03, 0xFF]) + len(rec).to_bytes(2, 'big')
    return tlv + rec + bytes([0xFE])


def write_tag(tag, info, spec):
    if not info or not info.get('writable'):
        return False, 'This tag cannot be written.'
    try:
        data = build_ndef(spec)
    except Exception:
        return False, 'Could not build that record.'
    if len(data) > (info.get('size') or 0):
        return False, 'Too long for this tag (%d of %d bytes).' % (len(data), info.get('size') or 0)
    data += bytes((-len(data)) % 4)
    for k in range(0, len(data), 4):
        if not tag.write_page(4 + k // 4, data[k:k + 4]):
            return False, 'Writing stopped: keep the tag on the reader.'
    return True, 'Written.'


def dump_tag(tag, info):
    """Every page of an NTAG / Ultralight (password pages read as zeros)."""
    pages = info.get('pages')
    if not pages:
        return None, 'Only NTAG and Ultralight tags can be saved.'
    data = b''
    for p in range(0, pages, 4):
        d = tag.read4(p)
        if not d:
            return None, 'Reading stopped at page %d: keep the tag on the reader.' % p
        data += d[:4 * min(4, pages - p)]
    return data, ''


def main():
    try:
        from smartcard.System import readers
        from smartcard.Exceptions import NoCardException, CardConnectionException
    except Exception as e:
        out(type='error', text='Missing module: %s' % e)
        sys.exit(1)
    # UNSET (not None) so the very first loop always reports the current state,
    # including "no reader" when none is plugged in at startup.
    UNSET = object()
    last_reader, last_uid, info, conn = UNSET, None, None, None
    while True:
        try:
            rs = readers()
        except Exception as e:
            rs = []
        r = rs[0] if rs else None
        name = str(r) if r else None
        if name != last_reader:
            out(type='reader', name=name) if name else out(type='noreader')
            last_reader, last_uid, info = name, None, None
        if r:
            try:
                if conn is None:
                    conn = r.createConnection()
                    conn.connect()
                tag = Tag(conn)
                uid = tag.uid()
                if not uid:
                    raise NoCardException('gone', -1)
                if uid != last_uid:
                    info = read_tag(tag, bytes(conn.getATR()))
                    last_uid = uid
                    out(type='tag', **info)
            except Exception:
                if conn is not None:
                    try: conn.disconnect()
                    except Exception: pass
                conn = None
                if last_uid:
                    last_uid, info = None, None
                    out(type='removed')
        # commands
        ready, _, _ = select.select([sys.stdin], [], [], POLL)
        if ready:
            line = sys.stdin.readline()
            if not line:
                return
            try:
                cmd = json.loads(line)
            except ValueError:
                continue
            if cmd.get('dump'):
                if conn is None or not info:
                    out(type='dump', ok=False, text='No tag on the reader.')
                    continue
                try:
                    data, err = dump_tag(Tag(conn), info)
                except Exception:
                    data, err = None, 'Reading failed: keep the tag on the reader.'
                if data:
                    out(type='dump', ok=True, uid=info['uid'], kind=info['kind'], pages=len(data) // 4, hex=data.hex())
                else:
                    out(type='dump', ok=False, text=err)
                continue
            w = cmd.get('write')
            if w:
                if conn is None or not info:
                    out(type='written', ok=False, text='No tag on the reader.')
                    continue
                try:
                    ok, text = write_tag(Tag(conn), info, w)
                    if ok:
                        info = read_tag(Tag(conn), bytes(conn.getATR()))
                        out(type='tag', **info)
                    out(type='written', ok=ok, text=text)
                except Exception as e:
                    out(type='written', ok=False, text='Writing failed: keep the tag on the reader.')


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
