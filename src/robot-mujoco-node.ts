// Node side of the MuJoCo world: loads @mujoco/mujoco (an optional dependency, loaded on first use)
// and keeps verified robot files in ~/.tin/cache/robots so a robot is downloaded once.
import { encodeJpeg } from './jpeg.ts'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AssetStore } from './robot-assets-load.ts'
import type { MujocoModule } from './robot-mujoco.ts'
import type { RobotHost } from './robot-host.ts'
import type { Graph, GraphLoader, PolicyHost } from './robot-policy.ts'

export const MUJOCO_NPM = '@mujoco/mujoco'

let mod: Promise<MujocoModule> | undefined
/** The MuJoCo WebAssembly module, loaded once per process. */
export function loadMujocoNode(): Promise<MujocoModule> {
  mod ??= (async () => {
    let load: any
    try {
      load = (await import(MUJOCO_NPM)).default
    } catch {
      throw new Error(`the MuJoCo world needs the npm package ${MUJOCO_NPM} (install it next to tin: npm install ${MUJOCO_NPM}@4.0.1)`)
    }
    return load()
  })()
  return mod
}

export function nodeAssetStore(root = process.env.TIN_CACHE ? join(process.env.TIN_CACHE, 'robots') : join(homedir(), '.tin', 'cache', 'robots')): AssetStore {
  const file = (key: string) => join(root, key.replace(/@([0-9a-f]{64})$/, '.$1'))
  return {
    async get(key) {
      try { return new Uint8Array(readFileSync(file(key))) } catch { return undefined }
    },
    async put(key, bytes) {
      const f = file(key)
      mkdirSync(dirname(f), { recursive: true })
      writeFileSync(f + '.part', bytes)
      renameSync(f + '.part', f)
    },
  }
}

/** Robot worlds for `tin run` on Node: 'mujoco' (WebAssembly), 'py' (strands_robots through Python) and 'feetech' (a real
 * SO-101 on its servo bus, or the emulator); kin never reaches here. */
export function nodeRobotHost(): RobotHost {
  return {
    policies: nodePolicyHost(),
    async open(kind, world) {
      const feetech = world === 'feetech' || world.startsWith('feetech|')
      // "mujoco|<scene>": the robot in a scene (src/robot-scenes.ts)
      const scene = world.startsWith('mujoco|') ? world.slice(7) : undefined
      if (scene) world = 'mujoco'
      if (world !== 'mujoco' && world !== 'py' && !feetech) throw new Error(`unknown robot world '${world}' (this host has: mujoco, py, feetech)`)
      const { ROBOTS } = await import('./robots.ts')
      const desc = ROBOTS.find((r) => r.id === kind || r.aliases.includes(kind))
      if (!desc) throw new Error(`no robot '${kind}' in the registry`)
      if (feetech) return (await import('./robot-feetech.ts')).FeetechWorld.open(desc, world)
      if (world === 'py') {
        const [{ PyWorld }, { findPython }] = await Promise.all([import('./robot-py.ts'), import('./py.ts')])
        const python = findPython(process.cwd())
        if (!python) throw new Error('world: py needs Python (install python3, or set PYTHON to an interpreter with strands_robots)')
        return PyWorld.open(python, desc)
      }
      const { MujocoWorld } = await import('./robot-mujoco.ts')
      return MujocoWorld.open(await loadMujocoNode(), desc, { store: nodeAssetStore(), scene })
    },
  }
}

/**
 * For `tin build --native`: write each MuJoCo robot's verified files to $TIN_ROBOTS or ~/.tin/robots/<id>/ (fetched by
 * hash like `tin run` does, then copied out of the cache), plus tin-robot.txt — scene, keyframe, gains and the joint order
 * src/native/robot.c reads. The executable loads them from there at run time.
 */
export async function materializeRobots(ids: string[], root = process.env.TIN_ROBOTS ?? join(homedir(), '.tin', 'robots')): Promise<string[]> {
  const { robotAssets, loadRobotFiles } = await import('./robot-assets-load.ts')
  const { ROBOTS } = await import('./robots.ts')
  const { PD_GAINS, DEFAULT_KEYFRAME } = await import('./robot-mujoco.ts')
  const out: string[] = []
  for (const id of [...new Set(ids)]) {
    const a = robotAssets(id), desc = ROBOTS.find((r) => r.id === id)
    if (!a || !desc) throw new Error(`the MuJoCo world has no model for '${id}'`)
    const files = await loadRobotFiles(a, { store: nodeAssetStore() })
    const dir = join(root, id)
    for (const [p, b] of files) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), b) }
    const g = PD_GAINS[id]
    writeFileSync(join(dir, 'tin-robot.txt'), [`scene ${a.scene}`, ...(DEFAULT_KEYFRAME[id] ? [`keyframe ${DEFAULT_KEYFRAME[id]}`] : []), ...(g ? [`gains ${g.kp} ${g.kd}`] : []), ...desc.joints.map((j) => `joint ${j.name}`), ''].join('\n'))
    out.push(dir)
  }
  return out
}

