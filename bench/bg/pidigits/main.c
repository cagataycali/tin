/* pidigits (Benchmarks Game), the game's spigot algorithm with GMP, as its C programs do.
   cc -O2 main.c -I/opt/homebrew/include -L/opt/homebrew/lib -lgmp */
#include <gmp.h>
#include <stdio.h>
#include <stdlib.h>
static mpz_t numer, accum, denom, t1, t2;
static unsigned extract(unsigned m) {
  mpz_mul_ui(t1, numer, m); mpz_add(t2, t1, accum); mpz_tdiv_q(t1, t2, denom);
  return (unsigned)mpz_get_ui(t1);
}
int main(int argc, char **argv) {
  int n = argc > 1 ? atoi(argv[1]) : 27;
  mpz_init_set_ui(numer, 1); mpz_init_set_ui(accum, 0); mpz_init_set_ui(denom, 1); mpz_init(t1); mpz_init(t2);
  char line[11]; int len = 0;
  for (unsigned i = 0, k = 0; i < (unsigned)n;) {
    k++; unsigned k2 = k * 2 + 1;
    mpz_addmul_ui(accum, numer, 2); mpz_mul_ui(accum, accum, k2); mpz_mul_ui(denom, denom, k2); mpz_mul_ui(numer, numer, k);
    if (mpz_cmp(numer, accum) > 0) continue;
    unsigned d = extract(3);
    if (d != extract(4)) continue;
    line[len++] = (char)('0' + d); i++;
    if (i % 10 == 0) { line[len] = 0; printf("%s\t:%u\n", line, i); len = 0; }
    mpz_submul_ui(accum, denom, d); mpz_mul_ui(accum, accum, 10); mpz_mul_ui(numer, numer, 10);
  }
  if (len) { line[len] = 0; printf("%-10s\t:%d\n", line, n); }
  return 0;
}
