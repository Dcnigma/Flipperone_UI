"""File actions for the Files app. One action per run: a JSON request on stdin,
JSON lines with the progress and at last the result on stdout.

files.js starts this as the normal user, or as root when Admin is on.
Nothing is ever overwritten without conflict='replace', and then only a file by
a file. Copies get a temporary name until they are complete.
"""
import codecs
import errno
import json
import os
import re
import shutil
import signal
import stat
import sys
import time

CHUNK, REPORT_S, MEASURE_S = 1 << 20, 0.3, 8
TEXT_MAX = 256 << 10            # larger files: only the first part, to look at
# Nothing at or in these folders is moved, renamed, deleted or replaced.
PROTECTED = [q for p in os.environ.get('FILES_PROTECTED', '').split(':') if p for q in (p, os.path.realpath(p))]     # /bin is a link
# These folders themselves stay, what is in them may go.
KEEP = [os.path.realpath(p) for p in os.environ.get('FILES_KEEP', '').split(':') if p]
REASONS = {
    errno.EACCES: 'No permission', errno.EPERM: 'No permission', errno.ENOSPC: 'Not enough space', errno.EDQUOT: 'Not enough space',
    errno.EROFS: 'This place is read-only', errno.ENOENT: 'Not there any more', errno.EIO: 'Disk error',
    errno.ENODEV: 'Disk was removed', errno.ENAMETOOLONG: 'Name is too long', errno.EINVAL: 'Name not allowed here',
    errno.EHOSTDOWN: 'Not reachable', errno.EHOSTUNREACH: 'Not reachable', errno.ETIMEDOUT: 'Not reachable', errno.ENOTCONN: 'Not reachable',
    errno.EFBIG: 'File is too big for this disk', errno.ENOTEMPTY: 'Folder is not empty', errno.EEXIST: 'Name already exists',
}


class Problem(Exception):
    pass


def out(**data):
    print(json.dumps(data), flush=True)


def good_name(name):
    if not name or name in ('.', '..') or '/' in name or '\0' in name or len(os.fsencode(name)) > 255:
        raise Problem('Name not allowed')
    return name


def mounts():
    try:
        with open('/proc/mounts', encoding='utf-8', errors='surrogateescape') as f:
            return [re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), l.split(' ')[1]) for l in f]
    except OSError:
        return []


def not_protected(path):
    real = os.path.join(os.path.realpath(os.path.dirname(path)), os.path.basename(path))
    below = real.rstrip('/') + '/'
    if any((real + '/').startswith(p + '/') for p in PROTECTED) or any((p + '/').startswith(below) for p in PROTECTED + KEEP):
        raise Problem('%s is needed by this device' % os.path.basename(path))
    if any((m + '/').startswith(below) for m in mounts()):
        raise Problem('%s is or has a disk' % os.path.basename(path))


def free_name(folder, name):
    """'photo.jpg' -> 'photo (2).jpg'"""
    base, ext = os.path.splitext(name)
    n = 2
    while os.path.lexists(os.path.join(folder, name)):
        name = '%s (%d)%s' % (base, n, ext)
        n += 1
    return name


def measure(paths, limit=None):
    """Bytes and number of files; complete=False when it took too long."""
    size = files = 0
    stop = time.time() + limit if limit else None
    for top in paths:
        if os.path.isdir(top) and not os.path.islink(top):
            for base, _, names in os.walk(top):
                for n in names:
                    try:
                        size += os.lstat(os.path.join(base, n)).st_size
                        files += 1
                    except OSError:
                        pass
                if stop and time.time() > stop:
                    return size, files, False
        else:
            size += os.lstat(top).st_size
            files += 1
    return size, files, True


