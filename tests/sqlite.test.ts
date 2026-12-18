// import "std/sqlite": SQL text only from the program's own constants (injection does not compile),
// values through ? placeholders, typed rows, the db and fs.write capabilities, the database path as a file path for
// taint, and the same answers on every host (node:sqlite under tin run; native and WASI where built).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { nativeAvailable } from '../src/native.ts'
import { sqlShape } from '../src/sqlite-host.ts'
import { runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-sqlite-'))
const fixture = join(root, 'tests/fixtures/std-sqlite.tin')
const want = readFileSync(join(root, 'tests/fixtures/std-sqlite.out'), 'utf8')
const source = (name: string, src: string) => {
  const f = join(dir, name)
  writeFileSync(f, src)
  return f
}

test('std/sqlite under tin run: tables, ? values, typed rows, NULL as None, constraint and shape errors, a file on disk', () => {
  const db = join(dir, 'run.db')
  const r = spawnSync(tin, ['run', fixture, '--', db], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, want)
  assert.ok(existsSync(db))
  // the text of a value is data, never SQL: the name with a quote and a DROP is stored as written
  assert.match(r.stdout, /name: "bob'; DROP TABLE users; --"/)
})

test('SQL text computed while the program runs does not compile; constants, top-level lets and + of them do', async () => {
  const q = 'fn q(sql: SqlText): string => sql.text()\n'
  const bad = [
    'fn main() {\n  let id = "1"\n  print(q("SELECT * FROM t WHERE id = " + id))\n}\n',
    'fn main() {\n  let n = 3\n  print(q("SELECT {n}"))\n}\n',
    'fn main() {\n  let s = "SELECT 1"\n  print(q(s))\n}\n',
    'fn main() {\n  print(q(readLine().or("")))\n}\n',
  ]
  for (const b of bad) {
    const r = await runTin(q + b)
    assert.equal(r.kind, 'compile', b)
    assert.match(r.error!, /SQL text must be written in the program: a string computed while it runs could carry text from a request or a model \(SQL injection\)/)
  }
  const lit = await runTin('fn main() {\n  let s = SqlText { __sql: "x" }\n}\n')
  assert.equal(lit.kind, 'compile')
  assert.match(lit.error!, /a SqlText is made from SQL written in the program/)
  const ok = await runTin(q + 'let BASE = "SELECT name FROM users"\nfn main() {\n  print(q("SELECT " + "1"))\n  print(q(BASE + " WHERE id = ?"))\n}\n')
  assert.equal(ok.out, 'SELECT 1\nSELECT name FROM users WHERE id = ?\n')
})

test('tin caps shows db and fs.write; a server must grant both', () => {
  const caps = spawnSync(tin, ['caps', fixture], { encoding: 'utf8' })
  assert.match(caps.stdout, /capabilities:\s+db, env, fs\.write, output/)
  const srv = (grants: string) => `import "std/sqlite"\ntype N = { n: int }\nserver Api grants [${grants}] {\n  get "/" (req) => {\n    let db = sqlite.open("app.db").unwrap()\n    let r: Result<N[], string> = db.query("SELECT 1 AS n", [])\n    "{r}"\n  }\n}\n`
  const missing = spawnSync(tin, ['check', source('srv1.tin', srv('net.listen, fs.write'))], { encoding: 'utf8' })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /\bdb\b/)
  const granted = spawnSync(tin, ['check', source('srv2.tin', srv('net.listen, fs.write, db'))], { encoding: 'utf8' })
  assert.equal(granted.status, 0, granted.stderr)
})

