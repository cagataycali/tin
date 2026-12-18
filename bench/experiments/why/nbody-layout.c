// What a direct Tin->C backend could emit for bench/programs/nbody/main.tin, keeping Tin's semantics:
// every index bounds-checked (trap), float[] = {ptr,len}. MODE 0: all arrays live in ONE linear memory (as wasm/wasm2c);
// MODE 1: each array its own buffer, pointers marked restrict (sound: value semantics => fields never alias).
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include <stdint.h>
#include <string.h>
#ifndef MODE
#define MODE 1
#endif
static void oob(void) { fprintf(stderr, "index out of range\n"); exit(101); }
#ifdef NOCHK
#define CHK(a,i) ((void)0)
#else
#define CHK(a,i) do { if ((uint32_t)(i) >= (uint32_t)(a).len) oob(); } while (0)
#endif
#if MODE == 0
static uint8_t *MEM; static uint32_t memsz;
typedef struct { uint32_t off; int32_t len; } Arr;
#define AT(a,i) (*(double*)(MEM + (a).off + 8u*(uint32_t)(i)))
#else
typedef struct { double *restrict p; int32_t len; } Arr;
#define AT(a,i) ((a).p[i])
#endif
typedef struct { Arr x, y, z, vx, vy, vz, m; } Bodies;
static const double SOLAR_MASS = 39.47841760435743, DAYS = 365.24;
static Arr mk(const double *v) {
  Arr a; a.len = 5;
#if MODE == 0
  static uint32_t top = 64; a.off = top; top += 40; memcpy(MEM + a.off, v, 40);
#else
  a.p = malloc(40); memcpy(a.p, v, 40);
#endif
  return a;
}
static double energy(const Bodies *b) {
  double e = 0.0;
  for (int i = 0; i < 5; i++) {
    CHK(b->m,i); CHK(b->vx,i); CHK(b->vy,i); CHK(b->vz,i);
    e += 0.5 * AT(b->m,i) * (AT(b->vx,i)*AT(b->vx,i) + AT(b->vy,i)*AT(b->vy,i) + AT(b->vz,i)*AT(b->vz,i));
    for (int j = i + 1; j < 5; j++) {
      CHK(b->x,i); CHK(b->x,j); CHK(b->y,i); CHK(b->y,j); CHK(b->z,i); CHK(b->z,j); CHK(b->m,j);
      double dx = AT(b->x,i)-AT(b->x,j), dy = AT(b->y,i)-AT(b->y,j), dz = AT(b->z,i)-AT(b->z,j);
      e -= AT(b->m,i)*AT(b->m,j) / sqrt(dx*dx+dy*dy+dz*dz);
    }
  }
  return e;
}
static void advance(Bodies *restrict b, double dt) {
#if MODE == 1
  Arr x=b->x,y=b->y,z=b->z,vx=b->vx,vy=b->vy,vz=b->vz,m=b->m;
  double *restrict X=x.p,*restrict Y=y.p,*restrict Z=z.p,*restrict VX=vx.p,*restrict VY=vy.p,*restrict VZ=vz.p,*restrict M=m.p;
  #undef AT
  #define AT(a,i) (a##_P[i])
  #define x_P X
  #define y_P Y
  #define z_P Z
  #define vx_P VX
  #define vy_P VY
  #define vz_P VZ
  #define m_P M
#else
  Arr x=b->x,y=b->y,z=b->z,vx=b->vx,vy=b->vy,vz=b->vz,m=b->m;
#endif
  for (int i = 0; i < 5; i++) for (int j = i + 1; j < 5; j++) {
    CHK(x,i);CHK(x,j);CHK(y,i);CHK(y,j);CHK(z,i);CHK(z,j);CHK(m,i);CHK(m,j);CHK(vx,i);CHK(vx,j);CHK(vy,i);CHK(vy,j);CHK(vz,i);CHK(vz,j);
    double dx = AT(x,i)-AT(x,j), dy = AT(y,i)-AT(y,j), dz = AT(z,i)-AT(z,j);
    double d2 = dx*dx+dy*dy+dz*dz, mag = dt / (d2*sqrt(d2));
    double mi = AT(m,i)*mag, mj = AT(m,j)*mag;
    AT(vx,i) -= dx*mj; AT(vy,i) -= dy*mj; AT(vz,i) -= dz*mj;
    AT(vx,j) += dx*mi; AT(vy,j) += dy*mi; AT(vz,j) += dz*mi;
  }
  for (int i = 0; i < 5; i++) { CHK(x,i);CHK(vx,i);CHK(y,i);CHK(vy,i);CHK(z,i);CHK(vz,i);
    AT(x,i) += dt*AT(vx,i); AT(y,i) += dt*AT(vy,i); AT(z,i) += dt*AT(vz,i); }
#if MODE == 1
  #undef AT
  #define AT(a,i) ((a).p[i])
#endif
}
int main(int argc, char **argv) {
#if MODE == 0
  memsz = 1 << 16; MEM = calloc(memsz, 1);
#endif
  double x[]={0.0,4.84143144246472090e+00,8.34336671824457987e+00,1.28943695621391310e+01,1.53796971148509165e+01};
  double y[]={0.0,-1.16032004402742839e+00,4.12479856412430479e+00,-1.51111514016986312e+01,-2.59193146099879641e+01};
  double z[]={0.0,-1.03622044471123109e-01,-4.03523417114321381e-01,-2.23307578892655734e-01,1.79258772950371181e-01};
  double vx[]={0.0,1.66007664274403694e-03*DAYS,-2.76742510726862411e-03*DAYS,2.96460137564761618e-03*DAYS,2.68067772490389322e-03*DAYS};
  double vy[]={0.0,7.69901118419740425e-03*DAYS,4.99852801234917238e-03*DAYS,2.37847173959480950e-03*DAYS,1.62824170038242295e-03*DAYS};
  double vz[]={0.0,-6.90460016972063023e-05*DAYS,2.30417297573763929e-05*DAYS,-2.96589568540237556e-05*DAYS,-9.51592254519715870e-05*DAYS};
  double m[]={SOLAR_MASS,9.54791938424326609e-04*SOLAR_MASS,2.85885980666130812e-04*SOLAR_MASS,4.36624404335156298e-05*SOLAR_MASS,5.15138902046611451e-05*SOLAR_MASS};
  Bodies b = { mk(x), mk(y), mk(z), mk(vx), mk(vy), mk(vz), mk(m) };
  double px=0,py=0,pz=0; for (int i=0;i<5;i++){ px+=AT(b.vx,i)*AT(b.m,i); py+=AT(b.vy,i)*AT(b.m,i); pz+=AT(b.vz,i)*AT(b.m,i); }
  AT(b.vx,0)=0.0-px/SOLAR_MASS; AT(b.vy,0)=0.0-py/SOLAR_MASS; AT(b.vz,0)=0.0-pz/SOLAR_MASS;
  printf("%.9f\n", energy(&b));
  volatile int steps = 500000; int n = steps;
  for (int s = 0; s < n; s++) advance(&b, 0.01);
  printf("%.9f\n", energy(&b));
}
