/* mandelbrot (Benchmarks Game), single-threaded, scalar, same algorithm as main.tin. cc -O2 main.c */
#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) {
  int n = argc > 1 ? atoi(argv[1]) : 200;
  int rowBytes = (n + 7) / 8;
  unsigned char *out = calloc((size_t)rowBytes * n, 1);
  size_t o = 0;
  for (int y = 0; y < n; y++) {
    double ci = 2.0 * y / n - 1.0;
    int bits = 0, count = 0;
    for (int x = 0; x < n; x++) {
      double cr = 2.0 * x / n - 1.5, zr = 0, zi = 0, tr = 0, ti = 0;
      for (int i = 0; i < 50 && tr + ti <= 4.0; i++) {
        zi = 2.0 * zr * zi + ci; zr = tr - ti + cr; tr = zr * zr; ti = zi * zi;
      }
      bits = (bits << 1) | (tr + ti <= 4.0);
      if (++count == 8) { out[o++] = (unsigned char)bits; bits = 0; count = 0; }
    }
    if (count) out[o++] = (unsigned char)(bits << (8 - count));
  }
  printf("P4\n%d %d\n", n, n);
  fwrite(out, 1, o, stdout);
  return 0;
}
