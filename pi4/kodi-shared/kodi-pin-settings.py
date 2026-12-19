#!/usr/bin/env python3
"""Kali and LibreELEC share one Kodi guisettings.xml (kodi/ on the Media
partition, next to this script), but a few settings belong to each system:
its screen, audio device, video decoder, web server. Run before Kodi starts:

    kodi-pin-settings.py <userdata/guisettings.xml> <pins file>

- If the shared file is empty or broken (power lost right after Kodi saved
  it), restore the last good copy (guisettings.xml.good).
- If the userdata path is no longer a link to the shared file (Kodi wrote
  its own after finding an empty one), keep that file as .local and link
  again.
- Put this system's values back (pins file: "setting.id = value" lines).
- Save a good copy; each file is flushed to the card as it is written."""
import os, re, shutil, sys, tempfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
SHARED = os.path.join(HERE, 'guisettings.xml')
GOOD = SHARED + '.good'

def valid(path):
    try:
        return os.path.getsize(path) > 0 and ET.parse(path).getroot().tag == 'settings'
    except Exception:
        return False

def write(path, text):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)

def pins(path):
    out = {}
    for line in open(path, encoding='utf-8'):
        line = line.split('#', 1)[0].strip()
        if '=' in line:
            k, v = line.split('=', 1)
            out[k.strip()] = v.strip()
    return out

def esc(v):
    return v.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')

def main():
    link, pinfile = sys.argv[1], sys.argv[2]
    notes = []
    if not valid(SHARED):
        if valid(GOOD):
            write(SHARED, open(GOOD, encoding='utf-8').read())
            notes.append('restored the shared file from its good copy')
        elif not os.path.islink(link) and valid(link):
            write(SHARED, open(link, encoding='utf-8').read())
            notes.append('shared file made from this system\'s own')
        else:
            print('no good settings file, Kodi starts with defaults')
            return
    if not os.path.islink(link) or os.path.realpath(link) != os.path.realpath(SHARED):
        if os.path.lexists(link):
            os.replace(link, link + '.local')
        os.symlink(SHARED, link)
        notes.append('linked again (this system\'s own file kept as guisettings.xml.local)')

    text = open(SHARED, encoding='utf-8').read()
    changed = []
    for key, val in pins(pinfile).items():
        new = '<setting id="%s">%s</setting>' % (key, esc(val))
        pat = re.compile(r'<setting id="%s"[^>]*?(?:/>|>[^<]*</setting>)' % re.escape(key))
        m = pat.search(text)
        if m:
            if m.group(0) != new:
                text = text[:m.start()] + new + text[m.end():]
                changed.append(key)
        else:
            text = text.replace('</settings>', '    ' + new + '\n</settings>', 1)
            changed.append(key)
    if changed:
        write(SHARED, text)
        notes.append('pinned: ' + ', '.join(changed))
    if valid(SHARED):
        write(GOOD, text)
    # write() already flushed each file; a full os.sync() could wait on
    # every other pending write on the system (took over 10 s once).
    if notes:
        print('; '.join(notes))

main()
