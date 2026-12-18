# reverse-complement (Benchmarks Game), same algorithm as main.tin. python3 main.py < input
import sys
WIDTH = 60
TABLE = bytes.maketrans(b'ACGTUMRWSYKVHDBNacgtumrwsykvhdbn', b'TGCAAKYWSRMBDHVNTGCAAKYWSRMBDHVN')
out = sys.stdout.buffer

def flush(header, body):
    if not header:
        return
    out.write(header + b'\n')
    s = b''.join(body).translate(TABLE)[::-1]
    for i in range(0, len(s), WIDTH):
        out.write(s[i:i + WIDTH] + b'\n')

header, body = b'', []
for line in sys.stdin.buffer:
    line = line.rstrip(b'\n')
    if line.startswith(b'>'):
        flush(header, body)
        header, body = line, []
    else:
        body.append(line)
flush(header, body)
