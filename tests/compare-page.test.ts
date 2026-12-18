// /compare/ (docs/src/data/compare.ts): every row names all five languages, a cell is one of the kinds the page
// explains, and what each Tin cell and limit says is still what the compiler and the repo show.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { features, languages } from '../docs/src/data/compare.ts'
import { compile } from '../src/compiler.ts'
import { NO_JS_GAPS } from '../src/nojs-info.ts'

const refusal = (src: string) => { try { compile(src, 'main.tin'); return '' } catch (e) { return (e as Error).message } }
const builds = (src: string) => assert.equal(refusal(src), '', src)
const H = 'agent H { model: "mock" }\n'
const gap = (what: RegExp, where: string) => assert.ok(NO_JS_GAPS.some((g) => what.test(g.what) && g.where === where), `${what} is no longer a gap (${where}): change the page`)

// per Tin row: what the cell and its limit rest on
const rests: Record<string, () => void> = {
  agents: () => builds(H + 'fn main() { print(H("hi")) }'),
  schemas: () => builds('/// Add.\ntool fn add(a: int, b: int): int => a + b\nagent H { model: "mock", tools: [add] }\nfn main() { print(H("hi")) }'),
  replies: () => builds(H + 'type N = { n: int }\nfn main() { let r: N = H("1")\n  print(r) }'),
  approval: () => {
    assert.notEqual(refusal('guarded tool fn rm(p: string): string => p\nfn main() { print(rm("x")) }'), '')
    builds('tool fn save(t: string): Result<int, string> => writeFile("n.txt", t)\nagent H { model: "mock", tools: [save] }\nfn main() { print(H("hi")) }')
  },
  taint: () => {
    assert.match(refusal(H + 'fn main() { print(exec(H("which?"), [])) }'), /a model's reply/)
    builds(H + 'fn main() {\n  writeFile("c.txt", H("which?")).unwrap()\n  print(exec(readFile("c.txt").unwrap(), []))\n}')
  },
  // 'Node, browser, native': a native executable carries voice (mock and openai-realtime:), WASI does not, and the native
  // tin hands gemini-live: and bedrock-sonic: programs to Node
  voice: () => {
    builds('voice agent V { model: "mock" }\nfn main() { V.talk(mic(), speaker()) }')
    gap(/^voice agents and audio$/, 'wasi')
    gap(/voice agents on bedrock-sonic:/, 'native')
    assert.ok(existsSync(new URL('../src/wasi-voice.ts', import.meta.url)))
    assert.match(readFileSync(new URL('../compiler/tinc.tin', import.meta.url), 'utf8'), /gemini-live: \/ bedrock-sonic: voice programs run under the Node tin/)
  },
  robots: () => {
    builds('robot Arm = so101 { world: kin }\nfn main() { let a = Arm() }')
    const rows = JSON.parse(readFileSync(new URL('../docs/src/data/truth.json', import.meta.url), 'utf8'))
    assert.match(rows.find((r: { id: string }) => r.id === 'robots-hardware-and-cameras').what, /no real arm has run it/)
  },
  mesh: () => { assert.ok(existsSync(new URL('../std/mesh.tin', import.meta.url))); assert.match(readFileSync(new URL('../scripts/install-native.sh', import.meta.url), 'utf8'), /sh scripts\/install-native\.sh zenoh/) },
  server: () => builds('server S grants [net.listen] { get "/" (req) => "hi" }'),
  replay: () => assert.match(readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8'), /--record[\s\S]*--replay/),
  wasm: () => assert.match(readFileSync(new URL('../docs/src/data/truth.json', import.meta.url), 'utf8'), /--target wasi makes a WASI 0\.2 component/),
  native: () => assert.match(readFileSync(new URL('../README.md', import.meta.url), 'utf8'), /with a C compiler/),
  browser: () => assert.match(readFileSync(new URL('../docs/src/data/truth.json', import.meta.url), 'utf8'), /Agents in a page need Chrome or Edge/),
}

test('every feature has a cell for each language, of a kind the page explains', () => {
  assert.deepEqual([...languages], ['Tin', 'Python', 'TypeScript', 'Rust', 'Go'])
  for (const f of features) {
    assert.equal(f.others.length, languages.length - 1, f.id)
    for (const c of [f.tin, ...f.others]) assert.match(c, /^(language|—|toolchain(: .+)?|stdlib( \(Node\))?(: .+)?|library: .+|analyzer: .+)$/, `${f.id}: ${c}`)
    if (f.limit) assert.ok(f.limit.split(' ').length <= 4, `${f.id}: a limit is a few words`)
    if (f.limit) assert.doesNotMatch(f.limit, /\b(not|no|never|without|only|missing)\b/i, `${f.id}: say where it works`)
  }
  // dropping or rewording one of these changes what the page claims: change the check under it too
  assert.deepEqual(Object.fromEntries(features.filter((f) => f.limit).map((f) => [f.id, f.limit])), {
    approval: 'guarded tools', taint: 'in memory', voice: 'Node, browser, native', robots: 'in simulation', mesh: 'after setup',
    wasm: 'WASI 0.2', native: 'with a C compiler', browser: 'agents: Chrome, Edge',
  })
  // the taint cell points at the page that states each limit
  assert.deepEqual(features.find((f) => f.id === 'taint')!.see?.[1], 'ref/agents/#taint')
  assert.match(readFileSync(new URL('../docs/src/pages/ref/agents.astro', import.meta.url), 'utf8'), /Taint is not followed through a file/)
})

for (const f of features) {
  test(`compare: Tin's ${f.id} cell holds`, () => {
    assert.ok(rests[f.id], `no check for ${f.id}`)
    rests[f.id]()
  })
}