export const ORT_NPM = 'onnxruntime-node'
export const ORT_VERSION = '1.31.1'
let ort: Promise<any> | undefined
/** onnxruntime-node (an optional dependency, loaded on the first ONNX policy), CPU, one thread: same numbers every run. */
export function nodeGraphLoader(): Promise<GraphLoader> {
  ort ??= (async () => {
    try {
      return await import(ORT_NPM)
    } catch {
      throw new Error(`ONNX policies need the npm package ${ORT_NPM} (install it next to tin: npm install ${ORT_NPM}@${ORT_VERSION})`)
    }
  })()
  return ort.then((m) => {
    const rt = m.default ?? m
    return async (bytes: Uint8Array): Promise<Graph> => {
      const s = await rt.InferenceSession.create(bytes, { executionProviders: ['cpu'], intraOpNumThreads: 1, interOpNumThreads: 1 })
      if (s.inputNames.length !== 1 || s.outputNames.length !== 1) throw new Error(`expected an ONNX graph with one input and one output, got ${s.inputNames.length}/${s.outputNames.length}`)
      const shape = s.inputMetadata?.[0]?.shape as (number | string)[] | undefined
      const last = shape?.[shape.length - 1]
      return {
        inputWidth: typeof last === 'number' ? last : -1,
        async run(x) {
          const out = await s.run({ [s.inputNames[0]]: new rt.Tensor('float32', x, [1, x.length]) })
          return Float32Array.from(out[s.outputNames[0]].data as Float32Array)
        },
        close() { s.release?.() },
      }
    }
  })
}

/**
 * A local .onnx file. A path written in the program is the developer's own; a path built at run time loads only if no
 * other user could have written it (the reference's trust.py): the file and every folder above it owned by this user
 * or root and not writable by group/others (a sticky folder such as /tmp may sit above it).
 */
async function readPolicyFile(path: string, dynamic: boolean): Promise<Uint8Array> {
  const { resolve, dirname: dir } = await import('node:path')
  const { lstatSync, readFileSync: read, realpathSync } = await import('node:fs')
  let full: string
  try { full = realpathSync(resolve(path)) } catch { throw new Error(`ONNX file not found: ${path}`) }
  if (dynamic) {
    const uid = process.getuid?.() ?? 0
    for (let p = full, first = true; ; first = false) {
      const st = lstatSync(p)
      if (st.uid !== uid && st.uid !== 0) throw new Error(`a policy path built at run time loads only if no other user could have written it: ${p} is owned by uid ${st.uid}`)
      const sticky = !first && (st.mode & 0o1000) !== 0
      if ((st.mode & 0o022) && !sticky) throw new Error(`a policy path built at run time loads only if no other user could have written it: ${p} is writable by group or others (chmod go-w it)`)
      const up = dir(p)
      if (up === p) break
      p = up
    }
  }
  return new Uint8Array(read(full))
}

export function nodePolicyHost(): PolicyHost {
  return {
    loadGraph: nodeGraphLoader,
    store: nodeAssetStore(process.env.TIN_CACHE ? join(process.env.TIN_CACHE, 'policies') : join(homedir(), '.tin', 'cache', 'policies')),
    env: (n) => process.env[n],
    readFile: readPolicyFile,
    // a LeRobot checkpoint: strands_robots runs it in the py world's own process (its loader, units, requirements)
    lerobot: async (repo, revision, opts, desc, world) => {
      if (world?.name !== 'py' || !('openPolicy' in world)) throw new Error(`hub("${repo}") is a LeRobot (PyTorch) checkpoint, which runs through the Python bridge: declare the robot with { world: py } (strands_robots with LeRobot: pip install 'strands-robots[lerobot]', Python 3.12)`)
      try {
        return await (world as any).openPolicy(repo, revision, opts)
      } catch (e: any) {
        const msg = String(e?.message ?? e)
        if (/No module named 'lerobot'|lerobot.*not installed|ModuleNotFoundError/.test(msg)) throw new Error(`hub("${repo}") needs LeRobot in the Python of the py world: pip install 'strands-robots[lerobot]' (Python 3.12); ${msg}`)
        const cams = /needs camera\(s\) \[([^\]]*)\]/.exec(msg)
        if (cams) throw new Error(`${msg}; in this simulated world add them to the spec: hub("${repo}?cameras=${cams[1].replace(/['\s]/g, '')}")`)
        throw e
      }
    },
    // agidiy(): every lease, hello, observation (images by SHA-256) and chunk, for replaying a run in tests
    agidiy: { jpeg: (f) => encodeJpeg(f), tape: process.env.TIN_AGIDIY_TAPE ? (rec) => appendFileSync(process.env.TIN_AGIDIY_TAPE!, JSON.stringify({ ...rec, at: new Date().toISOString() }) + '\n') : undefined },
    trace: process.env.TIN_POLICY_TRACE ? (rec) => appendFileSync(process.env.TIN_POLICY_TRACE!, JSON.stringify(rec) + '\n') : undefined,
  }
}
