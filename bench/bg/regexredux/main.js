// regex-redux (Benchmarks Game), same steps as main.tin, with JavaScript's RegExp. node main.js < input
import fs from 'node:fs'
const input = fs.readFileSync(0, 'latin1')
const seq = input.replace(/>.*\n|\n/g, '')
const variants = ['agggtaaa|tttaccct', '[cgt]gggtaaa|tttaccc[acg]', 'a[act]ggtaaa|tttacc[agt]t', 'ag[act]gtaaa|tttac[agt]ct',
  'agg[act]taaa|ttta[agt]cct', 'aggg[acg]aaa|ttt[cgt]ccct', 'agggt[cgt]aa|tt[acg]accct', 'agggta[cgt]a|t[acg]taccct',
  'agggtaa[cgt]|[acg]ttaccct']
const out = []
for (const v of variants) out.push(`${v} ${(seq.match(new RegExp(v, 'g')) ?? []).length}`)
const subs = [['tHa[Nt]', '<4>'], ['aND|caN|Ha[DS]|WaS', '<3>'], ['a[NSt]|BY', '<2>'], ['<[^>]*>', '|'], ['\\|[^|][^|]*\\|', '-']]
let s = seq
for (const [p, w] of subs) s = s.replace(new RegExp(p, 'g'), w)
out.push('', input.length, seq.length, s.length)
console.log(out.join('\n'))
