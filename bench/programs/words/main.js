// Strings: build a text, split it, count words in a map, write JSON by hand.

/** Park-Miller "minimal standard" random numbers (Schrage's method: never overflows 32 bits). */
function nextRand(s) {
  const t = 16807 * (s % 127773) - 2836 * Math.floor(s / 127773)
  return t <= 0 ? t + 2147483647 : t
}

const syl = ['ka', 'to', 'ri', 'ne', 'su', 'lo', 'mi', 'pa']
let seed = 42
const parts = []
for (let i = 0; i < 1000000; i++) {
  seed = nextRand(seed)
  const r = seed % 512
  parts.push(syl[r % 8] + syl[Math.floor(r / 8) % 8] + syl[Math.floor(r / 64)])
}
const text = parts.join(' ')

const counts = new Map()
for (const w of text.split(' ')) counts.set(w, (counts.get(w) ?? 0) + 1)

const fields = []
let best = ''
let bestN = 0
for (const k of [...counts.keys()].sort()) {
  const n = counts.get(k)
  fields.push(`"${k}":${n}`)
  if (n > bestN) { best = k; bestN = n }
}
const json = '{' + fields.join(',') + '}'
console.log(`${text.length} chars, ${counts.size} distinct words, json ${json.length} chars, top ${best} x${bestN}`)
