// Bytes.base64, base64Bytes, Bytes.hex and hexBytes on every host, against a model of what they promise, on random
// bytes of lengths around every block edge (the prelude's 3-, 4- and 8-byte steps and its table threshold, the native
// NEON blocks of 16, 32, 48 and 64, the JavaScript engine's 512) with random characters put in: the same output, the
// same error at the same position, whoever did the work.
// Who does it: the bytes_encode / bytes_decode host imports (src/host.ts) take a leading part, natively with SIMD
// (src/native/tinhost.c th_bytes_encode), under tin run with the engine's Uint8Array base64 (src/runtime.ts
// bytesEncode); WASI and the Host ABI's reference (tests/tinhost.mjs) do none, and the prelude's loops do the rest.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { WASI } from 'node:wasi'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { bytesDecode, bytesEncode } from '../src/runtime.ts'
import { linkWasi, parseModule, shimDataEnd } from '../src/wasi.ts'
import { nativeAvailable } from '../src/native.ts'
import { runTin } from './helpers.ts'
import { runTinhost } from './tinhost.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-bytes-codec-'))

const ODD = ['=', ' ', '\n', '\t', '-', '_', '+', '/', 'é', '\u0000', '@', '[', '`', '{', '~', '.', ':', 'G', 'g', '\u007f', 'Z', 'z', '0', '9', 'A', 'a', 'F', 'f']
const LENGTHS = [...Array(70).keys(), 95, 96, 97, 127, 128, 129, 130, 131, 255, 256, 257, 383, 384, 385, 386, 511, 512, 513, 767, 768, 769, 1023, 1024, 1025, 2047, 2049, 4095, 4096, 4097]
const tinStr = (s: string) => '"' + [...s].map((c) => (c === '"' || c === '\\' || c === '{' || c === '}' ? '\\' + c : c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? `\\u{${c.charCodeAt(0).toString(16)}}` : c)).join('') + '"'

const PROGRAM = `// a 32-bit Park–Miller generator (the test makes the same numbers)
fn lcg(x: int): int => int((i64(x) * 48271) % 2147483647)

// a checksum, so a long result is one line
fn sum(b: Bytes): int {
  var h = 7
  for i in 0..b.len { h = (h * 31 + b.at(i)) % 1000003 }
  h
}
fn show(r: Result<Bytes, string>): string => match r {
  Ok(b) => "ok {b.len} {sum(b)}",
  Err(e) => e,
}
// s with c in place of the byte at at (or after the end)
fn put(s: string, at: int, c: string): string => s.slice(0, at) + c + s.slice(min(at + 1, s.len), s.len)

fn main() {
  let odd = [${ODD.map(tinStr).join(', ')}]
  var x = 2026
  for n in [${LENGTHS.join(', ')}] {
    var xs: int[] = []
    for i in 0..n {
      x = lcg(x)
      xs.push(x % 256)
    }
    let b = bytesOf(xs)
    let e = b.base64()
    let h = b.hex()
    print("{n}: {e.len} {sum(e.bytes())} {h.len} {sum(h.bytes())} {base64Bytes(e) == Ok(b)} {hexBytes(h) == Ok(b)} {hexBytes(h.upper()) == Ok(b)}")
    let bare = e.replace("=", "")
    print(show(base64Bytes(bare)))
    print(show(base64Bytes(bare.replace("+", "-").replace("/", "_"))))
    print(show(base64Bytes(e + "=")))
    for j in 0..3 {
      x = lcg(x)
      let at = x % (e.len + 1)
      x = lcg(x)
      print(show(base64Bytes(put(e, at, odd[x % odd.len]))))
      x = lcg(x)
      let at2 = x % (h.len + 1)
      x = lcg(x)
      print(show(hexBytes(put(h, at2, odd[x % odd.len]))))
    }
  }
}
`

