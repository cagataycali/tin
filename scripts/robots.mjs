// Generates src/robots.ts: the robot descriptions the compiler checks joint names against and the
// built-in kinematic world moves. Source: MuJoCo Menagerie MJCF files at one pinned commit; each
// robot records the file URL, its SHA-256 and the model's license. Only facts are kept (joint names,
// kinds, ranges, actuator order), never meshes. Registry ids and aliases follow
// https://github.com/strands-labs/robots (registry/robots.json).
//
//   node scripts/robots.mjs            fetch, parse, write src/robots.ts
//   node scripts/robots.mjs --check    exit 1 when src/robots.ts differs (needs network)
//
// vmax (rad/s or m/s) is not in MJCF; it comes from the table below (servo datasheets where known,
// else a conservative 2 rad/s) and is what the speed check in the safety gate uses.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const COMMIT = '370c43965323c0944b433b202aac5058b5f907a9'
const BASE = `https://raw.githubusercontent.com/google-deepmind/mujoco_menagerie/${COMMIT}/`

const ROBOTS = [
  { id: 'so101', aliases: ['robotstudio_so101', 'so101_follower', 'so_arm101'], file: 'robotstudio_so101/so101.xml', license: 'Apache-2.0', category: 'arm', gripper: ['gripper'], vmax: 4.0, note: 'RobotStudio SO-101 (6 DOF)' },
  { id: 'so100', aliases: ['trs_so_arm100', 'so100_follower', 'so_arm100'], file: 'trs_so_arm100/so_arm100.xml', license: 'Apache-2.0', category: 'arm', gripper: ['Jaw'], vmax: 4.0, note: 'TRS SO-ARM100 (6 DOF)' },
  { id: 'panda', aliases: ['franka_panda', 'franka_emika_panda'], file: 'franka_emika_panda/panda.xml', license: 'Apache-2.0', category: 'arm', gripper: [], vmax: 2.0, note: 'Franka Emika Panda (7 DOF; its tendon-driven gripper is not a joint target yet)' },
  { id: 'ur5e', aliases: ['universal_robots_ur5e'], file: 'universal_robots_ur5e/ur5e.xml', license: 'BSD-3-Clause', category: 'arm', gripper: [], vmax: 3.14, note: 'Universal Robots UR5e (6 DOF)' },
  { id: 'unitree_go2', aliases: ['go2'], file: 'unitree_go2/go2.xml', license: 'BSD-3-Clause', category: 'quadruped', gripper: [], vmax: 10.0, note: 'Unitree Go2 (12 actuated joints)' },
  { id: 'unitree_g1', aliases: ['g1'], file: 'unitree_g1/g1.xml', license: 'BSD-3-Clause', category: 'humanoid', gripper: [], vmax: 10.0, note: 'Unitree G1 humanoid (29 actuated joints, floating base; keyframe stand)' },
  { id: 'stretch3', aliases: ['hello_robot_stretch_3', 'stretch_3'], file: 'hello_robot_stretch_3/stretch.xml', license: 'Apache-2.0', category: 'mobile_manip', gripper: ['joint_gripper_slide'], vmax: 2.0, continuous: ['joint_left_wheel', 'joint_right_wheel'], note: 'Hello Robot Stretch 3 mobile manipulator: two drive wheels (a wheel target is a wheel angle; continuous, ±1000 rad), lift, wrist, gripper, head; its telescoping arm is a tendon, not a joint target yet' },
]

