// Tin-semantics nbody with INLINE fixed-length layout (what `float[5]` value types would give), in ONE linear memory at
// constant offsets (as wasm would hold it): MEM + base + field*40 + i*8; every index still bounds-checked against 5.
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include <stdint.h>
#include <string.h>
static void oob(void) { fprintf(stderr, "index out of range\n"); exit(101); }
static uint8_t *MEM;
#define BASE 1024u
#define F(f,i) (*(double*)(MEM + BASE + (f)*40u + 8u*(uint32_t)(i)))
#define CHK(i) do { if ((uint32_t)(i) >= 5u) oob(); } while (0)
enum { X, Y, Z, VX, VY, VZ, M };
static const double SOLAR_MASS = 39.47841760435743, DAYS = 365.24;
static double energy(void) {
  double e = 0.0;
  for (int i = 0; i < 5; i++) { CHK(i);
    e += 0.5 * F(M,i) * (F(VX,i)*F(VX,i) + F(VY,i)*F(VY,i) + F(VZ,i)*F(VZ,i));
    for (int j = i + 1; j < 5; j++) { CHK(j);
      double dx = F(X,i)-F(X,j), dy = F(Y,i)-F(Y,j), dz = F(Z,i)-F(Z,j);
      e -= F(M,i)*F(M,j) / sqrt(dx*dx+dy*dy+dz*dz); } }
  return e;
}
static void advance(double dt) {
  for (int i = 0; i < 5; i++) for (int j = i + 1; j < 5; j++) { CHK(i); CHK(j);
    double dx = F(X,i)-F(X,j), dy = F(Y,i)-F(Y,j), dz = F(Z,i)-F(Z,j);
    double d2 = dx*dx+dy*dy+dz*dz, mag = dt / (d2*sqrt(d2));
    double mi = F(M,i)*mag, mj = F(M,j)*mag;
    F(VX,i) -= dx*mj; F(VY,i) -= dy*mj; F(VZ,i) -= dz*mj;
    F(VX,j) += dx*mi; F(VY,j) += dy*mi; F(VZ,j) += dz*mi; }
  for (int i = 0; i < 5; i++) { CHK(i); F(X,i) += dt*F(VX,i); F(Y,i) += dt*F(VY,i); F(Z,i) += dt*F(VZ,i); }
}
int main(void) {
  MEM = calloc(1 << 16, 1);
  double init[7][5] = {
  {0.0,4.84143144246472090e+00,8.34336671824457987e+00,1.28943695621391310e+01,1.53796971148509165e+01},
  {0.0,-1.16032004402742839e+00,4.12479856412430479e+00,-1.51111514016986312e+01,-2.59193146099879641e+01},
  {0.0,-1.03622044471123109e-01,-4.03523417114321381e-01,-2.23307578892655734e-01,1.79258772950371181e-01},
  {0.0,1.66007664274403694e-03*DAYS,-2.76742510726862411e-03*DAYS,2.96460137564761618e-03*DAYS,2.68067772490389322e-03*DAYS},
  {0.0,7.69901118419740425e-03*DAYS,4.99852801234917238e-03*DAYS,2.37847173959480950e-03*DAYS,1.62824170038242295e-03*DAYS},
  {0.0,-6.90460016972063023e-05*DAYS,2.30417297573763929e-05*DAYS,-2.96589568540237556e-05*DAYS,-9.51592254519715870e-05*DAYS},
  {SOLAR_MASS,9.54791938424326609e-04*SOLAR_MASS,2.85885980666130812e-04*SOLAR_MASS,4.36624404335156298e-05*SOLAR_MASS,5.15138902046611451e-05*SOLAR_MASS}};
  memcpy(MEM + BASE, init, sizeof init);
  double px=0,py=0,pz=0; for (int i=0;i<5;i++){ px+=F(VX,i)*F(M,i); py+=F(VY,i)*F(M,i); pz+=F(VZ,i)*F(M,i); }
  F(VX,0)=0.0-px/SOLAR_MASS; F(VY,0)=0.0-py/SOLAR_MASS; F(VZ,0)=0.0-pz/SOLAR_MASS;
  printf("%.9f\n", energy());
  for (int s = 0; s < 500000; s++) advance(0.01);
  printf("%.9f\n", energy());
}
