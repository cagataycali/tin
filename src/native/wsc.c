// std wsConnect for native executables: a WebSocket client (RFC 6455), ws:// over a nonblocking socket and wss:// over
// Mbed TLS (the HTTPS client's roots and config: tinhost.c tls_init). Included by tinhost.c after tcp.c.
//
// Every operation is tried at once (th_tcp_try kinds WSC_OPEN, WSC_SEND, WSC_RECV: an answer, or TCP_LATER) and the
// shim's scheduler waits in th_hub_wait, which polls these sockets with the TCP ones (wsc_pollfds), as for std TCP. While
// any task waits there, every open connection is read in the background: pings are answered and messages queue up, as
// they do under tin run. What the program sees is what src/runtime.ts wsc_* gives:
// - open: DNS (blocking, as for fetch), connect, TLS, the upgrade request with the program's headers, and a 101 answer
//   with the right Sec-WebSocket-Accept, within the time wsConnectWithin gives. A failure is
//   "<url>: the handshake failed (<why>)"; tin run can only say "the server did not accept the WebSocket" there, this
//   host says why (refused, DNS, TLS, the status it answered, the accept key).
// - frames: the client's are masked (a fresh mask each); a ping is answered with a pong carrying its bytes, pongs are
//   dropped; a fragmented message is joined; text must be UTF-8 (across fragments too); a message over WSC_MAX closes
//   with 1009, anything else the RFC forbids with 1002 (1007 for text that is not UTF-8), and the connection has failed:
//   "<url>: closed with <code> (<why>)".
// - close: the server's close frame is answered with one carrying its code. The messages before it are still taken;
//   then a code other than 1000 or none (1005) is an error ("<url>: closed with <code> (<reason>)"), and so is a
//   connection that ends without a close frame ("<url>: closed with 1006"). close() sends 1000 and lets go at once.
// - limits: one message at most WSC_MAX (src/runtime.ts WS_MAX_MESSAGE); messages read ahead and not taken yet at most
//   WSC_QUEUE (past it the socket is not read, so the server is held back by TCP); a send waits while more than
//   WSC_SEND_MAX bytes are not out yet.

#define WSC_MAX (16u << 20)
#define WSC_QUEUE (64u << 20)
#define WSC_SEND_MAX (1u << 20)
enum { WSC_OPEN = 9, WSC_SEND = 10, WSC_RECV = 11 };
enum { W_CONNECT, W_TLS, W_REQUEST, W_HEAD, W_OPEN, W_DONE };

typedef struct {
  int phase, fd, tls;
  char* url;  // as the program gave it, for the messages
  char host[256], port[8];
  struct addrinfo *addrs, *next_addr;
#ifdef TIN_TLS
  mbedtls_ssl_context ssl;
  int ssl_ready;
#endif
  short want;       // the handshake waits for POLLIN / POLLOUT
  char accept[32];  // the Sec-WebSocket-Accept the server must answer
  int64_t deadline;
  int ms;
  unsigned char* out; size_t out_off, out_n, out_cap;   // to write: the request, then frames
  unsigned char* in; size_t in_off, in_n, in_cap;       // read, not parsed yet (the head, then frames)
  unsigned char* msg; size_t msg_n, msg_cap;            // a fragmented message so far
  int msg_op;       // its opcode (1 text, 2 binary), 0 = none open
  uint32_t utf8;    // the UTF-8 check of a text message so far (hub_utf8)
  unsigned char* q; size_t q_off, q_n, q_cap;           // whole messages: [op][length, 4 bytes LE][bytes]
  unsigned char* cur; size_t cur_n;                     // what the last recv took (th_wsc_data)
  int got_close, sent_close, ended;  // the server's close came / ours went / no more frames will be read
  size_t out_msg;   // where the last message ends in out (after it: pongs and our close)
  int lost;         // the connection broke before all of a message was written
  char* err;        // why it failed; NULL while fine and after a normal close
} Wsc;

static Wsc** wscs;  // by handle - 1; handles are never reused (a closed one is NULL)
static int wsc_n, wsc_cap, wsc_live;

static Wsc* wsc_get(int h) { return h >= 1 && h <= wsc_n ? wscs[h - 1] : NULL; }

static void wsc_set_err(Wsc* w, const char* fmt, ...) {
  if (w->err) return;  // the first reason stays
  char why[600];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(why, sizeof why, fmt, ap);
  va_end(ap);
  size_t n = strlen(w->url) + strlen(why) + 3;
  w->err = malloc(n);
  if (w->err) snprintf(w->err, n, "%s: %s", w->url, why);
}

// ── SHA-1 and base64, for the key and the accept check (a ws:// build has no Mbed TLS) ──

