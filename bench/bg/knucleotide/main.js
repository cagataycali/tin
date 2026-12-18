// k-nucleotide (Benchmarks Game), same algorithm as main.tin (string keys in a Map). node main.js < input
import fs from 'node:fs'
function counts(seq, k) {
  const m = new Map()
  for (let i = 0; i + k <= seq.length; i++) {
    const key = seq.slice(i, i + k)
    m.set(key, (m.get(key) ?? 0) + 1)
  }
  return m
}
const out = []
function frequencies(seq, k) {
  const m = counts(seq, k)
  const total = seq.length - k + 1
  const ranked = [...m.keys()].sort((a, b) => m.get(b) - m.get(a) || (a < b ? -1 : a > b ? 1 : 0))
  for (const key of ranked) out.push(`${key} ${(100 * m.get(key) / total).toFixed(3)}`)
  out.push('')
}
let inThree = false
const parts = []
for (const l of fs.readFileSync(0, 'latin1').split('\n')) {
  if (l[0] === '>') inThree = l.startsWith('>THREE')
  else if (inThree) parts.push(l)
}
const seq = parts.join('').toUpperCase()
frequencies(seq, 1)
frequencies(seq, 2)
for (const s of ['GGT', 'GGTA', 'GGTATT', 'GGTATTTTAATT', 'GGTATTTTAATTTATAGT']) out.push(`${counts(seq, s.length).get(s) ?? 0}\t${s}`)
process.stdout.write(out.join('\n') + '\n')
