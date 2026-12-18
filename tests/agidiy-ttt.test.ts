// examples/agidiy/ttt.tin end to end, offline: a scripted Player (the agent), scripted input for X, the local stand-in
// for api.agi.diy (tests/fixtures/agidiy-fake.mjs) and the agi.diy/ttt-board scene in MuJoCo. Nothing is spent.
// The stand-in's chunks are not the trained policy's, so no piece lands: the test checks the game's plumbing (the board
// read from physics, the typed move, one approval per paid lease with its spend cap, the run, the miss reported).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runTin } from './helpers.ts'
import type { Block, ChatRequest, ModelResolver } from '../src/models.ts'
import { nodeRobotHost, nodePolicyHost } from '../src/robot-mujoco-node.ts'
import { sceneNamed } from '../src/robot-scenes.ts'
// @ts-ignore a plain .mjs fixture
import { startFake, KEY } from './fixtures/agidiy-fake.mjs'

/** A model that plays a script, keyed by a phrase of the agent's system prompt (as tests/fleet.test.ts). */
function scripted(script: Record<string, ((req: ChatRequest) => Block[])[]>): ModelResolver {
  const at = new Map<string, number>()
  return () => ({
    model: 'script',
    chat: async (req: ChatRequest) => {
      const who = Object.keys(script).find((k) => req.system.includes(k))!
      const i = at.get(who) ?? 0
      at.set(who, i + 1)
      const content = script[who][i](req)
      return { content, stop: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end', inputTokens: 0, outputTokens: 0 }
    },
  })
}

const root = join(import.meta.dirname, '..')
import { bundle } from '../src/modules.ts'
const tttFile = join(root, 'examples/agidiy/ttt.tin')
const src = bundle(tttFile, readFileSync(tttFile, 'utf8')).src
const HAVE_MUJOCO = await import('@mujoco/mujoco').then(() => true, () => false)
const cache = process.env.TIN_CACHE ? join(process.env.TIN_CACHE, 'robots') : join(homedir(), '.tin', 'cache', 'robots')
const sceneCached = sceneNamed('agi.diy/ttt-board')!.files.every(([p, sha]) => existsSync(join(cache, `scenes/agi.diy/ttt-board/${p}.${sha}`)))

test('ttt.tin: the agent never reaches the robot with its own text (the compiler checks it)', async () => {
  const bad = src.replace(/match askO\(show\(b\), (.*)\) \{[^]*?\n {6}\}\n/, 'match askO(show(b), $1) {\n        Some(c) => place(&arm, "o", c)\n        None => {}\n      }\n')
  assert.notEqual(bad, src)
  const r = await runTin(bad)
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /a value from a model's reply moves a robot outside arm\.ask and arm\.drive/)
})

test('ttt.tin: X from input, O from the agent, each move a lease a person approves; the board is read from physics', { skip: (!HAVE_MUJOCO || !sceneCached) && 'needs @mujoco/mujoco and the scene files in the cache (run once online)' }, async () => {
  const fake = await startFake()
  try {
    const said = ['center', 'nowhere', 'corner', 'quit']
    const prompts: string[] = []
    const asked: string[] = []
    const ph = nodePolicyHost()
    const env: Record<string, string> = { AGI_API_KEY: KEY, AGI_API_URL: fake.url }
    const r = await runTin(src, {
      robots: { ...nodeRobotHost(), policies: { ...ph, env: (n: string) => env[n] } },
      input: async (p) => (prompts.push(p), said.shift() ?? null),
      approve: async (tool, input) => (asked.push(`${tool} ${(input as { call: string }).call}`), true),
      models: scripted({
        'You play O': [
          (req) => {
            const q = req.messages.at(-1)!.content.map((b: any) => b.text ?? '').join('')
            assert.match(q, /Empty cells: top left, top center, top right, middle left, center, middle right, bottom left, bottom center, bottom right\./)
            return [{ type: 'tool_use', id: 'o1', name: 'answer', input: { cell: 'TopLeft', why: 'a corner, since the center is coming' } }]
          },
        ],
      }),
    })
    assert.equal(r.error, undefined, r.error)
    assert.match(prompts[0], /^X to play, one of: top left, .*bottom right > $/)
    assert.deepEqual(asked, [
      'lease lease("pick up the x piece and place it on the center cell", 640)',
      'lease lease("pick up the o piece and place it on the top left cell", 640)',
    ])
    assert.match(r.out, /O: top left \(a corner, since the center is coming\)/)
    assert.match(r.out, /pick up the x piece and place it on the center cell: missed after 30s \(steps\)/)
    assert.match(r.out, /'nowhere' is not an empty cell/)
    assert.match(r.out, /no move from X: game over\n\. \. \.\n\. \. \.\n\. \. \.\n$/, 'the board, read from physics: nothing landed')
    assert.equal(fake.log.leases.length, 2)
    assert.equal(fake.log.ended.length, 2, 'every lease ended (the bill stops)')
    assert.ok(fake.log.tokens <= 2 * 640, String(fake.log.tokens))
    assert.equal(fake.log.leases[0].task ?? fake.log.obs[0].task, 'pick up the x piece and place it on the center cell')
  } finally {
    await fake.close()
  }
})

test('ttt-server.tin: POST a board, get O\'s move and the agi.diy task + policy spec that place it; deployable to tin.ad', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { createHandler } = await import('../src/serve.ts')
  const file = join(root, 'examples/agidiy/ttt-server.tin')
  // the build tin deploy uploads to tin.ad (Cloudflare Workers): it passes the target check, and it is what runs below
  const { buildForCloud } = await import('../src/cloud-cli.ts')
  const built = buildForCloud(file, readFileSync(file, 'utf8'))
  assert.ok(built.ok, (built as { message?: string }).message)
  assert.deepEqual(built.manifest.routes.map((r: { method?: string, path: string }) => `${r.method ?? ''} ${r.path}`).filter((x: string) => x.includes('/move')), ['POST /move'])
  const wasm = built.wasm
  const seen: string[] = []
  const h = createHandler({
    wasm: new WebAssembly.Module(wasm), log: () => {}, telemetry: null,
    models: () => players,
  })
  const players = scripted({
    'You play O': [
      (req) => (seen.push(req.messages.at(-1)!.content.map((b: any) => b.text ?? '').join('')), [{ type: 'tool_use', id: 'a', name: 'answer', input: { cell: 'BottomRight', why: 'blocks the diagonal' } }]),
      () => [{ type: 'tool_use', id: 'b', name: 'answer', input: { cell: 'Center', why: 'the middle' } }],
    ],
  })
  const post = async (body: string) => {
    const r = await h.fetch(new Request('http://tin.test/move', { method: 'POST', body }))
    return { status: r.status, body: await r.text() }
  }
  let r = await post('x...x.o..')
  assert.equal(r.status, 200, r.body)
  assert.deepEqual(JSON.parse(r.body), {
    cell: 'bottom right', why: 'blocks the diagonal', task: 'pick up the o piece and place it on the bottom right cell',
    policy: 'agi-wfm/so101-ttt?task=pick+up+the+o+piece+and+place+it+on+the+bottom+right+cell',
  })
  assert.match(seen[0], /x \. \.\n\. x \.\no \. \.\nEmpty cells: top center, top right, middle left, middle right, bottom center, bottom right\./)
  // a taken cell from the agent is refused, not passed on
  r = await post('x...x.o..')
  assert.notEqual(r.status, 200)
  assert.match(r.body, /the agent chose center, which is taken/)
  for (const [bad, want] of [['x..', /a board is 9 characters/], ['x...q....', /only x, o and \.; got 'q'/], ['xxx.oo...', /x has already won/]] as const) {
    r = await post(bad)
    assert.notEqual(r.status, 200, bad)
    assert.match(r.body, want, bad)
  }
})
