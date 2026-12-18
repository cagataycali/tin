// Tool parameters of type i64 and enums with data without JavaScript (src/wasi-agents.ts decoders): a scripted
// OpenAI-compatible model calls the tools with the arguments written in the question, good ones and bad ones, and
// tin run, the native executable and the WASI component under wasmtime must print the same tool results and send
// (numbers written as strings too: the same decimal / JSON-number grammar on every host, runtime.ts DECIMAL)
// the model the same requests (tool schemas included).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-nojs-toolparams-'))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

function run(cmd: string, args: string[], env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

/** A question "<tool> <json>" becomes that tool call with exactly those argument bytes; a tool result becomes "R: <result>". */
function scripted(requests: any[]) {
  const sse = (res: ServerResponse, chunk: unknown) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  }
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const j = JSON.parse(body)
      requests.push(j)
      const last = j.messages[j.messages.length - 1]
      if (last.role === 'tool') return sse(res, { id: 'c', choices: [{ index: 0, delta: { role: 'assistant', content: 'R: ' + last.content }, finish_reason: 'stop' }] })
      const sp = last.content.indexOf(' ')
      sse(res, { id: 'c', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: last.content.slice(0, sp), arguments: last.content.slice(sp + 1) } }] }, finish_reason: 'tool_calls' }] })
    })
  })
}

const programs: [string, string, string][] = []
const program = `/// A big number.
tool fn big(n: i64): string => "n={n} next={n + i64(1)}"

type Shape =
  | Circle { r: float }
  | Rect { w: float, h: float }
  | Dot

type Token = | Number(int) | Op(string) | End

/// The area of a shape.
tool fn area(s: Shape): string => match s {
  Circle { r } => "circle {r}"
  Rect { w, h } => "rect {w * h}"
  Dot => "dot"
}

/// A token.
tool fn tok(t: Token, k: Option<i64>): string => match t {
  Number(n) => "num {n} {k.or(i64(7))}"
  Op(s) => "op {s} {k.or(i64(7))}"
  End => "end"
}

type P = { x: int, y: int }

/// A point.
tool fn pt(p: P): string => "pt {p.x} {p.y}"

/// A count.
tool fn num(i: int): string => "i={i}"

/// A measure.
tool fn fl(x: float): string => "x={x}"

agent A {
  model: "openai:echo"
  tools: [big, area, tok, pt, num, fl]
}

fn main() {
  for q in [r#"big {"n": "9223372036854775806"}"#, r#"big {"n": "-9223372036854775808"}"#, r#"big {"n": 42}"#, r#"big {}"#, r#"big {"n": null}"#, r#"pt {"p": "x"}"#, r#"pt {"p": {"x": 1}}"#, r#"pt {"p": {"x": 1, "y": 2}}"#, r#"big {"n": "x1"}"#, r#"big {"n": "9223372036854775808"}"#, r#"big {"n": 1.5}"#, r#"area {"s": {"type": "Rect", "w": 2, "h": 3}}"#, r#"area {"s": {"type": "Dot"}}"#, r#"area {"s": {"type": "Rect", "w": 2}}"#, r#"area {"s": {"type": "Rect", "w": 2, "h": 1, "x": 0}}"#, r#"big {"n": "  007 "}"#, r#"big {"n": "-"}"#, r#"big {"n": 9007199254740993}"#, r#"area {"s": {"type": "Tri"}}"#, r#"area {"s": "Dot"}"#, r#"area {"s": {"type": "Circle", "radius": 1}}"#, r#"big {"n": "\\u00a012"}"#, r#"big {"n": "12\\u2028"}"#, r#"big {"n": "\\ufeff7"}"#, r#"num {"i": "\\u00a012"}"#, r#"num {"i": "0x10"}"#, r#"num {"i": " 12 "}"#, r#"num {"i": "007"}"#, r#"num {"i": "3000000000"}"#, r#"num {"i": 3000000000}"#, r#"num {"i": 2.5}"#, r#"num {"i": "1e3"}"#, r#"num {"i": "+4"}"#, r#"fl {"x": "0x10"}"#, r#"fl {"x": "Infinity"}"#, r#"fl {"x": "1e3"}"#, r#"fl {"x": "\\u00a01.5"}"#, r#"fl {"x": " -0.25 "}"#, r#"fl {"x": "007"}"#, r#"fl {"x": "1."}"#, r#"fl {"x": ""}"#, r#"tok {"t": {"type": "Number", "value": 5}}"#, r#"tok {"t": {"type": "Op", "value": "+"}, "k": "-12"}"#] {
    print(A.fresh().ask(q))
  }
}
`

