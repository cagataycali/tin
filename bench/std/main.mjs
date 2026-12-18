// bench/std/main.tin in JavaScript: the same workloads with JavaScript's standard library (node:crypto for hashing, where
// Bun and Node answer with native code), the same checks. Runs on Node and Bun.
import { createHash, createHmac } from 'node:crypto'

const run = (name, n, f) => {
  let best = 0
  let check = 0
  for (let r = 0; r < 3; r++) {
    const t = performance.now()
    check = f(n)
    const ms = performance.now() - t
    if (r === 0 || ms < best) best = ms
  }
  console.log(`${name}\t${((best * 1e6) / n).toFixed(1)}\t${check}`)
}
const lcg = (x) => (x * 48271) % 2147483647
const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i)
const only = process.env.ONLY ?? ''
const want = (name) => !only || name.startsWith(only)

if (want('string.append')) run('string.append', 200000, (n) => { let s = ''; for (let i = 0; i < n; i++) s = s + 'ab'; return s.length })
if (want('string.interpolate')) run('string.interpolate', 200000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += `item ${i}: ${i * 2}`.length; return t })
if (want('int.toString')) run('int.toString', 1000000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += String(i).length; return t })
if (want('parseInt')) run('parseInt', 1000000, (n) => { const xs = ['12345', '-77', '9', '2147483647']; let t = 0; for (let i = 0; i < n; i++) t += parseInt(xs[i % 4], 10) % 1000; return t })
if (want('float.toString')) run('float.toString', 200000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += String((i + 0.5) / 7).length; return t })
if (want('parseFloat')) run('parseFloat', 1000000, (n) => { const xs = ['3.25', '-0.5', '1e3', '12.75']; let t = 0; for (let i = 0; i < n; i++) t += Math.trunc(parseFloat(xs[i % 4])); return t })
const words = range(0, 1000).map((i) => `w${i}`).join(' ')
if (want('split.join')) run('split.join', 2000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += words.split(' ').join(',').length; return t })
const prose = 'the cat sat on the mat. '.repeat(400)
if (want('string.replace')) run('string.replace', 2000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += prose.replaceAll('cat', 'lion').length; return t })
const hay = 'abcdefgh'.repeat(8192) + 'needle'
const needles = ['needle', 'needlx']
if (want('string.indexOf')) run('string.indexOf', 2000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += hay.indexOf(needles[i % 2]); return t })
const mixed = 'Hello World '.repeat(5000)
if (want('string.lower')) run('string.lower', 1000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += mixed.toLowerCase().length; return t })
const abc = 'abcdefghijklmnopqrstuvwxyz'
if (want('string.slice')) run('string.slice', 1000000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += abc.slice(i % 10, (i % 10) + 8).length; return t })
const utf = 'añ€😀'.repeat(2500)
if (want('string.chars')) run('string.chars', 200, (n) => { let t = 0; for (let i = 0; i < n; i++) t += [...utf].length; return t })
if (want('string.trim')) run('string.trim', 1000000, (n) => { const xs = ['  padded  ', 'none', '\tline\n', ' x']; let t = 0; for (let i = 0; i < n; i++) t += xs[i % 4].trim().length; return t })
const page = '<p class="x">Tom & Jerry\'s "show" < 5 > 3</p>'.repeat(100)
const escapeHtml = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
if (want('escapeHtml')) run('escapeHtml', 2000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += escapeHtml(page).length; return t })
const query = 'name=Ada Lovelace&city=London/UK&note=a+b=c?'.repeat(20)
if (want('encodeUri')) run('encodeUri', 2000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += encodeURIComponent(query).length; return t })

if (want('array.push')) run('array.push', 1000000, (n) => { const xs = []; for (let i = 0; i < n; i++) xs.push(i); return xs.length })
if (want('array.mapFilter')) run('array.mapFilter', 1000000, (n) => range(0, n).map((x) => x * 3).filter((x) => x % 2 === 0).length)
if (want('array.sum')) run('array.sum', 1000000, (n) => { const xs = range(0, n); let t = 0; for (const x of xs) t = (t + x) % 1000003; return t })
const randoms = (n) => { let x = 42; const xs = []; for (let i = 0; i < n; i++) { x = lcg(x); xs.push(x) } return xs }
if (want('sort.int')) run('sort.int', 200000, (n) => { const s = randoms(n).sort((a, b) => a - b); return s[n >> 1] % 1000 })
if (want('sortBy')) run('sortBy', 200000, (n) => { const s = randoms(n).sort((a, b) => a - b); return s[n >> 1] % 1000 })

