// main's grants held by the OS too (macOS, Seatbelt): a native build locks its whole process at start
// (src/native/abi.c tin_ceiling), and tin run starts each program under the same profile (src/fs-node.ts heldIn). A
// program a granted main starts with exec cannot read outside the grants, write, reach the network or start others
// unless the grants allow it, whatever Tin's own check let through (it checks only which program runs).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, existsSync, chmodSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { ceilingProfile, installRoots } from '../src/fs-node.ts'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const mac = process.platform === 'darwin' ? false : 'Seatbelt is macOS only'
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tin-grants-os-')))
mkdirSync(join(dir, 'notes'))
mkdirSync(join(dir, 'secret'))
writeFileSync(join(dir, 'notes/todo.txt'), 'buy tin\n')
writeFileSync(join(dir, 'secret/key.txt'), 'hunter2\n')

const held = `fn main() grants [fs.read("notes/"), proc("cat", "sh")] {
  print(readFile("notes/todo.txt").or("?").trim())
  match exec("cat", ["secret/key.txt"]) {
    Ok(r) => print("cat: {r.stdout.trim()}{r.stderr.trim()}")
    Err(e) => print(e)
  }
  match exec("sh", ["-c", "echo x > out.txt && echo wrote"]) {
    Ok(r) => print("sh: {r.stdout.trim()}{r.stderr.trim()}")
    Err(e) => print(e)
  }
}
`
// the same calls with the grants on a fn instead of main: nothing asks the OS, so the programs it starts are not held
const free = held.replace('fn main() grants [fs.read("notes/"), proc("cat", "sh")] {', 'fn work() grants [fs.read("notes/"), proc("cat", "sh")] {') + 'fn main() { work() }\n'

test('main’s grants are in the meta, as [kind, ...args]', () => {
  assert.deepEqual(compile(held, 'held.tin').meta.ceiling, [['fs.read', 'notes/'], ['proc', 'cat', 'sh']])
  assert.equal(compile(free, 'free.tin').meta.ceiling, undefined)
})

test('the profile: reads in the system and the paths granted, writes only in /dev, no network, programs as proc allows', () => {
  const p = ceilingProfile([['fs.read', 'notes/'], ['proc', 'cat']], dir)
  assert.match(p, /^\(version 1\)\n\(allow default\)\n\(deny file-read-data\)\n/)
  assert.ok(p.includes(`(allow file-read-data (subpath "${dir}/notes"))`))
  assert.match(p, /\(deny file-write\*\)\n\(allow file-write\* \(subpath "\/dev"\)\)/)
  assert.ok(!p.includes('process-exec'), 'proc is granted: programs start')
  assert.match(p, /\(deny network-outbound\)/)
  assert.match(ceilingProfile([['model']], dir), /\(deny process-exec\*\)/)
  assert.ok(!ceilingProfile([['model']], dir).includes('network-outbound'), 'a model is reached over the network')
  assert.ok(!ceilingProfile([['py']], dir).includes('file-read-data'), 'outside code reads its own files: left to Tin’s check')
})

test('a program proc names may read its own install to start: above its bin folder, links followed, never the home folder', () => {
  const t = realpathSync(mkdtempSync(join(tmpdir(), 'tin-roots-')))
  for (const d of ['opt/py/bin', 'home/bin', 'home/.local/bin', 'home/.local/share/uv/py3/bin', 'tools']) mkdirSync(join(t, d), { recursive: true })
  const exe = (f: string) => { writeFileSync(join(t, f), '#!/bin/sh\n'); chmodSync(join(t, f), 0o755) }
  exe('opt/py/bin/py'); exe('home/bin/mine'); exe('home/.local/share/uv/py3/bin/py3'); exe('tools/run')
  symlinkSync(join(t, 'home/.local/share/uv/py3/bin/py3'), join(t, 'home/.local/bin/py3'))
  const path = [join(t, 'opt/py/bin'), join(t, 'home/bin'), join(t, 'home/.local/bin')].join(':')
  assert.deepEqual(installRoots([['proc', 'py', 'mine', 'py3', 'tools/run', 'nope']], t, path, join(t, 'home')), [
    join(t, 'opt/py'), join(t, 'home/bin/mine'), join(t, 'home/.local/share/uv/py3'), join(t, 'tools'),
  ])
})

test('natively the profile is the one tin run gives its programs, rule for rule', { skip: mac || (!nativeAvailable() && 'wasm2c (wabt) is not installed') }, () => {
  const src = 'fn main() grants [fs.read("notes/"), fs.write("out/"), proc("cat", "sh", "git"), net.fetch("example.com")] { print("ok") }\n'
  writeFileSync(join(dir, 'show.tin'), src)
  const build = spawnSync(process.execPath, [tin, 'build', 'show.tin', '--native', '-o', 'show'], { cwd: dir, encoding: 'utf8' })
  assert.equal(build.status, 0, build.stderr)
  const r = spawnSync(join(dir, 'show'), { cwd: dir, encoding: 'utf8', env: { ...process.env, TIN_CEILING_SHOW: '1' } })
  assert.equal(r.stdout, 'ok\n')
  assert.equal(r.stderr, ceilingProfile(compile(src, 'show.tin').meta.ceiling!, dir))
})

test('tin run: a program a granted main starts is held by macOS; without grants on main it is not', { skip: mac }, () => {
  writeFileSync(join(dir, 'held.tin'), held)
  writeFileSync(join(dir, 'free.tin'), free)
  const a = spawnSync(process.execPath, [tin, 'run', 'held.tin'], { cwd: dir, encoding: 'utf8' })
  assert.deepEqual(a.stdout.trim().split('\n'), ['buy tin', 'cat: cat: secret/key.txt: Operation not permitted', 'sh: sh: out.txt: Operation not permitted'])
  assert.ok(!existsSync(join(dir, 'out.txt')))
  const b = spawnSync(process.execPath, [tin, 'run', 'free.tin'], { cwd: dir, encoding: 'utf8' })
  assert.deepEqual(b.stdout.trim().split('\n'), ['buy tin', 'cat: hunter2', 'sh: wrote'])
})

test('natively: the whole process is held at start, and what it starts with it', { skip: mac || (!nativeAvailable() && 'wasm2c (wabt) is not installed') }, () => {
  writeFileSync(join(dir, 'held.tin'), held)
  const build = spawnSync(process.execPath, [tin, 'build', 'held.tin', '--native', '-o', 'held'], { cwd: dir, encoding: 'utf8' })
  assert.equal(build.status, 0, build.stderr)
  const r = spawnSync(join(dir, 'held'), { cwd: dir, encoding: 'utf8' })
  assert.deepEqual(r.stdout.trim().split('\n'), ['buy tin', 'cat: cat: secret/key.txt: Operation not permitted', 'sh: sh: out.txt: Operation not permitted'])
})
