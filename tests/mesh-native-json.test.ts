// The parts of native std/mesh that need no network, built alone under AddressSanitizer and
// UndefinedBehaviorSanitizer and held to what tin run does: the JSON reader (src/native/mesh_json.c, which reads bytes
// from the network) against JSON.parse of Buffer.toString, how numbers print against String(x) and pyFloat, and the
// admission rules of a served agent (src/native/mesh_gate.c) against ServeGate and Freshness, and a robot's arrays
// (src/native/mesh_nd.c) against decodeNd. Skipped without a C compiler that has the sanitizers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ServeGate } from '../src/mesh-host.ts'
import { Freshness, pyFloat } from '../src/mesh-identity.ts'
import { decodeNd } from '../src/mesh-zenoh.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'tin-mesh-json-'))
const exe = join(dir, 'driver'), gateExe = join(dir, 'gate')
const sanitized = (files: string[], out: string) => spawnSync(process.env.CC ?? 'cc', ['-g', '-O1', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', `-I${join(root, 'src/native')}`, ...files.map((f) => join(root, f)), '-o', out, '-lm'], { encoding: 'utf8' })
const probe = join(dir, 'probe.c')
writeFileSync(probe, 'int main(void) { return 0; }\n')
const skip = spawnSync(process.env.CC ?? 'cc', ['-fsanitize=address,undefined', probe, '-o', join(dir, 'probe')]).status !== 0 ? 'no C compiler with -fsanitize=address,undefined' : false
if (!skip) {
  for (const [files, out] of [[['src/native/mesh_json.c', 'tests/fixtures/mesh-json-driver.c'], exe], [['src/native/mesh_json.c', 'src/native/mesh_gate.c', 'src/native/mesh_nd.c', 'tests/fixtures/mesh-gate-driver.c'], gateExe]] as const) {
    const r = sanitized([...files], out)
    assert.equal(r.status, 0, r.stderr)
  }
}

function drive(inputs: Buffer[]): string[] {
  const stdin = Buffer.concat(inputs.flatMap((b) => { const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return [n, b] }))
  const r = spawnSync(exe, [], { input: stdin, maxBuffer: 1 << 28 })
  assert.equal(r.status, 0, r.stderr.toString().slice(0, 4000))
  const lines = r.stdout.toString().split('\n').slice(0, -1)
  assert.equal(lines.length, inputs.length)
  return lines
}

/** a lone surrogate cannot be UTF-8: native reads U+FFFD, which is what a Tin program gets under tin run too */
const wellFormed = (v: any): any => (typeof v === 'string' ? v.toWellFormed() : Array.isArray(v) ? v.map(wellFormed) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k.toWellFormed(), wellFormed(x)])) : v)
const parsed = (text: string): { ok: boolean; v?: unknown } => { try { return { ok: true, v: wellFormed(JSON.parse(text)) } } catch { return { ok: false } } }

let seed = 0x5eed
const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
const pick = <T>(a: T[]) => a[rnd(a.length)]
const text = () => Array.from({ length: rnd(8) }, () => pick(['a', 'é', '☃', '😀', '"', '\\', '/', '\n', '\u0000', '\u001f', '\u007f', '\ud800', '\udfff', ' ', 'turn_id', '{'])).join('')
const value = (depth: number): unknown => {
  switch (rnd(depth > 4 ? 5 : 7)) {
    case 0: return null
    case 1: return rnd(2) === 0
    case 2: return pick([0, -1, 1.5, 1e21, -2.5e-7, 123456789012, 5])
    case 3: case 4: return text()
    case 5: return Array.from({ length: rnd(5) }, () => value(depth + 1))
    default: return Object.fromEntries(Array.from({ length: rnd(5) }, () => [pick(['a', 'b', 'turn_id', text()]), value(depth + 1)]))
  }
}
const PIECES = ['{', '}', '[', ']', ',', ':', '"', '\\', '\\u', '\\ud83d', '\\ude00', '\\uzz', '0', '00', '-', '.', 'e', '+', 'true', 'nul', ' ', '\t', '\f', '﻿', '\n', 'NaN', "'", '01', '1.', '.5']

