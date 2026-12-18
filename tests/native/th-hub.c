// tests/ws-hub-native.test.ts: the hub (src/native/hub.c) as a server of its own — accept, a plain RFC 6455 handshake
// written here, then th_hub_add. Each connection: subscribe "all", echo text as "n: text", "pub X" publishes X to
// "all" (others), "close" closes 4000, bytes back as they came. Limits from argv: port max_msg max_buf slow_close idle_ms.
// Prints "port N" when listening, "closed <id> <code> <reason>" when a connection ends.
#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include "tinhost.h"

static const char* b64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
// SHA-1 (small, for the handshake only)
static void sha1(const unsigned char* m, size_t len, unsigned char out[20]) {
  uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
  size_t total = ((len + 8) / 64 + 1) * 64;
  unsigned char* b = calloc(total, 1);
  memcpy(b, m, len);
  b[len] = 0x80;
  uint64_t bits = (uint64_t)len * 8;
  for (int i = 0; i < 8; i++) b[total - 1 - i] = (unsigned char)(bits >> (8 * i));
  for (size_t c = 0; c < total; c += 64) {
    uint32_t w[80];
    for (int i = 0; i < 16; i++) w[i] = (uint32_t)b[c + 4 * i] << 24 | (uint32_t)b[c + 4 * i + 1] << 16 | (uint32_t)b[c + 4 * i + 2] << 8 | b[c + 4 * i + 3];
    for (int i = 16; i < 80; i++) { uint32_t x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = x << 1 | x >> 31; }
    uint32_t a = h[0], bb = h[1], cc = h[2], d = h[3], e = h[4];
    for (int i = 0; i < 80; i++) {
      uint32_t f, k;
      if (i < 20) f = (bb & cc) | (~bb & d), k = 0x5A827999;
      else if (i < 40) f = bb ^ cc ^ d, k = 0x6ED9EBA1;
      else if (i < 60) f = (bb & cc) | (bb & d) | (cc & d), k = 0x8F1BBCDC;
      else f = bb ^ cc ^ d, k = 0xCA62C1D6;
      uint32_t t = (a << 5 | a >> 27) + f + e + k + w[i];
      e = d, d = cc, cc = bb << 30 | bb >> 2, bb = a, a = t;
    }
    h[0] += a, h[1] += bb, h[2] += cc, h[3] += d, h[4] += e;
  }
  free(b);
  for (int i = 0; i < 20; i++) out[i] = (unsigned char)(h[i / 4] >> (24 - 8 * (i % 4)));
}