const keys = range(0, 5000).map((i) => `key${i}`)
if (want('map.string')) run('map.string', 200000, (n) => { const m = new Map(); for (let i = 0; i < n; i++) { const k = keys[i % 5000]; m.set(k, (m.get(k) ?? 0) + 1) } return m.size + (m.get('key7') ?? 0) })
if (want('map.int')) run('map.int', 1000000, (n) => { const m = new Map(); for (let i = 0; i < n; i++) m.set(i % 50000, i); return m.size })
if (want('set.string')) run('set.string', 200000, (n) => { const s = new Set(); let hits = 0; for (let i = 0; i < n; i++) { const k = keys[(i * 7) % 5000]; if (s.has(k)) hits++; else s.add(k) } return hits })

const records = '[' + range(0, 1000).map((i) => `{"id":${i},"name":"user${i}","tags":["t${i % 7}","t${i % 11}"],"score":${(i * 7) % 1000},"ok":${i % 3 === 0}}`).join(',') + ']'
if (want('json.parse')) run('json.parse', 50, (n) => { let t = 0; for (let i = 0; i < n; i++) t += JSON.parse(records).length; return t })
const doc = JSON.parse(records)
if (want('json.stringify')) run('json.stringify', 50, (n) => { let t = 0; for (let i = 0; i < n; i++) t += JSON.stringify(doc).length; return t })
if (want('json.field')) run('json.field', 200, (n) => { let t = 0; for (let i = 0; i < n; i++) for (const r of doc) t += r.score % 7; return t })

const blob = Buffer.from('0123456789abcdef'.repeat(4096))
if (want('sha256')) run('sha256', 50, (n) => { let t = 0; for (let i = 0; i < n; i++) t += createHash('sha256').update(blob).digest()[i % 32]; return t })
if (want('hmacSha256')) run('hmacSha256', 20000, (n) => { let t = 0; for (let i = 0; i < n; i++) t += createHmac('sha256', 'secret key').update(`message ${i}`).digest()[0]; return t })
if (want('base64')) run('base64', 100, (n) => { let t = 0; for (let i = 0; i < n; i++) { const e = blob.toString('base64'); t += e.length + Buffer.from(e, 'base64').length } return t })

const logText = range(0, 2000).map((i) => `2026-11-19 user${i % 97}@host${i % 13}.example.com GET /items/${(i * 31) % 10007} ${[200, 404][i % 2]}`).join('\n')
const email = /[a-z0-9]+@[a-z0-9]+\.example\.com/g
if (want('regex.findAll')) run('regex.findAll', 20, (n) => { let t = 0; for (let i = 0; i < n; i++) t += [...logText.matchAll(email)].length; return t })
if (want('url.parse')) run('url.parse', 100000, (n) => { let t = 0; for (let i = 0; i < n; i++) { const u = new URL(`https://user@example.com:8080/a/b${i % 10}?x=1#f`); t += u.hostname.length + u.pathname.length } return t })
const table = range(0, 2000).map((i) => `${i},name${i},${(i * 3) % 101},yes`).join('\n')
// JavaScript has no CSV reader: the rows as a quote-free split (less work than a reader that handles quotes)
if (want('csv.parse')) run('csv.parse', 50, (n) => { let t = 0; for (let i = 0; i < n; i++) t += table.split('\n').map((l) => l.split(',')).length; return t })
if (want('date.addDays')) run('date.addDays', 100000, (n) => {
  const d = Date.UTC(2026, 11, 14)
  let t = 0
  for (let i = 0; i < n; i++) { const a = new Date(d + (i % 400) * 864e5); const b = new Date(d + (i % 400) * 864e5); t += a.toISOString().slice(0, 10).length + b.getUTCDate() }
  return t
})

if (want('closure.call')) run('closure.call', 10000000, (n) => { const f = (x) => (x * 31 + 7) % 1000003; let t = 1; for (let i = 0; i < n; i++) t = f(t); return t })
