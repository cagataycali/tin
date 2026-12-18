// A software renderer for MuJoCo scenes: camera frames as RGBA bytes, with no GPU and no GL context.
// The official MuJoCo WebAssembly build has no renderer (no mjr_*), so this draws the model's own
// geoms (planes, spheres, capsules, ellipsoids, cylinders, boxes, meshes) where MuJoCo put them
// (geom_xpos/geom_xmat), in the visible geom groups 0-2 like MuJoCo's default viewer, with a z-buffer,
// flat shading from a headlight and a checker floor. Pure float math in one pass, so the same scene
// gives the same bytes on every run (frames can go in tapes and tests). Browser-safe.
//
// Not MuJoCo's look: no textures (except the procedural checker on planes), shadows or reflections.

export type Frame = { w: number, h: number, rgba: Uint8Array }
/** A free camera (MuJoCo's: look at a point from azimuth/elevation in degrees at a distance), or a named model camera. */
export type View = { camera?: string, azimuth?: number, elevation?: number, distance?: number, lookat?: number[], fovy?: number }

type Mesh = { pos: Float64Array, tris: Uint32Array } // geom-local positions, triangle indices
type Geom = { id: number, mesh: Mesh, rgb: [number, number, number], plane: boolean, checker: boolean }
/** Headlight shading: ambient + diffuse × |cos| to the eye. The default is Tin's; a scene may give MuJoCo's own values. */
export type Light = { ambient: number, diffuse: number }

const SEG = 16, RINGS = 8

function sphereMesh(sx: number, sy: number, sz: number, zTop = 0, zBottom = 0): Mesh {
  // a UV sphere; zTop/zBottom stretch the halves apart (capsules)
  const pos: number[] = [], tris: number[] = []
  for (let r = 0; r <= RINGS; r++) {
    const th = (Math.PI * r) / RINGS, z = Math.cos(th), s = Math.sin(th)
    const off = r <= RINGS / 2 ? zTop : -zBottom
    for (let k = 0; k < SEG; k++) {
      const ph = (2 * Math.PI * k) / SEG
      pos.push(sx * s * Math.cos(ph), sy * s * Math.sin(ph), sz * z + off)
    }
  }
  for (let r = 0; r < RINGS; r++) for (let k = 0; k < SEG; k++) {
    const a = r * SEG + k, b = r * SEG + ((k + 1) % SEG), c = a + SEG, d = b + SEG
    tris.push(a, c, b, b, c, d)
  }
  return { pos: Float64Array.from(pos), tris: Uint32Array.from(tris) }
}

function cylinderMesh(r: number, hz: number): Mesh {
  const pos: number[] = [0, 0, hz, 0, 0, -hz], tris: number[] = []
  for (let k = 0; k < SEG; k++) {
    const ph = (2 * Math.PI * k) / SEG
    pos.push(r * Math.cos(ph), r * Math.sin(ph), hz, r * Math.cos(ph), r * Math.sin(ph), -hz)
  }
  for (let k = 0; k < SEG; k++) {
    const a = 2 + 2 * k, b = 2 + 2 * ((k + 1) % SEG)
    tris.push(0, a, b, 1, b + 1, a + 1, a, a + 1, b, b, a + 1, b + 1)
  }
  return { pos: Float64Array.from(pos), tris: Uint32Array.from(tris) }
}

function boxMesh(x: number, y: number, z: number): Mesh {
  const pos: number[] = []
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) pos.push(sx * x, sy * y, sz * z)
  const f = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]]
  const tris: number[] = []
  for (const [a, b, c, d] of f) tris.push(a, b, c, a, c, d)
  return { pos: Float64Array.from(pos), tris: Uint32Array.from(tris) }
}

function planeMesh(x: number, y: number): Mesh {
  // a grid, so near-plane clipping (whole triangles) does not eat the floor under the camera
  const n = 24, pos: number[] = [], tris: number[] = []
  for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) pos.push(-x + (2 * x * i) / n, -y + (2 * y * j) / n, 0)
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const a = i * (n + 1) + j, b = a + 1, c = a + n + 1, d = c + 1
    tris.push(a, c, b, b, c, d)
  }
  return { pos: Float64Array.from(pos), tris: Uint32Array.from(tris) }
}

