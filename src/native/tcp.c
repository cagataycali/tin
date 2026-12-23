// std TCP for native executables (tcpConnect / tcpListen): nonblocking sockets. Every operation is
// tried at once (th_tcp_try: an answer, or TCP_LATER); the shim's scheduler waits for the next one to be possible in
// th_hub_wait, which polls these sockets with the hub's (src/native/hub.c). The Err texts are src/net-errors.ts
// socketErrorText's. Included by tinhost.c.

#define TCP_LATER (-2)
enum { TCP_CONNECT = 3, TCP_ACCEPT = 4, TCP_READ = 5, TCP_LINE = 6, TCP_WRITE = 7 };

typedef struct {
  int used, fd, listening, connecting, eof;
  char err[256];
  char host[256];
  int port;
  char remote[80];
  unsigned char* in;  // read ahead, at most 1 MiB (then the socket is not read)
  size_t in_n, in_cap;
  unsigned char* out;  // waiting to be written
  size_t out_off, out_n, out_cap;
  int timeout_ms;
  int64_t deadline;  // of the operation in progress (0: none)
  int pending;       // a connection accepted by a listener and not taken yet (fd), -1 none
  int want;          // read(max): max
  unsigned char* cur;  // what the last read / line took (th_tcp_data), kept per connection
  size_t cur_n;
} TcpS;

static TcpS* tcps;
static int tcp_n, tcp_cap;
static int tcp_nopen;

static TcpS* tcp_get(int h) { return h >= 1 && h <= tcp_n && tcps[h - 1].used ? &tcps[h - 1] : NULL; }

static int tcp_new(void) {
  int i = -1;
  for (int k = 0; k < tcp_n; k++)
    if (!tcps[k].used) { i = k; break; }
  if (i < 0) {
    if (tcp_n == tcp_cap) {
      int c = tcp_cap ? tcp_cap * 2 : 16;
      TcpS* n = realloc(tcps, (size_t)c * sizeof(TcpS));
      if (!n) return -1;
      tcps = n, tcp_cap = c;
    }
    i = tcp_n++;
  }
  memset(&tcps[i], 0, sizeof(TcpS));
  tcps[i].used = 1, tcps[i].fd = -1, tcps[i].pending = -1;
  tcp_nopen++;
  return i + 1;
}

static void tcp_errno(TcpS* t, int e) {
  const char* h = t->host;
  int p = t->port;
  if (e == ECONNREFUSED) snprintf(t->err, sizeof t->err, "connection refused by %.180s:%d", h, p);
  else if (e == EADDRINUSE) snprintf(t->err, sizeof t->err, "port %d is already in use", p);
  else if (e == EACCES) snprintf(t->err, sizeof t->err, "not allowed to listen on port %d", p);
  else if (e == ECONNRESET) snprintf(t->err, sizeof t->err, "%.180s:%d reset the connection", h, p);
  else if (e == EPIPE) snprintf(t->err, sizeof t->err, "%.180s:%d closed the connection", h, p);
  else if (e == ETIMEDOUT) snprintf(t->err, sizeof t->err, "timed out");
  else snprintf(t->err, sizeof t->err, "%s", strerror(e));
}

static void tcp_remote_of(TcpS* t) {
  struct sockaddr_storage ss;
  socklen_t sl = sizeof ss;
  char ip[64] = "";
  int port = 0;
  if (getpeername(t->fd, (struct sockaddr*)&ss, &sl) == 0) {
    if (ss.ss_family == AF_INET) {
      struct sockaddr_in* a = (struct sockaddr_in*)&ss;
      inet_ntop(AF_INET, &a->sin_addr, ip, sizeof ip), port = ntohs(a->sin_port);
    } else if (ss.ss_family == AF_INET6) {
      struct sockaddr_in6* a = (struct sockaddr_in6*)&ss;
      inet_ntop(AF_INET6, &a->sin6_addr, ip, sizeof ip), port = ntohs(a->sin6_port);
      if (strncmp(ip, "::ffff:", 7) == 0) memmove(ip, ip + 7, strlen(ip + 7) + 1);
    }
  }
  snprintf(t->remote, sizeof t->remote, "%s:%d", ip, port);
}