static void wsc_sha1(const unsigned char* p, size_t n, unsigned char out[20]) {
  uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
  unsigned char block[64];
  uint64_t bits = (uint64_t)n * 8;
  size_t total = ((n + 8) / 64 + 1) * 64;
  for (size_t off = 0; off < total; off += 64) {
    for (size_t i = 0; i < 64; i++) {
      size_t k = off + i;
      block[i] = k < n ? p[k] : k == n ? 0x80 : k >= total - 8 ? (unsigned char)(bits >> (8 * (total - 1 - k))) : 0;
    }
    uint32_t w[80];
    for (int i = 0; i < 16; i++) w[i] = (uint32_t)block[i * 4] << 24 | (uint32_t)block[i * 4 + 1] << 16 | (uint32_t)block[i * 4 + 2] << 8 | block[i * 4 + 3];
    for (int i = 16; i < 80; i++) { uint32_t x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = x << 1 | x >> 31; }
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
    for (int i = 0; i < 80; i++) {
      uint32_t f, k;
      if (i < 20) f = (b & c) | (~b & d), k = 0x5A827999;
      else if (i < 40) f = b ^ c ^ d, k = 0x6ED9EBA1;
      else if (i < 60) f = (b & c) | (b & d) | (c & d), k = 0x8F1BBCDC;
      else f = b ^ c ^ d, k = 0xCA62C1D6;
      uint32_t t = (a << 5 | a >> 27) + f + e + k + w[i];
      e = d, d = c, c = b << 30 | b >> 2, b = a, a = t;
    }
    h[0] += a, h[1] += b, h[2] += c, h[3] += d, h[4] += e;
  }
  for (int i = 0; i < 5; i++) out[i * 4] = (unsigned char)(h[i] >> 24), out[i * 4 + 1] = (unsigned char)(h[i] >> 16), out[i * 4 + 2] = (unsigned char)(h[i] >> 8), out[i * 4 + 3] = (unsigned char)h[i];
}

static void wsc_base64(const unsigned char* p, size_t n, char* out) {
  static const char T[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t o = 0;
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = (uint32_t)p[i] << 16 | (i + 1 < n ? (uint32_t)p[i + 1] << 8 : 0) | (i + 2 < n ? p[i + 2] : 0);
    out[o++] = T[v >> 18 & 63], out[o++] = T[v >> 12 & 63];
    out[o++] = i + 1 < n ? T[v >> 6 & 63] : '=';
    out[o++] = i + 2 < n ? T[v & 63] : '=';
  }
  out[o] = 0;
}

// ── the socket: raw or TLS (n > 0, 0 = would block, < 0 = ended or failed) ──

static int wsc_read(Wsc* w, unsigned char* p, size_t n) {
#ifdef TIN_TLS
  if (w->tls) {
    int r = mbedtls_ssl_read(&w->ssl, p, n);
    if (r > 0) return r;
    if (r == MBEDTLS_ERR_SSL_WANT_READ) { w->want = POLLIN; return 0; }
    if (r == MBEDTLS_ERR_SSL_WANT_WRITE) { w->want = POLLOUT; return 0; }
#ifdef MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET
    if (r == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET) return wsc_read(w, p, n);
#endif
    return -1;
  }
#endif
  ssize_t k = recv(w->fd, p, n, 0);
  if (k > 0) return (int)k;
  if (k < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) { w->want = POLLIN; return 0; }
  return -1;
}

static int wsc_write(Wsc* w, const unsigned char* p, size_t n) {
#ifdef TIN_TLS
  if (w->tls) {
    int r = mbedtls_ssl_write(&w->ssl, p, n);
    if (r > 0) return r;
    if (r == MBEDTLS_ERR_SSL_WANT_READ) { w->want = POLLIN; return 0; }
    if (r == MBEDTLS_ERR_SSL_WANT_WRITE) { w->want = POLLOUT; return 0; }
    return -1;
  }
#endif
  ssize_t k = send(w->fd, p, n, 0);
  if (k > 0) return (int)k;
  if (k < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) { w->want = POLLOUT; return 0; }
  return -1;
}

static void wsc_drop_socket(Wsc* w) {
#ifdef TIN_TLS
  if (w->ssl_ready) mbedtls_ssl_free(&w->ssl), w->ssl_ready = 0;
#endif
  if (w->fd >= 0) close(w->fd), w->fd = -1;
  if (w->addrs) freeaddrinfo(w->addrs), w->addrs = w->next_addr = NULL;
}

