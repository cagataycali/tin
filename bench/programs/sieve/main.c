// Sieve of Eratosthenes: array writes in a tight loop.
#include <stdio.h>
#include <stdlib.h>
#include <stdbool.h>
int main(void) {
  volatile size_t vl = 10000000;
  size_t limit = vl, count = 0, largest = 0;
  bool *composite = calloc(limit, 1);
  for (size_t n = 2; n < limit; n++) {
    if (composite[n]) continue;
    count++;
    largest = n;
    for (size_t m = n * n; m < limit; m += n) composite[m] = true;
  }
  printf("%zu primes below %zu, largest %zu\n", count, limit, largest);
  free(composite);
  return 0;
}