// ── the model: what the four promise, from src/prelude.ts's words ──
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const val64 = (c: number) => (c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 71 : c >= 48 && c <= 57 ? c + 4 : c === 43 || c === 45 ? 62 : c === 47 || c === 95 ? 63 : -1)
const val16 = (c: number) => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1)
function base64Bytes(s: Uint8Array): Uint8Array | string {
  let n = s.length
  while (n > 0 && s[n - 1] === 61) n--
  if (n % 4 === 1) return `base64 text has a bad length (${s.length})`
  for (let i = 0; i < n; i++) if (val64(s[i]) < 0) return `not base64 at ${i}`
  const out: number[] = []
  for (let i = 0; i < n; i += 4) {
    const k = Math.min(4, n - i)
    let v = 0
    for (let j = 0; j < k; j++) v |= val64(s[i + j]) << (18 - 6 * j)
    out.push(v >>> 16)
    if (k > 2) out.push((v >>> 8) & 255)
    if (k > 3) out.push(v & 255)
  }
  return new Uint8Array(out)
}
function hexBytes(s: Uint8Array): Uint8Array | string {
  if (s.length % 2 === 1) return `hex text has an odd number of digits (${s.length})`
  for (let i = 0; i < s.length; i++) if (val16(s[i]) < 0) return `not a hex digit at ${i}`
  return Uint8Array.from({ length: s.length / 2 }, (_, i) => val16(s[2 * i]) * 16 + val16(s[2 * i + 1]))
}
const sum = (b: Uint8Array) => b.reduce((h, x) => (h * 31 + x) % 1000003, 7)
const show = (r: Uint8Array | string) => (typeof r === 'string' ? r : `ok ${r.length} ${sum(r)}`)
const utf8 = (s: string) => new TextEncoder().encode(s)
const put = (s: Uint8Array, at: number, c: string) => new Uint8Array([...s.subarray(0, at), ...utf8(c), ...s.subarray(Math.min(at + 1, s.length))])

function expected(): string {
  const lines: string[] = []
  const lcg = (x: number) => (x * 48271) % 2147483647
  let x = 2026
  for (const n of LENGTHS) {
    const b = new Uint8Array(n)
    for (let i = 0; i < n; i++) b[i] = (x = lcg(x)) % 256
    const e = utf8(Buffer.from(b).toString('base64')), h = utf8(Buffer.from(b).toString('hex'))
    const same = (r: Uint8Array | string) => typeof r !== 'string' && Buffer.from(r).equals(Buffer.from(b))
    lines.push(`${n}: ${e.length} ${sum(e)} ${h.length} ${sum(h)} ${same(base64Bytes(e))} ${same(hexBytes(h))} ${same(hexBytes(utf8(Buffer.from(b).toString('hex').toUpperCase())))}`)
    const bare = Buffer.from(e).toString('latin1').replaceAll('=', '')
    lines.push(show(base64Bytes(utf8(bare))))
    lines.push(show(base64Bytes(utf8(bare.replaceAll('+', '-').replaceAll('/', '_')))))
    lines.push(show(base64Bytes(utf8(Buffer.from(e).toString('latin1') + '='))))
    for (let j = 0; j < 3; j++) {
      x = lcg(x)
      const at = x % (e.length + 1)
      x = lcg(x)
      lines.push(show(base64Bytes(put(e, at, ODD[x % ODD.length]))))
      x = lcg(x)
      const at2 = x % (h.length + 1)
      x = lcg(x)
      lines.push(show(hexBytes(put(h, at2, ODD[x % ODD.length]))))
    }
  }
  return lines.join('\n') + '\n'
}
const WANT = expected()
const file = join(dir, 'codec.tin')
writeFileSync(file, PROGRAM)

test('the model holds what the prelude promises: some errors of every kind are in the cases', () => {
  for (const kind of ['not base64 at', 'base64 text has a bad length', 'not a hex digit at', 'hex text has an odd number of digits', 'ok '])
    assert.ok(WANT.split('\n').filter((l) => l.startsWith(kind)).length > 5, kind)
})

test('tin run: base64 and hex of every length and every corruption, as the model says (the engine does the long ones)', async () => {
  const r = await runTin(PROGRAM)
  assert.equal(r.error, undefined)
  assert.equal(r.out, WANT)
})

test('tin run on an engine without Uint8Array base64 and hex: the prelude does it all, the same', async () => {
  const proto = Uint8Array.prototype as unknown as Record<string, unknown>
  const saved = ['toBase64', 'setFromBase64', 'setFromHex', 'toHex'].map((k) => [k, proto[k]] as const)
  for (const [k] of saved) delete proto[k]
  try {
    const r = await runTin(PROGRAM)
    assert.equal(r.error, undefined)
    assert.equal(r.out, WANT)
  } finally {
    for (const [k, v] of saved) if (v) proto[k] = v
  }
})

