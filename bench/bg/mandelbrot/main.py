# mandelbrot (Benchmarks Game), same algorithm as main.tin. python3 main.py N > out.pbm
import sys
n = int(sys.argv[1]) if len(sys.argv) > 1 else 200
out = bytearray()
for y in range(n):
    ci = 2.0 * y / n - 1.0
    bits = count = 0
    for x in range(n):
        cr = 2.0 * x / n - 1.5
        zr = zi = tr = ti = 0.0
        i = 0
        while i < 50 and tr + ti <= 4.0:
            zi = 2.0 * zr * zi + ci
            zr = tr - ti + cr
            tr = zr * zr
            ti = zi * zi
            i += 1
        bits = (bits << 1) | (tr + ti <= 4.0)
        count += 1
        if count == 8:
            out.append(bits)
            bits = count = 0
    if count:
        out.append((bits << (8 - count)) & 255)
sys.stdout.buffer.write(b'P4\n%d %d\n' % (n, n) + bytes(out))