/** A small XML reader: elements with attributes and children; enough for MJCF. */
function parseXml(src) {
  src = src.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '')
  const root = { tag: '#root', attrs: {}, children: [] }
  const stack = [root]
  const re = /<(\/?)([A-Za-z_][\w.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g
  for (let m; (m = re.exec(src)); ) {
    const [, close, tag, rawAttrs, selfClose] = m
    if (close) {
      stack.pop()
      continue
    }
    const attrs = {}
    for (const a of rawAttrs.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = a[2] ?? a[3]
    const el = { tag, attrs, children: [] }
    stack.at(-1).children.push(el)
    if (!selfClose) stack.push(el)
  }
  return root
}

function walk(el, f, parents = []) {
  f(el, parents)
  for (const c of el.children) walk(c, f, [...parents, el])
}

/** Joint and actuator attributes after MJCF default classes (class / childclass inheritance). */
function describe(xml) {
  const doc = parseXml(xml)
  const mj = doc.children.find((c) => c.tag === 'mujoco')
  const compiler = mj.children.find((c) => c.tag === 'compiler')
  const degrees = compiler?.attrs.angle !== 'radian' // MJCF's default unit for angles is degrees
  // defaults: class name -> { joint: attrs, position: attrs, ... } with parents merged in
  const classes = new Map()
  const readDefaults = (el, inherited) => {
    const name = el.attrs.class ?? 'main'
    const mine = {}
    for (const [k, v] of Object.entries(inherited)) mine[k] = { ...v }
    for (const c of el.children) if (c.tag !== 'default') mine[c.tag] = { ...(mine[c.tag] ?? {}), ...c.attrs }
    classes.set(name, mine)
    for (const c of el.children) if (c.tag === 'default') readDefaults(c, mine)
  }
  for (const d of mj.children.filter((c) => c.tag === 'default')) readDefaults(d, {})
  const resolved = (tag, el, parents) => {
    let cls = el.attrs.class
    if (!cls) for (const p of [...parents].reverse()) if (p.attrs.childclass) { cls = p.attrs.childclass; break }
    const base = classes.get(cls ?? 'main')?.[tag] ?? classes.get('main')?.[tag] ?? {}
    return { ...base, ...el.attrs }
  }
  const joints = new Map()
  const world = mj.children.find((c) => c.tag === 'worldbody')
  walk(world, (el, parents) => {
    if (el.tag !== 'joint') return
    const a = resolved('joint', el, parents)
    const kind = a.type ?? 'hinge'
    if (kind !== 'hinge' && kind !== 'slide') return
    if (!a.name) return
    let [lo, hi] = a.range ? a.range.trim().split(/\s+/).map(Number) : [-Math.PI, Math.PI]
    if (a.range && kind === 'hinge' && degrees) [lo, hi] = [lo * (Math.PI / 180), hi * (Math.PI / 180)]
    joints.set(a.name, { name: a.name, kind, lo, hi })
  })
  const act = mj.children.find((c) => c.tag === 'actuator')
  const order = []
  for (const el of act?.children ?? []) {
    const a = resolved(el.tag, el, [act])
    if (a.joint && joints.has(a.joint) && !order.includes(a.joint)) order.push(a.joint)
  }
  return order.map((n) => joints.get(n))
}

const round = (x) => Number(x.toPrecision(12))

async function generate() {
  const out = []
  for (const r of ROBOTS) {
    const url = BASE + r.file
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url}: ${res.status}`)
    const text = await res.text()
    const sha256 = createHash('sha256').update(text).digest('hex')
    const joints = describe(text)
    for (const j of joints) if (r.continuous?.includes(j.name)) [j.lo, j.hi] = [-1000, 1000]
    if (!joints.length) throw new Error(`${r.id}: no actuated joints found`)
    // the model's named cameras (a world that renders draws them; 'free' is the camera that frames the robot)
    const cameras = []
    walk(parseXml(text), (el) => { if (el.tag === 'camera' && el.attrs.name) cameras.push(el.attrs.name) })
    out.push({ id: r.id, aliases: r.aliases, category: r.category, note: r.note, gripper: r.gripper, cameras,
      joints: joints.map((j) => ({ name: j.name, kind: j.kind, lo: round(j.lo), hi: round(j.hi), vmax: r.vmax })),
      source: { url, sha256, license: r.license } })
  }
  return `// GENERATED by scripts/robots.mjs from MuJoCo Menagerie @ ${COMMIT.slice(0, 7)}: do not edit.
// Robot descriptions: actuated joints in actuator order (the order of every target vector), hard
// ranges (radians for hinges, metres for slides), the speed limit the safety gate checks, and the
// model's named cameras. Browser-safe: no imports.

export type JointDesc = { name: string, kind: 'hinge' | 'slide', lo: number, hi: number, vmax: number }
export type RobotDesc = { id: string, aliases: string[], category: string, note: string, gripper: string[], cameras: string[], joints: JointDesc[], source: { url: string, sha256: string, license: string } }

export const ROBOTS: RobotDesc[] = ${JSON.stringify(out, null, 2)}

/** A registry id or alias → its description. */
export function robotDesc(name: string): RobotDesc | undefined {
  return ROBOTS.find((r) => r.id === name || r.aliases.includes(name))
}

/** Every id and alias, for "did you mean". */
export const ROBOT_NAMES: string[] = ROBOTS.flatMap((r) => [r.id, ...r.aliases])
`
}

const text = await generate()
const path = new URL('../src/robots.ts', import.meta.url)
if (process.argv.includes('--check')) {
  if (readFileSync(path, 'utf8') !== text) {
    console.error('src/robots.ts is stale: run node scripts/robots.mjs')
    process.exit(1)
  }
} else {
  writeFileSync(path, text)
  console.log('wrote src/robots.ts')
}