/** Write what is waiting, as far as the socket takes it now: 0, or -1 when the connection broke. */
static int wsc_flush(Wsc* w) {
  while (w->fd >= 0 && w->out_off < w->out_n) {
    int r = wsc_write(w, w->out + w->out_off, w->out_n - w->out_off);
    if (r == 0) break;
    if (r < 0) return w->lost |= w->out_off < w->out_msg, -1;
    w->out_off += (size_t)r;
  }
  if (w->out_off == w->out_n) w->out_off = w->out_n = w->out_msg = 0;
  else if (w->out_off > (1u << 16) && w->out_off * 2 > w->out_n) {
    memmove(w->out, w->out + w->out_off, w->out_n - w->out_off);
    w->out_msg -= w->out_off < w->out_msg ? w->out_off : w->out_msg;
    w->out_n -= w->out_off, w->out_off = 0;
  }
  return 0;
}

/** One masked frame (FIN set) at the end of what is to be written. */
static int wsc_frame_out(Wsc* w, int op, const unsigned char* d, size_t n) {
  if (hub_grow(&w->out, &w->out_cap, w->out_n + n + 14) < 0) return -1;
  unsigned char* p = w->out + w->out_n;
  size_t at = 0;
  p[at++] = (unsigned char)(0x80 | op);
  if (n < 126) p[at++] = (unsigned char)(0x80 | n);
  else if (n < 65536) p[at++] = 0x80 | 126, p[at++] = (unsigned char)(n >> 8), p[at++] = (unsigned char)n;
  else {
    p[at++] = 0x80 | 127;
    for (int i = 7; i >= 0; i--) p[at++] = (unsigned char)((uint64_t)n >> (8 * i));
  }
  unsigned char mask[4];
  th_random_fill(mask, 4);
  memcpy(p + at, mask, 4);
  at += 4;
  for (size_t i = 0; i < n; i++) p[at + i] = d[i] ^ mask[i & 3];
  w->out_n += at + n;
  return 0;
}

/** The server broke the protocol (or sent too much): close with code, and no more frames are read. */
static int wsc_violate(Wsc* w, int code, const char* why) {
  wsc_set_err(w, "closed with %d (%s)", code, why);
  if (!w->sent_close) {
    unsigned char c[2] = {(unsigned char)(code >> 8), (unsigned char)code};
    wsc_frame_out(w, 8, c, 2);
    w->sent_close = 1;
  }
  w->ended = 1;
  return 0;
}

static int wsc_queue(Wsc* w, int op, const unsigned char* d, size_t n) {
  if (w->q_off == w->q_n) w->q_off = w->q_n = 0;
  if (hub_grow(&w->q, &w->q_cap, w->q_n + n + 5) < 0) return wsc_violate(w, 1009, "out of memory for a message");
  unsigned char* p = w->q + w->q_n;
  p[0] = (unsigned char)op;
  p[1] = (unsigned char)n, p[2] = (unsigned char)(n >> 8), p[3] = (unsigned char)(n >> 16), p[4] = (unsigned char)(n >> 24);
  memcpy(p + 5, d, n);
  w->q_n += n + 5;
  return 1;
}

static int wsc_close_code_ok(int c) { return (c >= 1000 && c <= 1003) || (c >= 1007 && c <= 1011) || (c >= 3000 && c <= 4999); }

