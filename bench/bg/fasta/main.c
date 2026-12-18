/* fasta (Benchmarks Game), single-threaded, same algorithm as main.tin. cc -O2 main.c */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define IM 139968
#define IA 3877
#define IC 29573
#define WIDTH 60
static const char *ALU =
  "GGCCGGGCGCGGTGGCTCACGCCTGTAATCCCAGCACTTTGGGAGGCCGAGGCGGGCGGATCACCTGAGGTCAGGAGTTCGAGACCAGCCTGGCCAACATGGTGAAACCCCGTCTCTACTAAAAATACAAAAATTAGCCGGGCGTGGTGGCGCGCGCCTGTAATCCCAGCTACTCGGGAGGCTGAGGCAGGAGAATCGCTTGAACCCGGGAGGCGGAGGTTGCAGTGAGCCGAGATCGCGCCACTGCACTCCAGCCTGGGCGACAGAGCGAGACTCCGTCTCAAAAA";
static void repeat_fasta(const char *src, int n) {
  int len = (int)strlen(src);
  char *s = malloc(len + WIDTH);
  memcpy(s, src, len); memcpy(s + len, src, WIDTH);
  int pos = 0;
  char line[WIDTH + 1];
  while (n > 0) {
    int w = n < WIDTH ? n : WIDTH;
    memcpy(line, s + pos, w); line[w] = '\n';
    fwrite(line, 1, w + 1, stdout);
    pos += w; if (pos >= len) pos -= len;
    n -= w;
  }
  free(s);
}
static int random_fasta(const char *letters, const double *probs, int k, int n, int seed) {
  double cum[16]; double acc = 0;
  for (int i = 0; i < k; i++) { acc += probs[i]; cum[i] = acc; }
  char line[WIDTH + 1];
  while (n > 0) {
    int w = n < WIDTH ? n : WIDTH;
    for (int i = 0; i < w; i++) {
      seed = (seed * IA + IC) % IM;
      double r = (double)seed / IM;
      int j = 0;
      while (j < k - 1 && r >= cum[j]) j++;
      line[i] = letters[j];
    }
    line[w] = '\n';
    fwrite(line, 1, w + 1, stdout);
    n -= w;
  }
  return seed;
}
int main(int argc, char **argv) {
  int n = argc > 1 ? atoi(argv[1]) : 1000;
  static const double iub[] = {0.27,0.12,0.12,0.27,0.02,0.02,0.02,0.02,0.02,0.02,0.02,0.02,0.02,0.02,0.02};
  static const double hs[] = {0.3029549426680,0.1979883004921,0.1975473066391,0.3015094502008};
  puts(">ONE Homo sapiens alu"); repeat_fasta(ALU, n * 2);
  puts(">TWO IUB ambiguity codes"); int seed = random_fasta("acgtBDHKMNRSVWY", iub, 15, n * 3, 42);
  puts(">THREE Homo sapiens frequency"); random_fasta("acgt", hs, 4, n * 5, seed);
  return 0;
}
