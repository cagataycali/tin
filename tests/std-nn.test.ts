// std/nn: ONNX models read and run in Tin, checked against onnxruntime-node (the runtime `tin run` uses for onnx()
// policies). A small model built here byte by byte covers every operator and attribute form std/nn reads; holosoma's
// walking policies (when they are in the cache) check a real 896 KB model end to end.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

/** `tin run` on a program (an import needs the command line) */
function runTin(src: string, _opts?: unknown): { out: string, error?: string, kind?: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tin-nnp-'))
  writeFileSync(join(dir, 'p.tin'), src)
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/tin'), 'run', join(dir, 'p.tin')], { encoding: 'utf8', timeout: 120000 })
  return r.status === 0 ? { out: r.stdout } : { out: r.stdout, error: r.stderr, kind: /panic/.test(r.stderr) ? 'panic' : 'error' }
}
const nodeFs = undefined

// ── a protobuf writer, enough for an ONNX ModelProto ──
const varint = (n: number | bigint): number[] => {
  let x = BigInt.asUintN(64, BigInt(n))
  const out: number[] = []
  do {
    let b = Number(x & 0x7fn)
    x >>= 7n
    if (x) b |= 0x80
    out.push(b)
  } while (x)
  return out
}
const key = (f: number, w: number) => varint(f * 8 + w)
const bytesF = (f: number, b: number[]) => [...key(f, 2), ...varint(b.length), ...b]
const strF = (f: number, s: string) => bytesF(f, [...Buffer.from(s)])
const intF = (f: number, n: number | bigint) => [...key(f, 0), ...varint(n)]
const f32 = (x: number) => [...Buffer.from(new Float32Array([x]).buffer)]
const tensor = (name: string, dims: number[], data: number[], type: 1 | 7 = 1, raw = true) => [
  ...dims.flatMap((d) => intF(1, d)), ...intF(2, type), ...strF(8, name),
  ...(raw ? bytesF(9, type === 1 ? data.flatMap(f32) : data.flatMap((v) => [...Buffer.from(new BigInt64Array([BigInt(v)]).buffer)])) : type === 1 ? bytesF(4, data.flatMap(f32)) : bytesF(7, data.flatMap((v) => varint(v)))),
]
type Attr = { name: string, i?: number | bigint, f?: number, ints?: number[], t?: number[] }
const attr = (a: Attr) => [
  ...strF(1, a.name),
  ...(a.f !== undefined ? [...key(2, 5), ...f32(a.f), ...intF(20, 1)] : []),
  ...(a.i !== undefined ? [...intF(3, a.i), ...intF(20, 2)] : []),
  ...(a.ints ? [...bytesF(8, a.ints.flatMap((v) => varint(v))), ...intF(20, 7)] : []),
  ...(a.t ? [...bytesF(5, a.t), ...intF(20, 4)] : []),
]
const node = (op: string, ins: string[], out: string, attrs: Attr[] = []) => [...ins.flatMap((i) => strF(1, i)), ...strF(2, out), ...strF(4, op), ...attrs.flatMap((a) => bytesF(5, attr(a)))]
const valueInfo = (name: string, dims?: number[]) => [...strF(1, name), ...bytesF(2, bytesF(1, [...intF(1, 1), ...(dims ? bytesF(2, dims.flatMap((d) => bytesF(1, intF(1, d)))) : [])]))]

/** x [2, 3] → one output that goes through every operator std/nn runs */
function coverageModel(): Uint8Array {
  const nodes = [
    node('Constant', [], 'half', [{ name: 'value', t: tensor('', [], [0.5]) }]),
    node('Mul', ['x', 'half'], 'xh'), // scalar broadcast
    node('Slice', ['xh', 'starts', 'ends', 'axes'], 'sl'), // [2, 2]: columns 1.. (end INT64_MAX)
    node('Concat', ['xh', 'sl'], 'cat', [{ name: 'axis', i: -1 }]), // [2, 5], a negative axis (10-byte varint)
    node('ReduceMean', ['cat'], 'mu', [{ name: 'axes', ints: [-1] }, { name: 'keepdims', i: 1 }]), // [2, 1]
    node('Sub', ['cat', 'mu'], 'c0'), // [2,5] - [2,1]
    node('Pow', ['c0', 'two'], 'sq'),
    node('ReduceMean', ['sq'], 'var', [{ name: 'axes', ints: [1] }]),
    node('Add', ['var', 'eps'], 've'),
    node('Sqrt', ['ve'], 'sd'),
    node('Div', ['c0', 'sd'], 'ln'),
    node('Mul', ['ln', 'gamma'], 'lg'), // [2,5] * [5]
    node('Gemm', ['lg', 'W', 'b'], 'h', [{ name: 'transB', i: 1 }, { name: 'alpha', f: 0.75 }, { name: 'beta', f: 2 }]), // [2,4]
    node('Sigmoid', ['h'], 'sg'),
    node('Mul', ['h', 'sg'], 'silu'),
    node('Gemm', ['silu', 'W2'], 'h2'), // [2,4] x [4,3], no bias
    node('Gemm', ['V', 'h2'], 'h3', [{ name: 'transA', i: 1 }]), // Vᵀ [3,2] x h2 [2,3]... → [3,3]
    node('Tanh', ['h3'], 'th'),
    node('Neg', ['th'], 'ng'),
    node('Relu', ['ng'], 'r'),
    node('Identity', ['r'], 'y'),
  ]
  const rnd = (n: number, s: number) => Array.from({ length: n }, (_, i) => Math.sin(i * 1.7 + s) * 0.9)
  const inits = [
    tensor('starts', [1], [1], 7), tensor('ends', [1], [Number.MAX_SAFE_INTEGER], 7, false), tensor('axes', [1], [1], 7),
    tensor('two', [], [2]), tensor('eps', [], [1e-5], 1, false), tensor('gamma', [5], rnd(5, 1)),
    tensor('W', [4, 5], rnd(20, 2)), tensor('b', [4], rnd(4, 3)), tensor('W2', [4, 3], rnd(12, 4)), tensor('V', [2, 3], rnd(6, 5)),
  ]
  const graph = [...nodes.flatMap((n) => bytesF(1, n)), ...strF(2, 'coverage'), ...inits.flatMap((t) => bytesF(5, t)), ...bytesF(11, valueInfo('x', [2, 3])), ...bytesF(12, valueInfo('y'))]
  return Uint8Array.from([...intF(1, 7), ...bytesF(7, graph), ...bytesF(8, intF(2, 13))])
}

