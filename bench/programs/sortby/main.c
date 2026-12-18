// Sorting two million random integers with a comparison function passed to the sort.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
// Park-Miller "minimal standard" random numbers (Schrage's method: never overflows 32 bits).
static int32_t next_rand(int32_t s) {
  int32_t t = 16807 * (s % 127773) - 2836 * (s / 127773);
  return t <= 0 ? t + 2147483647 : t;
}
static int cmp(const void *a, const void *b) {
  int32_t x = *(const int32_t *)a, y = *(const int32_t *)b;
  return (x > y) - (x < y);
}
int main(void) {
  volatile int32_t vseed = 7;
  int32_t seed = vseed;
  size_t n = 0, cap = 0;
  int32_t *xs = NULL;
  for (int i = 0; i < 2000000; i++) {
    seed = next_rand(seed);
    if (n == cap) { cap = cap ? cap * 2 : 4; xs = realloc(xs, cap * sizeof *xs); }
    xs[n++] = seed;
  }
  int32_t *s = malloc(n * sizeof *s);
  memcpy(s, xs, n * sizeof *s);
  qsort(s, n, sizeof *s, cmp);
  for (size_t i = 1; i < n; i++)
    if (s[i - 1] > s[i]) { fprintf(stderr, "not sorted at %zu\n", i); abort(); }
  int32_t check = 0;
  for (size_t i = 0; i < n; i += 1000) check = (check + s[i] % 1000) % 1000000;
  printf("%zu sorted: first %d, median %d, last %d, check %d\n", n, s[0], s[n / 2], s[n - 1], check);
  free(s); free(xs);
  return 0;
}
