# Sorting two million random integers with a comparison function passed to the sort.


def next_rand(s):
    """Park-Miller "minimal standard" random numbers (Schrage's method: never overflows 32 bits)."""
    t = 16807 * (s % 127773) - 2836 * (s // 127773)
    return t + 2147483647 if t <= 0 else t


seed = 7
xs = []
for i in range(2000000):
    seed = next_rand(seed)
    xs.append(seed)
s = sorted(xs, key=lambda x: x)  # Python orders by a function of one item
for i in range(1, len(s)):
    if s[i - 1] > s[i]:
        raise SystemExit(f"not sorted at {i}")
check = 0
for i in range(0, len(s), 1000):
    check = (check + s[i] % 1000) % 1000000
print(f"{len(s)} sorted: first {s[0]}, median {s[len(s) // 2]}, last {s[-1]}, check {check}")
