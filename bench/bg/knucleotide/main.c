/* k-nucleotide (Benchmarks Game), single-threaded. cc -O2 main.c
   Same counting as main.tin, but the hash key is the k-mer packed 2 bits a letter (k <= 32), as most of
   the game's C programs do, in a small open-addressing table instead of a string-keyed map. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
typedef struct { uint64_t key; int count; int used; } Slot;
typedef struct { Slot *s; size_t cap, n; } Table;
static int code(char c) { switch (c) { case 'A': return 0; case 'C': return 1; case 'G': return 2; default: return 3; } }
static const char LET[] = "ACGT";
static size_t hash(uint64_t k, size_t cap) { k ^= k >> 33; k *= 0xff51afd7ed558ccdULL; k ^= k >> 33; return (size_t)k & (cap - 1); }
static void grow(Table *t);
static void add(Table *t, uint64_t key) {
  if (t->n * 2 >= t->cap) grow(t);
  size_t i = hash(key, t->cap);
  while (t->s[i].used && t->s[i].key != key) i = (i + 1) & (t->cap - 1);
  if (!t->s[i].used) { t->s[i].used = 1; t->s[i].key = key; t->n++; }
  t->s[i].count++;
}
static void grow(Table *t) {
  Table nt = { calloc(t->cap * 2, sizeof(Slot)), t->cap * 2, 0 };
  for (size_t i = 0; i < t->cap; i++) if (t->s[i].used) {
    size_t j = hash(t->s[i].key, nt.cap);
    while (nt.s[j].used) j = (j + 1) & (nt.cap - 1);
    nt.s[j] = t->s[i]; nt.n++;
  }
  free(t->s); *t = nt;
}
static int get(Table *t, uint64_t key) {
  size_t i = hash(key, t->cap);
  while (t->s[i].used) { if (t->s[i].key == key) return t->s[i].count; i = (i + 1) & (t->cap - 1); }
  return 0;
}
static Table counts(const char *seq, size_t len, int k) {
  Table t = { calloc(64, sizeof(Slot)), 64, 0 };
  uint64_t mask = k == 32 ? ~0ULL : ((1ULL << (2 * k)) - 1), key = 0;
  for (size_t i = 0; i < len; i++) {
    key = ((key << 2) | code(seq[i])) & mask;
    if (i + 1 >= (size_t)k) add(&t, key);
  }
  return t;
}
typedef struct { char name[3]; int count; } Entry;
static int cmp(const void *a, const void *b) {
  const Entry *x = a, *y = b;
  if (x->count != y->count) return y->count - x->count;
  return strcmp(x->name, y->name);
}
static void frequencies(const char *seq, size_t len, int k) {
  Table t = counts(seq, len, k);
  Entry e[16]; int n = 0;
  for (size_t i = 0; i < t.cap; i++) if (t.s[i].used) {
    for (int j = 0; j < k; j++) e[n].name[j] = LET[(t.s[i].key >> (2 * (k - 1 - j))) & 3];
    e[n].name[k] = 0; e[n].count = t.s[i].count; n++;
  }
  qsort(e, n, sizeof(Entry), cmp);
  double total = (double)(len - k + 1);
  for (int i = 0; i < n; i++) printf("%s %.3f\n", e[i].name, 100.0 * e[i].count / total);
  printf("\n");
  free(t.s);
}
int main(void) {
  char buf[4096]; int in3 = 0;
  size_t len = 0, cap = 1 << 16; char *seq = malloc(cap);
  while (fgets(buf, sizeof buf, stdin)) {
    if (buf[0] == '>') { in3 = strncmp(buf, ">THREE", 6) == 0; continue; }
    if (!in3) continue;
    for (char *p = buf; *p && *p != '\n'; p++) {
      if (len == cap) seq = realloc(seq, cap *= 2);
      seq[len++] = (char)(*p & ~32);
    }
  }
  frequencies(seq, len, 1);
  frequencies(seq, len, 2);
  const char *q[] = { "GGT", "GGTA", "GGTATT", "GGTATTTTAATT", "GGTATTTTAATTTATAGT" };
  for (int i = 0; i < 5; i++) {
    int k = (int)strlen(q[i]); uint64_t key = 0;
    for (int j = 0; j < k; j++) key = (key << 2) | code(q[i][j]);
    Table t = counts(seq, len, k);
    printf("%d\t%s\n", get(&t, key), q[i]);
    free(t.s);
  }
  return 0;
}
