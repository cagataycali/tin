/* regex-redux (Benchmarks Game), single-threaded, with the C library's POSIX regex (<regex.h>), not the
   PCRE2 the game's C programs use (PCRE2 is not installed here). cc -O2 main.c */
#include <regex.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
typedef struct { char *p; size_t n, cap; } Buf;
static void put(Buf *b, const char *s, size_t n) {
  if (b->n + n + 1 > b->cap) { while (b->n + n + 1 > b->cap) b->cap = b->cap ? b->cap * 2 : 4096; b->p = realloc(b->p, b->cap); }
  memcpy(b->p + b->n, s, n); b->n += n; b->p[b->n] = 0;
}
static Buf replace_all(const char *pat, const Buf *in, const char *with) {
  regex_t re; regcomp(&re, pat, REG_EXTENDED);
  Buf out = {0}; put(&out, "", 0);
  regmatch_t m; size_t at = 0, wl = strlen(with);
  while (at <= in->n) {
    m.rm_so = 0; m.rm_eo = (regoff_t)(in->n - at);
    if (regexec(&re, in->p + at, 1, &m, REG_STARTEND) != 0) break;
    put(&out, in->p + at, (size_t)m.rm_so); put(&out, with, wl);
    at += m.rm_eo > m.rm_so ? (size_t)m.rm_eo : (size_t)m.rm_eo + 1;
  }
  if (at < in->n) put(&out, in->p + at, in->n - at);
  regfree(&re);
  return out;
}
static int count(const char *pat, const Buf *in) {
  regex_t re;
  regmatch_t m; size_t at = 0; int n = 0;
  regcomp(&re, pat, REG_EXTENDED);
  while (at < in->n) {
    m.rm_so = 0; m.rm_eo = (regoff_t)(in->n - at);
    if (regexec(&re, in->p + at, 1, &m, REG_STARTEND) != 0) break;
    n++; at += m.rm_eo > m.rm_so ? (size_t)m.rm_eo : (size_t)m.rm_eo + 1;
  }
  regfree(&re);
  return n;
}
int main(void) {
  Buf input = {0}; char buf[65536]; size_t r;
  put(&input, "", 0);
  while ((r = fread(buf, 1, sizeof buf, stdin)) > 0) put(&input, buf, r);
  Buf seq = replace_all(">[^\n]*\n|\n", &input, "");
  const char *variants[] = { "agggtaaa|tttaccct", "[cgt]gggtaaa|tttaccc[acg]", "a[act]ggtaaa|tttacc[agt]t",
    "ag[act]gtaaa|tttac[agt]ct", "agg[act]taaa|ttta[agt]cct", "aggg[acg]aaa|ttt[cgt]ccct",
    "agggt[cgt]aa|tt[acg]accct", "agggta[cgt]a|t[acg]taccct", "agggtaa[cgt]|[acg]ttaccct" };
  for (int i = 0; i < 9; i++) printf("%s %d\n", variants[i], count(variants[i], &seq));
  const char *subs[][2] = { {"tHa[Nt]", "<4>"}, {"aND|caN|Ha[DS]|WaS", "<3>"}, {"a[NSt]|BY", "<2>"},
    {"<[^>]*>", "|"}, {"\\|[^|][^|]*\\|", "-"} };
  Buf s = seq, prev = {0};
  for (int i = 0; i < 5; i++) { prev = s; s = replace_all(subs[i][0], &prev, subs[i][1]); if (prev.p != seq.p) free(prev.p); }
  printf("\n%zu\n%zu\n%zu\n", input.n, seq.n, s.n);
  return 0;
}
