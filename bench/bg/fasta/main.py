# fasta (Benchmarks Game), same algorithm as main.tin. python3 main.py N
import sys
IM, IA, IC, WIDTH = 139968, 3877, 29573, 60
ALU = ('GGCCGGGCGCGGTGGCTCACGCCTGTAATCCCAGCACTTTGGGAGGCCGAGGCGGGCGGATCACCTGAGGTCAGGAGTTCGAGACCAGCCTGGCC'
       'AACATGGTGAAACCCCGTCTCTACTAAAAATACAAAAATTAGCCGGGCGTGGTGGCGCGCGCCTGTAATCCCAGCTACTCGGGAGGCTGAGGCAGG'
       'AGAATCGCTTGAACCCGGGAGGCGGAGGTTGCAGTGAGCCGAGATCGCGCCACTGCACTCCAGCCTGGGCGACAGAGCGAGACTCCGTCTCAAAAA')
out = sys.stdout.write

def repeat_fasta(src, n):
    s = src + src[:WIDTH]
    pos = 0
    while n > 0:
        w = n if n < WIDTH else WIDTH
        out(s[pos:pos + w] + '\n')
        pos += w
        if pos >= len(src):
            pos -= len(src)
        n -= w

def random_fasta(letters, probs, n, seed):
    cum, acc = [], 0.0
    for p in probs:
        acc += p
        cum.append(acc)
    last = len(cum) - 1
    while n > 0:
        w = n if n < WIDTH else WIDTH
        line = []
        for _ in range(w):
            seed = (seed * IA + IC) % IM
            r = seed / IM
            k = 0
            while k < last and r >= cum[k]:
                k += 1
            line.append(letters[k])
        out(''.join(line) + '\n')
        n -= w
    return seed

n = int(sys.argv[1]) if len(sys.argv) > 1 else 1000
out('>ONE Homo sapiens alu\n'); repeat_fasta(ALU, n * 2)
out('>TWO IUB ambiguity codes\n')
seed = random_fasta('acgtBDHKMNRSVWY', [0.27, 0.12, 0.12, 0.27] + [0.02] * 11, n * 3, 42)
out('>THREE Homo sapiens frequency\n')
random_fasta('acgt', [0.3029549426680, 0.1979883004921, 0.1975473066391, 0.3015094502008], n * 5, seed)
