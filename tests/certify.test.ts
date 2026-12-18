// src/certify.ts re-checks the frees the checker places, by its own rules. Everything the compiler produces here
// certifies, and a program whose IR is broken on purpose (one drop done twice, one value used after its drop, a borrow
// that outlives what it was read from) does not.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { check } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { balance, balanceFunc, certify, certifyFunc } from '../src/certify.ts'
import type { IR, IRFunc } from '../src/ir.ts'

const root = join(import.meta.dirname, '..')

test('every example, poison program, bench program and a quarter of the embedded corpus certifies', () => {
  const sources: [string, string][] = []
  for (const dir of ['tests/poison', 'examples', 'bench/programs']) {
    for (const f of (readdirSync(join(root, dir), { recursive: true }) as string[]).sort()) {
      if (!f.endsWith('.tin')) continue
      try { sources.push([`${dir}/${f}`, bundle(join(root, dir, f), readFileSync(join(root, dir, f), 'utf8')).src]) } catch {}
    }
  }
  readFileSync(join(root, 'tests/fixtures/selfhost-embedded.jsonl'), 'utf8').split('\n').forEach((l, i) => { if (l && i % 4 === 0) sources.push([`embedded:${i}`, JSON.parse(l)]) })
  let programs = 0
  const bad: string[] = []
  for (const [name, src] of sources) {
    let program: ReturnType<typeof check>
    try { program = check(src) } catch { continue }
    programs++
    for (const f of certify(program)) bad.push(`${name}: ${f.what} of local ${f.local} in ${f.fn}`)
  }
  assert.ok(programs > 500, `${programs} programs`)
  assert.deepEqual(bad.slice(0, 20), [])
})

/** main of a program that builds an array of strings, borrows from it and ends */
function mainOf(): IRFunc {
  const program = check(`
fn main() {
  var xs = ["a" + "b"]
  let n = xs.len
  print("{n} {xs}")
}`)
  return program.funcs.find((f) => f.exportName === 'main')!
}

/** the first deep drop of a local in the function, with the list it sits in */
function firstDrop(e: IR): { items: IR[]; at: number; local: IR } | undefined {
  if (e.k === 'seq') {
    for (let at = 0; at < e.items.length; at++) {
      const x = e.items[at]
      if (x.k === 'call' && /^(__drop_(arr|flat)\b|drop:)/.test(x.fn.name) && x.args[0].k === 'local') return { items: e.items, at, local: x.args[0] }
      const inner = firstDrop(x)
      if (inner) return inner
    }
  }
  return undefined
}

test('a drop done twice is a double free', () => {
  const fn = mainOf()
  assert.deepEqual(certifyFunc(fn), [])
  const d = firstDrop(fn.body!)!
  d.items.splice(d.at, 0, d.items[d.at])
  assert.deepEqual([...new Set(certifyFunc(fn).map((f) => f.what))].sort(), ['double free', 'use after free'])
})

test('a value read after its drop is a use after free', () => {
  const fn = mainOf()
  const d = firstDrop(fn.body!)!
  d.items.splice(d.at + 1, 0, d.local)
  assert.deepEqual(certifyFunc(fn).map((f) => f.what), ['use after free'])
})

test('a borrow read after what it was read out of is dropped is found', () => {
  const fn = mainOf()
  const d = firstDrop(fn.body!)!
  const array = d.local as Extract<IR, { k: 'local' }>
  const borrowed = fn.locals.push(array.t) - 1
  const read: IR = { k: 'local', id: borrowed, t: array.t }
  d.items.splice(d.at, 0, { k: 'set', id: borrowed, v: { k: 'load', p: array, off: 8, w: 'i32', t: array.t }, t: { k: 'void' } })
  d.items.splice(d.at + 2, 0, read)
  assert.deepEqual(certifyFunc(fn).map((f) => f.what), ['use of a dead borrow'])
})

/**
 * Functions where, by this check, a new holder is not given up on some path today. A holder not given up is a leak: a
 * count only goes up, and stops at its largest value, so nothing is freed early. Not each one has been looked at:
 * mkdirAll's is `f()?` used as a statement, whose moved-out value nobody drops (a leak before sharing too). A name
 * that is not here is a new one.
 */
const KNOWN_LEAKS: string[] = [
  'ExecCommand.run',
  'Robot.fk<Arm>',
  '__robot_run<Arm>',
  '__robot_run<Body>',
  'examples/gallery/08-discord-alerts.tin post',
  'examples/gallery/14-weather-cli.tin forecast',
  'examples/gallery/21-github-triage.tin triage',
  'examples/learn/38-coder/loop.tin memoryCreate',
  'examples/learn/38-coder/loop.tin memoryDelete',
  'examples/learn/38-coder/loop.tin memoryRead',
  'examples/learn/38-coder/memory.tin memoryCreate',
  'examples/learn/38-coder/memory.tin memoryDelete',
  'examples/learn/38-coder/memory.tin memoryRead',
  'examples/learn/38-coder/package.tin memoryCreate',
  'examples/learn/38-coder/package.tin memoryDelete',
  'examples/learn/38-coder/package.tin memoryRead',
  'examples/learn/38-coder/recall.tin memoryCreate',
  'mkdirAll',
  'tests/poison/borrow-closure-callee.tin main',
  'tests/poison/borrow-json-spawn-match.tin go',
  'tests/poison/borrow-spent-copies.tin main',
  'tests/poison/borrow-try-field-destructure.tin go',
  'tests/poison/tuples-options-closures.tin main',
]

test('holder balance: every new holder is given up, stored or returned, but for the known leaks', () => {
  const found = new Set<string>()
  for (const dir of ['tests/poison', 'examples', 'bench/programs']) {
    for (const f of (readdirSync(join(root, dir), { recursive: true }) as string[]).sort()) {
      if (!f.endsWith('.tin')) continue
      let program: ReturnType<typeof check>
      try { program = check(bundle(join(root, dir, f), readFileSync(join(root, dir, f), 'utf8')).src) } catch { continue }
      for (const l of balance(program)) found.add(program.funcs.find((x) => x.name === l.fn)?.user ? `${dir}/${f} ${l.fn}` : l.fn)
    }
  }
  // the match the review broke: the copy it matched on was never given up
  assert.deepEqual(balance(check(readFileSync(join(root, 'tests/fixtures/share-wrap.tin'), 'utf8'))), [])
  assert.deepEqual([...found].filter((f) => !KNOWN_LEAKS.includes(f)).sort(), [])
})

test('a drop taken away leaves its holder unbalanced', () => {
  const program = check(`
fn main() {
  let s = "a" + "b"
  var kept = s
  print(kept)
}`)
  const fn = program.funcs.find((f) => f.exportName === 'main')!
  assert.deepEqual(balanceFunc(fn), [])
  const body = fn.body as Extract<IR, { k: 'seq' }>
  const kept = JSON.stringify(body, (k, v) => (k === 'fn' ? v?.name : v))
  assert.match(kept, /share_str|copy_str/)
  const drop = (items: IR[]): boolean => {
    for (let at = items.length - 1; at >= 0; at--) {
      const x = items[at]
      if (x.k === 'free' && x.p.k === 'local' && items.some((y) => y.k === 'set' && y.id === (x.p as Extract<IR, { k: 'local' }>).id && y.v.k === 'call' && /share_str|copy_str/.test(y.v.fn.name))) { items.splice(at, 1); return true }
      if (x.k === 'seq' && drop(x.items)) return true
    }
    return false
  }
  assert.ok(drop(body.items), 'main drops the copy it made')
  assert.equal(balanceFunc(fn).length, 1)
})