# ── Changing ──
class Work:
    def __init__(self, total, files):
        self.total, self.files, self.done, self.count = total, files, 0, 0
        self.said, self.name, self.temp, self.skipped = 0, '', None, 0
        self.owner = None               # as root: who gets the copies, None = same as the original

    def tell(self, force=False):
        now = time.time()
        if force or now - self.said > REPORT_S:
            self.said = now
            out(progress={'done': self.done, 'total': self.total, 'count': self.count, 'files': self.files, 'name': self.name})

    def finish(self, src, dst):
        """Owner (only root can set it), rights and time; not every disk keeps them."""
        if os.geteuid() == 0:
            i = os.lstat(src)
            try:
                os.chown(dst, *(self.owner or (i.st_uid, i.st_gid)), follow_symlinks=False)
            except OSError:
                pass
        if not os.path.islink(dst):
            try:
                shutil.copystat(src, dst)
            except OSError:
                pass

    def copy_file(self, src, dst):
        """dst is the final name and does not exist, or may be replaced."""
        self.name = os.path.basename(src)
        self.tell()
        info = os.lstat(src)
        if stat.S_ISLNK(info.st_mode):
            try:
                os.symlink(os.readlink(src), dst)
                self.finish(src, dst)
            except OSError as e:
                if e.errno not in (errno.EPERM, errno.EOPNOTSUPP):
                    raise
                self.skipped += 1       # USB sticks cannot hold links
        elif not stat.S_ISREG(info.st_mode):
            self.skipped += 1
        else:
            self.temp = os.path.join(os.path.dirname(dst), '.copying-%d' % os.getpid())
            with open(src, 'rb') as a, open(self.temp, 'xb') as b:
                while True:
                    data = a.read(CHUNK)
                    if not data:
                        break
                    b.write(data)
                    self.done += len(data)
                    self.tell()
                b.flush()
                os.fsync(b.fileno())    # really on the disk before anything is removed
            if os.path.getsize(self.temp) != os.stat(src).st_size:
                raise Problem('%s changed while copying' % self.name)
            self.finish(src, self.temp)
            os.replace(self.temp, dst)
            self.temp = None
        self.count += 1

    def copy(self, src, dst):
        if os.path.isdir(src) and not os.path.islink(src):
            os.mkdir(dst)
            for name in sorted(os.listdir(src)):
                self.copy(os.path.join(src, name), os.path.join(dst, name))
            self.finish(src, dst)
        else:
            self.copy_file(src, dst)

    def delete(self, path):
        self.name = os.path.basename(path)
        self.tell()
        if os.path.isdir(path) and not os.path.islink(path):
            for name in os.listdir(path):
                self.delete(os.path.join(path, name))
            os.rmdir(path)
        else:
            os.unlink(path)
            self.count += 1


def transfer(paths, folder, move, conflict):
    if not os.path.isdir(folder):
        raise Problem('Folder not there any more')
    real = os.path.realpath(folder)
    taken = []
    for p in paths:
        if not os.path.lexists(p):
            raise Problem('%s is not there any more' % os.path.basename(p))
        if os.path.isdir(p) and not os.path.islink(p) and (real + '/').startswith(os.path.realpath(p) + '/'):
            raise Problem('Cannot put a folder inside itself')
        same = os.path.realpath(os.path.dirname(p)) == real
        if move:
            not_protected(p)
            if same:
                raise Problem('Already in this folder')
        target = os.path.join(folder, os.path.basename(p))
        if os.path.lexists(target) and not same:
            taken.append((os.path.basename(p), os.path.isdir(p) or os.path.isdir(target) or os.path.islink(target)))
    if taken and conflict not in ('both', 'replace'):
        return {'conflicts': [n for n, _ in taken], 'replaceable': not any(d for _, d in taken)}
    if conflict == 'replace' and any(d for _, d in taken):
        raise Problem('Folders are not replaced')
    if conflict == 'replace':
        for name, _ in taken:
            not_protected(os.path.join(folder, name))

    device = os.stat(folder).st_dev
    heavy = [p for p in paths if not move or os.lstat(p).st_dev != device]
    size, files, _ = measure(heavy)
    if size > shutil.disk_usage(folder).free:
        raise Problem('Not enough space')
    work, finished = Work(size, files), 0
    if not move:
        i = os.stat(folder)
        work.owner = (i.st_uid, i.st_gid)
    try:
        for p in paths:
            name = os.path.basename(p)
            if conflict != 'replace' or os.path.realpath(os.path.dirname(p)) == real:
                name = free_name(folder, name)
            target = os.path.join(folder, name)
            if p not in heavy:
                os.rename(p, target)
            else:
                fresh = not os.path.lexists(target)
                before = work.skipped
                try:
                    work.copy(p, target)
                except BaseException:
                    # Leave no half folders; the original is untouched.
                    if fresh and os.path.isdir(target) and not os.path.islink(target):
                        shutil.rmtree(target, ignore_errors=True)
                    raise
                if move and work.skipped == before:
                    work.total = 0
                    work.delete(p)
            finished += 1
    except (OSError, Problem, KeyboardInterrupt) as e:
        if work.temp and os.path.exists(work.temp):
            os.unlink(work.temp)
        return {'error': reason(e), 'finished': finished, 'items': len(paths)}
    return {'finished': finished, 'items': len(paths), 'skipped': work.skipped}


def delete(paths):
    for p in paths:
        not_protected(p)
    work, finished = Work(0, measure(paths)[1]), 0
    try:
        for p in paths:
            work.delete(p)
            finished += 1
    except (OSError, KeyboardInterrupt) as e:
        return {'error': reason(e), 'finished': finished, 'items': len(paths)}
    return {'finished': finished, 'items': len(paths)}