test('a model\'s reply or a request may not choose the database file; either may be a value', () => {
  const agent = 'agent A {\n  model: "mock"\n}\n'
  const path = spawnSync(tin, ['check', source('m1.tin', `import "std/sqlite"\n${agent}fn main() {\n  print(sqlite.open(A("which file?")))\n}\n`)], { encoding: 'utf8' })
  assert.equal(path.status, 1)
  assert.match(path.stderr, /a value from a model's reply chooses the path of a file write/)
  const value = spawnSync(tin, ['check', source('m2.tin', `import "std/sqlite"\n${agent}fn main() {\n  let db = sqlite.open(":memory:").unwrap()\n  print(db.run("INSERT INTO t VALUES (?)", [SqlStr(A("a name"))]))\n}\n`)], { encoding: 'utf8' })
  assert.equal(value.status, 0, value.stderr)
  const req = spawnSync(tin, ['check', source('r1.tin', `import "std/sqlite"\nserver Api grants [net.listen, fs.write, db] {\n  get "/:name" (req) => {\n    let db = sqlite.open(req.params.get("name").or("x")).unwrap()\n    "ok"\n  }\n}\n`)], { encoding: 'utf8' })
  assert.equal(req.status, 1)
  assert.match(req.stderr, /the request's input reaches a file path/)
})

test('the statement shape rules every host shares: one statement, bare ? only, quotes and comments skipped', () => {
  assert.equal(sqlShape('SELECT ?, ? FROM t'), 2)
  assert.equal(sqlShape("SELECT '?', \"?\", [?], `?` -- ?\n /* ? */ FROM t WHERE a = ?"), 1)
  assert.equal(sqlShape('SELECT 1;  -- done\n;'), 0)
  assert.match(String(sqlShape('SELECT 1; SELECT 2')), /one statement at a time/)
  assert.match(String(sqlShape('SELECT ?1')), /numbered placeholders/)
  assert.match(String(sqlShape('SELECT :name')), /named placeholders/)
  assert.equal(sqlShape("SELECT '::x' || ':'"), 0)
})

const sqliteLib = process.env.TIN_SQLITE ?? join(homedir(), '.tin', 'sqlite-3.54.1', `${process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`)
const nativeSkip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !existsSync(join(sqliteLib, 'lib', 'libsqlite3.a')) ? 'SQLite is not installed (sh scripts/install-native.sh sqlite)' : false

test('a native executable (the amalgamation, linked statically) prints what tin run prints, and the file is the same database', { skip: nativeSkip }, () => {
  const exe = join(dir, 'sq-native')
  const b = spawnSync(tin, ['build', fixture, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const db = join(dir, 'native.db')
  const r = spawnSync(exe, [db], { encoding: 'utf8' })
  assert.equal(r.stdout, want)
  // tin run opens the file the native program wrote: the row it put there is read back
  const again = spawnSync(tin, ['run', fixture, '--', db], { encoding: 'utf8' })
  assert.match(again.stdout, /Ok\(\[Kv \{ k: "runs", v: "x" \}\]\)/)
})

// A native server's workers are processes with a connection each: one that finds the file locked by another waits for
// it (sqlite3_busy_timeout, 5 s) instead of failing with "database is locked". 200 writes in waves of 25, each holding
// the write lock 5 ms, over 8 workers: every one is answered 200 and every row is there.
test('a native server\'s workers wait for each other\'s write lock: 200 writes at 25 at a time all land', { skip: nativeSkip }, async () => {
  const src = source('locks.tin', `import "std/sqlite"
type N = { n: int }
fn add(): Result<bool, string> {
  let db = sqlite.open("lock.db")?
  db.exec("CREATE TABLE IF NOT EXISTS t (x INTEGER)")?
  db.exec("BEGIN IMMEDIATE")?
  db.run("INSERT INTO t (x) VALUES (?)", [SqlInt(1)])?
  sleep(5ms)
  db.exec("COMMIT")
}
server Api grants [net.listen, fs.write, db] {
  post "/add" (req) => match add() {
    Ok(_) => respond(200, "ok"),
    Err(e) => respond(500, e),
  }
  get "/count" (req) => {
    let db = sqlite.open("lock.db").unwrap()
    let r: Result<N[], string> = db.query("SELECT count(*) AS n FROM t", [])
    match r {
      Ok(rows) => respond(200, "{rows[0].n}"),
      Err(e) => respond(500, e),
    }
  }
}
`)
  const exe = join(dir, 'locks')
  const b = spawnSync(tin, ['build', src, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const cwd = mkdtempSync(join(dir, 'locks-'))
  const { spawn } = await import('node:child_process')
  const { createServer } = await import('node:net')
  const port = await new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)) }) })
  const p = spawn(exe, ['--port', String(port)], { cwd, env: { ...process.env, TIN_SERVE_PROCS: '8', TIN_SERVE_MAX: '8' }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await new Promise<void>((resolve, reject) => {
      let log = ''
      p.stderr.on('data', (d) => ((log += d), /listening on/.test(log) && resolve()))
      p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
    })
    const url = `http://127.0.0.1:${port}`
    const answers: string[] = []
    for (let wave = 0; wave < 8; wave++) {
      const got = await Promise.all(Array.from({ length: 25 }, async () => { const r = await fetch(`${url}/add`, { method: 'POST' }); return `${r.status} ${await r.text()}` }))
      answers.push(...got)
    }
    const wrong = answers.filter((a) => a !== '200 ok')
    assert.deepEqual(wrong, [], `${wrong.length} of 200 writes failed`)
    assert.equal(await (await fetch(`${url}/count`)).text(), '200')
  } finally {
    p.kill('SIGKILL')
  }
})

test('--native without SQLite installed says how to install it', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const b = spawnSync(tin, ['build', fixture, '--native', '-o', join(dir, 'nope')], { encoding: 'utf8', env: { ...process.env, TIN_SQLITE: join(dir, 'no-sqlite') } })
  assert.equal(b.status, 1)
  assert.match(b.stderr, /this program uses std\/sqlite, so --native links SQLite 3\.54\.1 statically, which was not found/)
  assert.match(b.stderr, /sh scripts\/install-native\.sh sqlite/)
})

