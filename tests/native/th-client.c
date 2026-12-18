// Drives src/native/tinhost.c's outgoing HTTP the way the L1 runtime does: request, park until the
// head, then body_read/park until END. Prints one deterministic report per URL.
#include <stdio.h>
#include <string.h>
#include "tinhost.h"
static int result(int r) { size_t n; const unsigned char* p = th_result(&n); printf("error %d: %.*s\n", r, (int)n, p); return 1; }
static int fetch(const char* method, const char* url, const char* body) {
  int h = th_http_request(method, strlen(method), url, strlen(url), "x-test: 1\n", 10, body, strlen(body));
  if (h < 0) return result(h);
  int r;
  while ((r = th_http_head(h)) == 0) th_park(&h, 1, -1);
  if (r < 0) return result(r);
  size_t n; const unsigned char* p = th_result(&n);
  printf("status %d\n%.*s", r, (int)n, p);
  unsigned char buf[4096]; long total = 0; unsigned sum = 0;
  for (;;) {
    int k = th_body_read(h, buf, sizeof buf);
    if (k > 0) { for (int i = 0; i < k; i++) sum = sum * 31 + buf[i]; total += k; continue; }
    if (k == 0) { th_park(&h, 1, -1); continue; }
    if (k == TH_END) break;
    return result(k);
  }
  printf("body %ld bytes, hash %u\n", total, sum);
  th_close(h);
  return 0;
}
int main(int argc, char** argv) {
  for (int i = 1; i + 2 < argc; i += 3) fetch(argv[i], argv[i + 1], argv[i + 2]);
  return 0;
}
