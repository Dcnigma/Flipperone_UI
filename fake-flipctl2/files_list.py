"""Contents of one folder for the Files app, as JSON. Only reads.
files.js runs this as the normal user, or as root when Admin is on."""
import errno
import json
import os
import shutil
import sys

MAX_ENTRIES = 3000
REASONS = {errno.EACCES: 'No permission', errno.EPERM: 'No permission', errno.ENOENT: 'Not there any more',
           errno.ENOTDIR: 'Not a folder', errno.EIO: 'Disk error',
           errno.EHOSTDOWN: 'Not reachable', errno.EHOSTUNREACH: 'Not reachable', errno.ETIMEDOUT: 'Not reachable'}


def list_folder(path):
    entries, more = [], False
    with os.scandir(path) as it:
        for e in it:
            if len(entries) >= MAX_ENTRIES:
                more = True
                break
            item = {'name': e.name, 'dir': False, 'link': e.is_symlink(), 'size': None, 'time': None}
            try:
                item['dir'] = e.is_dir()
                info = e.stat(follow_symlinks=False)
                item['time'] = int(info.st_mtime)
                if not item['dir']:
                    item['size'] = info.st_size
            except OSError:
                pass
            entries.append(item)
    entries.sort(key=lambda e: (e['name'][0] == '.', not e['dir'], e['name'].casefold(), e['name']))
    return {'path': path, 'entries': entries, 'more': more,
            'writable': os.access(path, os.W_OK), 'free': shutil.disk_usage(path).free}


try:
    result = list_folder(sys.argv[1])
except OSError as e:
    result = {'path': sys.argv[1], 'error': REASONS.get(e.errno, e.strerror or 'Failed')}
print(json.dumps(result))      # plain ASCII, so odd file names cannot break it
