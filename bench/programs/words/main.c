// Strings: build a text, split it, count words in a map, write JSON by hand.
// C has no standard map: a small open-addressing hash table (FNV-1a) over slices of the text.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
static int32_t next_rand(int32_t s) {
  int32_t t = 16807 * (s % 127773) - 2836 * (s / 127773);
  return t <= 0 ? t + 2147483647 : t;
}
typedef struct { const char *p; size_t len; int n; } Entry;
static Entry *table; static size_t cap = 1024, used = 0;
static uint64_t hash(const char *p, size_t n) { uint64_t h = 1469598103934665603ull; for (size_t i = 0; i < n; i++) h = (h ^ (unsigned char)p[i]) * 1099511628211ull; return h; }
static void grow(void);
static void bump(const char *p, size_t n) {
  size_t i = hash(p, n) & (cap - 1);
  for (;;) {
    Entry *e = &table[i];
    if (!e->p) { e->p = p; e->len = n; e->n = 1; if (++used * 2 > cap) grow(); return; }
    if (e->len == n && memcmp(e->p, p, n) == 0) { e->n++; return; }
    i = (i + 1) & (cap - 1);
  }
}
static void grow(void) {
  Entry *old = table; size_t oc = cap; cap *= 2; used = 0; table = calloc(cap, sizeof *table);
  for (size_t i = 0; i < oc; i++) if (old[i].p) { size_t j = hash(old[i].p, old[i].len) & (cap - 1); while (table[j].p) j = (j + 1) & (cap - 1); table[j] = old[i]; used++; }
  free(old);
}
static int cmp(const void *a, const void *b) {
  const Entry *x = *(Entry *const *)a, *y = *(Entry *const *)b;
  size_t m = x->len < y->len ? x->len : y->len; int c = memcmp(x->p, y->p, m);
  return c ? c : (x->len > y->len) - (x->len < y->len);
}
int main(void) {
  const char *syl[] = {"ka", "to", "ri", "ne", "su", "lo", "mi", "pa"};
  volatile int32_t vseed = 42; int32_t seed = vseed;
  const int N = 1000000;
  char *text = malloc((size_t)N * 7); size_t len = 0;
  for (int i = 0; i < N; i++) {
    seed = next_rand(seed); int r = seed % 512;
    if (i) text[len++] = ' ';
    memcpy(text + len, syl[r % 8], 2); memcpy(text + len + 2, syl[r / 8 % 8], 2); memcpy(text + len + 4, syl[r / 64], 2); len += 6;
  }
  text[len] = 0;
  table = calloc(cap, sizeof *table);
  for (size_t s = 0, i = 0; i <= len; i++) if (i == len || text[i] == ' ') { bump(text + s, i - s); s = i + 1; }
  Entry **keys = malloc(used * sizeof *keys); size_t k = 0;
  for (size_t i = 0; i < cap; i++) if (table[i].p) keys[k++] = &table[i];
  qsort(keys, k, sizeof *keys, cmp);
  size_t jcap = 64, jlen = 0; char *json = malloc(jcap); json[jlen++] = '{';
  const char *best = ""; size_t best_len = 0; int best_n = 0;
  for (size_t i = 0; i < k; i++) {
    char field[64]; int fl = snprintf(field, sizeof field, "%s\"%.*s\":%d", i ? "," : "", (int)keys[i]->len, keys[i]->p, keys[i]->n);
    while (jlen + fl + 2 > jcap) { jcap *= 2; json = realloc(json, jcap); }
    memcpy(json + jlen, field, fl); jlen += fl;
    if (keys[i]->n > best_n) { best = keys[i]->p; best_len = keys[i]->len; best_n = keys[i]->n; }
  }
  json[jlen++] = '}';
  printf("%zu chars, %zu distinct words, json %zu chars, top %.*s x%d\n", len, k, jlen, (int)best_len, best, best_n);
  return 0;
}
