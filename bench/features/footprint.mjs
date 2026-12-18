#!/usr/bin/env node
// What each stack costs before it runs: what you install, what you ship, how long a build takes, how fast a process
// starts, and what grants cost at start.
//   node footprint.mjs [--out=file.json]
// Install: the per-block npm folders made by ../stack/measure.sh (npm install --ignore-scripts: packages, MiB, install
// scripts) and the Strands venv; Tin's published CLI tarballs and native tools, measured where they are installed.
// Builds: `tin check` and `tin build --native` of app.tin, `tin build --target wasi` of app-wasi.tin, median of 5 (3 for native).
// Startup: a program that prints one line, median of 30 starts, per runtime. Grants: the same native program with and
// without `grants [...]` on main (macOS holds them: sandbox_init at start), and 200 runs of `cat` under each.
import { execFileSync, spawnSync } from 'node:child_process'
import { writeFileSync, readFileSync, statSync, existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const TIN = process.env.TIN ?? join(here, '../../bin/tin')
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1] }
const du = (p) => Number(execFileSync('du', ['-sk', p], { encoding: 'utf8' }).split('\t')[0]) / 1024
const time = (cmd, a, opts = {}) => { const t0 = performance.now(); const r = spawnSync(cmd, a, { encoding: 'utf8', ...opts }); if (r.status !== 0) throw new Error(`${cmd} ${a.join(' ')}: ${r.stderr}`); return performance.now() - t0 }
const tmp = mkdtempSync(join(tmpdir(), 'tin-footprint-'))

// ── install ─────────────────────────────────────────────────────────────────
const stack = join(here, 'stack')
const npmBlock = (name) => {
  const d = join(stack, `b-${name}`, 'node_modules')
  if (!existsSync(d)) return undefined
  const pkgs = new Set()
  let scripts = 0
  const walk = (nm) => {
    for (const e of readdirSync(nm)) {
      if (e.startsWith('.')) continue
      const dirs = e.startsWith('@') ? readdirSync(join(nm, e)).map((x) => join(nm, e, x)) : [join(nm, e)]
      for (const p of dirs) {
        try {
          const j = JSON.parse(readFileSync(join(p, 'package.json'), 'utf8'))
          if (!pkgs.has(`${j.name}@${j.version}`)) { pkgs.add(`${j.name}@${j.version}`); if (['preinstall', 'install', 'postinstall'].some((k) => j.scripts?.[k])) scripts++ }
        } catch {}
        if (existsSync(join(p, 'node_modules'))) walk(join(p, 'node_modules'))
      }
    }
  }
  walk(d)
  return { packages: pkgs.size, MiB: du(d), installScripts: scripts }
}
const blocks = { app: 'the app: Express, ws, AI SDK, zod, MCP SDK', http: 'Express', websocket: 'ws', agent: 'AI SDK + zod', 'agent-openai': 'OpenAI Agents SDK + zod', mcp: 'MCP SDK', x402: 'x402-express + x402-fetch + viem', async: 'p-limit + p-queue', mesh: 'zenoh-ts', typescript: 'TypeScript + tsx', all: 'all of the above' }
const install = { npm: Object.fromEntries(Object.entries(blocks).map(([k, what]) => [k, { what, ...npmBlock(k) }])) }
const py = join(stack, 'py/lib')
if (existsSync(py)) {
  const site = readdirSync(py).map((v) => join(py, v, 'site-packages')).find(existsSync)
  install.strands = { what: 'Strands Agents + OpenAI (Python, wheels only)', packages: readdirSync(site).filter((x) => x.endsWith('.dist-info')).length, MiB: du(join(stack, 'py')), installScripts: 0 }
}
const pkg = join(here, 'stack/tinpkg')
const tinDir = join(homedir(), '.tin')
install.tin = {
  'tin CLI (Node)': existsSync(join(pkg, 'tin')) ? { files: Number(execFileSync('sh', ['-c', `find ${join(pkg, 'tin')} -type f | wc -l`], { encoding: 'utf8' })), MiB: du(join(pkg, 'tin')) } : undefined,
  'tinc (native compiler, one file)': existsSync(join(pkg, 'tinc/tinc')) ? { files: 1, MiB: statSync(join(pkg, 'tinc/tinc')).size / 2 ** 20 } : undefined,
  'native tools': Object.fromEntries([['wabt (wasm2c)', 'wabt-1.0.42'], ['zenoh-c (mesh)', 'zenoh-c-1.10.1/macos-arm64'], ['Mbed TLS (https)', 'mbedtls-3.6.7'], ['SQLite', 'sqlite-3.54.1']].map(([k, d]) => [k, existsSync(join(tinDir, d)) ? du(join(tinDir, d)) : undefined])),
  packages: 0, installScripts: 0,
}

