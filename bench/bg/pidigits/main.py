# pidigits (Benchmarks Game), the game's spigot algorithm with Python's int. python3 main.py N
import sys
n = int(sys.argv[1]) if len(sys.argv) > 1 else 27
numer, accum, denom, k, i, line = 1, 0, 1, 0, 0, ''
while i < n:
    k += 1
    k2 = k * 2 + 1
    accum = (accum + numer * 2) * k2
    denom *= k2
    numer *= k
    if numer > accum:
        continue
    d = (numer * 3 + accum) // denom
    if d != (numer * 4 + accum) // denom:
        continue
    line += str(d)
    i += 1
    if i % 10 == 0:
        print('%s\t:%d' % (line, i))
        line = ''
    accum = (accum - denom * d) * 10
    numer *= 10
if line:
    print('%-10s\t:%d' % (line, n))
