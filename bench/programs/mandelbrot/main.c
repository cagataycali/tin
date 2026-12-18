// Mandelbrot set: floating-point arithmetic in nested loops.
#include <stdio.h>
static int escape(double cr, double ci, int limit) {
  double zr = 0, zi = 0;
  int i = 0;
  while (i < limit && zr * zr + zi * zi <= 4.0) {
    double next = zr * zr - zi * zi + cr;
    zi = 2.0 * zr * zi + ci;
    zr = next;
    i++;
  }
  return i;
}
int main(void) {
  volatile int vs = 800;
  int size = vs, total = 0, inside = 0;
  for (int row = 0; row < size; row++)
    for (int col = 0; col < size; col++) {
      double x = (double)col / size * 3.0 - 2.0;
      double y = (double)row / size * 3.0 - 1.5;
      int n = escape(x, y, 200);
      total += n;
      if (n == 200) inside++;
    }
  printf("%dx%d: %d points inside, %d iterations\n", size, size, inside, total);
  return 0;
}
