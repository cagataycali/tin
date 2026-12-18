// Spectral norm: the largest eigenvalue of an infinite matrix, by power iteration (n = first argument).
const a = (i, j) => 1 / (((i + j) * (i + j + 1)) / 2 + i + 1)

function mulAv(v, out) {
  for (let i = 0; i < v.length; i++) {
    let s = 0
    for (let j = 0; j < v.length; j++) s += a(i, j) * v[j]
    out[i] = s
  }
}

function mulAtv(v, out) {
  for (let i = 0; i < v.length; i++) {
    let s = 0
    for (let j = 0; j < v.length; j++) s += a(j, i) * v[j]
    out[i] = s
  }
}

function mulAtAv(v, out, tmp) {
  mulAv(v, tmp)
  mulAtv(tmp, out)
}

const n = +(process.argv[2] ?? 100)
const u = new Array(n).fill(1)
const v = new Array(n).fill(0)
const tmp = new Array(n).fill(0)
for (let i = 0; i < 10; i++) {
  mulAtAv(u, v, tmp)
  mulAtAv(v, u, tmp)
}
let vBv = 0, vv = 0
for (let i = 0; i < n; i++) {
  vBv += u[i] * v[i]
  vv += v[i] * v[i]
}
console.log(Math.sqrt(vBv / vv).toFixed(9))