int main(int argc, char** argv) {
  int port = argc > 1 ? atoi(argv[1]) : 0, max_msg = argc > 2 ? atoi(argv[2]) : 1 << 20, max_buf = argc > 3 ? atoi(argv[3]) : 1 << 20;
  int slow_close = argc > 4 ? atoi(argv[4]) : 0, idle = argc > 5 ? atoi(argv[5]) : 120000;
  int s = socket(AF_INET, SOCK_STREAM, 0), one = 1;
  setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET, a.sin_port = htons((uint16_t)port), a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (bind(s, (struct sockaddr*)&a, sizeof a) < 0 || listen(s, 1024) < 0) return 1;
  socklen_t sl = sizeof a;
  getsockname(s, (struct sockaddr*)&a, &sl);
  printf("port %d\n", ntohs(a.sin_port));
  fflush(stdout);
  th_hub_watch(s);
  int counts[65536] = {0};
  for (;;) {
    int w = th_hub_wait(-1);
    if (w == 2) {
      int fd = accept(s, NULL, NULL);
      if (fd < 0) continue;
      // the request head (blocking read is fine in a test)
      char buf[8192];
      size_t n = 0;
      char* end = NULL;
      while (!end && n < sizeof buf - 1) {
        ssize_t r = read(fd, buf + n, sizeof buf - 1 - n);
        if (r <= 0) break;
        n += (size_t)r, buf[n] = 0;
        end = strstr(buf, "\r\n\r\n");
      }
      char* key = strcasestr(buf, "sec-websocket-key:");
      if (!end || !key) { close(fd); continue; }
      key += 18;
      while (*key == ' ') key++;
      char* ke = strstr(key, "\r\n");
      char kk[128];
      snprintf(kk, sizeof kk, "%.*s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", (int)(ke - key), key);
      unsigned char dg[20];
      sha1((unsigned char*)kk, strlen(kk), dg);
      char acc[32];
      int ai = 0;
      for (int i = 0; i < 21; i += 3) {
        uint32_t v = (uint32_t)dg[i] << 16 | (i + 1 < 20 ? (uint32_t)dg[i + 1] << 8 : 0) | (i + 2 < 20 ? dg[i + 2] : 0);
        acc[ai++] = b64[v >> 18 & 63], acc[ai++] = b64[v >> 12 & 63];
        acc[ai++] = i + 1 < 20 ? b64[v >> 6 & 63] : '=';
        acc[ai++] = i + 2 < 20 ? b64[v & 63] : '=';
      }
      acc[ai] = 0;
      char resp[256];
      int rl = snprintf(resp, sizeof resp, "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: %s\r\n\r\n", acc);
      if (write(fd, resp, (size_t)rl) != rl) { close(fd); continue; }
      size_t used = (size_t)(end - buf) + 4;
      const char* head = "{\"path\":\"/t\"}";
      th_hub_add(fd, 0, head, strlen(head), (unsigned char*)buf + used, n - used, max_msg, max_buf, slow_close, idle);
    }
    int h;
    while ((h = th_hub_accept()) > 0) th_hub_sub(h, "all", 3, 1);
    for (int i = 1; i <= 65535; i++) {
      for (;;) {
        int k = th_hub_next(i);
        if (k < 0) break;
        if (k == 0) {
          if (th_hub_route(i) < 0) break;
          size_t rn;
          th_hub_reason(i);
          const unsigned char* r = th_result(&rn);
          char reason[128];
          snprintf(reason, sizeof reason, "%.*s", (int)rn, r);
          th_hub_head(i);
          size_t hn;
          const unsigned char* hd = th_result(&hn);
          printf("closed %.*s %d %s\n", (int)(strchr((const char*)hd, ',') - (const char*)hd - 6), hd + 6, th_hub_code(i), reason);
          fflush(stdout);
          th_hub_done(i);
          counts[i] = 0;
          break;
        }
        size_t mn;
        const unsigned char* m = th_result(&mn);
        unsigned char* copy = malloc(mn + 1);
        memcpy(copy, m, mn);
        if (k == 2) th_hub_send(i, 2, copy, mn);
        else if (mn == 5 && memcmp(copy, "close", 5) == 0) th_hub_close(i, 4000, "bye", 3);
        else if (mn > 4 && memcmp(copy, "pub ", 4) == 0) {
          char out[64];
          int c = th_hub_pub("all", 3, 1, copy + 4, mn - 4, i);
          int ol = snprintf(out, sizeof out, "queued %d", c);
          th_hub_send(i, 1, (unsigned char*)out, (size_t)ol);
        } else if (mn > 4 && memcmp(copy, "big ", 4) == 0) {
          int count = atoi((char*)copy + 4);
          char* chunk = malloc(16384);
          memset(chunk, 'x', 16384);
          int q = 0;
          for (int z = 0; z < count; z++) q += th_hub_pub("all", 3, 1, (unsigned char*)chunk, 16384, i);
          free(chunk);
          char out[64];
          int ol = snprintf(out, sizeof out, "queued %d", q);
          th_hub_send(i, 1, (unsigned char*)out, (size_t)ol);
        } else {
          counts[i]++;
          char* out = malloc(mn + 32);
          int ol = snprintf(out, mn + 32, "%d: %.*s", counts[i], (int)mn, copy);
          th_hub_send(i, 1, (unsigned char*)out, (size_t)ol);
          free(out);
        }
        free(copy);
      }
    }
  }
}