/** Everything about a model the renderer needs once; geometry is built here and reused for every frame. */
export class SceneRenderer {
  private geoms: Geom[] = []
  private fitDist?: number
  private m: any
  private light: Light
  constructor(m: any, light: Light = { ambient: 0.3, diffuse: 0.6 }) {
    this.m = m
    this.light = light
    const extent = m.stat.extent
    for (let g = 0; g < m.ngeom; g++) {
      if (m.geom_group[g] > 2) continue
      const s = m.geom_size.subarray(3 * g, 3 * g + 3)
      const mat = m.geom_matid[g]
      const c = mat >= 0 ? m.mat_rgba.subarray(4 * mat, 4 * mat + 4) : m.geom_rgba.subarray(4 * g, 4 * g + 4)
      if (c[3] < 0.05) continue
      let mesh: Mesh | undefined
      switch (m.geom_type[g]) {
        case 0: mesh = planeMesh(s[0] > 0 ? s[0] : 4 * extent, s[1] > 0 ? s[1] : 4 * extent); break
        case 2: mesh = sphereMesh(s[0], s[0], s[0]); break
        case 3: mesh = sphereMesh(s[0], s[0], s[0], s[1], s[1]); break
        case 4: mesh = sphereMesh(s[0], s[1], s[2]); break
        case 5: mesh = cylinderMesh(s[0], s[1]); break
        case 6: mesh = boxMesh(s[0], s[1], s[2]); break
        case 7: {
          const id = m.geom_dataid[g]
          const va = m.mesh_vertadr[id], vn = m.mesh_vertnum[id], fa = m.mesh_faceadr[id], fn = m.mesh_facenum[id]
          mesh = { pos: Float64Array.from(m.mesh_vert.subarray(3 * va, 3 * (va + vn))), tris: Uint32Array.from(m.mesh_face.subarray(3 * fa, 3 * (fa + fn))) }
          break
        }
      }
      // a plane with a material (Menagerie's textured floors) is drawn as a checker; a bare one in its own colour
      if (mesh) this.geoms.push({ id: g, mesh, rgb: [c[0], c[1], c[2]], plane: m.geom_type[g] === 0, checker: m.geom_type[g] === 0 && mat >= 0 })
    }
  }