def rename(path, name):
    not_protected(path)
    target = os.path.join(os.path.dirname(path), good_name(name))
    # On a USB stick "a.txt" and "A.txt" are the same file: changing only that is fine.
    if os.path.lexists(target) and not os.path.samestat(os.lstat(path), os.lstat(target)):
        raise Problem('Name already exists')
    os.rename(path, target)
    return {'name': name}


def make_folder(path, name):
    target = os.path.join(path, good_name(name))
    os.mkdir(target)
    if os.geteuid() == 0:
        i = os.stat(path)
        try:
            os.chown(target, i.st_uid, i.st_gid)
        except OSError:
            pass
    return {'name': name}


def total(paths):
    size, files, complete = measure(paths, MEASURE_S)
    return {'size': size, 'files': files, 'complete': complete}


# ── Text ──
def stamp(i):
    return '%d-%d-%d' % (i.st_ino, i.st_size, i.st_mtime_ns)


def read_text(path):
    if not os.path.isfile(path):
        raise Problem('Not a text file')
    with open(path, 'rb') as f:
        info = os.fstat(f.fileno())
        data = f.read(TEXT_MAX + 1)
    part = len(data) > TEXT_MAX
    data = data[:TEXT_MAX]
    if b'\0' in data:
        raise Problem('Not a text file')
    encoding = 'utf-8'
    try:
        # A letter can be cut in half at the end of a part.
        text = codecs.getincrementaldecoder(encoding)().decode(data, not part)
    except UnicodeDecodeError:
        encoding, text = 'latin-1', data.decode('latin-1')
        if sum(c < 32 and c not in (9, 10, 12, 13, 27) or 127 <= c < 160 for c in data) > len(data) / 50:
            raise Problem('Not a text file')
    real, writable = os.path.realpath(path), not part
    try:
        not_protected(real)
    except Problem:
        writable = False
    return {'text': text, 'encoding': encoding, 'part': part, 'stamp': stamp(info),
            'writable': writable and os.access(real, os.W_OK) and os.access(os.path.dirname(real), os.W_OK)}


def write_text(path, text, encoding, old):
    """old: stamp from reading, None to save over newer changes. Complete or not at all."""
    real = os.path.realpath(path)       # through a link: change the file, keep the link
    not_protected(real)
    if encoding not in ('utf-8', 'latin-1') or not isinstance(text, str):
        raise Problem('Not a text file')
    try:
        data = text.encode(encoding)
    except UnicodeEncodeError:
        raise Problem('Has letters this file cannot hold')
    info = os.stat(real)
    if old is not None and old != stamp(info):
        return {'changed': True}
    temp = os.path.join(os.path.dirname(real), '.saving-%d' % os.getpid())
    try:
        with open(temp, 'xb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if os.geteuid() == 0:
            try:
                os.chown(temp, info.st_uid, info.st_gid)
            except OSError:
                pass
        try:
            shutil.copymode(real, temp)
        except OSError:
            pass
        os.replace(temp, real)
    finally:
        if os.path.lexists(temp):
            os.unlink(temp)
    return {'stamp': stamp(os.stat(real))}


def reason(e):
    if isinstance(e, KeyboardInterrupt):
        return 'Stopped'
    if isinstance(e, OSError):
        return REASONS.get(e.errno, e.strerror or 'Failed')
    return str(e)


def main():
    def stop(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, stop)
    r = json.load(sys.stdin.buffer)
    op = r.get('op')
    paths = [os.path.normpath(p) for p in r.get('paths', [])]
    try:
        if not paths or not all(p.startswith('/') and (p.strip('/') or op == 'mkdir') for p in paths):
            raise Problem('Nothing chosen')
        if op == 'measure':
            result = total(paths)
        elif op in ('copy', 'move'):
            result = transfer(paths, os.path.normpath(r['to']), op == 'move', r.get('conflict'))
        elif op == 'delete':
            result = delete(paths)
        elif op == 'read':
            result = read_text(paths[0])
        elif op == 'write':
            result = write_text(paths[0], r.get('text'), r.get('encoding'), r.get('stamp'))
        elif op == 'rename':
            result = rename(paths[0], r.get('name'))
        elif op == 'mkdir':
            result = make_folder(paths[0], r.get('name'))
        else:
            raise Problem('Unknown action')
    except (OSError, Problem, KeyboardInterrupt) as e:
        result = {'error': reason(e)}
    out(result=result)


if __name__ == '__main__':
    main()
