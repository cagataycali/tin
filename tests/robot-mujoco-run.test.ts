// examples/mujoco/*.tin under `tin run`: robots declared `{ world: mujoco }` run in real physics.
// Needs the optional @mujoco/mujoco and the robot's files in the cache (tests stay offline), else skipped with why.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { robotAssets } from '../src/robot-assets-load.ts'
import { browserRobotHost } from '../src/robot-browser.ts'
import { findMujoco } from '../src/native.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

const root = join(import.meta.dirname, '..')
const HAVE = await import('@mujoco/mujoco').then(() => true, () => false)
const cacheRoot = process.env.TIN_CACHE ? join(process.env.TIN_CACHE, 'robots') : join(homedir(), '.tin', 'cache', 'robots')
const cached = (id: string) => { const a = robotAssets(id)!; return a.files.every(([p, sha]) => existsSync(join(cacheRoot, a.dir, `${p}.${sha}`))) }

for (const f of readdirSync(join(root, 'examples/mujoco')).filter((f) => f.endsWith('.tin'))) {
  const src = readFileSync(join(root, 'examples/mujoco', f), 'utf8')
  const id = src.match(/^robot \w+ = (\w+) \{ world: mujoco \}/m)?.[1] ?? '?'
  const skip = !HAVE ? '@mujoco/mujoco is not installed' : !cached(id) ? `${id} files not cached (run it once online)` : false
  test(`examples/mujoco/${f} runs in MuJoCo, the same twice`, { skip }, () => {
    const run = () => execFileSync(process.execPath, [join(root, 'src/cli.ts'), 'run', join(root, 'examples/mujoco', f)], { encoding: 'utf8' })
    const a = run()
    assert.match(a, /200 steps in 4s/)
    assert.equal(run(), a)
  })
}

test('the browser host renders one frame per 1/fps s of simulated time', { skip: !HAVE ? '@mujoco/mujoco is not installed' : !cached('so101') ? 'so101 not cached' : false }, async () => {
  // Node has no Cache API: browserRobotHost then fetches; point fetch at the verified Node cache instead
  const real = globalThis.fetch
  globalThis.fetch = (async (url: string) => {
    const a = robotAssets('so101')!
    const path = String(url).split(`/${a.dir}/`)[1]
    const sha = a.files.find((x) => x[0] === path)![1]
    return new Response(readFileSync(join(cacheRoot, a.dir, `${path}.${sha}`)))
  }) as typeof fetch
  try {
    const frames: number[] = []
    const w = await browserRobotHost({ onFrame: (f) => frames.push(f.t), fps: 10, w: 32, h: 24 }).open('so101', 'mujoco')
    const t = Float64Array.from(w.read(0).q)
    for (let k = 0; k < 50; k++) { w.write(0, t); w.step(0.02) }
    assert.equal(frames.length, 11, `frames at ${frames}`)
    assert.ok(Math.abs(frames[10] - 1) < 1e-9)
    w.close()
  } finally {
    globalThis.fetch = real
  }
})

test('tin build --native: MuJoCo linked statically, the same digits as tin run, only system libraries', { skip: !findMujoco() ? 'MuJoCo static not installed (sh scripts/install-native.sh mujoco)' : !cached('so101') ? 'so101 not cached' : process.platform !== 'darwin' && process.platform !== 'linux' ? 'unix only' : false }, () => {
  const out = join(mkdtempSync(join(tmpdir(), 'tin-mj-')), 'wave')
  const ex = join(root, 'examples/mujoco/wave.tin')
  execFileSync(process.execPath, [join(root, 'src/cli.ts'), 'build', '--native', ex, '-o', out], { encoding: 'utf8' })
  const native = execFileSync(out, { encoding: 'utf8' })
  assert.equal(native, execFileSync(process.execPath, [join(root, 'src/cli.ts'), 'run', ex], { encoding: 'utf8' }))
  if (process.platform === 'darwin') {
    const libs = execFileSync('otool', ['-L', out], { encoding: 'utf8' }).split('\n').slice(1).map((l) => l.trim().split(' ')[0]).filter(Boolean).sort()
    assert.deepEqual(libs, ['/usr/lib/libSystem.B.dylib', '/usr/lib/libc++.1.dylib'])
  }
})