test('accepts exactly what JSON.parse accepts and reads the same values, under sanitizers', { skip }, () => {
  const inputs: Buffer[] = ['', ' ', '1', '-0', '01', '1e', '{"a":1,}', '[1,]', '"\\ud800x"', '"\\ud83d\\ude00"', '{"a":1,"a":2}', '"\u0001"', 'tru', 'true false', '{"__proto__":1}', '"\\'].map((s) => Buffer.from(s))
  for (let i = 0; i < 20000; i++) {
    let b = Buffer.from((rnd(4) === 0 ? ' ' : '') + JSON.stringify(value(0)))
    for (let k = rnd(4); k > 0; k--) {
      const at = rnd(b.length + 1)
      const how = rnd(5)
      if (how === 0) b = b.subarray(0, at)
      else if (how === 1) b = Buffer.concat([b.subarray(0, at), Buffer.from(pick(PIECES)), b.subarray(at)])
      else if (how === 2) b = Buffer.concat([b.subarray(0, at), Buffer.from([pick([0x80, 0xc0, 0xc2, 0xe0, 0xed, 0xf0, 0xf4, 0xff, 0xa0, 0xbf, rnd(256)])]), b.subarray(at)])
      else if (how === 3) b = Buffer.concat([b.subarray(0, at), b.subarray(at + 1 + rnd(3))])
      else if (b.length) { b = Buffer.from(b); b[rnd(b.length)] = rnd(256) }
    }
    inputs.push(b)
  }
  const out = drive(inputs)
  let accepted = 0
  out.forEach((line, i) => {
    const want = parsed(inputs[i].toString('utf8'))
    assert.equal(line !== '-', want.ok, `${JSON.stringify(inputs[i].toString('utf8'))} ${inputs[i].toString('hex')}`)
    if (want.ok) {
      accepted++
      assert.deepStrictEqual(parsed(line.slice(1)).v, want.v, JSON.stringify(inputs[i].toString('utf8')))
    }
  })
  assert.ok(accepted > 5000 && accepted < inputs.length - 3000, `accepted ${accepted} of ${inputs.length}`)
})

test('a string is written back as JSON.stringify writes it', { skip }, () => {
  const strings = Array.from({ length: 500 }, () => (text() + text()).toWellFormed())
  const out = drive(strings.map((s) => Buffer.from(JSON.stringify(s))))
  assert.deepEqual(out, strings.map((s) => '+' + JSON.stringify(s)))
})

test('past 64 levels or 65536 values a document is refused, not overflowed', { skip }, () => {
  const deep = (n: number) => Buffer.from('['.repeat(n) + ']'.repeat(n))
  const wide = (n: number) => Buffer.from('[' + '0,'.repeat(n - 2) + '0]')
  assert.deepEqual(drive([deep(65), deep(66), deep(1_000_000), Buffer.from('['.repeat(1_000_000)), wide(65536), wide(65537)]).map((l) => l[0]), ['+', '-', '-', '-', '+', '-'])
})

function gate(commands: string[], env: Record<string, string> = {}): string[] {
  const r = spawnSync(gateExe, [], { input: commands.join('\n') + '\n', env, encoding: 'utf8', maxBuffer: 1 << 28 })
  assert.equal(r.status, 0, r.stderr.slice(0, 4000))
  const lines = r.stdout.split('\n').slice(0, -1)
  assert.equal(lines.length, commands.length)
  return lines
}
const bits = (x: number) => { const b = Buffer.alloc(8); b.writeDoubleBE(x); return b.toString('hex') }

test('numbers print as String(x) and as pyFloat(x) print them', { skip }, () => {
  const xs = [0, -0, 1, -1.5, 0.1, 100, 1e15, 1e16, 1.5e16, 1e21, 1e22, 123456789e13, 1e-4, 1e-5, 1e-6, 1e-7, -2.5e-7, 5e-324, 1.7976931348623157e308, 2 ** 53 + 2, 2 ** -1022, 9.999999999999999e22, NaN, Infinity, -Infinity]
  // every power of two and its neighbours (where the shortest digits are not the nearest ones), then random bits
  for (let e = -1074; e <= 1023; e++) {
    const b = Buffer.alloc(8); b.writeDoubleBE(2 ** e)
    const n = b.readBigUInt64BE()
    for (const d of [-1n, 0n, 1n]) { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt.asUintN(64, n + d)); xs.push(m.readDoubleBE()) }
  }
  for (let i = 0; i < 20000; i++) {
    const b = Buffer.from(Array.from({ length: 8 }, () => rnd(256)))
    xs.push(b.readDoubleBE(), rnd(2_000_000_000) / 1000, (rnd(100000) - 50000) * 10 ** (rnd(40) - 20))
  }
  const out = gate(xs.map((x) => `N\t${bits(x)}`))
  out.forEach((line, i) => assert.equal(line, `${String(xs[i])}\t${Number.isFinite(xs[i]) ? pyFloat(xs[i]) : ''}`, bits(xs[i])))
})

