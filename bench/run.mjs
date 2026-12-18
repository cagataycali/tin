#!/usr/bin/env node
// Tin benchmark harness. One command from a clean clone:  npm run bench
//
// For every program in bench/programs/<name>/ (main.tin, main.py, main.js, main.rs):
//   1. compile Tin (tin build) and Rust (rustc -C opt-level=3); compile time is measured on its own
//   2. run each language once to warm the file cache (not counted), then N times (default 7)
//   3. check that all four print exactly the same thing
//   4. record wall time, peak RSS and the size of each executable or Wasm module
// Writes bench/results/<date>T<hhmm>Z-<host>.json and bench/results/latest.json, then regenerates
// the table in bench/README.md.
//
// flags: --n=7  --only=fib,sieve  --no-readme  --out=<file> (skip latest.json; for experiments)
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync, copyFileSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir, homedir, cpus, totalmem, platform, release, arch, loadavg } from 'node:os'
import { fileURLToPath } from 'node:url'
import { machineLabel } from './machine.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const N = Number(args.n ?? 7)
const only = args.only ? String(args.only).split(',') : undefined
// a program is measured again when any language's runs spread more than this (max / min - 1)
const SPREAD = Number(args.spread ?? 0.15)
const RETRIES = Number(args.retries ?? 2)
// --max-load=8: before every round, wait while the 1-minute load average is above this (a busy machine); the
// load of every round is kept, and an A/A control (the tin-native executable copied and timed as a second lane)
// is reported per program: |aa| ≥ 3% means the machine was too noisy for that program's numbers
const MAX_LOAD = args['max-load'] ? Number(args['max-load']) : undefined

// rustup installs to ~/.cargo/bin, which a fresh shell may not have on PATH yet
const home = process.env.HOME ?? ''
const PATH = [process.env.PATH, join(home, '.cargo', 'bin'), join(home, '.local', 'bin')].join(':')
const env = { ...process.env, PATH }

function which(cmd) {
  const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { env, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : undefined
}
// the newest python3.N on the PATH (e.g. from `uv python install`), else python3; PYTHON= overrides
const python = process.env.PYTHON ?? Array.from({ length: 20 }, (_, i) => which(`python3.${29 - i}`)).find(Boolean) ?? which('python3')
const rustc = which('rustc')
// optional lanes: each is skipped when its tool is missing, and per program when main.<ext> is missing
const cc = process.env.NO_C ? undefined : which(process.env.CC ?? 'cc')
const go = process.env.NO_GO ? undefined : which('go')
const zig = process.env.NO_ZIG ? undefined : which('zig')
const bun = process.env.NO_BUN ? undefined : which('bun')
const deno = process.env.NO_DENO ? undefined : which('deno')
const missing = [!python && 'python3', !rustc && 'rustc (install: curl https://sh.rustup.rs -sSf | sh -s -- -y --profile minimal)'].filter(Boolean)
if (missing.length) {
  console.error(`bench: missing ${missing.join(', ')}`)
  process.exit(2)
}

const version = (cmd, a) => execFileSync(cmd, a, { env, encoding: 'utf8' }).trim().split('\n')[0]
const git = (a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim() } catch { return undefined } }
const tinVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const cpuModel = platform() === 'darwin' ? version('sysctl', ['-n', 'machdep.cpu.brand_string']) : cpus()[0]?.model
const osName = platform() === 'darwin' ? `macOS ${version('sw_vers', ['-productVersion'])}` : `${platform()} ${release()}`

// /usr/bin/time reports peak RSS: macOS `-l` in bytes, GNU `-v` in kilobytes
const timeFlag = platform() === 'darwin' ? '-l' : '-v'
const hasTime = existsSync('/usr/bin/time')
function peakRss(stderr) {
  let m = stderr.match(/(\d+)\s+maximum resident set size/)
  if (m) return Number(m[1]) / 1048576
  m = stderr.match(/Maximum resident set size \(kbytes\): (\d+)/)
  if (m) return Number(m[1]) / 1024
  return null
}