const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

test('WASI 0.2 and preview 1 (SQLite compiled into the module, the file under --dir) print what tin run prints', { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
  for (const flags of [[], ['--preview1']]) {
    const out = join(dir, `sq${flags.length}.wasm`)
    const b = spawnSync(tin, ['build', '--target', 'wasi', ...flags, fixture, '-o', out], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const d = mkdtempSync(join(dir, 'wasi-'))
    const db = join(d, 'w.db')
    const r = spawnSync(wasmtime!, ['run', '--dir', d, out, db], { encoding: 'utf8' })
    assert.equal(r.stdout, want, `wasi ${flags.join(' ')}: ${r.stderr}`)
    // the file the module wrote is a real SQLite database: tin run (node:sqlite) reads its row back
    const again = spawnSync(tin, ['run', fixture, '--', db], { encoding: 'utf8' })
    assert.match(again.stdout, /Ok\(\[Kv \{ k: "runs", v: "x" \}\]\)/)
  }
  // a program without SQLite still gets the small shim
  const small = join(dir, 'small.wasm')
  const s = spawnSync(tin, ['build', '--target', 'wasi', source('hi.tin', 'fn main() {\n  print("hi")\n}\n'), '-o', small], { encoding: 'utf8' })
  assert.equal(s.status, 0, s.stderr)
  assert.ok(readFileSync(small).length < 200000)
})

test('examples/sqlite/notes.tin prints the same on tin run, WASI and natively (the injection-shaped note is stored as text)', () => {
  const ex = join(root, 'examples/sqlite/notes.tin')
  const run = spawnSync(tin, ['run', ex], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout, 'added note 1\nmarked 1 done\n1. [x] write the docs\'); DROP TABLE notes; -- Some("first")\n')
  if (wasmtime) {
    const w = join(dir, 'notes.wasm')
    assert.equal(spawnSync(tin, ['build', '--target', 'wasi', ex, '-o', w], { encoding: 'utf8' }).status, 0)
    assert.equal(spawnSync(wasmtime, ['run', w], { encoding: 'utf8' }).stdout, run.stdout)
  }
  if (!nativeSkip) {
    const n = join(dir, 'notes')
    assert.equal(spawnSync(tin, ['build', ex, '--native', '-o', n], { encoding: 'utf8' }).status, 0)
    assert.equal(spawnSync(n, [], { encoding: 'utf8' }).stdout, run.stdout)
  }
})
