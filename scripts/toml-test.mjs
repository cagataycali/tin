// The TOML parser (prelude __toml_parse, std/toml, fromToml) against the official suite, opt-in (needs a checkout):
//   git clone --depth 1 https://github.com/toml-lang/toml-test /tmp/toml-test
//   node scripts/toml-test.mjs /tmp/toml-test        (every file in tests/files-toml-1.0.0)
// A valid file must parse to the suite's JSON (integers and floats compared as numbers, dates and times as text with
// T/t/space and Z/z treated alike, fractions without trailing zeros); an invalid file must be an Err. Prints each miss and a summary; exit 1 on a miss.
// Last run 2026-11-18 (toml-test 96fd088): 716 of 717; the one left is valid/integer/long.toml (9223372036854775807),
// an Err here because a Json number is a float.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const suite = process.argv[2]
if (!suite) { console.error('usage: node scripts/toml-test.mjs <toml-test checkout>'); process.exit(2) }
const tests = join(suite, 'tests')
const files = readFileSync(join(tests, 'files-toml-1.0.0'), 'utf8').split('\n').filter((f) => f.endsWith('.toml'))
const dir = mkdtempSync(join(tmpdir(), 'tin-toml-test-'))
const prog = join(dir, 'run.tin')
writeFileSync(prog, `import "std/toml"
fn main() {
  for f in args() {
    match readFile(f) {
      Ok(text) => match toml.parse(text) {
        Ok(j) => print("OK\\t{f}\\t{j.stringify()}"),
        Err(e) => print("ERR\\t{f}\\t{e.replace("\\n", " ").replace("\\r", " ")}"),
      },
      Err(e) => print("ERR\\t{f}\\tnot UTF-8"),
    }
  }
}
`)
const out = execFileSync(process.execPath, [join(import.meta.dirname, '../bin/tin'), 'run', prog, '--', ...files], { cwd: tests, encoding: 'utf8', maxBuffer: 1 << 28 })
const plain = (v) => {
  if (Array.isArray(v)) return v.map(plain)
  if (v && typeof v === 'object') {
    const ks = Object.keys(v)
    if (ks.length === 2 && 'type' in v && 'value' in v && typeof v.value === 'string') {
      const { type: t, value: s } = v
      if (t === 'integer') return Number(s)
      if (t === 'float') return /inf|nan/.test(s) ? null : Number(s)
      if (t === 'bool') return s === 'true'
      if (t === 'string') return s
      return { dt: s }
    }
    return Object.fromEntries(ks.map((k) => [k, plain(v[k])]))
  }
  return v
}
// the suite writes .6 as .600: fractions are compared without trailing zeros
const normDt = (s) => s.replace(/[ t]/, 'T').replace(/z$/, 'Z').toUpperCase().replace(/\.(\d*?)0*(?=Z|[+-]|$)/, (_, d) => (d ? '.' + d : ''))
const eq = (a, b) => {
  if (b && typeof b === 'object' && 'dt' in b && Object.keys(b).length === 1) return typeof a === 'string' && normDt(a) === normDt(b.dt)
  if (typeof b === 'number') return typeof a === 'number' && (a === b || Math.abs(a - b) <= 1e-12 * Math.abs(b))
  if (Array.isArray(b)) return Array.isArray(a) && a.length === b.length && b.every((x, i) => eq(a[i], x))
  if (b && typeof b === 'object') return !!a && typeof a === 'object' && !Array.isArray(a) && Object.keys(a).length === Object.keys(b).length && Object.keys(b).every((k) => k in a && eq(a[k], b[k]))
  return a === b
}
let ok = 0
const misses = []
for (const line of out.split('\n').filter(Boolean)) {
  const [st, f, rest] = line.split('\t')
  if (f.startsWith('valid/')) {
    if (st !== 'OK') misses.push(`valid file rejected: ${f}: ${rest}`)
    else if (!eq(JSON.parse(rest), plain(JSON.parse(readFileSync(join(tests, f.replace(/\.toml$/, '.json')), 'utf8'))))) misses.push(`valid file read differently: ${f}: ${rest.slice(0, 200)}`)
    else ok++
  } else if (st === 'OK') misses.push(`invalid file accepted: ${f}`)
  else ok++
}
for (const m of misses) console.log(m)
console.log(`toml-test 1.0.0: ${ok} of ${ok + misses.length} as the suite expects`)
process.exit(misses.length ? 1 : 0)
