// pidigits (Benchmarks Game), the game's spigot algorithm with BigInt. node main.js N
const n = +(process.argv[2] ?? 27)
let numer = 1n, accum = 0n, denom = 1n, k = 0n, i = 0, line = ''
const out = []
const extract = (m) => (numer * m + accum) / denom
while (i < n) {
  k++
  const k2 = k * 2n + 1n
  accum = (accum + numer * 2n) * k2
  denom *= k2
  numer *= k
  if (numer > accum) continue
  const d = extract(3n)
  if (d !== extract(4n)) continue
  line += d
  i++
  if (i % 10 === 0) { out.push(`${line}\t:${i}`); line = '' }
  accum = (accum - denom * d) * 10n
  numer *= 10n
}
if (line) out.push(`${line.padEnd(10)}\t:${n}`)
console.log(out.join('\n'))
