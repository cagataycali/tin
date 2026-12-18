# Strings: build a text, split it, count words in a map, write JSON by hand.


def next_rand(s):
    """Park-Miller "minimal standard" random numbers (Schrage's method: never overflows 32 bits)."""
    t = 16807 * (s % 127773) - 2836 * (s // 127773)
    return t + 2147483647 if t <= 0 else t


syl = ["ka", "to", "ri", "ne", "su", "lo", "mi", "pa"]
seed = 42
parts = []
for i in range(1000000):
    seed = next_rand(seed)
    r = seed % 512
    parts.append(syl[r % 8] + syl[r // 8 % 8] + syl[r // 64])
text = " ".join(parts)

counts = {}
for w in text.split(" "):
    counts[w] = counts.get(w, 0) + 1

fields = []
best = ""
best_n = 0
for k in sorted(counts):
    n = counts[k]
    fields.append(f'"{k}":{n}')
    if n > best_n:
        best, best_n = k, n
json = "{" + ",".join(fields) + "}"
print(f"{len(text)} chars, {len(counts)} distinct words, json {len(json)} chars, top {best} x{best_n}")
