// Writes src/robot-scenes.ts from agi.diy's world manifests (runtime/worlds/worlds/<id>/world.v1.json), the way
// agi.diy's own /play composes it (web/lib/sim/world-mjcf.ts buildWorldMjcf): the world's static fragment, its free
// objects (compound bodies: a visual STL + collider boxes), its fixed cameras and the two directional lights. The robot's
// own model stays Menagerie's so101.xml (its wrist_cam is agi.diy's `wrist` camera: same mount, pose and fovy).
//   node scripts/agidiy-scene.mjs <agi.diy server checkout>
// That repository is not public; the generated file is committed, so nothing else needs it.
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const repo = process.argv[2]
if (!repo) throw new Error('usage: node scripts/agidiy-scene.mjs <agi.diy server checkout>')
const commit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const ids = ['ttt-board']
const colour = (v) => {
  if (Array.isArray(v)) return v.join(' ')
  const h = String(v ?? '').replace('#', '')
  if (h.length >= 6) {
    const n = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    const a = h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
    return [...n, a].map((x) => x.toFixed(3)).join(' ')
  }
  return '0.8 0.8 0.8 1'
}
const scenes = []
for (const id of ids) {
  const dir = join(repo, 'runtime/worlds/worlds', id)
  const m = JSON.parse(readFileSync(join(dir, 'world.v1.json'), 'utf8'))
  const base = `https://api.agi.diy/worlds/${id}/`
  const files = []
  const add = (url) => {
    if (!url.startsWith(base)) throw new Error(`${url} is not under ${base}`)
    const path = url.slice(base.length)
    if (files.some((f) => f[0] === path)) return path.split('/').pop()
    const bytes = readFileSync(join(dir, path))
    files.push([path, createHash('sha256').update(bytes).digest('hex'), bytes.length])
    return path.split('/').pop()
  }
  const frag = m.physics.static.mjcf_fragment
  add(frag.url)
  if (files[0][1] !== frag.sha256) throw new Error(`${frag.url}: the manifest's sha256 is not the file's`)
  const meshes = [], bodies = [], cams = [], objects = []
  for (const o of m.physics.objects) {
    const b = o.body
    const parts = b.geoms?.length ? b.geoms : [b.geom]
    const geoms = parts.map((g) => {
      const friction = Array.isArray(g.friction) ? g.friction.join(' ') : (g.friction ?? 1)
      const mass = g.visual ? 0 : (g.mass ?? (parts.length === 1 ? b.mass ?? 0.15 : 0.01))
      const extra = (g.pos ? ` pos="${g.pos.join(' ')}"` : '') + (g.quat_wxyz ? ` quat="${g.quat_wxyz.join(' ')}"` : '')
        + (g.visual ? ' contype="0" conaffinity="0"' : '') + (g.group != null ? ` group="${g.group}"` : '')
        + (g.solref ? ` solref="${g.solref.join(' ')}"` : '') + ` condim="${g.condim ?? 6}"`
      if (g.type === 'mesh') {
        const file = add(g.url), name = file.replace(/\.stl$/i, '')
        const decl = `    <mesh name="${name}" file="${file}"${g.scale ? ` scale="${g.scale.join(' ')}"` : ''}/>`
        if (!meshes.includes(decl)) meshes.push(decl)
        return `<geom type="mesh" mesh="${name}" rgba="${colour(g.rgba)}" mass="${mass}" friction="${friction}"${extra}/>`
      }
      return `<geom type="${g.type}" size="${g.size.join(' ')}" rgba="${colour(g.rgba)}" mass="${mass}" friction="${friction}"${extra}/>`
    })
    bodies.push(`    <body name="${o.id}" pos="${b.pos.join(' ')}" quat="${(b.quat_wxyz ?? [1, 0, 0, 0]).join(' ')}">\n${b.free === false ? '' : '      <freejoint/>\n'}      ${geoms.join('\n      ')}\n    </body>`)
    objects.push(o.id)
  }
  for (const c of m.cameras) {
    if (c.attach) continue // on a robot link: the robot's own camera (so101.xml wrist_cam)
    cams.push(`    <camera name="${c.name}" mode="fixed" pos="${c.pos.join(' ')}" quat="${c.quat_wxyz.join(' ')}" fovy="${c.fovy_deg}"/>`)
  }
  const ts = m.physics.integrator?.timestep
  const xml = `<mujoco model="agi_world_${id}">
  <include file="so101.xml"/>
  <include file="${files[0][0].split('/').pop()}"/>${ts ? `\n  <option timestep="${ts}"/>` : ''}
  <asset>
${meshes.join('\n')}
  </asset>
  <worldbody>
    <light pos="0.3 -0.4 0.90" dir="-0.2 0.3 -1" directional="true" diffuse="0.65 0.65 0.65"/>
    <light pos="-0.5 -0.7 0.60" dir="0.5 0.6 -0.5" directional="true" diffuse="0.35 0.35 0.35"/>
${cams.join('\n')}
${bodies.join('\n')}
  </worldbody>
</mujoco>
`
  const board = m.physics.board
  scenes.push({
    name: `agi.diy/${id}`, robot: m.physics.robot.kind, base, files, xml,
    cameras: m.cameras.filter((c) => !c.attach).map((c) => c.name), objects,
    cells: board?.cells ?? {}, cellHalf: board?.cell_half_pitch_m ?? 0,
    tasks: (m.task_suggestions ?? []).map((t) => t.text),
    light: m.render?.policy ? { ambient: m.render.policy.ambient, diffuse: m.render.policy.headlight } : null,
    license: m.license?.attribution ?? '', homeDeg: m.physics.robot.home_qpos_deg ?? null,
  })
}
const out = `// GENERATED by scripts/agidiy-scene.mjs from agi.diy@${commit.slice(0, 12)} (runtime/worlds/worlds/*/world.v1.json): do not edit.
// Scenes a robot can be declared in: \`robot Arm = so101 { world: mujoco, scene: "agi.diy/ttt-board" }\`. The robot's model is
// Menagerie's (src/robot-assets.ts); a scene adds the world's files (fetched once from api.agi.diy, refused unless each
// hashes to its pin), its objects, cameras and lights, composed as agi.diy's /play composes them. Browser-safe: no imports.

export type Scene = {
  name: string, robot: string, base: string, files: [string, string, number][], xml: string, cameras: string[], objects: string[]
  /** a board's named cells (x, y in metres, the robot's base frame) and half their pitch */
  cells: Record<string, [number, number]>, cellHalf: number, tasks: string[], license: string, homeDeg: number[] | null
  /** MuJoCo's headlight for the policy's observation (the checkpoint trained on those renders) */
  light: { ambient: number, diffuse: number } | null
}

export const SCENES: Scene[] = ${JSON.stringify(scenes, null, 2)}

export const sceneNamed = (name: string) => SCENES.find((s) => s.name === name)
`
writeFileSync(join(import.meta.dirname, '../src/robot-scenes.ts'), out)
console.log(`wrote src/robot-scenes.ts: ${scenes.map((s) => `${s.name} (${s.files.length} files, ${s.objects.length} objects, cameras ${s.cameras.join(',')})`).join('; ')}`)
