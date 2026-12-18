// N-body: the Jovian planets, a float-heavy simulation over arrays.
const SOLAR_MASS = 39.47841760435743 // 4 * pi * pi
const DAYS = 365.24

function bodies() {
  const b = {
    x: [0.0, 4.84143144246472090e+00, 8.34336671824457987e+00, 1.28943695621391310e+01, 1.53796971148509165e+01],
    y: [0.0, -1.16032004402742839e+00, 4.12479856412430479e+00, -1.51111514016986312e+01, -2.59193146099879641e+01],
    z: [0.0, -1.03622044471123109e-01, -4.03523417114321381e-01, -2.23307578892655734e-01, 1.79258772950371181e-01],
    vx: [0.0, 1.66007664274403694e-03 * DAYS, -2.76742510726862411e-03 * DAYS, 2.96460137564761618e-03 * DAYS, 2.68067772490389322e-03 * DAYS],
    vy: [0.0, 7.69901118419740425e-03 * DAYS, 4.99852801234917238e-03 * DAYS, 2.37847173959480950e-03 * DAYS, 1.62824170038242295e-03 * DAYS],
    vz: [0.0, -6.90460016972063023e-05 * DAYS, 2.30417297573763929e-05 * DAYS, -2.96589568540237556e-05 * DAYS, -9.51592254519715870e-05 * DAYS],
    m: [SOLAR_MASS, 9.54791938424326609e-04 * SOLAR_MASS, 2.85885980666130812e-04 * SOLAR_MASS, 4.36624404335156298e-05 * SOLAR_MASS, 5.15138902046611451e-05 * SOLAR_MASS],
  }
  let px = 0.0, py = 0.0, pz = 0.0
  for (let i = 0; i < 5; i++) {
    px += b.vx[i] * b.m[i]
    py += b.vy[i] * b.m[i]
    pz += b.vz[i] * b.m[i]
  }
  b.vx[0] = 0.0 - px / SOLAR_MASS
  b.vy[0] = 0.0 - py / SOLAR_MASS
  b.vz[0] = 0.0 - pz / SOLAR_MASS
  return b
}

function energy(b) {
  let e = 0.0
  for (let i = 0; i < 5; i++) {
    e += 0.5 * b.m[i] * (b.vx[i] * b.vx[i] + b.vy[i] * b.vy[i] + b.vz[i] * b.vz[i])
    for (let j = i + 1; j < 5; j++) {
      const dx = b.x[i] - b.x[j], dy = b.y[i] - b.y[j], dz = b.z[i] - b.z[j]
      e -= b.m[i] * b.m[j] / Math.sqrt(dx * dx + dy * dy + dz * dz)
    }
  }
  return e
}

function advance(b, dt) {
  for (let i = 0; i < 5; i++) {
    for (let j = i + 1; j < 5; j++) {
      const dx = b.x[i] - b.x[j], dy = b.y[i] - b.y[j], dz = b.z[i] - b.z[j]
      const d2 = dx * dx + dy * dy + dz * dz
      const mag = dt / (d2 * Math.sqrt(d2))
      const mi = b.m[i] * mag, mj = b.m[j] * mag
      b.vx[i] -= dx * mj
      b.vy[i] -= dy * mj
      b.vz[i] -= dz * mj
      b.vx[j] += dx * mi
      b.vy[j] += dy * mi
      b.vz[j] += dz * mi
    }
  }
  for (let i = 0; i < 5; i++) {
    b.x[i] += dt * b.vx[i]
    b.y[i] += dt * b.vy[i]
    b.z[i] += dt * b.vz[i]
  }
}

const b = bodies()
console.log(energy(b).toFixed(9))
for (let step = 0; step < +(process.argv[2] ?? 1000); step++) advance(b, 0.01)
console.log(energy(b).toFixed(9))
