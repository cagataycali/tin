// A baseline JPEG encoder (ITU T.81: sequential DCT, Huffman, 8-bit, YCbCr 4:4:4, the Annex K tables), for camera
// frames a policy server wants as JPEG (agi.diy's agi-wire/1). Small and dependency-free; the same frame gives the
// same bytes on every host. Browser-safe.

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
]
// Annex K.1 quantisation tables (natural order)
const QL = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99]
const QC = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99]
// Annex K.3 Huffman tables: code counts per length 1..16, then the symbols
const DC_L_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], DC_L_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
const DC_C_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], DC_C_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
const AC_L_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d]
const AC_L_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
  0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
  0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
]
const AC_C_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77]
const AC_C_VALS = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
  0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
  0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
]

type Codes = { code: Uint16Array, len: Uint8Array }
function huffman(bits: number[], vals: number[]): Codes {
  const code = new Uint16Array(256), len = new Uint8Array(256)
  let c = 0, k = 0
  for (let l = 1; l <= 16; l++) {
    for (let i = 0; i < bits[l - 1]; i++) { code[vals[k]] = c; len[vals[k]] = l; k++; c++ }
    c <<= 1
  }
  return { code, len }
}
const DCL = huffman(DC_L_BITS, DC_L_VALS), DCC = huffman(DC_C_BITS, DC_C_VALS), ACL = huffman(AC_L_BITS, AC_L_VALS), ACC = huffman(AC_C_BITS, AC_C_VALS)

function scaled(q: number[], quality: number): number[] {
  const s = quality < 50 ? 5000 / quality : 200 - 2 * quality
  return q.map((x) => Math.min(255, Math.max(1, Math.floor((x * s + 50) / 100))))
}

// the 8×8 DCT-II as a matrix: C[u][x] = c(u)/2 · cos((2x+1)uπ/16)
const DCT = new Float64Array(64)
for (let u = 0; u < 8; u++) for (let x = 0; x < 8; x++) DCT[u * 8 + x] = (u === 0 ? Math.SQRT1_2 : 1) / 2 * Math.cos(((2 * x + 1) * u * Math.PI) / 16)

class Bits {
  out: number[] = []
  private acc = 0
  private n = 0
  put(code: number, len: number) {
    for (let i = len - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | ((code >> i) & 1)
      if (++this.n === 8) { this.out.push(this.acc); if (this.acc === 0xff) this.out.push(0); this.acc = 0; this.n = 0 }
    }
  }
  flush() { if (this.n) this.put(0x7f, 8 - this.n) }
}

function magnitude(v: number): [number, number] {
  const a = Math.abs(v)
  let size = 0
  while (a >> size) size++
  return [size, v < 0 ? v + (1 << size) - 1 : v]
}

/** An RGBA (or RGB with channels = 3) frame as baseline JPEG bytes; quality 1..100 (default 90). */
export function encodeJpeg(f: { w: number, h: number, rgba: Uint8Array }, quality = 90, channels = 4): Uint8Array {
  const { w, h } = f, px = f.rgba
  if (!(w >= 1 && h >= 1 && w <= 65535 && h <= 65535) || px.length < w * h * channels) throw new Error(`a ${w}×${h} frame needs ${w * h * channels} bytes, got ${px.length}`)
  const ql = scaled(QL, quality), qc = scaled(QC, quality)
  const head: number[] = []
  const u16 = (x: number) => head.push(x >> 8, x & 255)
  head.push(0xff, 0xd8)
  // APP0 JFIF
  head.push(0xff, 0xe0); u16(16); head.push(0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0); u16(1); u16(1); head.push(0, 0)
  // DQT: both tables, zigzag order
  head.push(0xff, 0xdb); u16(132)
  head.push(0); for (const z of ZIGZAG) head.push(ql[z])
  head.push(1); for (const z of ZIGZAG) head.push(qc[z])
  // SOF0: 8-bit, h × w, 3 components 1×1
  head.push(0xff, 0xc0); u16(17); head.push(8); u16(h); u16(w); head.push(3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1)
  // DHT: the four Annex K tables
  const dht = (cls: number, bits: number[], vals: number[]) => { head.push(0xff, 0xc4); u16(19 + vals.length); head.push(cls, ...bits, ...vals) }
  dht(0x00, DC_L_BITS, DC_L_VALS); dht(0x10, AC_L_BITS, AC_L_VALS); dht(0x01, DC_C_BITS, DC_C_VALS); dht(0x11, AC_C_BITS, AC_C_VALS)
  // SOS
  head.push(0xff, 0xda); u16(12); head.push(3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0)

  const bits = new Bits()
  const pred = [0, 0, 0]
  const blk = new Float64Array(64), tmp = new Float64Array(64)
  const Y = new Float64Array(64), Cb = new Float64Array(64), Cr = new Float64Array(64)
  const block = (src: Float64Array, q: number[], c: number, dc: Codes, ac: Codes) => {
    // rows then columns
    for (let y = 0; y < 8; y++) for (let u = 0; u < 8; u++) { let s = 0; for (let x = 0; x < 8; x++) s += DCT[u * 8 + x] * src[y * 8 + x]; tmp[y * 8 + u] = s }
    for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) { let s = 0; for (let y = 0; y < 8; y++) s += DCT[v * 8 + y] * tmp[y * 8 + u]; blk[v * 8 + u] = s }
    const zz = new Int32Array(64)
    for (let i = 0; i < 64; i++) zz[i] = Math.round(blk[ZIGZAG[i]] / q[ZIGZAG[i]])
    const d = zz[0] - pred[c]
    pred[c] = zz[0]
    const [ds, dv] = magnitude(d)
    bits.put(dc.code[ds], dc.len[ds])
    if (ds) bits.put(dv, ds)
    let run = 0
    for (let i = 1; i < 64; i++) {
      if (zz[i] === 0) { run++; continue }
      while (run > 15) { bits.put(ac.code[0xf0], ac.len[0xf0]); run -= 16 }
      const [s, v] = magnitude(zz[i])
      const sym = (run << 4) | s
      bits.put(ac.code[sym], ac.len[sym])
      bits.put(v, s)
      run = 0
    }
    if (run) bits.put(ac.code[0], ac.len[0])
  }
  for (let by = 0; by < h; by += 8) {
    for (let bx = 0; bx < w; bx += 8) {
      for (let y = 0; y < 8; y++) {
        const sy = Math.min(h - 1, by + y)
        for (let x = 0; x < 8; x++) {
          const o = (sy * w + Math.min(w - 1, bx + x)) * channels
          const r = px[o], g = px[o + 1], b = px[o + 2], k = y * 8 + x
          Y[k] = 0.299 * r + 0.587 * g + 0.114 * b - 128
          Cb[k] = -0.168736 * r - 0.331264 * g + 0.5 * b
          Cr[k] = 0.5 * r - 0.418688 * g - 0.081312 * b
        }
      }
      block(Y, ql, 0, DCL, ACL); block(Cb, qc, 1, DCC, ACC); block(Cr, qc, 2, DCC, ACC)
    }
  }
  bits.flush()
  const out = new Uint8Array(head.length + bits.out.length + 2)
  out.set(head)
  out.set(bits.out, head.length)
  out[out.length - 2] = 0xff; out[out.length - 1] = 0xd9
  return out
}
