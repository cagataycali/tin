// The docs home's cards: what you can build with Tin. Each card's program is compiled while the page is built, and what
// it prints is that program's own output: run here on the offline mock (or with a person's yes), or, for the programs
// that need a real model, a microphone or a mesh, the run recorded from the real thing (site/data/media-scene.json,
// site/data/mesh-scene.json), labelled as recorded. A card's scene is components/cards/<Scene>.astro.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolve } from 'node:path'
import { compile } from '../../../src/compiler.ts'
import { instantiate } from '../../../src/runtime.ts'
import { createHandler } from '../../../src/serve.ts'
import { standInModels } from '../../../src/stand-in.ts'
import { bundle } from '../../../src/modules.ts'

export type Tone = 'sky' | 'heat' | 'tin' | 'sun' | 'mint' | 'bubble'
export interface Card {
  id: string
  /** the sticker: what kind of thing it is */
  kind: string
  tone: Tone
  title: string
  line: string
  /** Tin source, or shell lines for `shell` */
  code: string
  shell?: boolean
  /** what it printed, and where that came from (the label over the output); none for a card that only shows commands */
  out?: { text: string; label: string }
  href: string
  more: string
}

const repo = resolve(process.cwd(), '..')
const read = (p: string) => readFileSync(resolve(repo, p), 'utf8').trimEnd()
const media = JSON.parse(read('site/data/media-scene.json'))
const mesh = JSON.parse(read('site/data/mesh-scene.json'))

/** Compile and run on the offline mock; `yes` answers a guarded call. */
async function run(src: string, file: string, yes = false): Promise<string> {
  let out = ''
  const wasm = compile(src + '\n', file).wasm
  await (await instantiate(wasm, { write: (t) => (out += t), models: () => standInModels(), approve: async () => yes })).run()
  return out.trimEnd()
}

/** POST each body to the server, as tin serve would, and show what came back. */
async function post(src: string, bodies: string[]): Promise<string> {
  const handler = createHandler({ wasm: new WebAssembly.Module(compile(src + '\n', 'app.tin', { serve: true }).wasm as BufferSource), models: () => standInModels(), log: () => {} })
  const out: string[] = []
  for (const body of bodies) {
    const res = await handler.fetch(new Request('http://localhost:8080/ask', { method: 'POST', body }))
    out.push(`POST /ask  ${body}\n→ ${res.status}  ${(await res.text()).trimEnd()}`)
  }
  return out.join('\n')
}

/** `tin test` on a file, by the real command line; the times are left out (they change every run). */
function tinTest(src: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'tin-cards-'))
  writeFileSync(join(dir, 'half.tin'), src + '\n')
  return execFileSync(process.execPath, [join(repo, 'bin/tin'), 'test', 'half.tin'], { cwd: dir, encoding: 'utf8' }).replace(/ \(\d+(\.\d+)? ms\)/g, '').trimEnd()
}

/** Only compiles: the program needs a model, a microphone or peers this build does not have. Its imports (std/mesh) are
 *  read as the command line reads them. */
function compiles(src: string, file: string): string {
  const program = bundle(resolve(repo, 'site/snippets', file), src + '\n')
  compile(program.src, file, { segments: program.segments })
  return src
}

const agents = `/// The open jobs.
tool fn jobs(): string[] => ["write"]

agent Helper {
  model: "mock"
  tools: [jobs]
}

fn main() => print(Helper("call jobs"))`

const yes = `/// Delete a file for good.
guarded tool fn rm(p: string): string =>
  "removed {p}"

fn main() {
  match approve rm("draft.md") {
    Ok(m) => print(m)
    Err(e) => print("kept: {e}")
  }
}`

const grants = `/// Read one of my notes.
tool fn note(n: string): string
  grants [fs.read("notes/")] {
  match readFile("notes/{n}.txt") {
    Ok(t) => t
    Err(e) => e
  }
}

fn main() => print(note("../secret"))`