const expected = "R: n=9223372036854775806 next=9223372036854775807\nR: n=-9223372036854775808 next=-9223372036854775807\nR: n=42 next=43\nR: Error: n is missing (expected a 64-bit integer as a decimal string)\nR: Error: n: expected a 64-bit integer as a decimal string, got null\nR: Error: p: expected an object (P), got \"x\"\nR: Error: p.y is missing (expected an integer)\nR: pt 1 2\nR: Error: n: expected a 64-bit integer as a decimal string, got \"x1\"\nR: Error: n: expected a 64-bit integer, got \"9223372036854775808\"\nR: Error: n: expected a 64-bit integer as a decimal string, got 1.5\nR: rect 6.0\nR: dot\nR: Error: s.h is missing (expected a number)\nR: rect 2.0\nR: n=7 next=8\nR: Error: n: expected a 64-bit integer as a decimal string, got \"-\"\nR: Error: n: expected a 64-bit integer as a decimal string, got 9007199254740992\nR: Error: s: expected an object whose \"type\" is one of Circle, Rect, Dot (or the name alone for Dot), got {\"type\":\"Tri\"}\nR: dot\nR: Error: s: missing field \"r\"; got unknown field \"radius\" instead (the fields are \"r\")\nR: Error: n: expected a 64-bit integer as a decimal string, got \"\u00a012\"\nR: Error: n: expected a 64-bit integer as a decimal string, got \"12\u2028\"\nR: Error: n: expected a 64-bit integer as a decimal string, got \"\ufeff7\"\nR: Error: i: expected an integer, got \"\u00a012\"\nR: Error: i: expected an integer, got \"0x10\"\nR: i=12\nR: i=7\nR: Error: i: expected a 32-bit integer, got \"3000000000\"\nR: Error: i: expected a 32-bit integer, got 3000000000\nR: Error: i: expected an integer, got 2.5\nR: Error: i: expected an integer, got \"1e3\"\nR: Error: i: expected an integer, got \"+4\"\nR: Error: x: expected a number, got \"0x10\"\nR: Error: x: expected a number, got \"Infinity\"\nR: x=1000.0\nR: Error: x: expected a number, got \"\u00a01.5\"\nR: x=-0.25\nR: Error: x: expected a number, got \"007\"\nR: Error: x: expected a number, got \"1.\"\nR: Error: x: expected a number, got \"\"\nR: num 5 7\nR: op + -12\n"
programs.push(['i64 and enum-with-data', program, expected])
programs.push(['char, Map, Set and enum-with-data results', `type Shape =
  | Circle { r: float }
  | Rect { w: float, h: float }
  | Dot
type Token = | Number(int) | Op(string) | End

/// A char.
tool fn ch(c: char): string => "c={c} {int(c)}"
/// A map.
tool fn ms(m: Map<string, int>): Map<string, int> {
  var out = m
  out.set("added", m.len)
  out
}
/// A map with int keys.
tool fn mi(m: Map<int, string>): Map<int, string> => m
/// A set.
tool fn st(s: Set<string>): Set<string> => s
/// A shape back.
tool fn sh(n: int): Shape => if n == 0 { Dot } else if n == 1 { Circle { r: 1.5 } } else { Rect { w: 2.0, h: float(n) } }
/// A token back.
tool fn tk(n: int): Token => if n == 0 { End } else if n == 1 { Number(7) } else { Op("+") }

agent A {
  model: "openai:echo"
  tools: [ch, ms, mi, st, sh, tk]
}

fn main() {
  for q in [r#"ch {"c": "x"}"#, r#"ch {"c": "é"}"#, r#"ch {"c": "👍"}"#, r#"ch {"c": "ab"}"#, r#"ch {"c": ""}"#, r#"ch {"c": 5}"#,
            r#"ms {"m": {"b": 1, "a": 2}}"#, r#"ms {"m": {"b": 1, "2": 2, "10": 3, "1": 4, "01": 5, "a": 6, "b": 7}}"#, r#"ms {"m": {"x": "nope"}}"#, r#"ms {"m": [1]}"#, r#"ms {}"#,
            r#"mi {"m": [[2, "two"], [1, "one"], [2, "deux"]]}"#, r#"mi {"m": [[1, "a"], [2]]}"#, r#"mi {"m": [["x", "a"]]}"#, r#"mi {"m": {"1": "a"}}"#,
            r#"st {"s": ["b", "a", "b"]}"#, r#"st {"s": "a"}"#, r#"st {"s": [1, "x"]}"#,
            r#"sh {"n": 0}"#, r#"sh {"n": 1}"#, r#"sh {"n": 3}"#, r#"tk {"n": 0}"#, r#"tk {"n": 1}"#, r#"tk {"n": 2}"#] {
    print(A.fresh().ask(q))
  }
}
`, "R: c=x 120\nR: c=\u00e9 233\nR: c=\ud83d\udc4d 128077\nR: Error: c: expected one character, got \"ab\"\nR: Error: c: expected one character, got \"\"\nR: Error: c: expected one character, got 5\nR: {\"b\":1,\"a\":2,\"added\":2}\nR: {\"1\":4,\"2\":2,\"10\":3,\"b\":7,\"01\":5,\"a\":6,\"added\":6}\nR: Error: m[0]: expected an integer, got \"nope\"\nR: Error: m: expected an object (Map<string, int>), got [1]\nR: Error: m is missing (expected an object (Map<string, int>))\nR: [[2,\"deux\"],[1,\"one\"]]\nR: Error: m: expected a list of [key, value] pairs (Map<int, string>), got [[1,\"a\"],[2]]\nR: Error: m[0]: expected an integer, got \"x\"\nR: Error: m: expected a list of [key, value] pairs (Map<int, string>), got {\"1\":\"a\"}\nR: [\"b\",\"a\"]\nR: Error: s: expected an array (Set<string>), got \"a\"\nR: [\"1\",\"x\"]\nR: {\"type\":\"Dot\"}\nR: {\"type\":\"Circle\",\"r\":1.5}\nR: {\"type\":\"Rect\",\"w\":2,\"h\":3}\nR: {\"type\":\"End\"}\nR: {\"type\":\"Number\",\"value\":7}\nR: {\"type\":\"Op\",\"value\":\"+\"}\n"])

