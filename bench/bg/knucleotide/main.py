# k-nucleotide (Benchmarks Game), same algorithm as main.tin (string keys in a dict). python3 main.py < input
import sys

def counts(seq, k):
    m = {}
    for i in range(len(seq) - k + 1):
        key = seq[i:i + k]
        m[key] = m.get(key, 0) + 1
    return m

def frequencies(seq, k):
    m = counts(seq, k)
    total = len(seq) - k + 1
    for key in sorted(m, key=lambda x: (-m[x], x)):
        print('%s %.3f' % (key, 100.0 * m[key] / total))
    print()

in_three, parts = False, []
for line in sys.stdin:
    if line.startswith('>'):
        in_three = line.startswith('>THREE')
    elif in_three:
        parts.append(line.rstrip('\n'))
seq = ''.join(parts).upper()
frequencies(seq, 1)
frequencies(seq, 2)
for s in ['GGT', 'GGTA', 'GGTATT', 'GGTATTTTAATT', 'GGTATTTTAATTTATAGT']:
    print('%d\t%s' % (counts(seq, len(s)).get(s, 0), s))
