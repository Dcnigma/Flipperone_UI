"""Runs nmap (arguments passed on) in a pseudo-terminal and copies its output
to stdout. Without a terminal nmap buffers its output and leaves out the
progress. When this process ends, the terminal closes and nmap ends too."""
import os
import pty
import sys

pid, terminal = pty.fork()
if pid == 0:
    try:
        os.execvp('nmap', ['nmap'] + sys.argv[1:])
    except OSError:
        os._exit(127)
while True:
    try:
        data = os.read(terminal, 65536)
    except OSError:    # nmap has ended
        break
    if not data:
        break
    os.write(1, data)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 255)