for (const [what, program, expected] of programs) for (const host of ['native', 'wasi'] as const) {
  const skip = host === 'native' ? (nativeAvailable() ? false : 'wasm2c (wabt) is not installed') : wasmtime ? false : 'wasmtime is not installed'
  test(`${what} tool parameters (${host}): same tool results and requests as tin run`, { skip }, async () => {
    const f = join(dir, `params-${host}-${programs.findIndex((p) => p[1] === program)}.tin`)
    writeFileSync(f, program)
    const out = join(dir, (host === 'native' ? 'params' : 'params.wasm').replace('params', `params${programs.findIndex((p) => p[1] === program)}`))
    const b = spawnSync(tin, ['build', f, ...(host === 'native' ? ['--native'] : ['--target', 'wasi']), '-o', out], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const seen: Record<string, any[]> = { node: [], other: [] }
    const outs: Record<string, any> = {}
    for (const who of ['node', 'other'] as const) {
      const server = scripted(seen[who])
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const env = { OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, OPENAI_API_KEY: 'test-key' }
      try {
        outs[who] = who === 'node' ? await run(tin, ['run', f], env)
          : host === 'native' ? await run(out, [], env)
          : await run(wasmtime!, ['run', '-S', 'http', ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), out], {})
      } finally {
        server.close()
      }
    }
    assert.equal(outs.node.stdout, expected)
    assert.equal(outs.other.stdout, outs.node.stdout)
    assert.equal(outs.other.stderr, outs.node.stderr)
    assert.equal(outs.other.status, outs.node.status)
    assert.deepEqual(seen.other, seen.node)
  })
}
