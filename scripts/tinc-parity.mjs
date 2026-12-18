// tinc against tin: every .tin file under examples/ (and compiler/tinc.tin itself) through
// `tin build` and `tinc build` (and `check`): the same exit status, the same messages, the same bytes.
//
//   node scripts/tinc-parity.mjs [path/to/tinc]     (default: build it natively into a temp dir first)
//   prints one line per difference and a summary; exit 1 when anything differs
import './offline-mesh.mjs' // first: no program run from here reaches a real mesh
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, statSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tinc-parity-'))
let tinc = process.argv[2]?.startsWith('--') ? undefined : process.argv[2]
if (!tinc) {
  tinc = join(dir, 'tinc')
  execFileSync(tin, ['build', 'compiler/tinc.tin', '--native', '-o', tinc], { cwd: root, stdio: 'ignore' })
}
const files = []
const walk = (d) => {
  for (const n of readdirSync(d).sort()) {
    const p = join(d, n)
    if (statSync(p).isDirectory()) walk(p)
    else if (n.endsWith('.tin')) files.push(relative(root, p))
  }
}
walk(join(root, 'examples'))
files.push('compiler/tinc.tin')
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', env: { ...process.env, PWD: root } })
  return { status: r.status, out: r.stdout, err: r.stderr }
}
let same = 0, built = 0
const diffs = []
for (const f of process.argv.includes('--only') ? [] : files) {
  for (const cmd of ['build', 'check']) {
    const a = join(dir, 'a.wasm'), b = join(dir, 'b.wasm')
    const want = run(tin, cmd === 'build' ? ['build', f, '-o', a] : ['check', f])
    const got = run(tinc, cmd === 'build' ? ['build', f, '-o', b] : ['check', f])
    const norm = (s) => s.replaceAll(a, '<out>').replaceAll(b, '<out>').replace(/^tinc?: /gm, 'tin: ')
    let why = ''
    if (got.status === 3) why = `not supported by tinc: ${got.err.trim().split('\n')[0]}`
    else if (want.status !== got.status) why = `status ${want.status} vs ${got.status}: ${(want.err || got.err).trim().split('\n')[0]}`
    else if (norm(want.err) !== norm(got.err)) why = `stderr differs:\n--- tin\n${want.err}--- tinc\n${got.err}`
    else if (norm(want.out) !== norm(got.out)) why = `stdout differs: ${want.out.trim()} | ${got.out.trim()}`
    else if (cmd === 'build' && want.status === 0) {
      if (!readFileSync(a).equals(readFileSync(b))) why = 'different bytes'
      else built++
    }
    if (why) diffs.push(`${f} (${cmd}): ${why}`)
    else same++
  }
}
// --target wasi (WASI 0.2 component) and --preview1: same status, messages and bytes; a program tinc says it cannot
// build for WASI yet (exit 3: tasks, agents, servers, spans) is counted apart, by what it lacks
let wsame = 0, wbuilt = 0
const lacks = new Map()
const wdiffs = []
for (const f of process.argv.includes('--only') ? [] : files) {
  for (const flag of [[], ['--preview1']]) {
    const a = join(dir, 'a.wasm'), b = join(dir, 'b.wasm')
    const want = run(tin, ['build', f, '--target', 'wasi', ...flag, '-o', a])
    const got = run(tinc, ['build', f, '--target', 'wasi', ...flag, '-o', b])
    const norm = (s) => s.replaceAll(a, '<out>').replaceAll(b, '<out>').replace(/^tinc?: /gm, 'tin: ')
    const leg = `${f} (wasi${flag.length ? ' --preview1' : ''})`
    if (got.status === 3) {
      const what = (/needs (.*?), which tinc/.exec(got.err)?.[1]) ?? got.err.trim().split('\n')[0]
      lacks.set(what, (lacks.get(what) ?? 0) + 1)
      continue
    }
    let why = ''
    if (want.status !== got.status) why = `status ${want.status} vs ${got.status}: ${(want.err || got.err).trim().split('\n')[0]}`
    else if (norm(want.err) !== norm(got.err)) why = `stderr differs:\n--- tin\n${want.err}--- tinc\n${got.err}`
    else if (norm(want.out) !== norm(got.out)) why = `stdout differs: ${want.out.trim()} | ${got.out.trim()}`
    else if (want.status === 0) {
      if (!readFileSync(a).equals(readFileSync(b))) why = 'different bytes'
      else wbuilt++
    }
    if (why) wdiffs.push(`${leg}: ${why}`)
    else wsame++
  }
}
// fmt: tin fmt and tinc fmt on every file as written and with its indentation stripped: the same text, messages, status
let fsame = 0
const fdiffs = []
for (const f of process.argv.includes('--only') ? [] : files) {
  const src = readFileSync(join(root, f), 'utf8')
  for (const [k, v] of [src, src.split('\n').map((l) => l.trimStart()).join('\n')].entries()) {
    const a = join(dir, 'fa.tin'), b = join(dir, 'fb.tin')
    writeFileSync(a, v)
    writeFileSync(b, v)
    const ra = spawnSync(tin, ['fmt', a], { encoding: 'utf8' }), rb = spawnSync(tinc, ['fmt', b], { encoding: 'utf8' })
    const ea = ra.stderr.replaceAll(a, '<f>'), eb = rb.stderr.replaceAll(b, '<f>').replace(/^tinc/gm, 'tin')
    if (ra.status === rb.status && ea === eb && readFileSync(a, 'utf8') === readFileSync(b, 'utf8')) fsame++
    else fdiffs.push(`${f} (fmt${k ? ', unindented' : ''}): status ${ra.status} vs ${rb.status}${ea === eb ? '' : `\n--- tin\n${ea}--- tinc\n${eb}`}`)
  }
}