test('a hop count is read as Math.max(1, Number(d.hop) || 1) reads it', { skip }, () => {
  const texts = ['', ' ', '2', ' 3 ', '\u00a04\u2003', '0x10', '0b11', '0o17', '-0x1', '+5', '-5', '.5', '5.', '1e3', 'Infinity', '-Infinity', 'inf', 'nan', 'NaN', '1_000', '2abc', '1 2', '0x', '0xg', '+', 'e3', '2.5', '007', '1e', '\ufeff9']
  const values: unknown[] = [undefined, null, true, false, 0, -1, 1, 2, 2.5, 1e400, {}, { a: 1 }, [], [2], ['3'], [[4]], [null], [true], [1, 2], [[]], ...texts]
  const docs = values.map((v) => (v === undefined ? '{}' : v === 1e400 ? '{"hop":1e400}' : JSON.stringify({ hop: v })))
  const out = gate(docs.map((d) => `H\t${d}`))
  out.forEach((line, i) => assert.equal(line, String(Math.max(1, Number(JSON.parse(docs[i]).hop) || 1)), docs[i]))
  const spaced = texts.filter((t) => !/[\t\n]/.test(t))
  gate(spaced.map((t) => `S\t${t}`)).forEach((line, i) => assert.equal(line, String(Number(spaced[i])), JSON.stringify(spaced[i])))
})

test('a served agent admits, drops and refuses the same asks as ServeGate, in the same words', { skip }, () => {
  const envs: Record<string, string>[] = [{}, { TIN_MESH_MAX_HOPS: '3' }, { TINY_MESH_MAX_HOPS: '2', TIN_MESH_UNSIGNED_PER_MIN: '600', TIN_MESH_PER_PEER_PER_MIN: '90.5' }, { TIN_MESH_MAX_HOPS: '', TINY_MESH_MAX_HOPS: '9', TIN_MESH_UNSIGNED_PER_MIN: '-4', TIN_MESH_PER_PEER_PER_MIN: 'many' }]
  const words = new Set<string>()
  for (const env of envs) {
    const saved = { ...process.env }
    Object.assign(process.env, { TIN_MESH_MAX_HOPS: undefined }, env)
    for (const k of ['TIN_MESH_MAX_HOPS', 'TINY_MESH_MAX_HOPS', 'TIN_MESH_UNSIGNED_PER_MIN', 'TIN_MESH_PER_PEER_PER_MIN']) if (!(k in env)) delete process.env[k]
    try {
      let now = 1000
      const g = new ServeGate(() => now)
      const commands = [`G\t${now}`], want = ['ok']
      for (let i = 0; i < 12000; i++) {
        // mostly quick, now and then past a bucket's refill or the two minutes a turn is remembered
        now += rnd(50) === 0 ? 60_000 + rnd(70_000) : rnd(i % 3000 < 1500 ? 20 : 3000)
        // a few loud senders, and many (more than the 1024 buckets kept)
        const from = rnd(3) ? `p${rnd(4)}` : `q${rnd(1500)}`, turn = `t${rnd(i % 5000 < 2500 ? 50 : 100000)}`
        const how = rnd(10)
        if (how === 0) { commands.push('D'); g.done(); want.push('ok') } else if (how === 1) { commands.push(`R\t${from}\t${turn}\t${now}`); want.push(g.repeat(from, turn) ? '1' : '0') } else {
          const hop = pick([1, 1, 1, 1, 2, 2.5, 3, 4, 10]), checked = rnd(2) === 0, signed = rnd(4) === 0
          commands.push(`A\t${from}\t${turn}\t${hop}\t${+checked}\t${+signed}\t${now}`)
          const v = g.admit(from, turn, hop, checked, signed)
          want.push(v === null ? 'admit' : v === 'drop' ? 'drop' : `refuse\t${v}`)
          if (v && v !== 'drop') words.add(v.replace(/\d+(\.\d+)?|from \w+/g, 'N'))
        }
      }
      assert.deepEqual(gate(commands, env), want, JSON.stringify(env))
    } finally {
      process.env = saved
    }
  }
  assert.equal(words.size, 4, [...words].join('\n'))
})