  /** One frame of the scene as it is in `d` (MjData), w × h RGBA. */
  render(d: any, w = 320, h = 240, view: View = {}): Frame {
    const m = this.m
    // camera: eye, right/up/back axes, vertical field of view
    let eye: number[], R: number[], U: number[], B: number[], fovy: number
    const cam = view.camera === undefined ? -1 : this.cameraId(view.camera)
    if (cam >= 0) {
      const x = d.cam_xmat.subarray(9 * cam, 9 * cam + 9)
      eye = Array.from(d.cam_xpos.subarray(3 * cam, 3 * cam + 3))
      R = [x[0], x[3], x[6]]; U = [x[1], x[4], x[7]]; B = [x[2], x[5], x[8]]
      fovy = m.cam_fovy[cam]
    } else {
      const az = ((view.azimuth ?? m.vis.global.azimuth) * Math.PI) / 180
      const el = ((view.elevation ?? m.vis.global.elevation) * Math.PI) / 180
      // frame the robot, not the floor: the box around every non-plane geom MuJoCo has placed
      const fit = this.bounds(d)
      const look = view.lookat ?? fit.center
      const fovRad = ((view.fovy ?? m.vis.global.fovy) * Math.PI) / 180
      // the distance is fixed at the first frame (no zoom as the arm moves); the camera follows the robot's centre
      this.fitDist ??= Math.max(0.15, (0.7 * fit.radius) / Math.sin(fovRad / 2))
      const dist = view.distance ?? this.fitDist
      const f = [Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el)]
      eye = [look[0] - dist * f[0], look[1] - dist * f[1], look[2] - dist * f[2]]
      B = [-f[0], -f[1], -f[2]]
      R = norm(cross(f, [0, 0, 1]))
      U = cross(R, f)
      fovy = view.fovy ?? m.vis.global.fovy
    }
    const fy = h / 2 / Math.tan((fovy * Math.PI) / 360), near = 0.01
    const rgba = new Uint8Array(w * h * 4)
    const zbuf = new Float32Array(w * h).fill(Infinity)
    // sky: a vertical gradient (MuJoCo's default skybox colours 0.3 0.5 0.7 → 0 0 0)
    for (let y = 0; y < h; y++) {
      const t = y / Math.max(1, h - 1)
      const r = Math.round(255 * 0.3 * (1 - t * 0.6)), g = Math.round(255 * 0.5 * (1 - t * 0.6)), b = Math.round(255 * 0.7 * (1 - t * 0.6))
      for (let x = 0; x < w; x++) { const o = 4 * (y * w + x); rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255 }
    }
    const sx = new Float64Array(3), sy = new Float64Array(3), sz = new Float64Array(3)
    const wx = new Float64Array(3), wy = new Float64Array(3), wz = new Float64Array(3)
    for (const g of this.geoms) {
      const p = d.geom_xpos.subarray(3 * g.id, 3 * g.id + 3), X = d.geom_xmat.subarray(9 * g.id, 9 * g.id + 9)
      const { pos, tris } = g.mesh
      const n = pos.length / 3
      // to world, then to camera space (x right, y up, z forward)
      const cx = new Float64Array(n), cy = new Float64Array(n), cz = new Float64Array(n)
      const px = new Float64Array(n), py = new Float64Array(n), pz = new Float64Array(n)
      for (let i = 0; i < n; i++) {
        const lx = pos[3 * i], ly = pos[3 * i + 1], lz = pos[3 * i + 2]
        const x = p[0] + X[0] * lx + X[1] * ly + X[2] * lz
        const y = p[1] + X[3] * lx + X[4] * ly + X[5] * lz
        const z = p[2] + X[6] * lx + X[7] * ly + X[8] * lz
        px[i] = x; py[i] = y; pz[i] = z
        const ex = x - eye[0], ey = y - eye[1], ez = z - eye[2]
        cx[i] = ex * R[0] + ey * R[1] + ez * R[2]
        cy[i] = ex * U[0] + ey * U[1] + ez * U[2]
        cz[i] = -(ex * B[0] + ey * B[1] + ez * B[2])
      }
      for (let t = 0; t < tris.length; t += 3) {
        const a = tris[t], b = tris[t + 1], c = tris[t + 2]
        if (cz[a] < near || cz[b] < near || cz[c] < near) continue
        // face normal in camera space; headlight shading, two-sided
        const ux = cx[b] - cx[a], uy = cy[b] - cy[a], uz = cz[b] - cz[a]
        const vx = cx[c] - cx[a], vy = cy[c] - cy[a], vz = cz[c] - cz[a]
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
        const nl = Math.hypot(nx, ny, nz)
        if (nl === 0) continue
        // direction to the eye from the triangle, for the headlight
        const mx = (cx[a] + cx[b] + cx[c]) / 3, my = (cy[a] + cy[b] + cy[c]) / 3, mz = (cz[a] + cz[b] + cz[c]) / 3
        const ml = Math.hypot(mx, my, mz)
        const lam = Math.abs((nx * mx + ny * my + nz * mz) / (nl * ml))
        const shade = Math.min(1, this.light.ambient + this.light.diffuse * lam)
        let k = 0
        for (const v of [a, b, c]) {
          sx[k] = w / 2 + (fy * cx[v]) / cz[v]
          sy[k] = h / 2 - (fy * cy[v]) / cz[v]
          sz[k] = cz[v]
          wx[k] = px[v]; wy[k] = py[v]; wz[k] = pz[v]
          k++
        }
        this.fill(rgba, zbuf, w, h, sx, sy, sz, wx, wy, g, shade)
      }
    }
    return { w, h, rgba }
  }

  private fill(rgba: Uint8Array, zbuf: Float32Array, w: number, h: number, sx: Float64Array, sy: Float64Array, sz: Float64Array, wx: Float64Array, wy: Float64Array, g: Geom, shade: number) {
    const x0 = Math.max(0, Math.floor(Math.min(sx[0], sx[1], sx[2]))), x1 = Math.min(w - 1, Math.ceil(Math.max(sx[0], sx[1], sx[2])))
    const y0 = Math.max(0, Math.floor(Math.min(sy[0], sy[1], sy[2]))), y1 = Math.min(h - 1, Math.ceil(Math.max(sy[0], sy[1], sy[2])))
    if (x0 > x1 || y0 > y1) return
    const area = (sx[1] - sx[0]) * (sy[2] - sy[0]) - (sx[2] - sx[0]) * (sy[1] - sy[0])
    if (Math.abs(area) < 1e-12) return
    // perspective-correct interpolation of 1/z (depth) and of world x/y (the floor's checker)
    const iz0 = 1 / sz[0], iz1 = 1 / sz[1], iz2 = 1 / sz[2]
    const [r, gg, b] = g.rgb
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5
        const l1 = ((px - sx[0]) * (sy[2] - sy[0]) - (sx[2] - sx[0]) * (py - sy[0])) / area
        const l2 = ((sx[1] - sx[0]) * (py - sy[0]) - (px - sx[0]) * (sy[1] - sy[0])) / area
        const l0 = 1 - l1 - l2
        if (l0 < 0 || l1 < 0 || l2 < 0) continue
        const iz = l0 * iz0 + l1 * iz1 + l2 * iz2
        const z = 1 / iz
        const o = y * w + x
        if (z >= zbuf[o]) continue
        zbuf[o] = z
        let cr = r, cg = gg, cb = b
        if (g.checker) {
          const X = (l0 * wx[0] * iz0 + l1 * wx[1] * iz1 + l2 * wx[2] * iz2) * z
          const Y = (l0 * wy[0] * iz0 + l1 * wy[1] * iz1 + l2 * wy[2] * iz2) * z
          const odd = (Math.floor(X / 0.2) + Math.floor(Y / 0.2)) & 1
          cr = odd ? 0.2 : 0.1; cg = odd ? 0.3 : 0.2; cb = odd ? 0.4 : 0.3
        }
        rgba[4 * o] = Math.round(255 * Math.min(1, cr * shade))
        rgba[4 * o + 1] = Math.round(255 * Math.min(1, cg * shade))
        rgba[4 * o + 2] = Math.round(255 * Math.min(1, cb * shade))
        rgba[4 * o + 3] = 255
      }
    }
  }

  private bounds(d: any): { center: number[], radius: number } {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
    for (const g of this.geoms) {
      if (g.plane) continue
      const r = this.m.geom_rbound[g.id]
      for (let k = 0; k < 3; k++) {
        const c = d.geom_xpos[3 * g.id + k]
        lo[k] = Math.min(lo[k], c - r); hi[k] = Math.max(hi[k], c + r)
      }
    }
    if (!(lo[0] < Infinity)) return { center: Array.from(this.m.stat.center as Float64Array), radius: this.m.stat.extent }
    const center = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2)
    return { center, radius: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2 }
  }

  cameraId(name: string): number {
    for (let c = 0; c < this.m.ncam; c++) if (this.camName(c) === name) return c
    throw new Error(`no camera '${name}' (the model has ${Array.from({ length: this.m.ncam }, (_, c) => this.camName(c)).join(', ') || 'none'}; leave it out for the free camera)`)
  }
  private camName(c: number): string {
    const adr = this.m.name_camadr[c], names = this.m.names
    let s = ''
    for (let i = adr; names[i] !== 0; i++) s += String.fromCharCode(names[i])
    return s
  }
}

const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const norm = (a: number[]) => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l] }
