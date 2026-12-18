// N-body: the Jovian planets, a float-heavy simulation over arrays.
package main

import (
	"fmt"
	"math"
)

const solarMass = 39.47841760435743 // 4 * pi * pi
const days = 365.24

type Bodies struct{ x, y, z, vx, vy, vz, m []float64 }

func bodies() *Bodies {
	b := &Bodies{
		x:  []float64{0.0, 4.84143144246472090e+00, 8.34336671824457987e+00, 1.28943695621391310e+01, 1.53796971148509165e+01},
		y:  []float64{0.0, -1.16032004402742839e+00, 4.12479856412430479e+00, -1.51111514016986312e+01, -2.59193146099879641e+01},
		z:  []float64{0.0, -1.03622044471123109e-01, -4.03523417114321381e-01, -2.23307578892655734e-01, 1.79258772950371181e-01},
		vx: []float64{0.0, 1.66007664274403694e-03 * days, -2.76742510726862411e-03 * days, 2.96460137564761618e-03 * days, 2.68067772490389322e-03 * days},
		vy: []float64{0.0, 7.69901118419740425e-03 * days, 4.99852801234917238e-03 * days, 2.37847173959480950e-03 * days, 1.62824170038242295e-03 * days},
		vz: []float64{0.0, -6.90460016972063023e-05 * days, 2.30417297573763929e-05 * days, -2.96589568540237556e-05 * days, -9.51592254519715870e-05 * days},
		m:  []float64{solarMass, 9.54791938424326609e-04 * solarMass, 2.85885980666130812e-04 * solarMass, 4.36624404335156298e-05 * solarMass, 5.15138902046611451e-05 * solarMass},
	}
	px, py, pz := 0.0, 0.0, 0.0
	for i := 0; i < 5; i++ {
		px += b.vx[i] * b.m[i]
		py += b.vy[i] * b.m[i]
		pz += b.vz[i] * b.m[i]
	}
	b.vx[0] = 0.0 - px/solarMass
	b.vy[0] = 0.0 - py/solarMass
	b.vz[0] = 0.0 - pz/solarMass
	return b
}

func energy(b *Bodies) float64 {
	e := 0.0
	for i := 0; i < 5; i++ {
		e += 0.5 * b.m[i] * (b.vx[i]*b.vx[i] + b.vy[i]*b.vy[i] + b.vz[i]*b.vz[i])
		for j := i + 1; j < 5; j++ {
			dx, dy, dz := b.x[i]-b.x[j], b.y[i]-b.y[j], b.z[i]-b.z[j]
			e -= b.m[i] * b.m[j] / math.Sqrt(dx*dx+dy*dy+dz*dz)
		}
	}
	return e
}

func advance(b *Bodies, dt float64) {
	for i := 0; i < 5; i++ {
		for j := i + 1; j < 5; j++ {
			dx, dy, dz := b.x[i]-b.x[j], b.y[i]-b.y[j], b.z[i]-b.z[j]
			d2 := dx*dx + dy*dy + dz*dz
			mag := dt / (d2 * math.Sqrt(d2))
			mi, mj := b.m[i]*mag, b.m[j]*mag
			b.vx[i] -= dx * mj
			b.vy[i] -= dy * mj
			b.vz[i] -= dz * mj
			b.vx[j] += dx * mi
			b.vy[j] += dy * mi
			b.vz[j] += dz * mi
		}
	}
	for i := 0; i < 5; i++ {
		b.x[i] += dt * b.vx[i]
		b.y[i] += dt * b.vy[i]
		b.z[i] += dt * b.vz[i]
	}
}

func main() {
	b := bodies()
	fmt.Printf("%.9f\n", energy(b))
	for s := 0; s < 500000; s++ {
		advance(b, 0.01)
	}
	fmt.Printf("%.9f\n", energy(b))
}