async function ort(file: string, input: Float32Array, dims: number[]) {
  const ortm = (await import('onnxruntime-node')).default
  const s = await ortm.InferenceSession.create(file)
  const r = await s.run({ [s.inputNames[0]]: new ortm.Tensor('float32', input, dims) })
  const out = r[s.outputNames[0]]
  return { dims: out.dims.map(Number), data: Array.from(out.data as Float32Array) }
}

async function tin(file: string, inputs: number[][], dims: number[]) {
  const r = runTin(`import "std/nn"
fn main() {
  let m = nn.load(readBytes("${file}").unwrap()).unwrap()
  for x in [${inputs.map((x) => `[${x.map((v) => (Number.isInteger(v) ? `${v}.0` : String(v))).join(', ')}]`).join(', ')}] {
    let y = m.run([nn.Tensor { dims: [${dims.join(', ')}], data: x }]).unwrap()
    print("{y[0].dims.map(d => "{d}").join("x")} {y[0].data.map(v => "{v}").join(",")}")
  }
}
`, { fs: nodeFs } as any)
  assert.equal(r.error, undefined, r.error)
  return r.out.trim().split('\n').map((l) => {
    const [d, v] = l.split(' ')
    return { dims: d.split('x').map(Number), data: v.split(',').map(Number) }
  })
}

const f32round = (xs: number[]) => Array.from(Float32Array.from(xs))

test('every operator and attribute form agrees with onnxruntime (Constant, Slice, Concat, ReduceMean, LayerNorm, Gemm forms, SiLU, Tanh, Neg, Relu)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-nn-'))
  const file = join(dir, 'cov.onnx')
  writeFileSync(file, coverageModel())
  const inputs = [[0.1, -0.2, 0.3, 0.4, 0.5, -0.6], [1, 2, 3, -4, -5, 6].map((v) => v / 3)].map(f32round)
  const got = await tin(file, inputs, [2, 3])
  for (const [k, x] of inputs.entries()) {
    const want = await ort(file, Float32Array.from(x), [2, 3])
    assert.deepEqual(got[k].dims, want.dims)
    for (const [i, v] of want.data.entries()) assert.ok(Math.abs(got[k].data[i] - v) < 1e-5, `input ${k} out ${i}: ${got[k].data[i]} vs ${v}`)
    assert.ok(want.data.some((v) => v > 0.01), 'the Relu output is not all zero')
  }
})

const hub = join(homedir(), '.tin/cache/policies/hub/nepyope/holosoma_locomotion/a5eaedd54270ef2d457bd395af0e15574f281e57')
const files = existsSync(hub) ? readdirSync(hub).filter((f) => f.endsWith('.onnx') || f.includes('.onnx.')) : []
test('holosoma\'s policies (896 KB MLPs) agree with onnxruntime to 1e-4 (when they are in the cache)', { skip: !files.length && 'holosoma not cached (tin run downloads it on first use)' }, async () => {
  for (const f of files) {
    const inputs = Array.from({ length: 5 }, (_, s) => f32round(Array.from({ length: 100 }, (_, i) => Math.sin(i * 0.37 + s) * (s + 1) * 0.5)))
    const got = await tin(join(hub, f), inputs, [1, 100])
    let worst = 0
    for (const [k, x] of inputs.entries()) {
      const want = await ort(join(hub, f), Float32Array.from(x), [1, 100])
      assert.deepEqual(got[k].dims, [1, 29])
      for (const [i, v] of want.data.entries()) worst = Math.max(worst, Math.abs(got[k].data[i] - v) / Math.max(1, Math.abs(v)))
    }
    assert.ok(worst < 1e-4, `${f}: worst relative difference ${worst}`)
  }
})