function measure(cmd, cmdArgs, cwd) {
  const full = hasTime ? ['/usr/bin/time', [timeFlag, cmd, ...cmdArgs]] : [cmd, cmdArgs]
  const t0 = process.hrtime.bigint()
  const r = spawnSync(full[0], full[1], { cwd, env, encoding: 'utf8', maxBuffer: 64 << 20 })
  const ms = Number(process.hrtime.bigint() - t0) / 1e6
  if (r.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed (${r.status}):\n${r.stderr}`)
  const inproc = r.stderr.match(/__inproc_ms=([\d.]+)/)
  return { ms, stdout: r.stdout, rss: hasTime ? peakRss(r.stderr) : null, inproc: inproc ? Number(inproc[1]) : null }
}

const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const mid = s.length >> 1
  const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
  const r = (v) => Math.round(v * 10) / 10
  return { median: r(median), min: r(s[0]), max: r(s[s.length - 1]), runs: xs.map(r) }
}

// Tin without Node (SHOULD 18): the same programs built with `tin build --target wasi` and run by wasmtime,
// and built with `tin build --native` (wasm2c + cc). Each is skipped when its tool is missing, and per
// program when the target refuses it. NO_WASI=1 / NO_NATIVE=1 skip them.
const wasmtime = process.env.NO_WASI ? undefined : [join(homedir(), '.wasmtime/bin/wasmtime'), which('wasmtime')].find((p) => p && existsSync(p))
const { nativeAvailable } = await import('../src/native.ts')
const native = !process.env.NO_NATIVE && nativeAvailable()

const loadBefore = loadavg()[0]
const build = mkdtempSync(join(tmpdir(), 'tin-bench-'))
const node = process.execPath
const tinCli = join(root, 'bin', 'tin')
const tinRun = join(here, 'tin-run.mjs')

const programs = readdirSync(join(here, 'programs')).filter((p) => !only || only.includes(p)).sort((a, b) => (a === 'hello' ? -1 : b === 'hello' ? 1 : 0))
const results = []
for (const name of programs) {
  const dir = join(here, 'programs', name)
  const title = (readFileSync(join(dir, 'main.tin'), 'utf8').match(/^\/\/ (.*)/) ?? [])[1] ?? name
  const wasm = join(build, `${name}.wasm`)
  const exe = join(build, `${name}-rs`)
  const compile = {
    tin: stats(Array.from({ length: Math.min(N, 3) }, () => measure(node, [tinCli, 'build', 'main.tin', '-o', wasm], dir).ms)),
  }
  // a program without main.rs (json: Rust and C have no JSON in their standard library) runs without that lane
  const has = (f) => existsSync(join(dir, f))
  if (has('main.rs')) compile.rust = stats(Array.from({ length: Math.min(N, 3) }, () => measure(rustc, ['-C', 'opt-level=3', '-o', exe, 'main.rs'], dir).ms))
  const cExe = join(build, `${name}-c`), goExe = join(build, `${name}-go`), zigExe = join(build, `${name}-zig`)
  const compiled = (lang, cmd, a) => { compile[lang] = stats(Array.from({ length: Math.min(N, 3) }, () => measure(cmd, a, dir).ms)); return true }
  const extra = {}
  // the same main.rs with Rust's overflow checks on (they are off in release builds; Tin's int arithmetic always
  // checks): what Tin's semantics cost Rust, for the reasons on /docs/bench
  const rsck = join(build, `${name}-rs-checked`)
  if (has('main.rs') && compiled('rust-checked', rustc, ['-C', 'opt-level=3', '-C', 'overflow-checks=on', '-o', rsck, 'main.rs'])) extra['rust-checked'] = [rsck, []]
  if (cc && has('main.c') && compiled('c', cc, ['-O2', '-o', cExe, 'main.c', '-lm'])) extra.c = [cExe, []]
  if (go && has('main.go') && compiled('go', go, ['build', '-o', goExe, 'main.go'])) extra.go = [goExe, []]
  if (zig && has('main.zig') && compiled('zig', zig, ['build-exe', '-O', 'ReleaseFast', `-femit-bin=${zigExe}`, 'main.zig'])) extra.zig = [zigExe, []]
  if (bun && has('main.js')) extra.bun = [bun, [join(here, 'js-run.mjs'), 'main.js']]
  if (deno && has('main.js')) extra.deno = [deno, ['run', '-A', join(here, 'js-run.mjs'), 'main.js']]
  const langs = {
    tin: [node, [tinRun, wasm]],
    python: [python, [join(here, 'py-run.py'), 'main.py']],
    js: [node, [join(here, 'js-run.mjs'), 'main.js']],
    ...(has('main.rs') ? { rust: [exe, []] } : {}),
    ...extra,
  }
  // the extra Tin targets: built once (build time not counted), then measured like the others
  const tryBuild = (out, flags) => spawnSync(node, [tinCli, 'build', 'main.tin', '-o', out, ...flags], { cwd: dir, env, encoding: 'utf8' }).status === 0
  const wasiFile = join(build, `${name}-wasi.wasm`)
  if (wasmtime && tryBuild(wasiFile, ['--target', 'wasi'])) langs['tin-wasi'] = [wasmtime, ['run', wasiFile]]
  const nativeExe = join(build, `${name}-native`)
  if (native && tryBuild(nativeExe, ['--native'])) {
    langs['tin-native'] = [nativeExe, []]
    if (MAX_LOAD) { copyFileSync(nativeExe, `${nativeExe}-aa`); chmodSync(`${nativeExe}-aa`, 0o755); langs.aa = [`${nativeExe}-aa`, []] }
  }
  // Only report the actual compiled artifacts that ran. JS and Python scripts rely on
  // a separately installed interpreter and do not produce a comparable executable.
  const artifacts = { tin: wasm, 'tin-wasi': wasiFile, 'tin-native': nativeExe, rust: exe, 'rust-checked': rsck, c: cExe, go: goExe, zig: zigExe }
  // Interleaved: run 1 of every language, then run 2 of every language, ... so a
  // burst of load on the machine hits all languages alike. A program whose runs spread more than
  // SPREAD (max/min of the timed value) in any language is measured again, up to RETRIES times;
  // if it is still noisy it is kept and marked \`noisy\`, and the report says so.
  const outputs = {}
  for (const [lang, [cmd, a]] of Object.entries(langs)) outputs[lang] = measure(cmd, a, dir).stdout // warm-up, not counted
  const timed = (st) => (st.inProcess ?? st)
  let run
  let attempt = 0
  const roundLoads = []
  for (;;) {
    const samples = Object.fromEntries(Object.keys(langs).map((l) => [l, []]))
    for (let i = 0; i < N; i++) {
      if (MAX_LOAD) { while (loadavg()[0] > MAX_LOAD) spawnSync('sleep', ['15']); roundLoads.push(Math.round(loadavg()[0] * 10) / 10) }
      for (const [lang, [cmd, a]] of Object.entries(langs)) {
        const sm = measure(cmd, a, dir)
        if (sm.stdout !== outputs[lang]) throw new Error(`${name}/${lang}: output changed between runs`)
        samples[lang].push(sm)
      }
    }
    run = {}
    for (const [lang, ss] of Object.entries(samples)) {
      const rss = ss.map((s) => s.rss).filter((v) => v != null)
      const inproc = ss.map((s) => s.inproc)
      run[lang] = {
        ...stats(ss.map((s) => s.ms)),
        rssMB: rss.length ? Math.round(Math.max(...rss) * 10) / 10 : null,
        // the work alone, timed inside the process (Rust: none, it has no runtime to start)
        inProcess: inproc.every((v) => v != null) ? stats(inproc) : null,
      }
      const t = timed(run[lang])
      // a spread under 2 ms is timer and scheduling resolution, not load (hello runs in ~2 ms)
      run[lang].spread = t.max - t.min < 2 ? 0 : Math.round((t.max / t.min - 1) * 1000) / 1000
    }
    const worst = Math.max(...Object.values(run).map((r) => r.spread))
    if (worst <= SPREAD || attempt >= RETRIES) {
      if (worst > SPREAD) run.noisy = true
      break
    }
    attempt++
    process.stderr.write(`${name.padEnd(11)} spread ${(worst * 100).toFixed(0)}% > ${SPREAD * 100}%: measuring again (${attempt}/${RETRIES})\n`)
  }
  for (const [lang, r] of Object.entries(run)) {
    if (lang === 'noisy') continue
    if (artifacts[lang]) r.fileBytes = statSync(artifacts[lang]).size
    process.stderr.write(`${name.padEnd(11)} ${lang.padEnd(7)} median ${String(r.median).padStart(8)} ms  rss ${r.rssMB} MiB  spread ${(r.spread * 100).toFixed(0)}%\n`)
  }
  const distinct = new Set(Object.values(outputs))
  if (distinct.size !== 1) {
    for (const [lang, out] of Object.entries(outputs)) console.error(`--- ${lang}\n${out}`)
    throw new Error(`${name}: the languages printed different output`)
  }
  const noisy = !!run.noisy
  delete run.noisy
  let aaControl
  if (run.aa) { aaControl = Math.round((timed(run.aa).median / timed(run['tin-native']).median - 1) * 1000) / 1000; delete run.aa; delete outputs.aa }
  results.push({ name, title, baseline: name === 'hello' || undefined, noisy: noisy || undefined, output: outputs.tin, compile, run, ...(MAX_LOAD ? { aaControl, roundLoads } : {}) })
}

const now = new Date()
const report = {
  date: now.toISOString(),
  host: machineLabel(),
  machine: { cpu: cpuModel, cores: cpus().length, memoryGB: Math.round(totalmem() / 2 ** 30), os: osName, arch: arch() },
  // 1-minute load average when the run started and ended: other work on the machine shows up as spread
  load: { start: Math.round(loadBefore * 100) / 100, end: Math.round(loadavg()[0] * 100) / 100 },
  versions: {
    // +dirty: the numbers come from uncommitted changes to the compiler or the bench, not from HEAD alone
    tin: `${tinVersion} (${git(['rev-parse', '--short', 'HEAD']) ?? 'unknown'}${git(['status', '--porcelain', '--', 'src', 'bench/programs', 'bench/tin-run.mjs', 'bin']) ? '+dirty' : ''})`,
    node: process.version,
    python: version(python, ['--version']).replace(/^Python /, ''),
    rustc: version(rustc, ['--version']).replace(/^rustc /, ''),
    ...(wasmtime ? { wasmtime: version(wasmtime, ['--version']).replace(/^wasmtime /, '') } : {}),
    ...(native || cc ? { cc: version(process.env.CC ?? 'cc', ['--version']) } : {}),
    ...(go ? { go: version(go, ['version']).replace(/^go version /, '') } : {}),
    ...(zig ? { zig: version(zig, ['version']) } : {}),
    ...(bun ? { bun: version(bun, ['--version']) } : {}),
    ...(deno ? { deno: version(deno, ['--version']).replace(/^deno /, '') } : {}),
  },
  method: {
    runs: N,
    warmup: 1,
    order: 'interleaved: run i of every language, then run i + 1 of every language',
    spread: `a program whose runs spread more than ${SPREAD * 100}% (max / min) in any language is measured again, up to ${RETRIES} times; if still noisy it is marked noisy`,
    timing: 'wall time of the whole process (startup included), measured by the harness around each spawn; inProcess: the same run timed inside the process by bench/tin-run.mjs, js-run.mjs, py-run.py (load + compile + run, no interpreter startup)',
    size: 'File length in bytes of the executable or Wasm module as built, without extra stripping or compression. Excludes shared libraries, interpreters and Wasm hosts.',
    memory: hasTime ? `peak RSS from /usr/bin/time ${timeFlag}, max over runs` : 'not measured (/usr/bin/time missing)',
    tin: 'compiled once with `tin build`; timed runs execute the .wasm with bench/tin-run.mjs on Node',
    rust: 'rustc -C opt-level=3, standard library only',
    'rust-checked': 'the same main.rs, rustc -C opt-level=3 -C overflow-checks=on (integer overflow panics, as in Tin)',
    c: 'cc -O2, libc only (words: a small hand-written hash table, C has no standard map)',
    go: 'go build (default flags), standard library only',
    zig: 'zig build-exe -O ReleaseFast, standard library only',
    bun: 'the same main.js as js, run by Bun through bench/js-run.mjs',
    deno: 'the same main.js as js, run by `deno run -A` through bench/js-run.mjs',
    python: 'CPython, no third-party packages',
    js: 'Node, plain .js',
    'tin-wasi': 'tin build --target wasi, run by `wasmtime run` (wall time includes Cranelift compiling the module)',
    'tin-native': 'tin build --native: wasm2c + cc -O3, one executable',
  },
  programs: results,
  // where the agent row's time goes (bench/agent-parts.mjs): Tin's mock model alone, and the agent
  // program in Tin's runtime with the hand-written JS loop's model plugged in as the provider
  ...(programs.includes('agent') ? { agentParts: { ...(await (await import('./agent-parts.mjs')).agentParts()), jsLoopMs: results.find((p) => p.name === 'agent')?.run.js.inProcess?.median } } : {}),
}
const outDir = join(here, 'results')
mkdirSync(outDir, { recursive: true })
const json = JSON.stringify(report, null, 2) + '\n'
if (args.out) {
  writeFileSync(String(args.out), json)
  console.log(`wrote ${args.out}`)
} else {
  const file = join(outDir, `${now.toISOString().slice(0, 16).replace(':', '')}Z-${report.host}.json`)
  writeFileSync(file, json)
  writeFileSync(join(outDir, 'latest.json'), json)
  console.log(`wrote ${file} and results/latest.json`)
  if (!args['no-readme']) await import('./report.mjs')
  // the browser subset's expected outputs come from latest.json
  await import('./browser/build.mjs')
}
