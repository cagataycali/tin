# Drive a command on a real terminal (pty): type each turn at "\n# ", answer each [y/N] in order, Ctrl-D after the last turn. Prints the transcript. Used by tests/harness-live.test.ts.
import os, pty, sys, time, select, json
turns = json.loads(sys.argv[1]); answers = json.loads(sys.argv[2]); cmd = sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
buf = b''; out = b''
def read(t=0.5):
    global buf, out
    r, _, _ = select.select([fd], [], [], t)
    if r:
        try: d = os.read(fd, 65536)
        except OSError: return False
        if not d: return False
        buf += d; out += d
    return True
ti = 0; ai = 0; deadline = time.time() + 900
while time.time() < deadline:
    if not read(): break
    if buf.endswith(b'[y/N] '):
        os.write(fd, (answers[ai] + '\n').encode()); ai += 1; buf = b''
    elif buf.endswith(b'\n# ') or buf.endswith(b'\r\n# '):
        if ti < len(turns): os.write(fd, (turns[ti] + '\n').encode()); ti += 1; buf = b''
        else: os.write(fd, b'\x04'); buf = b''
_, st = os.waitpid(pid, 0)
sys.stdout.write(out.decode('utf8', 'replace')); print(f"\n[exit {os.waitstatus_to_exitcode(st)}]")
