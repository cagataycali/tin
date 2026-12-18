// Mandelbrot set: floating-point arithmetic in nested loops.
function escape(cr, ci, limit) {
  let zr = 0.0, zi = 0.0, i = 0
  while (i < limit && zr * zr + zi * zi <= 4.0) {
    const next = zr * zr - zi * zi + cr
    zi = 2.0 * zr * zi + ci
    zr = next
    i++
  }
  return i
}

const size = 800
let total = 0, inside = 0
for (let row = 0; row < size; row++) {
  for (let col = 0; col < size; col++) {
    const x = col / size * 3.0 - 2.0
    const y = row / size * 3.0 - 1.5
    const n = escape(x, y, 200)
    total += n
    if (n === 200) inside++
  }
}
console.log(`${size}x${size}: ${inside} points inside, ${total} iterations`)