/** Start a connection (DNS is blocking, as for fetch). → h > 0, or -h with the reason in tcp_error. */
int th_tcp_connect(const char* host, size_t hn, int port, int ms) {
  int h = tcp_new();
  if (h < 0) return TH_IO;
  TcpS* t = tcp_get(h);
  snprintf(t->host, sizeof t->host, "%.*s", (int)hn, host);
  t->port = port;
  struct addrinfo hints = {0}, *res = NULL;
  hints.ai_family = AF_UNSPEC, hints.ai_socktype = SOCK_STREAM;
  char ps[16];
  snprintf(ps, sizeof ps, "%d", port);
  if (getaddrinfo(t->host, ps, &hints, &res) != 0 || !res) {
    snprintf(t->err, sizeof t->err, "cannot resolve host '%.180s'", t->host);
    return -h;
  }
  t->fd = socket(res->ai_family, SOCK_STREAM, 0);
  if (t->fd < 0) { tcp_errno(t, errno); freeaddrinfo(res); return -h; }
  set_nonblock(t->fd);
  int one = 1;
  setsockopt(t->fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
#ifdef SO_NOSIGPIPE
  setsockopt(t->fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
  int r = connect(t->fd, res->ai_addr, res->ai_addrlen);
  freeaddrinfo(res);
  if (r < 0 && errno != EINPROGRESS) { tcp_errno(t, errno); return -h; }
  t->connecting = r < 0;
  t->deadline = th_clock_mono_ns() + (int64_t)ms * 1000000;
  if (!t->connecting) tcp_remote_of(t);
  return h;
}

int th_tcp_listen(const char* addr, size_t an, int port) {
  int h = tcp_new();
  if (h < 0) return TH_IO;
  TcpS* t = tcp_get(h);
  snprintf(t->host, sizeof t->host, "%.*s", (int)an, addr);
  t->port = port;
  struct addrinfo hints = {0}, *res = NULL;
  hints.ai_family = AF_UNSPEC, hints.ai_socktype = SOCK_STREAM, hints.ai_flags = AI_PASSIVE | AI_NUMERICHOST;
  char ps[16];
  snprintf(ps, sizeof ps, "%d", port);
  if (getaddrinfo(t->host, ps, &hints, &res) != 0 || !res) {
    snprintf(t->err, sizeof t->err, "'%.180s' is not an address to listen on (a number like 127.0.0.1, 0.0.0.0 or ::)", t->host);
    return -h;
  }
  t->fd = socket(res->ai_family, SOCK_STREAM, 0);
  int one = 1;
  if (t->fd >= 0) setsockopt(t->fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  if (t->fd < 0 || bind(t->fd, res->ai_addr, res->ai_addrlen) < 0 || listen(t->fd, 512) < 0) {
    tcp_errno(t, errno);
    freeaddrinfo(res);
    return -h;
  }
  freeaddrinfo(res);
  set_nonblock(t->fd);
  t->listening = 1;
  struct sockaddr_storage ss;
  socklen_t sl = sizeof ss;
  if (getsockname(t->fd, (struct sockaddr*)&ss, &sl) == 0)
    t->port = ntohs(ss.ss_family == AF_INET6 ? ((struct sockaddr_in6*)&ss)->sin6_port : ((struct sockaddr_in*)&ss)->sin_port);
  return h;
}

int th_tcp_port(int h) { TcpS* t = tcp_get(h); return t ? t->port : 0; }
int th_tcp_remote(int h) { TcpS* t = tcp_get(h); return t ? th_set_result(t->remote, strlen(t->remote)) : th_set_result("", 0); }
int th_tcp_error(int h) {
  TcpS* t = tcp_get(h);
  const char* e = t && t->err[0] ? t->err : "the connection failed";
  return th_set_result(e, strlen(e));
}
void th_tcp_timeout(int h, int ms) { TcpS* t = tcp_get(h); if (t) t->timeout_ms = ms; }

void th_tcp_close(int h) {
  TcpS* t = tcp_get(h);
  if (!t) return;
  if (t->fd >= 0) close(t->fd);
  if (t->pending >= 0) close(t->pending);
  free(t->in), free(t->out), free(t->cur);
  memset(t, 0, sizeof *t);
  tcp_nopen--;
}

/** Fill the read-ahead buffer from the socket (no wait). */
static void tcp_fill(TcpS* t) {
  while (!t->eof && t->in_n < (1u << 20)) {
    if (hub_grow(&t->in, &t->in_cap, t->in_n + 16384) < 0) return;
    ssize_t r = read(t->fd, t->in + t->in_n, 16384);
    if (r > 0) { t->in_n += (size_t)r; continue; }
    if (r == 0) { t->eof = 1; return; }
    if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return;
    tcp_errno(t, errno);
    t->eof = 1;
    return;
  }
}

/** Keep n bytes from p as the connection's current data (th_tcp_data). */
static void tcp_keep(TcpS* t, const unsigned char* p, size_t n) {
  free(t->cur);
  t->cur = malloc(n ? n : 1);
  if (t->cur) memcpy(t->cur, p, n);
  t->cur_n = t->cur ? n : 0;
}
int th_tcp_data(int h) { TcpS* t = tcp_get(h); return t && t->cur ? th_set_result(t->cur, t->cur_n) : th_set_result("", 0); }
void th_tcp_want(int h, int max) { TcpS* t = tcp_get(h); if (t) t->want = max; }

static void tcp_take(TcpS* t, size_t n) {
  memmove(t->in, t->in + n, t->in_n - n);
  t->in_n -= n;
}

/** The operation's deadline: started at the first try (timeout set by c.timeout), 0 = none. */
static int tcp_late(TcpS* t) {
  if (t->timeout_ms <= 0) return 0;
  int64_t now = th_clock_mono_ns();
  if (!t->deadline) t->deadline = now + (int64_t)t->timeout_ms * 1000000;
  if (now < t->deadline) return 0;
  snprintf(t->err, sizeof t->err, "timed out");
  return 1;
}

/** Try operation kind on h now: its answer (the result buffer holds data), or TCP_LATER. */
static int udp_try(int h);
// std wsConnect (src/native/wsc.c, included after this file): its waits are kinds 9..11 here, its sockets polled with these
static int wsc_try(int kind, int h);
static int wsc_pollfds(struct pollfd* q, int* who, int m, int64_t* next);
static int wsc_count_fds(void);
static void wsc_reset(void);
int th_tcp_try(int kind, int h, int arg) {
  if (kind == 8) return udp_try(h);
  if (kind == 12 || kind == 13) return http_try(kind, h);  // an outgoing HTTP request (tinhost.c)
  if (kind >= 9 && kind <= 11) return wsc_try(kind, h);
  TcpS* t = tcp_get(h);
  if (!t) return -1;
  switch (kind) {
    case TCP_CONNECT: {
      if (t->fd < 0) return -h;
      if (!t->connecting) return t->deadline = 0, h;
      struct pollfd q = {t->fd, POLLOUT, 0};
      if (poll(&q, 1, 0) > 0) {
        int e = 0;
        socklen_t el = sizeof e;
        getsockopt(t->fd, SOL_SOCKET, SO_ERROR, &e, &el);
        if (e) { tcp_errno(t, e); return -h; }
        t->connecting = 0, t->deadline = 0;
        tcp_remote_of(t);
        return h;
      }
      if (th_clock_mono_ns() >= t->deadline) { snprintf(t->err, sizeof t->err, "connecting to %.200s:%d timed out", t->host, t->port); return -h; }
      return TCP_LATER;
    }
    case TCP_ACCEPT: {
      if (!t->listening) { snprintf(t->err, sizeof t->err, "the listener is closed"); return -h; }
      int fd = accept(t->fd, NULL, NULL);
      if (fd < 0) return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR || errno == ECONNABORTED ? TCP_LATER : (tcp_errno(t, errno), -h);
      int c = tcp_new();
      t = tcp_get(h);  // tcp_new may have moved the table
      TcpS* n = tcp_get(c);
      n->fd = fd;
      set_nonblock(fd);
      int one = 1;
      setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
#ifdef SO_NOSIGPIPE
      setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
      tcp_remote_of(n);
      char* colon = strrchr(n->remote, ':');
      snprintf(n->host, sizeof n->host, "%.*s", colon ? (int)(colon - n->remote) : (int)strlen(n->remote), n->remote);
      n->port = colon ? atoi(colon + 1) : 0;
      return c;
    }
    case TCP_READ: {
      tcp_fill(t);
      if (t->in_n) {
        int want = arg > 0 ? arg : t->want;
        size_t n = want < 1 ? 1 : (size_t)want;
        if (n > t->in_n) n = t->in_n;
        tcp_keep(t, t->in, n);
        tcp_take(t, n);
        t->deadline = 0;
        return 1;
      }
      if (t->eof) return t->deadline = 0, t->err[0] ? -1 : 0;
      return tcp_late(t) ? (t->deadline = 0, -1) : TCP_LATER;
    }
    case TCP_LINE: {
      tcp_fill(t);
      unsigned char* nl = t->in_n ? memchr(t->in, '\n', t->in_n) : NULL;
      if (!nl && t->in_n >= (1u << 20)) { snprintf(t->err, sizeof t->err, "a line over 1 MiB"); t->deadline = 0; return -1; }
      if (!nl && !t->eof) return tcp_late(t) ? (t->deadline = 0, -1) : TCP_LATER;
      t->deadline = 0;
      if (!nl && !t->in_n) return t->err[0] ? -1 : 0;
      size_t end = nl ? (size_t)(nl - t->in) : t->in_n;
      size_t take = nl ? end + 1 : end;
      size_t len = end > 0 && t->in[end - 1] == '\r' ? end - 1 : end;
      if (hub_utf8(0, t->in, len) != 0) { snprintf(t->err, sizeof t->err, "a line that is not UTF-8 (read bytes with read())"); tcp_take(t, take); return -1; }
      tcp_keep(t, t->in, len);
      tcp_take(t, take);
      return 1;
    }
    case TCP_WRITE: {
      while (t->out_off < t->out_n) {
        ssize_t w = write(t->fd, t->out + t->out_off, t->out_n - t->out_off);
        if (w > 0) { t->out_off += (size_t)w; continue; }
        if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return tcp_late(t) ? (t->deadline = 0, t->out_off = t->out_n = 0, -1) : TCP_LATER;
        tcp_errno(t, w < 0 ? errno : EPIPE);
        t->out_off = t->out_n = 0, t->deadline = 0;
        return -1;
      }
      t->out_off = t->out_n = 0, t->deadline = 0;
      return 0;
    }
  }
  return -1;
}

/** Queue bytes for TCP_WRITE (the write then goes out as the socket takes it). */
int th_tcp_write(int h, const unsigned char* d, size_t n) {
  TcpS* t = tcp_get(h);
  if (!t || t->fd < 0) return -1;
  if (t->eof && t->err[0]) return -1;
  if (hub_grow(&t->out, &t->out_cap, t->out_n + n) < 0) return -1;
  memcpy(t->out + t->out_n, d, n);
  t->out_n += n;
  return 0;
}


// ── UDP (std udpBind) and DNS (std resolve) ──────────────────────────────
#define UDP_RECV 8

typedef struct {
  int used, fd, port;
  char err[256];
  char host[256];
  int timeout_ms;
  int64_t deadline;
  unsigned char* cur;  // the datagram recvFrom took last
  size_t cur_n;
  char from[64];
  int from_port;
} UdpS;

static UdpS* udps;
static int udp_n, udp_cap;

static UdpS* udp_get(int h) { return h >= 1 && h <= udp_n && udps[h - 1].used ? &udps[h - 1] : NULL; }

int th_udp_bind(const char* addr, size_t an, int port) {
  int i = -1;
  for (int k = 0; k < udp_n; k++)
    if (!udps[k].used) { i = k; break; }
  if (i < 0) {
    if (udp_n == udp_cap) {
      int c = udp_cap ? udp_cap * 2 : 8;
      UdpS* n = realloc(udps, (size_t)c * sizeof(UdpS));
      if (!n) return TH_IO;
      udps = n, udp_cap = c;
    }
    i = udp_n++;
  }
  UdpS* u = &udps[i];
  memset(u, 0, sizeof *u);
  u->used = 1, u->fd = -1;
  int h = i + 1;
  snprintf(u->host, sizeof u->host, "%.*s", (int)an, addr);
  u->port = port;
  struct addrinfo hints = {0}, *res = NULL;
  hints.ai_family = AF_UNSPEC, hints.ai_socktype = SOCK_DGRAM, hints.ai_flags = AI_PASSIVE | AI_NUMERICHOST;
  char ps[16];
  snprintf(ps, sizeof ps, "%d", port);
  if (getaddrinfo(u->host, ps, &hints, &res) != 0 || !res) {
    snprintf(u->err, sizeof u->err, "'%.180s' is not an address to listen on (a number like 127.0.0.1, 0.0.0.0 or ::)", u->host);
    return -h;
  }
  u->fd = socket(res->ai_family, SOCK_DGRAM, 0);
  if (u->fd < 0 || bind(u->fd, res->ai_addr, res->ai_addrlen) < 0) {
    int e = errno;
    if (e == EADDRINUSE) snprintf(u->err, sizeof u->err, "port %d is already in use", port);
    else if (e == EACCES) snprintf(u->err, sizeof u->err, "not allowed to listen on port %d", port);
    else snprintf(u->err, sizeof u->err, "%s", strerror(e));
    freeaddrinfo(res);
    return -h;
  }
  freeaddrinfo(res);
  set_nonblock(u->fd);
  struct sockaddr_storage ss;
  socklen_t sl = sizeof ss;
  if (getsockname(u->fd, (struct sockaddr*)&ss, &sl) == 0)
    u->port = ntohs(ss.ss_family == AF_INET6 ? ((struct sockaddr_in6*)&ss)->sin6_port : ((struct sockaddr_in*)&ss)->sin_port);
  return h;
}

int th_udp_port(int h) { UdpS* u = udp_get(h); return u ? u->port : 0; }

/** Send one datagram now (UDP does not wait for the other side): 0, or < 0 with why in udp_error. */
int th_udp_send(int h, const char* host, size_t hn, int port, const unsigned char* d, size_t n) {
  UdpS* u = udp_get(h);
  if (!u || u->fd < 0) return -1;
  char hs[256], ps[16];
  snprintf(hs, sizeof hs, "%.*s", (int)hn, host);
  snprintf(ps, sizeof ps, "%d", port);
  struct addrinfo hints = {0}, *res = NULL;
  struct sockaddr_storage ss;
  socklen_t sl = sizeof ss;
  getsockname(u->fd, (struct sockaddr*)&ss, &sl);
  hints.ai_family = ss.ss_family, hints.ai_socktype = SOCK_DGRAM;
  if (getaddrinfo(hs, ps, &hints, &res) != 0 || !res) {
    snprintf(u->err, sizeof u->err, "cannot resolve host '%.200s'", hs);
    return -1;
  }
  ssize_t w = sendto(u->fd, d, n, 0, res->ai_addr, res->ai_addrlen);
  freeaddrinfo(res);
  if (w < 0) { snprintf(u->err, sizeof u->err, "%s", strerror(errno)); return -1; }
  return 0;
}

/** recvFrom: 1 with the datagram kept (udp_data / udp_from), -1 with why, TCP_LATER. */
static int udp_try(int h) {
  UdpS* u = udp_get(h);
  if (!u || u->fd < 0) return -1;
  unsigned char buf[65536];
  struct sockaddr_storage ss;
  socklen_t sl = sizeof ss;
  ssize_t r = recvfrom(u->fd, buf, sizeof buf, 0, (struct sockaddr*)&ss, &sl);
  if (r >= 0) {
    free(u->cur);
    u->cur = malloc(r ? (size_t)r : 1);
    if (u->cur) memcpy(u->cur, buf, (size_t)r);
    u->cur_n = u->cur ? (size_t)r : 0;
    char ip[64] = "";
    if (ss.ss_family == AF_INET) inet_ntop(AF_INET, &((struct sockaddr_in*)&ss)->sin_addr, ip, sizeof ip), u->from_port = ntohs(((struct sockaddr_in*)&ss)->sin_port);
    else if (ss.ss_family == AF_INET6) {
      inet_ntop(AF_INET6, &((struct sockaddr_in6*)&ss)->sin6_addr, ip, sizeof ip), u->from_port = ntohs(((struct sockaddr_in6*)&ss)->sin6_port);
      if (strncmp(ip, "::ffff:", 7) == 0) memmove(ip, ip + 7, strlen(ip + 7) + 1);
    }
    snprintf(u->from, sizeof u->from, "%s", ip);
    u->deadline = 0;
    return 1;
  }
  if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) { snprintf(u->err, sizeof u->err, "%s", strerror(errno)); return -1; }
  if (u->timeout_ms > 0) {
    int64_t now = th_clock_mono_ns();
    if (!u->deadline) u->deadline = now + (int64_t)u->timeout_ms * 1000000;
    if (now >= u->deadline) { u->deadline = 0; snprintf(u->err, sizeof u->err, "timed out"); return -1; }
  }
  return TCP_LATER;
}

int th_udp_data(int h) { UdpS* u = udp_get(h); return u && u->cur ? th_set_result(u->cur, u->cur_n) : th_set_result("", 0); }
int th_udp_from(int h) { UdpS* u = udp_get(h); return u ? th_set_result(u->from, strlen(u->from)) : th_set_result("", 0); }
int th_udp_from_port(int h) { UdpS* u = udp_get(h); return u ? u->from_port : 0; }
int th_udp_error(int h) {
  UdpS* u = udp_get(h);
  const char* e = u && u->err[0] ? u->err : "the socket failed";
  return th_set_result(e, strlen(e));
}
void th_udp_timeout(int h, int ms) { UdpS* u = udp_get(h); if (u) u->timeout_ms = ms; }
void th_udp_close(int h) {
  UdpS* u = udp_get(h);
  if (!u) return;
  if (u->fd >= 0) close(u->fd);
  free(u->cur);
  memset(u, 0, sizeof *u);
}

/** resolve(host): "+" and the addresses one per line, or "-" and why, in the result buffer. (DNS waits, as for fetch.) */
int th_dns_resolve(const char* host, size_t hn) {
  char hs[256];
  snprintf(hs, sizeof hs, "%.*s", (int)hn, host);
  struct addrinfo hints = {0}, *res = NULL;
  hints.ai_family = AF_UNSPEC, hints.ai_socktype = SOCK_STREAM;
  if (getaddrinfo(hs, NULL, &hints, &res) != 0 || !res) {
    char m[300];
    int l = snprintf(m, sizeof m, "-cannot resolve host '%s'", hs);
    return th_set_result(m, (size_t)l);
  }
  char out[4096];
  size_t on = 0;
  out[on++] = '+';
  for (struct addrinfo* a = res; a && on < sizeof out - 64; a = a->ai_next) {
    char ip[64] = "";
    if (a->ai_family == AF_INET) inet_ntop(AF_INET, &((struct sockaddr_in*)a->ai_addr)->sin_addr, ip, sizeof ip);
    else if (a->ai_family == AF_INET6) inet_ntop(AF_INET6, &((struct sockaddr_in6*)a->ai_addr)->sin6_addr, ip, sizeof ip);
    else continue;
    // one line per address (getaddrinfo repeats each per socket type)
    out[on] = 0;
    char probe[70];
    snprintf(probe, sizeof probe, "\n%s\n", ip);
    char hay[4200];
    snprintf(hay, sizeof hay, "\n%s\n", out + 1);
    if (strstr(hay, probe)) continue;
    on += (size_t)snprintf(out + on, sizeof out - on, "%s%s", on > 1 ? "\n" : "", ip);
  }
  freeaddrinfo(res);
  return th_set_result(out, on);
}

/** For th_hub_wait: the sockets to poll, and the nearest deadline. */
static int tcp_pollfds(struct pollfd* q, int* who, int m, int64_t* next) {
  for (int i = 0; i < tcp_n; i++) {
    TcpS* t = &tcps[i];
    if (!t->used || t->fd < 0) continue;
    short ev = 0;
    if (t->listening) ev = POLLIN;
    else if (t->connecting || t->out_off < t->out_n) ev = POLLOUT;
    if (!t->listening && !t->connecting && !t->eof && t->in_n < (1u << 20)) ev |= POLLIN;
    if (!ev) continue;
    q[m].fd = t->fd, q[m].events = ev, q[m].revents = 0, who[m++] = -2 - i;
    if (t->deadline && (*next < 0 || t->deadline < *next)) *next = t->deadline;
  }
  for (int i = 0; i < udp_n; i++) {
    UdpS* u = &udps[i];
    if (!u->used || u->fd < 0) continue;
    q[m].fd = u->fd, q[m].events = POLLIN, q[m].revents = 0, who[m++] = -2;
    if (u->deadline && (*next < 0 || u->deadline < *next)) *next = u->deadline;
  }
  return wsc_pollfds(q, who, m, next);
}
static int tcp_count_fds(void) { return tcp_nopen + udp_n + wsc_count_fds(); }

/** a server worker between two requests: every TCP/UDP socket the request opened goes, as its process exit did */
static void th_tcp_reset(void) {
  for (int h = 1; h <= tcp_n; h++) th_tcp_close(h);
  for (int h = 1; h <= udp_n; h++) th_udp_close(h);
  wsc_reset();
}