test('the engine takes a part only when it is exactly what the prelude makes', () => {
  const mem = new Uint8Array(1 << 16)
  const text = (at: number, s: string) => (mem.set(utf8(s), at), utf8(s).length)
  const bytes = Uint8Array.from({ length: 900 }, (_, i) => (i * 37 + 11) & 255)
  const b64 = Buffer.from(bytes).toString('base64')
  // encode: whole groups of three, the engine's text; short input and hex are left to the prelude
  mem.set(bytes, 0)
  assert.equal(bytesEncode(mem.buffer, 0, 0, 900, 4096), 900)
  assert.equal(Buffer.from(mem.subarray(4096, 4096 + 1200)).toString('latin1'), b64)
  assert.equal(bytesEncode(mem.buffer, 0, 0, 901, 4096), 900)
  assert.equal(bytesEncode(mem.buffer, 0, 0, 300, 4096), 0)
  assert.equal(bytesEncode(mem.buffer, 1, 0, 900, 4096), 0)
  // decode: either alphabet, whole groups; anything the engine would read differently is none
  const dec = (s: string, kind = 0) => {
    mem.fill(0, 8192)
    return bytesDecode(mem.buffer, kind, 0, text(0, s), 8192)
  }
  assert.equal(dec(b64), 1200)
  assert.deepEqual(mem.subarray(8192, 8192 + 900), bytes)
  assert.equal(dec(b64.replaceAll('+', '-').replaceAll('/', '_')), 1200)
  assert.deepEqual(mem.subarray(8192, 8192 + 900), bytes)
  assert.equal(dec(b64.slice(0, 1199)), 1196)
  for (const bad of [b64.slice(0, 600) + ' ' + b64.slice(601), b64.slice(0, 600) + '\n' + b64.slice(600, 1199), b64.slice(0, 598) + '==' + b64.slice(600), b64.slice(0, 600) + 'é' + b64.slice(602), b64.slice(0, 600) + '.' + b64.slice(601), '-' + b64.slice(1, 600) + '+' + b64.slice(601), b64.slice(0, 1196) + 'AA=='])
    assert.equal(dec(bad), 0, JSON.stringify(bad.slice(590, 610)))
  assert.equal(dec(b64.slice(0, 400)), 0)
  // hex: either case
  const hex = Buffer.from(bytes).toString('hex')
  assert.equal(dec(hex, 1), 1800)
  assert.deepEqual(mem.subarray(8192, 8192 + 900), bytes)
  assert.equal(dec(hex.toUpperCase(), 1), 1800)
  for (const bad of [hex.slice(0, 700) + 'g' + hex.slice(701), hex.slice(0, 700) + ' ' + hex.slice(701), hex.slice(0, 1799)])
    assert.equal(dec(bad, 1), bad.length === 1799 ? 1798 : 0)
})

test('the Host ABI reference (no part done: the prelude does it all) prints what the model says', async () => {
  const wasm = compile(PROGRAM, 'codec.tin', { dataStart: shimDataEnd('abi') }).wasm
  const linked = linkWasi(wasm, 'abi')
  // a native build asks its host for the parts (src/native/abi.c)
  const imports = parseModule(linked).imports.map((i) => `${i.module}.${i.name}`)
  assert.ok(imports.includes('tinhost.bytes_encode') && imports.includes('tinhost.bytes_decode'), imports.join(' '))
  const r = await runTinhost(linked)
  assert.equal(r.stdout, WANT)
})

test('WASI (the shim does no part) prints what the model says', () => {
  const wasm = linkWasi(compile(PROGRAM, 'codec.tin', { dataStart: shimDataEnd() }).wasm)
  const files = ['in', 'out', 'err'].map((n) => join(dir, `wasi-${n}`))
  writeFileSync(files[0], '')
  const fds = [openSync(files[0], 'r'), openSync(files[1], 'w'), openSync(files[2], 'w')]
  const wasi = new WASI({ version: 'preview1', args: ['main'], env: {}, stdin: fds[0], stdout: fds[1], stderr: fds[2], returnOnExit: true })
  try {
    wasi.start(new WebAssembly.Instance(new WebAssembly.Module(wasm), wasi.getImportObject() as WebAssembly.Imports))
  } finally {
    fds.forEach((fd) => closeSync(fd))
  }
  assert.equal(readFileSync(files[2], 'utf8'), '')
  assert.equal(readFileSync(files[1], 'utf8'), WANT)
})

test('a native executable (NEON on arm64, SSSE3 on x86-64) prints what the model says', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const exe = join(dir, 'codec')
  const b = spawnSync(tin, ['build', file, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const r = spawnSync(exe, [], { encoding: 'utf8', maxBuffer: 1 << 24 })
  assert.equal(r.stderr, '')
  assert.equal(r.stdout, WANT)
})