test('a document is written back as JSON.stringify writes it: numbers, repeated names, index names first', { skip }, () => {
  const name = () => pick(['0', '1', '10', '9', '01', '-1', '1.5', '4294967294', '4294967295', 'a', 'b', '__proto__', '', 'é', '2'])
  const doc = (depth: number): string => {
    switch (rnd(depth > 3 ? 3 : 5)) {
      case 0: return pick(['null', 'true', '-0', '1.0', '1e400', '-1e400', '1E+2', '123456789012345678901', '0.000001', '1e-7', '2.50'])
      case 1: case 2: return JSON.stringify(text().toWellFormed())
      case 3: return '[' + Array.from({ length: rnd(4) }, () => doc(depth + 1)).join(',') + ']'
      default: return '{' + Array.from({ length: rnd(6) }, () => `${JSON.stringify(name())}:${doc(depth + 1)}`).join(',') + '}'
    }
  }
  const docs = Array.from({ length: 5000 }, () => doc(0))
  gate(docs.map((d) => `J\t${d}`)).forEach((line, i) => assert.equal(line, JSON.stringify(JSON.parse(docs[i])), docs[i]))
})

test('strands arrays decode to the same numbers as decodeNd, and a bad one is the same error', { skip }, () => {
  const sizes: Record<string, number> = { '<f8': 8, '<f4': 4, '<i8': 8, '<i4': 4, '<i2': 2, '|i1': 1, '<u8': 8, '<u4': 4, '<u2': 2, '|u1': 1, '|b1': 1 }
  const array = () => {
    const dtype = pick([...Object.keys(sizes), '<c16', '>f8', ''])
    const shape = Array.from({ length: rnd(4) }, () => rnd(4))
    const n = shape.reduce((a, b) => a * b, 1) * (sizes[dtype] ?? 1)
    const bytes = Buffer.from(Array.from({ length: rnd(8) ? n : Math.max(0, n + rnd(5) - 2) }, () => pick([0, 1, 127, 128, 255, rnd(256)])))
    let data = bytes.toString(rnd(4) ? 'base64' : 'base64url')
    if (rnd(10) === 0) data = data.replace(/(.{3})/g, '$1 \n!')
    return { __nd__: [dtype, shape, data] }
  }
  const value = (depth: number): unknown => (depth > 2 ? array() : pick([() => array(), () => array(), () => [value(depth + 1), 1], () => ({ names: ['a'], q: value(depth + 1) }), () => ({ __nd__: 'no', x: 1 }), () => ({ ...array(), also: 1 }), () => 'text'])())
  const docs = [...Array.from({ length: 4000 }, () => JSON.stringify(value(0))), '{"__nd__":["<f8",[1]]}', '{"__nd__":[]}', '{"__nd__":[5,[1],""]}', '{"__nd__":["<f8","x",""]}']
  gate(docs.map((d) => `Y\t${d}`)).forEach((line, i) => {
    let want: string
    try { want = 'ok\t' + JSON.stringify(decodeNd(JSON.parse(docs[i]))) } catch (e: any) { want = 'no\t' + e.message }
    assert.equal(line, want, docs[i])
  })
  // a shape with a zero costs no bytes: it may not open into arrays without end
  assert.deepEqual(gate(['Y\t{"__nd__":["<f8",[4000000000,0],""]}', 'Y\t{"__nd__":["<f8",[1.5],""]}', 'Y\t{"__nd__":["<f8",[-1,-1],"AAAAAAAAAAA="]}']).map((l) => l.slice(0, 2)), ['no', 'no', 'no'])
})

test('a signed request is admitted once, in time, as Freshness has it', { skip }, () => {
  let now = 1_700_000_000_000
  const f = new Freshness(() => now)
  const commands = ['G\t0'], want = ['ok']
  const admit = (key: string, t: string) => {
    commands.push(`F\t${key}\t{${t}}\t${now}`)
    try { f.admit(key, JSON.parse(`{${t}}`).t); want.push('ok') } catch (e: any) { want.push(e.message) }
  }
  for (const t of ['', '"t":"5"', '"t":null', '"t":1e400', '"t":0']) admit('k', t)
  for (let i = 0; i < 4000; i++) {
    now += rnd(40) === 0 ? 20_000 + rnd(50_000) : rnd(200)
    const off = pick([0, 0, 0, 29.9, -29.9, 30, 30.05, -30.25, 31, -45.65, 3600])
    admit(`s${rnd(3)}|p|${rnd(i < 2000 ? 40 : 100000)}`, `"t":${(now / 1000 - off).toFixed(3)}`)
  }
  // the memory is bounded
  for (let i = 0; i < 10_050; i++) admit(`x|${i}`, `"t":${now / 1000}`)
  const got = gate(commands)
  got.forEach((line, i) => assert.equal(line, want[i], commands[i]))
  assert.ok(want.includes('busy: 10000 signed requests in the last 60 s') && want.some((w) => w.startsWith('this request was already')) && want.some((w) => /^the request is -?\d+\.\d s off/.test(w)))
})