// ── builds and what they ship ───────────────────────────────────────────────
const app = join(here, 'app.tin')
const build = {
  'tin check app.tin (ms)': median(Array.from({ length: 5 }, () => time(TIN, ['check', join(here, 'app.tin')]))),
  'tin build --native (ms)': median(Array.from({ length: 3 }, () => time(TIN, ['build', app, '--native', '-o', join(tmp, 'app')]))),
  // WASI (wasi:http 0.2) has no WebSockets: the app without its two ws routes
  'tin build --target wasi, without the ws routes (ms)': median(Array.from({ length: 5 }, () => time(TIN, ['build', join(here, 'app-wasi.tin'), '--target', 'wasi', '-o', join(tmp, 'app.wasm')]))),
}
const wasmOut = existsSync(join(tmp, 'app.wasm')) ? join(tmp, 'app.wasm') : readdirSync(tmp).map((f) => join(tmp, f)).find((f) => f.endsWith('.wasm'))
const ship = {
  'Tin native executable (MiB)': statSync(join(tmp, 'app')).size / 2 ** 20,
  'Tin WASI module, without the ws routes (MiB)': wasmOut ? statSync(wasmOut).size / 2 ** 20 : undefined,
  // the app's own six packages, installed alone (node/ also holds the other harnesses' packages)
  'Node app: node_modules (MiB)': du(join(stack, 'b-app/node_modules')),
  'Node app: bun build --compile (MiB)': existsSync(join(here, 'node/app-bun')) ? statSync(join(here, 'node/app-bun')).size / 2 ** 20 : undefined,
  'Node runtime itself (MiB)': statSync(process.execPath).size / 2 ** 20,
}

// ── startup: one line printed ───────────────────────────────────────────────
writeFileSync(join(tmp, 'hello.tin'), 'fn main() {\n  print("hello")\n}\n')
writeFileSync(join(tmp, 'hello.mjs'), 'console.log("hello")\n')
writeFileSync(join(tmp, 'hello.py'), 'print("hello")\n')
execFileSync(TIN, ['build', join(tmp, 'hello.tin'), '--native', '-o', join(tmp, 'hello')])
const starts = (cmd, a) => { for (let i = 0; i < 3; i++) time(cmd, a); return median(Array.from({ length: 30 }, () => time(cmd, a))) }
const startup = {
  'Tin native (ms)': starts(join(tmp, 'hello'), []),
  'tin run (ms)': starts(TIN, ['run', join(tmp, 'hello.tin')]),
  'node (ms)': starts(process.execPath, [join(tmp, 'hello.mjs')]),
  'bun (ms)': (() => { try { return starts(join(homedir(), '.bun/bin/bun'), [join(tmp, 'hello.mjs')]) } catch { return undefined } })(),
  'python3 (ms)': starts('python3', [join(tmp, 'hello.py')]),
}

// ── grants at start (macOS: main's grants become a sandbox_init profile) ────
writeFileSync(join(tmp, 'free.tin'), 'fn main() {\n  var n = 0\n  for i in 0..200 {\n    match exec("cat", [ "/etc/hosts" ]) {\n      Ok(o) => n += 1,\n      Err(e) => print(e),\n    }\n  }\n  print("{n}")\n}\n')
writeFileSync(join(tmp, 'held.tin'), 'fn main() grants [proc("cat"), fs.read("/etc/hosts")] {\n  var n = 0\n  for i in 0..200 {\n    match exec("cat", [ "/etc/hosts" ]) {\n      Ok(o) => n += 1,\n      Err(e) => print(e),\n    }\n  }\n  print("{n}")\n}\n')
writeFileSync(join(tmp, 'free1.tin'), 'fn main() {\n  print("hello")\n}\n')
writeFileSync(join(tmp, 'held1.tin'), 'fn main() grants [fs.read("/etc/hosts")] {\n  print("hello")\n}\n')
for (const f of ['free', 'held', 'free1', 'held1']) execFileSync(TIN, ['build', join(tmp, `${f}.tin`), '--native', '-o', join(tmp, f)])
const grants = {
  'start, no grants (ms)': starts(join(tmp, 'free1'), []),
  'start, grants held by macOS (ms)': starts(join(tmp, 'held1'), []),
  '200 × exec cat, no grants (ms)': median(Array.from({ length: 5 }, () => time(join(tmp, 'free'), []))),
  '200 × exec cat, held (ms)': median(Array.from({ length: 5 }, () => time(join(tmp, 'held'), []))),
}

const out = { date: new Date().toISOString(), tin: execFileSync(TIN, ['--version'], { encoding: 'utf8' }).trim(), node: process.version, install, build, ship, startup, grants }
writeFileSync(args.out ?? join(here, 'footprint.json'), JSON.stringify(out, null, 2))
console.log(JSON.stringify(out, null, 1))