/** One frame from what was read: 1 when it was taken, 0 when more bytes are needed (or no more frames will be read). */
static int wsc_frame_in(Wsc* w) {
  size_t have = w->in_n - w->in_off;
  if (w->ended || have < 2) return 0;
  const unsigned char* p = w->in + w->in_off;
  int fin = p[0] & 0x80, op = p[0] & 15;
  if (p[0] & 0x70) return wsc_violate(w, 1002, "the server set a reserved bit");
  if (p[1] & 0x80) return wsc_violate(w, 1002, "the server masked a frame");
  uint64_t n = p[1] & 127;
  size_t at = 2;
  if (n == 126) {
    if (have < 4) return 0;
    n = (uint64_t)p[2] << 8 | p[3], at = 4;
  } else if (n == 127) {
    if (have < 10) return 0;
    n = 0;
    for (int i = 0; i < 8; i++) n = n << 8 | p[2 + i];
    at = 10;
  }
  int control = op >= 8;
  if (op != 0 && op != 1 && op != 2 && op != 8 && op != 9 && op != 10) return wsc_violate(w, 1002, "an unknown opcode");
  if (control && (!fin || n > 125)) return wsc_violate(w, 1002, "a control frame that is fragmented or over 125 bytes");
  if (!control && (op == 0) != (w->msg_op != 0)) return wsc_violate(w, 1002, op == 0 ? "a continuation with no message to continue" : "a new message inside a fragmented one");
  if (!control && w->msg_n + n > WSC_MAX) return wsc_violate(w, 1009, "a message over 16 MiB");
  if (have < at + n) {
    // the rest of a big frame: room for all of it, so the reads take it in
    if (w->in_off) memmove(w->in, w->in + w->in_off, have), w->in_n = have, w->in_off = 0;
    if (hub_grow(&w->in, &w->in_cap, at + (size_t)n) < 0) return wsc_violate(w, 1009, "out of memory for a message");
    return 0;
  }
  const unsigned char* d = p + at;
  size_t len = (size_t)n;
  w->in_off += at + len;
  if (op == 9) return wsc_frame_out(w, 10, d, len), 1;
  if (op == 10) return 1;
  if (op == 8) {
    w->got_close = 1;
    w->ended = 1;
    if (len == 1) return wsc_violate(w, 1002, "a close frame of one byte");
    int code = len >= 2 ? d[0] << 8 | d[1] : 1005;
    if (len >= 2 && !wsc_close_code_ok(code)) return wsc_violate(w, 1002, "a close code that may not be sent");
    if (len > 2 && hub_utf8(0, d + 2, len - 2) != 0) return wsc_violate(w, 1007, "a close reason that is not UTF-8");
    if (code != 1000 && code != 1005) {
      if (len > 2) wsc_set_err(w, "closed with %d (%.*s)", code, (int)(len - 2), (const char*)d + 2);
      else wsc_set_err(w, "closed with %d", code);
    }
    if (!w->sent_close) wsc_frame_out(w, 8, d, len >= 2 ? 2 : 0), w->sent_close = 1;
    return 1;
  }
  if (op) w->msg_op = op, w->utf8 = 0;
  if (w->msg_op == 1) {
    w->utf8 = hub_utf8(w->utf8, d, len);
    if (w->utf8 == 12 || (fin && w->utf8 != 0)) return wsc_violate(w, 1007, "text that is not UTF-8");
  }
  if (fin && w->msg_n == 0) {
    // a whole message in one frame: straight to the queue
    int k = w->msg_op;
    w->msg_op = 0;
    return wsc_queue(w, k, d, len);
  }
  if (hub_grow(&w->msg, &w->msg_cap, w->msg_n + len) < 0) return wsc_violate(w, 1009, "out of memory for a message");
  memcpy(w->msg + w->msg_n, d, len);
  w->msg_n += len;
  if (!fin) return 1;
  int k = w->msg_op;
  w->msg_op = 0;
  size_t mn = w->msg_n;
  w->msg_n = 0;
  return wsc_queue(w, k, w->msg, mn);
}

/** An open connection, as far as it goes now: what is to be written goes out, what came is read and parsed (pings
 *  answered, messages queued). 1 when something a waiting task could take came (a message, the close, the end). */
static int wsc_pump(Wsc* w) {
  if (w->phase != W_OPEN || w->fd < 0) return 0;
  int before = (int)(w->q_n - w->q_off) + w->ended * 7 + (w->err != NULL) * 13;
  if (wsc_flush(w) < 0) wsc_set_err(w, "closed with 1006"), w->ended = 1;
  for (;;) {
    while (wsc_frame_in(w)) {}
    if (w->ended || w->q_n - w->q_off >= WSC_QUEUE) break;
    if (w->in_off == w->in_n) w->in_off = w->in_n = 0;
    if (hub_grow(&w->in, &w->in_cap, w->in_n + 16384) < 0) break;
    int r = wsc_read(w, w->in + w->in_n, w->in_cap - w->in_n);
    if (r > 0) { w->in_n += (size_t)r; continue; }
    if (r == 0) break;
    // the connection ended without a close frame (RFC 6455 7.1.5: 1006)
    wsc_set_err(w, "closed with 1006");
    w->ended = 1;
    break;
  }
  if (w->in_off > (1u << 16) && w->in_off * 2 > w->in_n) {
    memmove(w->in, w->in + w->in_off, w->in_n - w->in_off);
    w->in_n -= w->in_off, w->in_off = 0;
  }
  if (wsc_flush(w) < 0) wsc_set_err(w, "closed with 1006"), w->ended = 1, w->out_off = w->out_n = 0;
  // the end: our close (or the server's echo) went out, so the socket goes; the queue stays for recv
  if (w->ended && w->out_off == w->out_n) wsc_drop_socket(w);
  int after = (int)(w->q_n - w->q_off) + w->ended * 7 + (w->err != NULL) * 13;
  return after != before;
}

// ── the handshake ────────────────────────────────────────────────────────

static int wsc_fail(Wsc* w, int h, const char* fmt, ...) {
  char why[480];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(why, sizeof why, fmt, ap);
  va_end(ap);
  wsc_set_err(w, "the handshake failed (%s)", why);
  wsc_drop_socket(w);
  w->phase = W_DONE, w->ended = 1;
  return -h;
}

