// Spectral norm: the largest eigenvalue of an infinite matrix, by power iteration (n = first argument).
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
static double a(size_t i, size_t j) { return 1.0 / (double)((i + j) * (i + j + 1) / 2 + i + 1); }
static void mul_av(size_t n, const double *v, double *out) {
  for (size_t i = 0; i < n; i++) { double s = 0; for (size_t j = 0; j < n; j++) s += a(i, j) * v[j]; out[i] = s; }
}
static void mul_atv(size_t n, const double *v, double *out) {
  for (size_t i = 0; i < n; i++) { double s = 0; for (size_t j = 0; j < n; j++) s += a(j, i) * v[j]; out[i] = s; }
}
static void mul_atav(size_t n, const double *v, double *out, double *tmp) { mul_av(n, v, tmp); mul_atv(n, tmp, out); }
int main(int argc, char **argv) {
  size_t vn = argc > 1 ? (size_t)atoi(argv[1]) : 100;
  size_t n = vn;
  double *u = malloc(n * sizeof *u), *v = calloc(n, sizeof *v), *tmp = calloc(n, sizeof *tmp);
  for (size_t i = 0; i < n; i++) u[i] = 1.0;
  for (int i = 0; i < 10; i++) { mul_atav(n, u, v, tmp); mul_atav(n, v, u, tmp); }
  double vbv = 0, vv = 0;
  for (size_t i = 0; i < n; i++) { vbv += u[i] * v[i]; vv += v[i] * v[i]; }
  printf("%.9f\n", sqrt(vbv / vv));
  free(u); free(v); free(tmp);
  return 0;
}
