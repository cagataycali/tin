# Mandelbrot set: floating-point arithmetic in nested loops.
def escape(cr, ci, limit):
    zr = 0.0
    zi = 0.0
    i = 0
    while i < limit and zr * zr + zi * zi <= 4.0:
        nxt = zr * zr - zi * zi + cr
        zi = 2.0 * zr * zi + ci
        zr = nxt
        i += 1
    return i

size = 800
total = 0
inside = 0
for row in range(size):
    for col in range(size):
        x = col / size * 3.0 - 2.0
        y = row / size * 3.0 - 1.5
        n = escape(x, y, 200)
        total += n
        if n == 200:
            inside += 1
print(f"{size}x{size}: {inside} points inside, {total} iterations")
