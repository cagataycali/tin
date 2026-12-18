// std/csv (RFC 4180), std/time (RFC 3339, calendar dates), std/toml, std/url, JSON Lines and the typed reads fromToml / fromCsv / fromJsonl: fixture programs whose output was
// checked by hand and against Python's datetime, run on tin run, WASI (0.2 and preview 1) and natively; the calendar
// checked against JavaScript's Date for 1,000 days spread over years 1 to 9999; CSV written and read back, and read the
// same as the byte-at-a-time reader it had before on random texts.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-std-formats-'))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const fixture = (n: string) => join(root, 'tests/fixtures', n)

function run(file: string): string {
  const r = spawnSync(tin, ['run', file], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}
function source(name: string, src: string): string {
  const f = join(dir, name)
  writeFileSync(f, src)
  return f
}

for (const name of ['std-time', 'std-csv', 'std-toml', 'std-url']) {
  const want = readFileSync(fixture(`${name}.out`), 'utf8')
  test(`${name}: tin run prints the checked output`, () => {
    assert.equal(run(fixture(`${name}.tin`)), want)
  })
  test(`${name}: WASI 0.2 and preview 1 print the same`, { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
    for (const flags of [[], ['--preview1']]) {
      const out = join(dir, `${name}${flags.length}.wasm`)
      const b = spawnSync(tin, ['build', '--target', 'wasi', ...flags, fixture(`${name}.tin`), '-o', out], { encoding: 'utf8' })
      assert.equal(b.status, 0, b.stderr)
      assert.equal(spawnSync(wasmtime!, ['run', out], { encoding: 'utf8' }).stdout, want)
    }
  })
  test(`${name}: a native executable prints the same`, { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
    const exe = join(dir, `${name}-n`)
    const b = spawnSync(tin, ['build', fixture(`${name}.tin`), '--native', '-o', exe], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    assert.equal(spawnSync(exe, [], { encoding: 'utf8' }).stdout, want)
  })
}

test('std/time: dates, weekdays and day counts agree with JavaScript Date across years 1 to 9999', () => {
  // day numbers from 0001-01-01 (-719162) to 9999-12-31 (2932896), 1000 of them
  const days: number[] = []
  for (let i = 0; i < 1000; i++) days.push(-719162 + Math.floor((i * (2932896 + 719162)) / 999))
  const f = source('cal.tin', `import "std/time"
fn main() {
  let epoch = time.parseDate("1970-01-01").unwrap()
  for n in [${days.join(', ')}] {
    let d = epoch.addDays(n)
    let back = time.daysBetween(epoch, d)
    let again = time.parseDate(d.format()).unwrap()
    print("{d} {d.weekday()} {back} {again == d}")
  }
}
`)
  const lines = run(f).trimEnd().split('\n')
  assert.equal(lines.length, days.length)
  lines.forEach((line, i) => {
    const js = new Date(0)
    js.setUTCDate(1 + days[i])
    const iso = `${String(js.getUTCFullYear()).padStart(4, '0')}-${String(js.getUTCMonth() + 1).padStart(2, '0')}-${String(js.getUTCDate()).padStart(2, '0')}`
    const wd = js.getUTCDay() === 0 ? 7 : js.getUTCDay()
    assert.equal(line, `${iso} ${wd} ${days[i]} true`)
  })
})

test('std/time: RFC 3339 instants round-trip and agree with Date.parse', () => {
  const texts = ['2026-11-18T19:30:00Z', '2000-02-29T23:59:59.999Z', '1969-07-20T20:17:40Z', '0001-01-01T00:00:00Z', '9999-12-31T23:59:59.123Z', '2024-03-10T02:30:00-07:00', '2026-01-01T00:00:00+14:00']
  const f = source('inst.tin', `import "std/time"
fn main() {
  for s in [${texts.map((t) => JSON.stringify(t)).join(', ')}] {
    let t = time.parseInstant(s).unwrap()
    print("{t.millis()} {t.format()} {time.parseInstant(t.format()).unwrap() == t}")
  }
}
`)
  const lines = run(f).trimEnd().split('\n')
  texts.forEach((s, i) => {
    const [ms, iso, same] = lines[i].split(' ')
    assert.equal(Number(ms), Date.parse(s), s)
    // toISOString always writes .sss; Tin writes the fraction only when it is not zero
    assert.equal(iso, new Date(Date.parse(s)).toISOString().replace('.000Z', 'Z'), s)
    assert.equal(same, 'true')
  })
})

test('std/csv: written rows read back the same, for fields with commas, quotes, line breaks and spaces', () => {
  const f = source('rt.tin', `import "std/csv"
fn main() {
  let rows = [["id", "note"], ["1", "plain"], ["2", "a,b"], ["3", "say \\"hi\\""], ["4", "two\\nlines"], ["5", " padded "], ["6", ""], ["7", "\\r\\n"]]
  let text = csv.stringify(rows)
  print(csv.parse(text).unwrap() == rows)
  print(csv.table(text).unwrap().rows.len)
  print(text.split("\\r\\n").len)
}
`)
  assert.equal(run(f), 'true\n7\n10\n')
})

// csv.parse cuts a plain field out after finding its end 8 bytes a step and a quoted one after __find, and counts line
// and column only for an error: the same rows and the same errors as the reader that walked a byte at a time
// (tests/fixtures/csv-diff.tin keeps it), on random texts of commas, quotes, "", CR, LF, CRLF and UTF-8, most of them
// broken and then most of them well formed
test('std/csv: parse gives the rows and the errors the byte-at-a-time reader gave, on random texts', () => {
  let x = 17
  const r = () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 4294967296)
  const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]
  const pieces = [',', '"', '""', '\n', '\r\n', '\r', 'a', 'bc', ' ', 'é', '😀', 'longerfieldtext', '0123456789', '!', '#', ',,', '"x"', '"a,b"', '"q""q"']
  const plain = ['a', 'bc', ' ', 'é', '😀', 'longerfieldtext', '0123456789', '!', '#', '\r', 'x y', '']
  const cases: string[] = []
  while (cases.length < 4000) {
    let t = ''
    if (cases.length % 2) {
      for (let k = Math.floor(r() * 25); k > 0; k--) t += pick(pieces)
    } else {
      const rows = Math.floor(r() * 5)
      for (let q = 0; q < rows; q++) {
        for (let f = 1 + Math.floor(r() * 5); f > 0; f--) {
          if (t && !/[\n]$/.test(t)) t += ','
          if (r() < 0.3) {
            let v = ''
            for (let k = Math.floor(r() * 4); k > 0; k--) v += pick(['a', '""', ',', '\n', '\r\n', 'é', ' '])
            t += `"${v}"`
          } else for (let k = Math.floor(r() * 4); k > 0; k--) t += pick(plain)
        }
        if (q < rows - 1 || r() < 0.5) t += pick(['\n', '\r\n'])
      }
    }
    // (a closing quote before a character of more than one byte stops both with the same panic: its slice of one byte)
    if (/"[^\x00-\x7f]/.test(t)) continue
    cases.push(t)
  }
  const out = spawnSync(tin, ['run', fixture('csv-diff.tin')], { input: cases.map((t) => Buffer.from(t).toString('hex')).join('\n') + '\n', encoding: 'utf8', maxBuffer: 1 << 26 })
  const got = out.stdout.split('\n').slice(0, cases.length)
  assert.equal(got.length, cases.length, out.stderr)
  const bad = cases.map((t, i) => [t, ...got[i].split('|')]).filter(([, a, b]) => a !== b)
  assert.deepEqual(bad.slice(0, 3), [])
  const errs = got.filter((g) => g.startsWith('Err')).length
  assert.ok(errs > 800 && errs < 3200, `${errs} errors`)
})

test('fromToml and fromCsv need the type from the place the value goes, and fromCsv only reads rows of plain fields', async () => {
  const cases: [string, RegExp][] = [
    ['fn main() {\n  let x = fromToml("a = 1")\n}\n', /fromToml needs the type it reads from the place it goes/],
    ['fn main() {\n  let x = fromCsv("a")\n}\n', /fromCsv needs the type it reads from the place it goes/],
    ['fn main() {\n  let r: Result<int, string> = fromCsv("a")\n}\n', /fromCsv reads an array of records \(Row\[\], one per line after the header\), not int/],
    ['type R = { tags: string[] }\nfn main() {\n  let r: Result<R[], string> = fromCsv("tags")\n}\n', /fromCsv: field 'tags' is string\[\]; a CSV cell holds a string, int, i64, float or bool/],
    ['fn main() {\n  let r: Result<(int) => int, string> = fromToml("a = 1")\n}\n', /fromToml cannot read a \(int\) => int: TOML holds data/],
  ]
  for (const [src, msg] of cases) {
    const r = await runTin(src)
    assert.equal(r.kind, 'compile', src)
    assert.match(r.error!, msg)
  }
})

test('fromToml and fromCsv with no import: typed values, and the same $.path errors as fromJson', async () => {
  const r = await runTin(`type Db = { host: string, port: int, replicas: Option<int> }
type Conf = { db: Db, flags: string[] }
type P = { sku: string, qty: int, price: float }
fn main() {
  let c: Result<Conf, string> = fromToml("flags = ['a']\\n[db]\\nhost = 'h'\\nport = 5432\\n")
  print(c)
  let bad: Result<Conf, string> = fromToml("flags = []\\n[db]\\nhost = 'h'\\nport = 5432.5\\n")
  print(bad)
  let j: Result<Conf, string> = fromJson("\\{\\"flags\\": [], \\"db\\": \\{\\"host\\": \\"h\\", \\"port\\": 5432.5}}")
  print(j)
  let ps: Result<P[], string> = fromCsv("sku,qty,price\\r\\nA1,2,9.99\\r\\nB2,1,0.5\\r\\n")
  print(ps)
  let q: Result<P[], string> = fromCsv("sku,qty,price\\nA1,two,1\\n")
  print(q)
}
`)
  assert.equal(r.error, undefined)
  const out = r.out.trimEnd().split('\n')
  assert.equal(out[0], 'Ok(Conf { db: Db { host: "h", port: 5432, replicas: None }, flags: ["a"] })')
  assert.equal(out[1], out[2], 'fromToml and fromJson give the same error for the same mistake')
  assert.match(out[1], /^Err\("\$\.db\.port: /)
  assert.equal(out[3], 'Ok([P { sku: "A1", qty: 2, price: 9.99 }, P { sku: "B2", qty: 1, price: 0.5 }])')
  assert.equal(out[4], 'Err("$[0].qty: expected an integer, got \\"two\\"")')
})

function check(name: string, src: string) {
  return spawnSync(tin, ['check', source(name, src)], { encoding: 'utf8' })
}

test('a model\'s reply may not become a Url without approve; a Url the program writes may hold a reply in no part of it', () => {
  const agent = 'agent A {\n  model: "mock"\n}\n'
  const bad = check('url-bad.tin', `import "std/url"\n${agent}fn main() {\n  let reply = A("a url")\n  print(url.parse(reply))\n}\n`)
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /in main: a value from a model's reply builds a Url without anyone approving it/)
  assert.match(bad.stderr, /makes a Url from it through url\.parse/)
  // through a helper: still the reply
  const via = check('url-via.tin', `import "std/url"\n${agent}fn target(s: string): Result<url.Url, string> => url.parse("https://" + s)\nfn main() {\n  print(target(A("a host")))\n}\n`)
  assert.equal(via.status, 1)
  assert.match(via.stderr, /builds a Url without anyone approving it/)
  // the program's own Url, with the reply only compared: fine
  const ok = check('url-ok.tin', `import "std/url"\n${agent}fn main() {\n  let reply = A("a url")\n  let u = url.parse("https://example.com/").unwrap()\n  print(reply == u.text())\n}\n`)
  assert.equal(ok.status, 0, ok.stderr)
  // approve: a guarded tool builds and fetches it after a person said yes
  const approved = check('url-approve.tin', `import "std/url"\n${agent}/// Fetch a page.\nguarded tool fn get(u: string): string => match url.parse(u) {\n  Ok(x) => x.text(),\n  Err(e) => e,\n}\nfn main() {\n  let reply = A("a url")\n  print(approve get(reply))\n}\n`)
  assert.equal(approved.status, 0, approved.stderr)
})

test('request input that reaches fetch through a Url is refused; through encodeUri it is fine', () => {
  const server = (body: string) => `import "std/url"\nserver Api grants [net.listen, net.fetch] {\n  get "/p" (req) => {\n    ${body}\n  }\n}\n`
  const bad = check('req-bad.tin', server('let u = url.parse("https://example.com/").unwrap().withQuery("q", req.query.get("q").or(""))\n    match fetch(u.text()) {\n      Ok(b) => b,\n      Err(e) => e,\n    }'))
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /the request's input reaches the URL of fetch/)
  const host = check('req-host.tin', server('let u = url.parse(req.query.get("to").or("")).unwrap()\n    match fetch(u.text()) {\n      Ok(b) => b,\n      Err(e) => e,\n    }'))
  assert.equal(host.status, 1)
  const ok = check('req-ok.tin', server('let u = url.parse("https://example.com/?q=" + encodeUri(req.query.get("q").or(""))).unwrap()\n    match fetch(u.text()) {\n      Ok(b) => b,\n      Err(e) => e,\n    }'))
  assert.equal(ok.status, 0, ok.stderr)
})

test('fromJsonl wants an array type', async () => {
  const r = await runTin('type E = { n: int }\nfn main() {\n  let r: Result<E, string> = fromJsonl("")\n}\n')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /fromJsonl reads one value per line into an array \(Event\[\]\), not E/)
})
