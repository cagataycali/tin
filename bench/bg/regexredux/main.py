# regex-redux (Benchmarks Game), same steps as main.tin, with Python's re. python3 main.py < input
import re
import sys
data = sys.stdin.buffer.read().decode('latin1')
seq = re.sub('>.*\n|\n', '', data)
variants = ['agggtaaa|tttaccct', '[cgt]gggtaaa|tttaccc[acg]', 'a[act]ggtaaa|tttacc[agt]t', 'ag[act]gtaaa|tttac[agt]ct',
            'agg[act]taaa|ttta[agt]cct', 'aggg[acg]aaa|ttt[cgt]ccct', 'agggt[cgt]aa|tt[acg]accct', 'agggta[cgt]a|t[acg]taccct',
            'agggtaa[cgt]|[acg]ttaccct']
for v in variants:
    print(v, len(re.findall(v, seq)))
s = seq
for p, w in [('tHa[Nt]', '<4>'), ('aND|caN|Ha[DS]|WaS', '<3>'), ('a[NSt]|BY', '<2>'), ('<[^>]*>', '|'), ('\\|[^|][^|]*\\|', '-')]:
    s = re.sub(p, w, s)
print()
print(len(data))
print(len(seq))
print(len(s))