// --native (opt-in: node scripts/tinc-parity.mjs [tinc] --native): every example tin builds natively, built by tinc too;
// the two executables run (no stdin, 20 s) and must print the same stdout and stderr and exit the same way
let nsame = 0, nran = 0, nrandom = 0
const ndiffs = []
if (process.argv.includes('--native')) {
  for (const f of files) {
    const a = join(dir, 'na'), b = join(dir, 'nb')
    const want = run(tin, ['build', f, '--native', '-o', a])
    const got = run(tinc, ['build', f, '--native', '-o', b])
    const norm = (s) => s.replaceAll(a, '<out>').replaceAll(b, '<out>').replace(/^tinc?( build --native)?: /gm, 'tin$1: ')
    let why = ''
    if (got.status === 3) continue
    if (want.status !== got.status) why = `status ${want.status} vs ${got.status}: ${(want.err || got.err).trim().split('\n')[0]}`
    else if (norm(want.err) !== norm(got.err)) why = `stderr differs:\n--- tin\n${want.err}--- tinc\n${got.err}`
    else if (want.status === 0) {
      const ra = spawnSync(a, [], { cwd: root, encoding: 'utf8', input: '', timeout: 20000 })
      const rb = spawnSync(b, [], { cwd: root, encoding: 'utf8', input: '', timeout: 20000 })
      nran++
      const same = (x, y) => x.status === y.status && x.stdout === y.stdout && x.stderr === y.stderr
      if (!same(ra, rb)) {
        // a program that prints something new on every run (dice) is told apart by running tin's executable twice
        const again = spawnSync(a, [], { cwd: root, encoding: 'utf8', input: '', timeout: 20000 })
        if (!same(ra, again)) { nrandom++; continue }
        why = `the executables differ: status ${ra.status} vs ${rb.status}\n${ra.stdout.slice(0, 200)} | ${rb.stdout.slice(0, 200)}`
      }
    }
    if (why) ndiffs.push(`${f} (native): ${why}`)
    else nsame++
  }
}
// --run (opt-in): every example with a main, `tin run` against `tinc run` (no stdin, 20 s): the same stdout, stderr and
// exit status. Programs a native build refuses (voice, import js/py/mcp, agent-written code) are counted apart, by why.
let rsame = 0, rrandom = 0
const rdiffs = [], rrefused = new Map(), rnative = []
if (process.argv.includes('--run')) {
  for (const f of files) {
    if (!/fn main\(\)/.test(readFileSync(join(root, f), 'utf8'))) continue
    // tinc run's first run includes the native build (wasm2c + cc -O2): give it longer
    const go = (cmd) => spawnSync(cmd, ['run', f], { cwd: root, encoding: 'utf8', input: '', timeout: cmd === tinc ? 240000 : 20000, env: { ...process.env, PWD: root, TIN_CACHE: join(dir, 'cache') } })
    const want = go(tin)
    const got = go(tinc)
    const refused = /do not support (.*?) yet|(a tool parameter of type \S+) is not on WASI yet|(has code: true)|(needs audio devices)|cannot build it yet|tinc cannot/.exec(got.stderr)
    if (refused) {
      const k = refused[1] ?? refused[2] ?? refused[3] ?? refused[4] ?? refused[0]
      rrefused.set(k, (rrefused.get(k) ?? 0) + 1)
      continue
    }
    const same = (x, y) => x.status === y.status && x.stdout === y.stdout && x.stderr === y.stderr
    if (same(want, got)) { rsame++; continue }
    if (!same(want, go(tin))) { rrandom++; continue }
    // what tin build --native's own executable does: when tinc run does the same, the difference is the native runtime's
    // (e.g. model providers resolved by std/models without a key), not tinc's
    const exe = join(dir, 'ref-native')
    if (spawnSync(tin, ['build', f, '--native', '-o', exe], { cwd: root, encoding: 'utf8' }).status === 0) {
      const ref = spawnSync(exe, [], { cwd: root, encoding: 'utf8', input: '', timeout: 20000 })
      if (same(ref, got)) { rnative.push(f); continue }
    }
    rdiffs.push(`${f} (run): status ${want.status} vs ${got.status}\n--- tin\n${want.stdout.slice(0, 300)}${want.stderr.slice(0, 300)}--- tinc\n${got.stdout.slice(0, 300)}${got.stderr.slice(0, 300)}`)
  }
}
for (const d of [...diffs, ...wdiffs, ...fdiffs, ...ndiffs, ...rdiffs]) console.log(d)
console.log(`tinc parity: ${same} of ${files.length * 2} identical (${built} builds byte-identical), ${diffs.length} differ`)
console.log(`tinc parity --target wasi: ${wsame} of ${files.length * 2 - [...lacks.values()].reduce((x, y) => x + y, 0)} identical (${wbuilt} builds byte-identical), ${wdiffs.length} differ; not built by tinc yet: ${[...lacks].map(([k, n]) => `${n} × ${k}`).join(', ') || 'none'}`)
console.log(`tinc parity fmt: ${fsame} of ${fsame + fdiffs.length} identical (every file as written and unindented), ${fdiffs.length} differ`)
if (process.argv.includes('--native')) console.log(`tinc parity --native: ${nsame} identical (${nran} executables run, same output; ${nrandom} print something new each run), ${ndiffs.length} differ`)
if (process.argv.includes('--run')) console.log(`tinc parity --run: ${rsame} identical to tin run (${rrandom} print something new each run), ${rnative.length} behave as tin build --native's executable does but not as tin run (${rnative.join(', ')}), ${rdiffs.length} differ; refused natively: ${[...rrefused].map(([k, n]) => `${n} × ${k}`).join(', ') || 'none'}`)
process.exit(diffs.length || wdiffs.length || fdiffs.length || ndiffs.length || rdiffs.length ? 1 : 0)