static int wsc_connect_next(Wsc* w, int h) {
  while (w->next_addr) {
    struct addrinfo* a = w->next_addr;
    w->next_addr = a->ai_next;
    if (w->fd >= 0) close(w->fd);
    w->fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
    if (w->fd < 0) continue;
    set_nonblock(w->fd);
    int one = 1;
#ifdef SO_NOSIGPIPE
    setsockopt(w->fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
    setsockopt(w->fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    if (connect(w->fd, a->ai_addr, a->ai_addrlen) == 0 || errno == EINPROGRESS) {
      w->phase = W_CONNECT, w->want = POLLOUT;
      return 0;
    }
  }
  return wsc_fail(w, h, "connection refused by %s:%s", w->host, w->port);
}

/** Where the head ends ("\r\n\r\n" and past it), or 0 while it has not ended (memmem is not in C99). */
static size_t wsc_head_end(const unsigned char* p, size_t n) {
  for (size_t i = 3; i < n; i++)
    if (p[i] == '\n' && p[i - 1] == '\r' && p[i - 2] == '\n' && p[i - 3] == '\r') return i + 1;
  return 0;
}

/** The handshake as far as it goes now: h once open, -h when it failed, TCP_LATER. */
static int wsc_step(Wsc* w, int h) {
  for (;;) {
    if (w->phase == W_OPEN) return h;
    if (w->phase == W_DONE) return -h;
    if (th_clock_mono_ns() >= w->deadline) {
      double s = (double)(long long)((w->ms + 50) / 100) / 10;
      return wsc_fail(w, h, "no answer within %g s", s);
    }
    switch (w->phase) {
      case W_CONNECT: {
        struct pollfd q = {w->fd, POLLOUT, 0};
        if (poll(&q, 1, 0) == 0) { w->want = POLLOUT; return TCP_LATER; }
        int e = 0;
        socklen_t el = sizeof e;
        getsockopt(w->fd, SOL_SOCKET, SO_ERROR, &e, &el);
        if (e) {
          int r = wsc_connect_next(w, h);
          if (r < 0) return r;
          continue;
        }
        if (w->addrs) freeaddrinfo(w->addrs), w->addrs = w->next_addr = NULL;
        if (!w->tls) { w->phase = W_REQUEST; continue; }
#ifdef TIN_TLS
        int t = tls_init();
        if (t == -2) return wsc_fail(w, h, "no trusted root certificates found (set SSL_CERT_FILE to a PEM bundle)");
        if (t) return wsc_fail(w, h, "TLS setup failed");
        mbedtls_ssl_init(&w->ssl);
        w->ssl_ready = 1;
        if (mbedtls_ssl_setup(&w->ssl, &conf) || mbedtls_ssl_set_hostname(&w->ssl, w->host)) return wsc_fail(w, h, "TLS setup failed");
        mbedtls_ssl_set_bio(&w->ssl, &w->fd, net_send, net_recv, NULL);
        w->phase = W_TLS;
        continue;
#else
        return wsc_fail(w, h, "this executable was built without TLS");
#endif
      }
#ifdef TIN_TLS
      case W_TLS: {
        int r = mbedtls_ssl_handshake(&w->ssl);
        if (r == MBEDTLS_ERR_SSL_WANT_READ) { w->want = POLLIN; return TCP_LATER; }
        if (r == MBEDTLS_ERR_SSL_WANT_WRITE) { w->want = POLLOUT; return TCP_LATER; }
        if (r) {
          uint32_t f = mbedtls_ssl_get_verify_result(&w->ssl);
          if (f == (uint32_t)-1 || f == 0) return wsc_fail(w, h, "TLS handshake with %s failed", w->host);
          const char* why = f & MBEDTLS_X509_BADCERT_EXPIRED ? "it has expired" : f & MBEDTLS_X509_BADCERT_FUTURE ? "it is not valid yet" : f & MBEDTLS_X509_BADCERT_CN_MISMATCH ? "it is for a different host" : "its issuer is not trusted";
          return wsc_fail(w, h, "TLS certificate for %s is not trusted: %s", w->host, why);
        }
        w->phase = W_REQUEST;
        continue;
      }
#endif
      case W_REQUEST: {
        if (wsc_flush(w) < 0) return wsc_fail(w, h, "%s:%s closed the connection while it was asked to switch", w->host, w->port);
        if (w->out_n) return TCP_LATER;
        w->phase = W_HEAD, w->want = POLLIN;
        continue;
      }
      case W_HEAD: {
        size_t used;
        for (;;) {
          used = wsc_head_end(w->in, w->in_n);
          if (used) break;
          if (w->in_n > 64 * 1024) return wsc_fail(w, h, "%s sent more than 64 KB of headers", w->host);
          if (hub_grow(&w->in, &w->in_cap, w->in_n + 4096) < 0) return wsc_fail(w, h, "out of memory");
          int r = wsc_read(w, w->in + w->in_n, w->in_cap - w->in_n);
          if (r == 0) return TCP_LATER;
          if (r < 0) return wsc_fail(w, h, "%s closed the connection before answering", w->host);
          w->in_n += (size_t)r;
        }
        char* head = (char*)w->in;
        head[used - 2] = 0;
        char* nl = strstr(head, "\r\n");
        if (nl) *nl = 0;
        if (strncmp(head, "HTTP/", 5) != 0 || !strchr(head, ' ')) return wsc_fail(w, h, "%s did not answer with HTTP", w->host);
        const char* status = strchr(head, ' ') + 1;
        if (atoi(status) != 101) return wsc_fail(w, h, "the server answered %s, not 101 Switching Protocols", status);
        int upgrade = 0, connection = 0, accepted = 0;
        char extension[64] = "";
        for (char* line = nl ? nl + 2 : NULL; line && *line;) {
          char* e = strstr(line, "\r\n");
          if (e) *e = 0;
          char* colon = strchr(line, ':');
          if (colon) {
            *colon = 0;
            char* v = colon + 1;
            while (*v == ' ' || *v == '\t') v++;
            size_t vl = strlen(v);
            while (vl && (v[vl - 1] == ' ' || v[vl - 1] == '\t')) v[--vl] = 0;
            if (!strcasecmp(line, "upgrade")) upgrade = !strcasecmp(v, "websocket");
            else if (!strcasecmp(line, "connection")) connection = has_ci(v, "upgrade");
            else if (!strcasecmp(line, "sec-websocket-accept")) accepted = !strcmp(v, w->accept);
            else if (!strcasecmp(line, "sec-websocket-extensions") && vl) snprintf(extension, sizeof extension, "%s", v);
          }
          line = e ? e + 2 : NULL;
        }
        if (!upgrade || !connection) return wsc_fail(w, h, "the server answered 101 without Upgrade: websocket and Connection: Upgrade");
        if (!accepted) return wsc_fail(w, h, "the server's Sec-WebSocket-Accept is not the one for this key");
        if (*extension) return wsc_fail(w, h, "the server chose an extension that was not asked for (%s)", extension);
        // what came after the head is frames
        w->in_off = used;
        w->phase = W_OPEN;
        wsc_pump(w);
        return h;
      }
    }
  }
}

// the ports browsers and Node's fetch refuse (tinhost.c bad_ports), so a WebSocket is refused on both hosts too
static int wsc_bad_port(int p) {
  for (int i = 0; bad_ports[i]; i++)
    if (bad_ports[i] == p) return 1;
  return 0;
}

/** Start a WebSocket (ws://, wss://; http:// and https:// as tin run takes them) with "name: value\n" headers, giving
 *  the handshake ms. → h > 0, or -h with why in th_wsc_error. */
int th_wsc_open(const char* u, size_t un, const char* hd, size_t hn, int ms) {
  if (wsc_n == wsc_cap) {
    int c = wsc_cap ? wsc_cap * 2 : 16;
    Wsc** n = realloc(wscs, (size_t)c * sizeof(Wsc*));
    if (!n) return TH_IO;
    wscs = n, wsc_cap = c;
  }
  Wsc* w = calloc(1, sizeof(Wsc));
  if (!w) return TH_IO;
  w->url = malloc(un + 1);
  if (!w->url) return free(w), TH_IO;
  memcpy(w->url, u, un);
  w->url[un] = 0;
  w->fd = -1;
  w->ms = ms > 0 ? ms : 1;
  w->deadline = th_clock_mono_ns() + (int64_t)w->ms * 1000000;
  wscs[wsc_n++] = w;
  wsc_live++;
  int h = wsc_n;
  // scheme://host[:port][/path][?query] (the prelude refused other schemes and a #fragment)
  const char* rest;
  if (un > 6 && !strncasecmp(w->url, "wss://", 6)) w->tls = 1, rest = w->url + 6;
  else if (un > 5 && !strncasecmp(w->url, "ws://", 5)) rest = w->url + 5;
  else if (un > 8 && !strncasecmp(w->url, "https://", 8)) w->tls = 1, rest = w->url + 8;
  else if (un > 7 && !strncasecmp(w->url, "http://", 7)) rest = w->url + 7;
  else return wsc_set_err(w, "not a valid URL"), w->phase = W_DONE, -h;
  const char* slash = strpbrk(rest, "/?");
  size_t hostport = slash ? (size_t)(slash - rest) : strlen(rest);
  const char* at = memchr(rest, '@', hostport);
  if (at) hostport -= (size_t)(at + 1 - rest), rest = at + 1;
  const char* colon;
  size_t hl;
  if (rest[0] == '[') {
    const char* close = memchr(rest, ']', hostport);
    if (!close || (size_t)(close - rest - 1) >= sizeof w->host) return wsc_set_err(w, "not a valid URL"), w->phase = W_DONE, -h;
    hl = (size_t)(close - rest - 1);
    memcpy(w->host, rest + 1, hl);
    colon = close + 1 < rest + hostport && close[1] == ':' ? close + 1 : NULL;
    if (close + 1 < rest + hostport && !colon) return wsc_set_err(w, "not a valid URL"), w->phase = W_DONE, -h;
  } else {
    colon = memchr(rest, ':', hostport);
    hl = colon ? (size_t)(colon - rest) : hostport;
    if (hl >= sizeof w->host) return wsc_set_err(w, "not a valid URL"), w->phase = W_DONE, -h;
    memcpy(w->host, rest, hl);
  }
  w->host[hl] = 0;
  if (hl == 0) return wsc_set_err(w, "not a valid URL"), w->phase = W_DONE, -h;
  if (colon && colon + 1 < rest + hostport) {
    size_t pl = (size_t)(rest + hostport - colon - 1);
    if (pl >= sizeof w->port) return wsc_set_err(w, "not a valid URL"), w->phase = W_DONE, -h;
    memcpy(w->port, colon + 1, pl);
    w->port[pl] = 0;
    for (size_t i = 0; i < pl; i++)
      if (w->port[i] < '0' || w->port[i] > '9') return wsc_set_err(w, "not a valid URL"), w->phase = W_DONE, -h;
    if (atoi(w->port) > 65535) return wsc_set_err(w, "not a valid URL"), w->phase = W_DONE, -h;
  } else strcpy(w->port, w->tls ? "443" : "80");
  if (wsc_bad_port(atoi(w->port))) return wsc_fail(w, h, "port %s is blocked", w->port);
  const char* path = slash ? slash : "/";
  int v6 = strchr(w->host, ':') != NULL;
  // the request
  unsigned char raw[16];
  char key[32];
  th_random_fill(raw, 16);
  wsc_base64(raw, 16, key);
  char both[80];
  int bn = snprintf(both, sizeof both, "%s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", key);
  unsigned char digest[20];
  wsc_sha1((const unsigned char*)both, (size_t)bn, digest);
  wsc_base64(digest, 20, w->accept);
  size_t cap = 400 + strlen(path) + strlen(w->host) + hn * 2;
  if (hub_grow(&w->out, &w->out_cap, cap) < 0) return wsc_fail(w, h, "out of memory");
  int n = snprintf((char*)w->out, cap, "GET %s%s HTTP/1.1\r\nHost: %s%s%s%s%s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n",
                   path[0] == '?' ? "/" : "", path, v6 ? "[" : "", w->host, v6 ? "]" : "", colon && colon + 1 < rest + hostport ? ":" : "", colon && colon + 1 < rest + hostport ? w->port : "", key);
  int agent = 0;
  static const char* ours[] = {"host:", "upgrade:", "connection:", "sec-websocket-key:", "sec-websocket-version:"};
  for (size_t i = 0; i < hn;) {
    size_t j = i;
    while (j < hn && hd[j] != '\n') j++;
    int skip = j == i;
    for (int k = 0; k < 5 && !skip; k++) skip = j - i >= strlen(ours[k]) && !strncasecmp(hd + i, ours[k], strlen(ours[k]));
    if (j - i >= 11 && !strncasecmp(hd + i, "user-agent:", 11)) agent = 1;
    if (!skip) {
      memcpy(w->out + n, hd + i, j - i);
      n += (int)(j - i);
      w->out[n++] = '\r', w->out[n++] = '\n';
    }
    i = j + 1;
  }
  if (!agent) n += snprintf((char*)w->out + n, cap - (size_t)n, "User-Agent: tin\r\n");
  w->out[n++] = '\r', w->out[n++] = '\n';
  w->out_n = (size_t)n;
  struct addrinfo hints = {0};
  hints.ai_family = AF_UNSPEC, hints.ai_socktype = SOCK_STREAM;
  if (getaddrinfo(w->host, w->port, &hints, &w->addrs) != 0 || !w->addrs) return wsc_fail(w, h, "cannot resolve host '%s'", w->host);
  w->next_addr = w->addrs;
  int r = wsc_connect_next(w, h);
  return r < 0 ? r : h;
}

/** Queue one frame (op 1 text, 2 binary): 0, or -1 when the connection is not open (th_wsc_error says why). */
int th_wsc_send(int h, int op, const unsigned char* d, size_t n) {
  Wsc* w = wsc_get(h);
  if (!w || w->phase != W_OPEN || w->ended || w->sent_close || w->fd < 0) return -1;
  if (wsc_frame_out(w, op == 2 ? 2 : 1, d, n) < 0) return -1;
  w->out_msg = w->out_n;
  return 0;
}

int th_wsc_data(int h) {
  Wsc* w = wsc_get(h);
  return w && w->cur ? th_set_result(w->cur, w->cur_n) : th_set_result("", 0);
}

/** Why it failed: "" while it is fine, after a normal close and after close(); "no such WebSocket" for a handle never given. */
int th_wsc_error(int h) {
  if (h < 0) h = -h;
  if (h < 1 || h > wsc_n) return th_set_result("no such WebSocket", 17);
  Wsc* w = wscs[h - 1];
  return w && w->err ? th_set_result(w->err, strlen(w->err)) : th_set_result("", 0);
}

static void wsc_free(int h) {
  Wsc* w = wsc_get(h);
  if (!w) return;
  wsc_drop_socket(w);
  free(w->url), free(w->out), free(w->in), free(w->msg), free(w->q), free(w->cur), free(w->err);
  free(w);
  wscs[h - 1] = NULL;
  wsc_live--;
}

/** close(): a close frame (1000) when it is open, then the connection goes at once. */
void th_wsc_close(int h) {
  Wsc* w = wsc_get(h);
  if (!w) return;
  if (w->phase == W_OPEN && !w->sent_close && !w->ended && w->fd >= 0) {
    unsigned char c[2] = {0x03, 0xe8};
    w->out_off = w->out_n = 0;  // what was not sent yet goes with it, as for tin run's close
    wsc_frame_out(w, 8, c, 2);
    wsc_flush(w);
#ifdef TIN_TLS
    if (w->tls && w->ssl_ready) mbedtls_ssl_close_notify(&w->ssl);
#endif
  }
  wsc_free(h);
}

/** A task's wait (th_tcp_try kinds WSC_OPEN, WSC_SEND, WSC_RECV): its answer, or TCP_LATER. */
static int wsc_try(int kind, int h) {
  Wsc* w = wsc_get(h);
  if (!w) return -1;
  switch (kind) {
    case WSC_OPEN: return wsc_step(w, h);
    case WSC_SEND:
      wsc_pump(w);
      // the server's close may have come in the meantime: that is for recv to say, what went out went out
      if (w->lost) return -1;
      return w->out_n - w->out_off > WSC_SEND_MAX && w->fd >= 0 ? TCP_LATER : 0;
    case WSC_RECV: {
      wsc_pump(w);
      if (w->q_off < w->q_n) {
        unsigned char* p = w->q + w->q_off;
        size_t n = (size_t)p[1] | (size_t)p[2] << 8 | (size_t)p[3] << 16 | (size_t)p[4] << 24;
        free(w->cur);
        w->cur = malloc(n ? n : 1);
        w->cur_n = w->cur ? n : 0;
        if (w->cur) memcpy(w->cur, p + 5, n);
        w->q_off += n + 5;
        if (w->q_off == w->q_n) w->q_off = w->q_n = 0;
        else if (w->q_off > (1u << 20) && w->q_off * 2 > w->q_n) {
          memmove(w->q, w->q + w->q_off, w->q_n - w->q_off);
          w->q_n -= w->q_off, w->q_off = 0;
        }
        return p[0] == 1 ? 1 : 2;
      }
      if (w->ended || w->phase != W_OPEN) return w->err ? -1 : 0;
      return TCP_LATER;
    }
  }
  return -1;
}

/** For th_hub_wait (by way of tcp_pollfds): the sockets to poll, after taking in what each has (so a ping is answered
 *  while the program does other things); a connection with news for a waiting task makes the poll not wait. */
static int wsc_pollfds(struct pollfd* q, int* who, int m, int64_t* next) {
  int64_t now = th_clock_mono_ns();
  for (int i = 0; i < wsc_n; i++) {
    Wsc* w = wscs[i];
    if (!w || w->fd < 0) continue;
    short ev = 0;
    if (w->phase == W_OPEN) {
      if (wsc_pump(w) && (*next < 0 || now < *next)) *next = now;
      if (w->fd < 0) continue;
      if (!w->ended && w->q_n - w->q_off < WSC_QUEUE) ev |= POLLIN;
      if (w->out_off < w->out_n) ev |= POLLOUT;
    } else if (w->phase < W_OPEN) {
      ev = w->want ? w->want : POLLOUT;
      if (*next < 0 || w->deadline < *next) *next = w->deadline;
    }
    if (!ev) continue;
    q[m].fd = w->fd, q[m].events = ev, q[m].revents = 0, who[m++] = -2;
  }
  return m;
}
static int wsc_count_fds(void) { return wsc_live; }

/** a server worker between two requests: the request's WebSockets go, as its process exit did */
static void wsc_reset(void) {
  for (int h = 1; h <= wsc_n; h++) wsc_free(h);
  wsc_n = 0;
}
