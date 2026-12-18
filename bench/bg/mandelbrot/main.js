// mandelbrot (Benchmarks Game), same algorithm as main.tin. node main.js N > out.pbm
import fs from 'node:fs'
const n = +(process.argv[2] ?? 200)
const rowBytes = (n + 7) >> 3
const out = Buffer.alloc(rowBytes * n)
let o = 0
for (let y = 0; y < n; y++) {
  const ci = 2 * y / n - 1
  let bits = 0, count = 0
  for (let x = 0; x < n; x++) {
    const cr = 2 * x / n - 1.5
    let zr = 0, zi = 0, tr = 0, ti = 0
    for (let i = 0; i < 50 && tr + ti <= 4; i++) { zi = 2 * zr * zi + ci; zr = tr - ti + cr; tr = zr * zr; ti = zi * zi }
    bits = (bits << 1) | (tr + ti <= 4 ? 1 : 0)
    if (++count === 8) { out[o++] = bits; bits = 0; count = 0 }
  }
  if (count) out[o++] = bits << (8 - count)
}
fs.writeSync(1, `P4\n${n} ${n}\n`)
fs.writeSync(1, out, 0, o)
