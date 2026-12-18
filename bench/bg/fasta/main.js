// fasta (Benchmarks Game), same algorithm as main.tin. node main.js N
const IM = 139968, IA = 3877, IC = 29573, WIDTH = 60
const ALU = 'GGCCGGGCGCGGTGGCTCACGCCTGTAATCCCAGCACTTTGGGAGGCCGAGGCGGGCGGATCACCTGAGGTCAGGAGTTCGAGACCAGCCTGGCCAACATGGTGAAACCCCGTCTCTACTAAAAATACAAAAATTAGCCGGGCGTGGTGGCGCGCGCCTGTAATCCCAGCTACTCGGGAGGCTGAGGCAGGAGAATCGCTTGAACCCGGGAGGCGGAGGTTGCAGTGAGCCGAGATCGCGCCACTGCACTCCAGCCTGGGCGACAGAGCGAGACTCCGTCTCAAAAA'
const out = []
let outLen = 0
function emit(s) { out.push(s); outLen += s.length; if (outLen > 1 << 16) flush() }
function flush() { if (out.length) { process.stdout.write(out.join('')); out.length = 0; outLen = 0 } }
function repeatFasta(src, n) {
  const s = src + src.slice(0, WIDTH)
  let pos = 0
  while (n > 0) {
    const w = n < WIDTH ? n : WIDTH
    emit(s.slice(pos, pos + w) + '\n')
    pos += w; if (pos >= src.length) pos -= src.length
    n -= w
  }
}
function randomFasta(letters, probs, n, seed) {
  const cum = []; let acc = 0
  for (const p of probs) { acc += p; cum.push(acc) }
  const last = cum.length - 1
  while (n > 0) {
    const w = n < WIDTH ? n : WIDTH
    let line = ''
    for (let i = 0; i < w; i++) {
      seed = (seed * IA + IC) % IM
      const r = seed / IM
      let k = 0
      while (k < last && r >= cum[k]) k++
      line += letters[k]
    }
    emit(line + '\n')
    n -= w
  }
  return seed
}
const n = +(process.argv[2] ?? 1000)
emit('>ONE Homo sapiens alu\n'); repeatFasta(ALU, n * 2)
emit('>TWO IUB ambiguity codes\n')
const seed = randomFasta('acgtBDHKMNRSVWY', [0.27, 0.12, 0.12, 0.27, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02], n * 3, 42)
emit('>THREE Homo sapiens frequency\n')
randomFasta('acgt', [0.3029549426680, 0.1979883004921, 0.1975473066391, 0.3015094502008], n * 5, seed)
flush()
