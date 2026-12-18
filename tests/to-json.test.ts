// toJson(x): any data value as JSON text, in the shape a tool's result is written in (src/runtime.ts toJS, and the
// encoders src/wasi-agents.ts generates without JavaScript), so fromJson reads it back. A Json value is the JSON it holds
// wherever a value crosses: written by toJson and toJS as itself, read by fromJson and fromJS as any JSON, and asked of a
// model with no shape (a tool taking Json used to ask for {"type":"Obj","value":[...]}).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { schemaOf } from '../src/runtime.ts'
import { nativeAvailable } from '../src/native.ts'
import type { Block, Chat, ChatRequest } from '../src/models.ts'
import { lines, runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const TYPES = `
type Point = { x: int, y: float, label: string }
type Shape = | Circle(float) | Rect { w: int, h: int } | Dot
type Color = | Red | Green | Blue
type Bag = { pts: Point[], shape: Shape, color: Color, note: Option<string>, none: Option<int>, big: i64, c: char, ok: bool, tags: Set<string>, counts: Map<string, int>, byId: Map<int, string>, raw: Json, wait: Duration, pair: (int, string), res: Result<int, string> }
fn bag(): Bag => Bag { pts: [Point { x: 3, y: 2.5, label: "a \\"q\\"\\n" }, Point { x: -1, y: -0.125, label: "" }], shape: Dot, color: Blue, note: Some("n"), none: None, big: i64(9007199254740993), c: 'z', ok: true, tags: setOf(["x"]), counts: mapOf([("a", 1)]), byId: mapOf([(7, "seven")]), raw: parseJson("\\{\\"k\\":[1,null]}").or(Null), wait: 250ms, pair: (1, "one"), res: Err("no") }
`
const BAG = '{"pts":[{"x":3,"y":2.5,"label":"a \\"q\\"\\n"},{"x":-1,"y":-0.125,"label":""}],"shape":{"type":"Dot"},"color":"Blue","note":"n","none":null,"big":"9007199254740993","c":"z","ok":true,"tags":["x"],"counts":{"a":1},"byId":[[7,"seven"]],"raw":{"k":[1,null]},"wait":250,"pair":{"0":1,"1":"one"},"res":{"type":"Err","value":"no"}}'
const ROUND = `${TYPES}
fn main() {
  let text = toJson(bag())
  print(text)
  let back: Result<Bag, string> = fromJson(text)
  match back {
    Ok(v) => print("round trip: {toJson(v) == text}")
    Err(e) => print("round trip failed: {e}")
  }
}
`

test('toJson writes each kind of value as a tool result is written', async () => {
  assert.deepEqual(await lines(`${TYPES}
fn main() {
  print(toJson(Point { x: 3, y: 2.5, label: "é\\t" }))
  print(toJson([1, 2, 3]))
  print(toJson(Circle(1.0)))
  print(toJson(Rect { w: 2, h: 3 }))
  print(toJson(Dot))
  print(toJson(Green))
  print(toJson(Some(2)))
  let none: Option<string> = None
  print(toJson(none))
  print(toJson(0.1 + 0.2))
  print(toJson(1e21))
  print(toJson(0.0 / 0.0))
  print(toJson(i64(-5)))
  print(toJson('x'))
  print(toJson(parseJson("[true, \\"s\\"]").unwrap()))
  let empty: string[] = []
  print(toJson(empty))
  print(toJson(mapOf([("b", 1), ("a", 2)])))
}`), [
    '{"x":3,"y":2.5,"label":"é\\t"}',
    '[1,2,3]',
    '{"type":"Circle","value":1}',
    '{"type":"Rect","w":2,"h":3}',
    '{"type":"Dot"}',
    '"Green"',
    '2',
    'null',
    '0.30000000000000004',
    '1e+21',
    'null',
    '"-5"',
    '"x"',
    '[true,"s"]',
    '[]',
    '{"b":1,"a":2}',
  ])
})

test('fromJson reads back what toJson wrote, every field kind at once', async () => {
  assert.deepEqual(await lines(ROUND), [BAG, 'round trip: true'])
})

test('toJson is the text a tool result has (the runtime’s own encoder)', async () => {
  const src = `${TYPES}
/// The bag.
tool fn getBag(): Bag => bag()
agent A { model: "x", tools: [getBag] }
fn main() {
  print(toJson(bag()))
  print(A("go"))
}`
  let result = ''
  const chat: Chat = async (req: ChatRequest) => {
    const last = req.messages[req.messages.length - 1]
    const done = last.content.find((b) => b.type === 'tool_result') as Extract<Block, { type: 'tool_result' }> | undefined
    if (done) {
      result = done.text
      return { content: [{ type: 'text', text: 'ok' }], stop: 'end', inputTokens: 1, outputTokens: 1 }
    }
    return { content: [{ type: 'tool_use', id: 't1', name: 'getBag', input: {} }], stop: 'tool_use', inputTokens: 1, outputTokens: 1 }
  }
  const out = await lines(src, { models: () => ({ chat, model: 'scripted' }) })
  assert.equal(out[0], BAG)
  assert.equal(result, BAG)
})

test('a Json parameter is any JSON: no shape in its schema, and the model’s JSON arrives as it is', async () => {
  const src = `
/// Count an object's keys, or an array's items.
tool fn size(data: Json): int => match data {
  Obj(fs) => fs.len
  Arr(xs) => xs.len
  _ => -1
}
type Reply = { data: Json, n: int }
agent A { model: "x", tools: [size] }
fn main() {
  print(A("count"))
  let r: Result<Reply, string> = fromJson("\\{\\"data\\": \\{\\"a\\": [1, \\{\\"b\\": null}]}, \\"n\\": 2}")
  print(r.unwrap().data.field("a").item(1).stringify())
}`
  const { meta } = compile(src, 'json-param.tin')
  const tool = meta.tools.find((t) => t.name === 'size')!
  assert.deepEqual(schemaOf(meta.types, tool.params[0].type), { description: 'Any JSON value' })
  const chat: Chat = async (req: ChatRequest) => {
    const last = req.messages[req.messages.length - 1]
    const done = last.content.find((b) => b.type === 'tool_result') as Extract<Block, { type: 'tool_result' }> | undefined
    if (done) {
      return { content: [{ type: 'text', text: `size ${done.text}` }], stop: 'end', inputTokens: 1, outputTokens: 1 }
    }
    return { content: [{ type: 'tool_use', id: 't1', name: 'size', input: { data: { a: 1, b: [true, null], c: 'x' } } }], stop: 'tool_use', inputTokens: 1, outputTokens: 1 }
  }
  assert.deepEqual(await lines(src, { models: () => ({ chat, model: 'scripted' }) }), ['size 3', '{"b":null}'])
})

test('toJson refuses what is not data, and a program’s own toJson wins', async () => {
  const r = await runTin('fn main() { print(toJson((x: int) => x)) }')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /toJson cannot write a function: JSON holds data \(numbers, strings, bools, arrays, records, enums, Options, Maps\)/)
  assert.deepEqual(await lines('fn toJson(x: int): string => "mine {x}"\nfn main() { print(toJson(3)) }'), ['mine 3'])
  const m = await runTin('fn main() { print(3.toJson()) }')
  assert.match(m.error!, /toJson\(x\): its JSON text/)
})

test('tinc writes the same module, and a native build prints the same text (tuples read back natively too)', { skip: !nativeAvailable() && 'wasm2c (wabt) is not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-to-json-'))
  writeFileSync(join(dir, 'round.tin'), ROUND)
  const want = `${BAG}\nround trip: true\n`
  for (const [cmd, args] of [[process.execPath, [join(root, 'bin/tin')]], [join(root, 'build/tin'), []]] as [string, string[]][]) {
    const b = spawnSync(cmd, [...args, 'build', 'round.tin', '--native', '-o', 'round'], { cwd: dir, encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    assert.equal(spawnSync(join(dir, 'round'), { encoding: 'utf8' }).stdout, want)
  }
  const t = spawnSync(join(root, 'build/tin'), ['run', 'round.tin'], { cwd: dir, encoding: 'utf8' })
  assert.equal(t.stdout, want, t.stderr)
})
