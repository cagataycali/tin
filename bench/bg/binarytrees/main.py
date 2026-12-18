# Binary trees: allocate and free many small trees (the benchmarks-game shape).
import sys


def make(depth):
    # a node is a (left, right) tuple; None is the empty tree
    if depth == 0:
        return (None, None)
    return (make(depth - 1), make(depth - 1))


def check(t):
    if t is None:
        return 0
    left, right = t
    return 1 + check(left) + check(right)


max_depth = max(6, int(sys.argv[1]) if len(sys.argv) > 1 else 10)
stretch = max_depth + 1
print(f"stretch tree of depth {stretch}\t check: {check(make(stretch))}")
long_lived = make(max_depth)
for depth in range(4, max_depth + 1, 2):
    iterations = 1 << (max_depth - depth + 4)
    total = 0
    for i in range(iterations):
        total += check(make(depth))
    print(f"{iterations}\t trees of depth {depth}\t check: {total}")
print(f"long lived tree of depth {max_depth}\t check: {check(long_lived)}")
