// reverse-complement (Benchmarks Game), same algorithm as main.tin. node main.js < input
import fs from 'node:fs'
const WIDTH = 60
const t = new Uint8Array(256).map((_, i) => i)
const from = 'ACGTUMRWSYKVHDBN', to = 'TGCAAKYWSRMBDHVN'
for (let i = 0; i < from.length; i++) { t[from.charCodeAt(i)] = to.charCodeAt(i); t[from.charCodeAt(i) | 32] = to.charCodeAt(i) }
const out = []
function flush(header, body) {
  if (!header) return
  out.push(Buffer.from(header + '\n'))
  const s = Buffer.from(body.join(''), 'latin1')
  let i = s.length
  const res = Buffer.alloc(i + Math.ceil(i / WIDTH))
  let o = 0
  while (i > 0) {
    const w = i < WIDTH ? i : WIDTH
    for (let k = 0; k < w; k++) res[o++] = t[s[i - 1 - k]]
    res[o++] = 10
    i -= w
  }
  out.push(res.subarray(0, o))
}
let header = '', body = []
const lines = fs.readFileSync(0, 'latin1').split('\n')
if (lines[lines.length - 1] === '') lines.pop()
for (const l of lines) {
  if (l[0] === '>') { flush(header, body); header = l; body = [] } else body.push(l)
}
flush(header, body)
fs.writeSync(1, Buffer.concat(out))