/** nn.load on each file: "ok <nodes>" or its Err */
function loadAll(files: string[]): string[] {
  const r = runTin(`import "std/nn"\nfn main() {\n  for f in [${files.map((f) => JSON.stringify(f)).join(', ')}] {\n    match nn.load(readBytes(f).unwrap()) {\n      Ok(m) => print("ok {m.nodes.len}"),\n      Err(e) => print(e),\n    }\n  }\n}\n`)
  assert.equal(r.error, undefined, r.error)
  return r.out.trim().split('\n')
}

test('what std/nn cannot run is refused by name, as an Err', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-nn-'))
  const conv = Uint8Array.from([...intF(1, 7), ...bytesF(7, [...bytesF(1, node('Conv', ['x', 'w'], 'y')), ...bytesF(11, valueInfo('x')), ...bytesF(12, valueInfo('y'))])])
  const conv2 = Uint8Array.from([...intF(1, 7), ...bytesF(7, [...bytesF(1, node('Conv', ['x'], 'y')), ...bytesF(11, valueInfo('x')), ...bytesF(12, valueInfo('y'))])])
  writeFileSync(join(dir, 'conv.onnx'), conv)
  writeFileSync(join(dir, 'conv2.onnx'), conv2)
  writeFileSync(join(dir, 'text.onnx'), 'not a model')
  const [a, b, c] = loadAll(['conv.onnx', 'conv2.onnx', 'text.onnx'].map((f) => join(dir, f)))
  assert.equal(a, "onnx: node 0 (Conv) reads 'w', which nothing before it makes")
  assert.match(b, /^onnx: operator Conv is not supported \(Tin runs Gemm, Concat/)
  assert.match(c, /^onnx: /)
})

test('a corrupt or hostile file is an Err "onnx: …"', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-nn-'))
  const cases: [string, number[], string][] = [
    // the graph field with a negative length (a 10-byte varint), then a length of 2^32 - 1, then one past the end
    ['neg', [0x3a, ...Array(9).fill(0xff), 0x01], 'onnx: a length of -1 at byte 1 runs past the end of its message (byte 11)'],
    ['big', [0x3a, 0xff, 0xff, 0xff, 0xff, 0x0f], 'onnx: a length of 4294967295 at byte 1 runs past the end of its message (byte 6)'],
    ['trunc', [0x3a, 0x05, 0x0a], 'onnx: a length of 5 at byte 1 runs past the end of its message (byte 3)'],
    ['longvarint', [0x08, ...Array(11).fill(0x80), 0x01], 'onnx: a varint longer than 10 bytes at byte 1'],
    ['group', [0x0b], 'onnx: protobuf wire type 3 at byte 1 is not supported (a group, or not protobuf)'],
    ['nograph', [0x08, 0x07], 'onnx: no graph in this file'],
    ['empty', [0x3a, 0x00], 'onnx: the graph has no nodes'],
    // a weight whose shape says 6 values but holds 1
    ['shape', bytesF(7, bytesF(5, tensor('w', [2, 3], [1]))), "onnx: tensor 'w' has shape [2, 3] (6 values) but holds 1"],
    ['huge', bytesF(7, bytesF(5, tensor('w', [65536, 65536], [1]))), "onnx: tensor 'w' of shape [65536, 65536] is too large"],
  ]
  for (const [name, bytes] of cases) writeFileSync(join(dir, name + '.onnx'), Uint8Array.from(bytes))
  assert.deepEqual(loadAll(cases.map(([n]) => join(dir, n + '.onnx'))), cases.map(([, , want]) => want))
})

/** the fuzz program on a model: its tally line, after checking it printed nothing else (no BAD, no panic) */
function fuzz(file: string, stride: number, flips: number): string {
  const t0 = performance.now()
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/tin'), 'run', join(import.meta.dirname, 'fixtures/nn-fuzz.tin'), '--', file, String(stride), String(flips)], { encoding: 'utf8', timeout: 240000 })
  assert.equal(r.status, 0, r.stderr)
  const lines = r.stdout.trim().split('\n')
  assert.equal(lines.length, 1, lines.slice(0, 5).join('\n'))
  assert.match(lines[0], /^err \d+ ok \d+ runErr \d+$/)
  assert.ok(performance.now() - t0 < 200000, 'no mutant hangs')
  return lines[0]
}

test('fuzz: every truncation and 2000 byte flips of a model give Ok (and a run, or an Err) or an Err "onnx: …", never a panic', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-nn-'))
  const file = join(dir, 'cov.onnx')
  writeFileSync(file, coverageModel())
  const [, err, , ok, , runErr] = fuzz(file, 1, 2000).split(' ').map(Number)
  assert.equal(err + ok + runErr, coverageModel().length + 2000)
  assert.ok(err > 1000 && ok > 100 && runErr > 10, `every outcome is exercised: ${err} ${ok} ${runErr}`)
})

test('fuzz: holosoma (896 KB), every 4999th truncation and 100 flips (when it is in the cache)', { skip: !files.length && 'holosoma not cached' }, () => {
  fuzz(join(hub, files[0]), 4999, 100)
})
