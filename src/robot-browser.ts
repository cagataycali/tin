// Robot worlds in a browser (the playground's Web Worker): MuJoCo loaded on first use only, so a
// page or program without a `world: mujoco` robot never downloads its 11 MB of WebAssembly. Robot
// files come from Menagerie by hash (src/robot-assets-load.ts) and are kept in the Cache API. While a
// program runs, a camera frame is rendered every 1/fps seconds of SIMULATED time and handed to
// `onFrame` (the worker posts it to the page's canvas); the frames slow the run down to roughly
// real time, which is what makes the view live. Without onFrame nothing is rendered.
import type { RobotHost } from './robot-host.ts'
import type { AssetStore } from './robot-assets-load.ts'
import type { World } from './robot-world.ts'
import type { Frame } from './robot-render.ts'
import type { Graph, GraphLoader, PolicyHost } from './robot-policy.ts'
import { encodeJpeg } from './jpeg.ts'

export type FrameSink = (f: Frame & { t: number, robot: string }) => void

let mod: Promise<any> | undefined
// wasmUrl: where the bundler put mujoco.wasm (Vite: import url from '@mujoco/mujoco/mujoco.wasm?url'); its
// own new URL(…, import.meta.url) breaks once a dev server pre-bundles the package
const loadMujocoBrowser = (wasmUrl?: string) => (mod ??= import('@mujoco/mujoco').then((m) => m.default(wasmUrl ? { locateFile: (f: string) => (f.endsWith('.wasm') ? wasmUrl : f) } : {})))

/** Verified robot files kept in the Cache API (absent in some contexts: then every run fetches again). */
export function cacheAssetStore(name = 'tin-robots-v1'): AssetStore | undefined {
  if (typeof caches === 'undefined') return undefined
  const url = (key: string) => `https://tin.invalid/robots/${encodeURIComponent(key)}`
  return {
    async get(key) {
      const r = await (await caches.open(name)).match(url(key))
      return r ? new Uint8Array(await r.arrayBuffer()) : undefined
    },
    async put(key, bytes) {
      await (await caches.open(name)).put(url(key), new Response(bytes as Uint8Array<ArrayBuffer>))
    },
  }
}

// onnxruntime-web (the wasm-only build, single-threaded: no cross-origin isolation needed), loaded on the first
// ONNX policy only. Pinned to one version in package.json (exact) and package-lock.json (integrity hash); ortWasmUrl is
// where the bundler put ort-wasm-simd-threaded.wasm (Vite: import u from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url').
let ortMod: Promise<any> | undefined
export function browserGraphLoader(ortWasmUrl?: string): Promise<GraphLoader> {
  ortMod ??= import('onnxruntime-web/wasm').then((m: any) => {
    const ort = m.default ?? m
    ort.env.wasm.numThreads = 1
    if (ortWasmUrl) ort.env.wasm.wasmPaths = { wasm: ortWasmUrl }
    return ort
  })
  return ortMod.then((ort) => async (bytes: Uint8Array): Promise<Graph> => {
    const s = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] })
    if (s.inputNames.length !== 1 || s.outputNames.length !== 1) throw new Error(`expected an ONNX graph with one input and one output, got ${s.inputNames.length}/${s.outputNames.length}`)
    const shape = s.inputMetadata?.[0]?.shape as (number | string)[] | undefined
    const last = shape?.[shape.length - 1]
    return {
      inputWidth: typeof last === 'number' ? last : -1,
      async run(x) {
        const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', x, [1, x.length]) })
        return Float32Array.from(out[s.outputNames[0]].data as Float32Array)
      },
      close() { s.release?.() },
    }
  })
}

/** Learned policies in the browser: presets and hub() files from the Hugging Face Hub (CORS), kept in the Cache API. */
export function browserPolicyHost(ortWasmUrl?: string): PolicyHost {
  return { loadGraph: () => browserGraphLoader(ortWasmUrl), store: cacheAssetStore('tin-policies-v1'), env: () => undefined, agidiy: { jpeg: (f) => encodeJpeg(f) } }
}

export function browserRobotHost(opts: { onFrame?: FrameSink, fps?: number, w?: number, h?: number, wasmUrl?: string, ortWasmUrl?: string } = {}): RobotHost {
  const fps = opts.fps ?? 15, w = opts.w ?? 320, h = opts.h ?? 240
  return {
    policies: browserPolicyHost(opts.ortWasmUrl),
    async open(kind, world) {
      const scene = world.startsWith('mujoco|') ? world.slice(7) : undefined
      if (scene) world = 'mujoco'
      if (world !== 'mujoco') throw new Error(`unknown robot world '${world}' (the playground has: mujoco)`)
      const [{ MujocoWorld }, { ROBOTS }, mj] = await Promise.all([import('./robot-mujoco.ts'), import('./robots.ts'), loadMujocoBrowser(opts.wasmUrl)])
      const desc = ROBOTS.find((r) => r.id === kind || r.aliases.includes(kind))
      if (!desc) throw new Error(`no robot '${kind}' in the registry`)
      const inner = await MujocoWorld.open(mj, desc, { store: cacheAssetStore(), scene })
      if (!opts.onFrame) return inner
      const sink = opts.onFrame
      let next = 0
      const shoot = () => {
        const t = inner.now()
        if (t + 1e-9 < next) return
        next = t + 1 / fps
        sink({ ...inner.render(undefined, w, h), t, robot: desc.id })
      }
      shoot()
      const live: World = {
        name: inner.name, paced: inner.paced,
        add: (d, o) => inner.add(d),
        read: (b) => inner.read(b),
        write: (b, t) => inner.write(b, t),
        step: (s) => { inner.step(s); shoot() },
        now: () => inner.now(),
        base: (b) => inner.base(b),
        twist: (b) => inner.twist(b),
        setGains: (b, kp, kd) => inner.setGains(b, kp, kd),
        render: (c, ww, hh) => inner.render(c, ww, hh),
        body: (n) => inner.body(n),
        remove: (b) => inner.remove(b),
        close: () => inner.close(),
      }
      return live
    },
  }
}
