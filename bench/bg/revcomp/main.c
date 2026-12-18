/* reverse-complement (Benchmarks Game), single-threaded, same algorithm as main.tin. cc -O2 main.c */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define WIDTH 60
static char t[256];
static char *seq; static size_t len, cap;
static void flush(const char *header) {
  if (!header[0]) return;
  fputs(header, stdout);
  char line[WIDTH + 1];
  size_t i = len;
  while (i > 0) {
    size_t w = i < WIDTH ? i : WIDTH;
    for (size_t k = 0; k < w; k++) line[k] = t[(unsigned char)seq[i - 1 - k]];
    line[w] = '\n';
    fwrite(line, 1, w + 1, stdout);
    i -= w;
  }
  len = 0;
}
int main(void) {
  for (int i = 0; i < 256; i++) t[i] = (char)i;
  const char *from = "ACGTUMRWSYKVHDBN", *to = "TGCAAKYWSRMBDHVN";
  for (int i = 0; from[i]; i++) { t[(unsigned char)from[i]] = to[i]; t[(unsigned char)(from[i] | 32)] = to[i]; }
  char header[4096] = "", buf[4096];
  cap = 1 << 16; seq = malloc(cap);
  while (fgets(buf, sizeof buf, stdin)) {
    if (buf[0] == '>') { flush(header); strcpy(header, buf); continue; }
    size_t n = strlen(buf);
    if (n && buf[n - 1] == '\n') n--;
    if (len + n > cap) { while (len + n > cap) cap *= 2; seq = realloc(seq, cap); }
    memcpy(seq + len, buf, n); len += n;
  }
  flush(header);
  return 0;
}