const tests = `fn half(n: int): int => n / 2

test "even numbers" {
  assertEq(half(10), 5)
}

test "odd numbers round down" {
  assertEq(half(9), 4)
}`

const server = `agent Support { model: "mock" }

server Api grants [net.listen, model] {
  post "/ask" (req) => Support(req.body)
}`

export async function buildCards(): Promise<Card[]> {
  return [
    { id: 'agents', kind: 'Agents', tone: 'sky', title: 'An agent that uses your tools', line: 'A tool fn is a function the model may call. Its schema comes from its types.', code: agents, out: { text: await run(agents, 'jobs.tin'), label: 'mock output' }, href: 'learn/tools/', more: 'It uses tools' },
    { id: 'yes', kind: 'Approvals', tone: 'heat', title: 'A yes before anything risky', line: 'A guarded tool runs only after a person says yes. Skipping it does not build.', code: yes, out: { text: await run(yes, 'rm.tin', true), label: 'after a yes' }, href: 'ref/agents/#approve', more: 'Guarded tools' },
    { id: 'grants', kind: 'Grants', tone: 'tin', title: 'Tools held to a folder', line: 'Grants list all a tool may reach. A path outside them is refused as it runs.', code: grants, out: { text: await run(grants, 'note.tin'), label: 'what it prints' }, href: 'ref/agents/#grants', more: 'Grants' },
    { id: 'voice', kind: 'Voice', tone: 'sky', title: 'A voice on the line', line: 'A voice agent hears you, calls its tools while it listens, and answers aloud.', code: compiles(read('site/snippets/talk.tin'), 'talk.tin'), out: { text: media.talk.printed, label: `recorded from ${media.talk.model}` }, href: 'learn/voice/', more: 'It speaks' },
    { id: 'eyes', kind: 'Senses', tone: 'sky', title: 'It watches and listens', line: 'A question can be parts: text, images, audio and video.', code: compiles(read('site/snippets/watch.tin'), 'watch.tin'), out: { text: media.watch.printed, label: `recorded from ${media.watch.model}` }, href: 'ref/agents/#calls', more: 'Calls' },
    { id: 'robot', kind: 'Robots', tone: 'sun', title: 'A robot that refuses a bad move', line: 'Lend an agent the arm. Every step goes through one gate: range, speed, the e-stop.', code: read('site/snippets/arm-ask.tin'), out: { text: await run(read('site/snippets/arm-ask.tin'), 'arm.tin', true), label: 'mock output, after a yes to lend the arm' }, href: 'learn/moves/', more: 'It moves' },
    { id: 'mesh', kind: 'Mesh', tone: 'mint', title: 'Agents on other machines', line: 'This laptop asks a sensor over the local network. Native apps on macOS can also talk over Bluetooth.', code: compiles(read('site/snippets/mesh-laptop.tin'), 'laptop.tin'), out: { text: mesh.laptop.join('\n'), label: 'recorded on a local mesh' }, href: 'learn/talks/', more: 'Agents talk' },
    { id: 'server', kind: 'Servers', tone: 'bubble', title: 'A server in one file', line: 'Routes, agent endpoints and MCP, with grants that say all it may do.', code: server, out: { text: await post(server, ['hi']), label: 'mock output' }, href: 'ref/server/', more: 'Servers' },
    { id: 'tests', kind: 'Tests', tone: 'tin', title: 'Tests next to the code', line: 'test blocks run with tin test. A model’s answers can be replayed from a tape, offline.', code: tests, out: { text: tinTest(tests), label: '$ tin test half.tin' }, href: 'ref/cli/#test', more: 'tin test' },
    { id: 'targets', kind: 'Anywhere', tone: 'tin', title: 'One file, every target', line: 'A terminal, one native file, any WASI runtime, or a web address.', code: 'tin run app.tin\ntin build app.tin --native\ntin build app.tin --target wasi\ntin deploy app.tin', shell: true, href: 'learn/ships/', more: 'It ships' },
  ]
}
