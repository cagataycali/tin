// The WebSocket hub of a native server: every connection of the
// server's `ws "/p" { open/message/close }` routes, in one process, without threads. Included by tinhost.c.
//
// The same protocol rules as tin serve (src/serve-node.ts nodeSocket) and the same queues as src/ws-hub.ts, so a client
// sees the same close codes from either: client frames masked, RSV bits 0, known opcodes, control frames whole and at
// most 125 bytes, continuations only inside a fragmented message (1002); text valid UTF-8, checked frame by frame and
// across fragments (1007); a message over maxMessage (1009); a valid close is echoed; silence for idle → a ping, then
// 1001; after the server closes, the client has 2 s to finish the handshake. Bounded both ways: the out buffer refuses a
// message that would take it past maxBuffered; messages the program has not taken yet are held up to maxBuffered bytes,
// then the socket is no longer read until the program catches up (to half).
//
// Nothing here blocks except th_hub_wait (poll(2)).

#define HUB_MAX_TOPICS 256
#define HUB_MAX_TOPIC 256

typedef struct HubMsg {
  struct HubMsg* next;
  int op;
  size_t n;
  unsigned char data[];
} HubMsg;

typedef struct {
  int used, fd, route, accepted, ended, told, paused, pinged, closing;
  int max_msg, max_buf, slow_close, idle_ms;
  char* head;
  size_t head_n;
  unsigned char* in;  // bytes read and not yet parsed into frames
  size_t in_n, in_cap;
  unsigned char* msg;  // the message being assembled from fragments
  size_t msg_n, msg_cap;
  int part_op;   // 0: no fragmented message open
  uint32_t utf;  // UTF-8 DFA state of the text message being assembled
  HubMsg *inbox, *inbox_tail;
  HubMsg* current;  // the message th_hub_next took last (th_hub_data reads it)
  size_t inbox_bytes;
  unsigned char* out;
  size_t out_off, out_n, out_cap;
  int64_t heard_ns, linger_ns;
  int code;
  char reason[124];
  int topics[HUB_MAX_TOPICS];
  int ntopics;
  long dropped;
  int64_t slow_logged_ns;
  long id;
} HubPeer;

typedef struct {
  char* name;
  size_t n;
  int* peers;  // peer slots
  int np, cap;
  int next;  // hash chain
} HubTopic;

static HubPeer* hub_peers;
static int hub_npeers, hub_cap_peers;
static HubTopic* hub_topics;
static int hub_ntopics, hub_cap_topics;
static int hub_buckets[4096];
static int hub_buckets_init;
static long hub_next_id = 1;
static int hub_watch_fd = -1;

static HubPeer* hub_get(int h) { return h >= 1 && h <= hub_npeers && hub_peers[h - 1].used ? &hub_peers[h - 1] : NULL; }

// UTF-8 decoding DFA (Bjoern Hoehrmann, MIT): 0 = accept, 1 = reject
static const uint8_t hub_utf8d[] = {
  0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
  0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
  1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,9,9,9,9,9,9,9,9,9,9,9,9,9,9,9,9,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,
  8,8,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,10,3,3,3,3,3,3,3,3,3,3,3,3,4,3,3,11,6,6,6,5,8,8,8,8,8,8,8,8,8,8,8,
  0,12,24,36,60,96,84,12,12,12,48,72,12,12,12,12,12,12,12,12,12,12,12,12,12,0,12,12,12,12,12,0,12,0,12,12,12,24,12,12,12,12,12,24,12,24,12,12,
  12,12,12,12,12,12,12,24,12,12,12,12,12,24,12,12,12,12,12,12,12,24,12,12,12,12,12,12,12,12,12,36,12,36,12,12,12,36,12,12,12,12,12,36,12,36,12,12,
  12,36,12,12,12,12,12,12,12,12,12,12,
};
static uint32_t hub_utf8(uint32_t state, const unsigned char* p, size_t n) {
  for (size_t i = 0; i < n && state != 12; i++) state = hub_utf8d[256 + state + hub_utf8d[p[i]]];
  return state;  // 0 accept, 12 reject, else inside a character
}

static int hub_grow(unsigned char** b, size_t* cap, size_t need) {
  if (need <= *cap) return 0;
  size_t c = *cap ? *cap : 256;
  while (c < need) c *= 2;
  unsigned char* nb = realloc(*b, c);
  if (!nb) return -1;
  *b = nb, *cap = c;
  return 0;
}

static size_t hub_buffered_n(HubPeer* p) { return p->out_n - p->out_off; }

static void hub_flush(HubPeer* p) {
  while (p->fd >= 0 && p->out_off < p->out_n) {
    ssize_t w = write(p->fd, p->out + p->out_off, p->out_n - p->out_off);
    if (w <= 0) break;
    p->out_off += (size_t)w;
  }
  if (p->out_off == p->out_n) p->out_off = p->out_n = 0;
  else if (p->out_off > (1 << 16) && p->out_off * 2 > p->out_n) {
    memmove(p->out, p->out + p->out_off, p->out_n - p->out_off);
    p->out_n -= p->out_off, p->out_off = 0;
  }
}

// (a realloc failure drops the frame: the peer is then over its limits anyway and closes)
static void hub_frame(HubPeer* p, int op, const unsigned char* d, size_t n) {
  unsigned char h[10];
  size_t hn = 2;
  h[0] = (unsigned char)(0x80 | op);
  if (n < 126) h[1] = (unsigned char)n;
  else if (n < 65536) h[1] = 126, h[2] = (unsigned char)(n >> 8), h[3] = (unsigned char)n, hn = 4;
  else {
    h[1] = 127, hn = 10;
    for (int i = 0; i < 8; i++) h[2 + i] = (unsigned char)((uint64_t)n >> (56 - 8 * i));
  }
  if (hub_grow(&p->out, &p->out_cap, p->out_n + hn + n) < 0) return;
  memcpy(p->out + p->out_n, h, hn);
  if (n) memcpy(p->out + p->out_n + hn, d, n);
  p->out_n += hn + n;
  hub_flush(p);
}

static void hub_unsubscribe_all(int slot);
static int hub_room(HubPeer* p, size_t n);

/** The connection is over (socket closed): what next() and the close handler see. */
static void hub_end(HubPeer* p) {
  if (p->fd >= 0) close(p->fd);
  p->fd = -1;
  p->ended = 1;
  free(p->in), p->in = NULL, p->in_n = p->in_cap = 0;
  free(p->msg), p->msg = NULL, p->msg_n = p->msg_cap = 0;
  free(p->out), p->out = NULL, p->out_n = p->out_off = p->out_cap = 0;
  hub_unsubscribe_all((int)(p - hub_peers));
}

/** The server closes: a close frame (code, reason), then 2 s for the client to answer. */
static void hub_fail(HubPeer* p, int code, const char* reason, size_t rn) {
  if (p->closing || p->ended) return;
  unsigned char b[125];
  if (rn > 123) rn = 123;
  b[0] = (unsigned char)(code >> 8), b[1] = (unsigned char)code;
  memcpy(b + 2, reason, rn);
  p->code = code;
  memcpy(p->reason, reason, rn);
  p->reason[rn] = 0;
  p->closing = 1;
  hub_frame(p, 8, b, 2 + rn);
  p->linger_ns = th_clock_mono_ns() + 2000000000ll;
}

static int hub_valid_close(int c) { return (c >= 1000 && c <= 1003) || (c >= 1007 && c <= 1011) || (c >= 3000 && c <= 4999); }

static void hub_fail(HubPeer* p, int code, const char* reason, size_t rn);
static void hub_deliver(HubPeer* p, int op, const unsigned char* d, size_t n) {
  HubMsg* m = malloc(sizeof(HubMsg) + n);
  if (!m) return hub_fail(p, 1011, "out of memory", 13);  // a message the handler would never see: say so
  m->next = NULL, m->op = op, m->n = n;
  if (n) memcpy(m->data, d, n);
  if (p->inbox_tail) p->inbox_tail->next = m;
  else p->inbox = m;
  p->inbox_tail = m;
  p->inbox_bytes += n;
  if (p->inbox_bytes > (size_t)p->max_buf) p->paused = 1;
}

/** Parse every whole frame in p->in (serve-node.ts nodeSocket, rule for rule). */
static void hub_parse(HubPeer* p) {
  size_t at0 = 0;
  for (;;) {
    if (p->ended) break;
    unsigned char* b = p->in + at0;
    size_t avail = p->in_n - at0;
    if (avail < 2) break;
    if (p->closing) { at0 = p->in_n; break; }  // after our close frame input is ignored until EOF or the linger (as serve-node)
    int fin = (b[0] & 0x80) != 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) != 0;
    if ((b[0] & 0x70) || !masked || !(op == 0 || op == 1 || op == 2 || op == 8 || op == 9 || op == 10)) { hub_fail(p, 1002, "", 0); break; }
    uint64_t n = b[1] & 0x7f;
    size_t at = 2;
    if (n == 126) {
      if (avail < 4) break;
      n = ((uint64_t)b[2] << 8) | b[3], at = 4;
    } else if (n == 127) {
      if (avail < 10) break;
      n = 0;
      for (int i = 0; i < 8; i++) n = (n << 8) | b[2 + i];
      if (n >> 63) { hub_fail(p, 1002, "", 0); break; }
      at = 10;
    }
    int control = op >= 8;
    if (control && (!fin || n > 125)) { hub_fail(p, 1002, "", 0); break; }
    if (!control && ((op == 0) != (p->part_op != 0))) { hub_fail(p, 1002, "", 0); break; }
    if (!control && p->msg_n + n > (uint64_t)p->max_msg) { hub_fail(p, 1009, "", 0); break; }
    if (avail < at + 4 + n) break;
    unsigned char* mask = b + at;
    unsigned char* d = b + at + 4;
    for (uint64_t i = 0; i < n; i++) d[i] ^= mask[i & 3];
    at0 += at + 4 + (size_t)n;
    if (op == 8) {
      if (n == 1) { hub_fail(p, 1002, "", 0); break; }
      int code = n >= 2 ? (d[0] << 8) | d[1] : 1005;
      if (n >= 2 && !hub_valid_close(code)) { hub_fail(p, 1002, "", 0); break; }
      if (n > 2 && hub_utf8(0, d + 2, (size_t)n - 2) != 0) { hub_fail(p, 1007, "", 0); break; }
      p->code = code;
      size_t rn = n > 2 ? (size_t)n - 2 : 0;
      memcpy(p->reason, d + 2, rn);
      p->reason[rn] = 0;
      hub_frame(p, 8, d, n >= 2 ? 2 : 0);
      p->closing = 1;
      p->linger_ns = th_clock_mono_ns();  // our side is done too: close once the echo is out
      break;
    }
    // a pong only while the out buffer is within maxBuffered (RFC 6455 5.5.3 lets a server skip pings), and reading stops
    // while it is over (hub_wait), so a client that pings and never reads cannot grow the server
    if (op == 9) { if (hub_room(p, (size_t)n)) hub_frame(p, 10, d, (size_t)n); continue; }
    if (op == 10) continue;
    if (op == 1 || op == 2) p->part_op = op, p->utf = 0;
    if (p->part_op == 1) {
      p->utf = hub_utf8(p->utf, d, (size_t)n);
      if (p->utf == 12 || (fin && p->utf != 0)) { hub_fail(p, 1007, "", 0); break; }
    }
    if (fin && p->msg_n == 0) hub_deliver(p, p->part_op, d, (size_t)n);
    else {
      if (hub_grow(&p->msg, &p->msg_cap, p->msg_n + (size_t)n) < 0) { hub_fail(p, 1009, "", 0); break; }
      memcpy(p->msg + p->msg_n, d, (size_t)n);
      p->msg_n += (size_t)n;
      if (fin) {
        hub_deliver(p, p->part_op, p->msg, p->msg_n);
        p->msg_n = 0;
      }
    }
    if (fin) p->part_op = 0;
  }
  if (at0) {
    memmove(p->in, p->in + at0, p->in_n - at0);
    p->in_n -= at0;
  }
}

static void hub_read(HubPeer* p) {
  for (;;) {
    if (hub_grow(&p->in, &p->in_cap, p->in_n + 16384) < 0) return hub_end(p);
    ssize_t r = read(p->fd, p->in + p->in_n, 16384);
    if (r > 0) {
      p->in_n += (size_t)r;
      p->heard_ns = th_clock_mono_ns(), p->pinged = 0;
      hub_parse(p);
      if (p->paused || p->ended) return;
      continue;
    }
    if (r == 0) return hub_end(p);  // FIN: the connection is over (1006 unless a close frame said otherwise)
    if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return;
    return hub_end(p);
  }
}

// ── the program's side (wsp_* through abi.c) ─────────────────────────────

/** A client the request child upgraded (101 already written): its fd, route, request head (JSON) and the bytes it had
 *  already read past the head (a first frame pipelined with the upgrade). → handle. */
int th_hub_add(int fd, int route, const char* head, size_t hn, const unsigned char* pre, size_t pn, int max_msg, int max_buf, int slow_close, int idle_ms) {
  int slot = -1;
  for (int i = 0; i < hub_npeers; i++)
    if (!hub_peers[i].used) { slot = i; break; }
  if (slot < 0) {
    if (hub_npeers == hub_cap_peers) {
      int c = hub_cap_peers ? hub_cap_peers * 2 : 64;
      HubPeer* np = realloc(hub_peers, (size_t)c * sizeof(HubPeer));
      if (!np) return -1;
      hub_peers = np, hub_cap_peers = c;
    }
    slot = hub_npeers++;
  }
  HubPeer* p = &hub_peers[slot];
  memset(p, 0, sizeof *p);
  p->used = 1, p->fd = fd, p->route = route, p->code = 1006;
  p->max_msg = max_msg, p->max_buf = max_buf, p->slow_close = slow_close, p->idle_ms = idle_ms;
  p->id = hub_next_id++;
  // the head as the program reads it: {"id":N, + the request's fields
  char idb[32];
  int il = snprintf(idb, sizeof idb, "{\"id\":%ld%s", p->id, hn > 2 ? "," : "");
  p->head = malloc((size_t)il + hn);
  if (p->head) {
    memcpy(p->head, idb, (size_t)il);
    memcpy(p->head + il, head + 1, hn - 1);
    p->head_n = (size_t)il + hn - 1;
  }
  p->heard_ns = th_clock_mono_ns();
  set_nonblock(fd);
  if (pn) {
    if (hub_grow(&p->in, &p->in_cap, pn) == 0) memcpy(p->in, pre, pn), p->in_n = pn;
    hub_parse(p);
  }
  return slot + 1;
}

/** The next connection the program has not started yet (0: none). */
int th_hub_accept(void) {
  for (int i = 0; i < hub_npeers; i++)
    if (hub_peers[i].used && !hub_peers[i].accepted) {
      hub_peers[i].accepted = 1;
      return i + 1;
    }
  return 0;
}

int th_hub_route(int h) { HubPeer* p = hub_get(h); return p ? p->route : -1; }
int th_hub_head(int h) { HubPeer* p = hub_get(h); return p && p->head ? th_set_result(p->head, p->head_n) : th_set_result("{}", 2); }
int th_hub_count(void) {
  int n = 0;
  for (int i = 0; i < hub_npeers; i++) n += hub_peers[i].used;
  return n;
}

/** 1 text / 2 binary (the message in the result buffer), 0 once it has ended (once), -1 nothing yet. */
int th_hub_next(int h) {
  HubPeer* p = hub_get(h);
  if (!p || p->told) return 0;
  if (p->inbox) {
    HubMsg* m = p->inbox;
    p->inbox = m->next;
    if (!p->inbox) p->inbox_tail = NULL;
    p->inbox_bytes -= m->n;
    if (p->paused && p->inbox_bytes <= (size_t)p->max_buf / 2) p->paused = 0;
    free(p->current);
    p->current = m;
    th_set_result(m->data, m->n);
    return m->op;
  }
  if (p->ended) return p->told = 1, 0;
  return -1;
}

/** The message th_hub_next took last, into the result buffer. */
int th_hub_data(int h) { HubPeer* p = hub_get(h); return p && p->current ? th_set_result(p->current->data, p->current->n) : th_set_result("", 0); }

int th_hub_code(int h) { HubPeer* p = hub_get(h); return p ? p->code : 1006; }
int th_hub_reason(int h) { HubPeer* p = hub_get(h); return p ? th_set_result(p->reason, strlen(p->reason)) : th_set_result("", 0); }

static int hub_room(HubPeer* p, size_t n) { return hub_buffered_n(p) + n <= (size_t)p->max_buf; }

/** 0, or < 0 with why in the result buffer (closed, or its queue is full). */
int th_hub_send(int h, int op, const unsigned char* d, size_t n) {
  HubPeer* p = hub_get(h);
  if (!p || p->ended || p->closing) {
    const char* m = "the WebSocket is closed";
    th_set_result(m, strlen(m));
    return -1;
  }
  if (!hub_room(p, n)) {
    char m[160];
    int l = snprintf(m, sizeof m, "backpressure: %zu bytes already queued for this client (maxBuffered %d)", hub_buffered_n(p), p->max_buf);
    th_set_result(m, (size_t)l);
    return -1;
  }
  hub_frame(p, op == 1 ? 1 : 2, d, n);
  return 0;
}

void th_hub_close(int h, int code, const char* r, size_t rn) {
  HubPeer* p = hub_get(h);
  if (p && !p->ended) hub_fail(p, code, r, rn);
}

int th_hub_buffered(int h) { HubPeer* p = hub_get(h); return p ? (int)hub_buffered_n(p) : 0; }

/** The program is done with the connection (its close handler ran): close it if it is still open, free it. */
void th_hub_done(int h) {
  HubPeer* p = hub_get(h);
  if (!p) return;
  if (!p->ended) {
    hub_fail(p, 1000, "", 0);
    hub_flush(p);
    hub_end(p);
  }
  hub_unsubscribe_all(h - 1);
  for (HubMsg* m = p->inbox; m;) { HubMsg* nx = m->next; free(m); m = nx; }
  free(p->current);
  free(p->head);
  memset(p, 0, sizeof *p);
  p->fd = -1;
}

// ── topics ─────────────────────────────────────────────────────────────

static uint32_t hub_hash(const char* s, size_t n) {
  uint32_t h = 5381;
  for (size_t i = 0; i < n; i++) h = h * 33 + (unsigned char)s[i];
  return h & 4095;
}

static int hub_topic(const char* t, size_t n, int create) {
  if (!hub_buckets_init) {
    for (int i = 0; i < 4096; i++) hub_buckets[i] = -1;
    hub_buckets_init = 1;
  }
  uint32_t b = hub_hash(t, n);
  for (int i = hub_buckets[b]; i >= 0; i = hub_topics[i].next)
    if (hub_topics[i].n == n && memcmp(hub_topics[i].name, t, n) == 0) return i;
  if (!create) return -1;
  // reuse a free entry (name NULL) before growing
  int k = -1;
  for (int i = 0; i < hub_ntopics; i++)
    if (!hub_topics[i].name) { k = i; break; }
  if (k < 0) {
    if (hub_ntopics == hub_cap_topics) {
      int c = hub_cap_topics ? hub_cap_topics * 2 : 64;
      HubTopic* nt = realloc(hub_topics, (size_t)c * sizeof(HubTopic));
      if (!nt) return -1;
      hub_topics = nt, hub_cap_topics = c;
    }
    k = hub_ntopics++;
  }
  HubTopic* x = &hub_topics[k];
  x->name = malloc(n ? n : 1);
  memcpy(x->name, t, n);
  x->n = n, x->peers = NULL, x->np = x->cap = 0;
  x->next = hub_buckets[b];
  hub_buckets[b] = k;
  return k;
}

static void hub_topic_drop_peer(int k, int slot) {
  HubTopic* x = &hub_topics[k];
  for (int i = 0; i < x->np; i++)
    if (x->peers[i] == slot) { x->peers[i] = x->peers[--x->np]; break; }
  if (x->np) return;
  // empty: out of its chain, free
  uint32_t b = hub_hash(x->name, x->n);
  int* at = &hub_buckets[b];
  while (*at >= 0 && *at != k) at = &hub_topics[*at].next;
  if (*at == k) *at = x->next;
  free(x->name), free(x->peers);
  x->name = NULL, x->peers = NULL, x->cap = 0;
}

static void hub_unsubscribe_all(int slot) {
  HubPeer* p = &hub_peers[slot];
  for (int i = 0; i < p->ntopics; i++) hub_topic_drop_peer(p->topics[i], slot);
  p->ntopics = 0;
}

/** topics the connection is in now, -1 when refused (over 256 bytes, or a 257th). */
int th_hub_sub(int h, const char* t, size_t tn, int on) {
  HubPeer* p = hub_get(h);
  if (!p || p->ended) return 0;
  int slot = h - 1;
  int k = hub_topic(t, tn, 0);
  int have = -1;
  for (int i = 0; i < p->ntopics; i++)
    if (p->topics[i] == k && k >= 0) have = i;
  if (on) {
    if (have >= 0) return p->ntopics;
    if (tn > HUB_MAX_TOPIC || p->ntopics >= HUB_MAX_TOPICS) return -1;
    k = hub_topic(t, tn, 1);
    if (k < 0) return -1;
    HubTopic* x = &hub_topics[k];
    if (x->np == x->cap) {
      int c = x->cap ? x->cap * 2 : 8;
      int* np = realloc(x->peers, (size_t)c * sizeof(int));
      if (!np) return -1;
      x->peers = np, x->cap = c;
    }
    x->peers[x->np++] = slot;
    p->topics[p->ntopics++] = k;
  } else if (have >= 0) {
    p->topics[have] = p->topics[--p->ntopics];
    hub_topic_drop_peer(k, slot);
  }
  return p->ntopics;
}

/** Queue m for every subscriber of topic but `except` (0: none); how many it was queued for. A full queue: skipped
 *  (counted, logged once a minute per client) or, with onSlow: close, closed with 1013. */
static int hub_pub_remote(const char* t, size_t tn, int op, const unsigned char* d, size_t n);
static volatile sig_atomic_t hub_restart_now;
static int hub_retired;
static pid_t hub_parent;
#define HUB_DRAINING 4
static pid_t hub_draining[HUB_DRAINING + 1];
static char hub_draining_path[HUB_DRAINING + 1][256];
static int hub_ndraining;
static int64_t hub_last_take;  // a retired hub exits 0.5 s after its last hand-off, once it has no connections
static char hub_path[256];  // the hub's unix socket (the parent and its request children)
static void hub_unlink(const char* path);
static int tcp_pollfds(struct pollfd* q, int* who, int m, int64_t* next);
static int tcp_count_fds(void);
static void hub_take(int listener);
static int hub_is_hub;
int th_hub_pub(const char* t, size_t tn, int op, const unsigned char* d, size_t n, int except) {
  // a request child (not the hub, but the server has one): the hub publishes
  if (!hub_is_hub && hub_path[0]) return hub_pub_remote(t, tn, op, d, n);
  int k = hub_topic(t, tn, 0);
  if (k < 0) return 0;
  int queued = 0;
  HubTopic* x = &hub_topics[k];
  // a copy: a closed client leaves the list while we go through it
  int np = x->np;
  int* list = malloc((size_t)(np ? np : 1) * sizeof(int));
  if (!list) return 0;
  memcpy(list, x->peers, (size_t)np * sizeof(int));
  for (int i = 0; i < np; i++) {
    HubPeer* p = &hub_peers[list[i]];
    if (list[i] + 1 == except || !p->used || p->ended || p->closing) continue;
    if (!hub_room(p, n)) {
      if (p->slow_close) hub_fail(p, 1013, "slow consumer", 13);
      else {
        p->dropped++;
        int64_t now = th_clock_mono_ns();
        if (p->slow_logged_ns == 0 || now - p->slow_logged_ns > 60000000000ll) {
          p->slow_logged_ns = now;
          fprintf(stderr, "ws: client %ld is slow (%zu bytes queued); dropped %ld published message%s so far\n", p->id, hub_buffered_n(p), p->dropped, p->dropped == 1 ? "" : "s");
        }
      }
      continue;
    }
    hub_frame(p, op == 1 ? 1 : 2, d, n);
    queued++;
  }
  free(list);
  return queued;
}

// ── waiting ───────────────────────────────────────────────────────────

// std/mesh, when it is linked (src/native/mesh.c defines these for real): without it there is nothing to wait for
__attribute__((weak)) int th_mesh_fd(void) { return -1; }
__attribute__((weak)) int64_t th_mesh_deadline(int64_t now_ns) { (void)now_ns; return -1; }
__attribute__((weak)) void th_mesh_woke(void) {}

/** Also wait for fd (the hand-off socket): th_hub_wait answers 2 when it is readable. */
void th_hub_watch(int fd) { hub_watch_fd = fd; }

/** Run the sockets until something the program waits for may have happened, or the deadline (-1: none). 1: progress,
 *  2: the watched fd is readable, 0: the deadline passed. */
int th_hub_wait(int64_t deadline_ns) {
  if (hub_is_hub && hub_restart_now) {
    hub_restart_now = 0;
    fprintf(stderr, "ws: closing %d connection(s) of a retired hub (1012 service restart)\n", th_hub_count());
    for (int i = 0; i < hub_npeers; i++)
      if (hub_peers[i].used && !hub_peers[i].ended) { hub_fail(&hub_peers[i], 1012, "service restart", 15); hub_flush(&hub_peers[i]); hub_end(&hub_peers[i]); }
  }
  if (hub_is_hub && ((hub_retired && th_hub_count() == 0 && th_clock_mono_ns() - hub_last_take > 500000000ll) || getppid() != hub_parent)) {
    hub_unlink(hub_path);  // its socket and directory go with it
    _exit(0);
  }
  int64_t now = th_clock_mono_ns();
  // timers: idle pings / 1001, lingering closes
  int64_t next = deadline_ns;
  int progress = 0;
  for (int i = 0; i < hub_npeers; i++) {
    HubPeer* p = &hub_peers[i];
    if (!p->used || p->ended) continue;
    if (p->closing) {
      if (now >= p->linger_ns) { hub_flush(p); hub_end(p); progress = 1; continue; }
      if (next < 0 || p->linger_ns < next) next = p->linger_ns;
      continue;
    }
    if (p->idle_ms > 0) {
      if (p->paused) p->heard_ns = now;
      int64_t due = p->heard_ns + (int64_t)p->idle_ms * 1000000;
      if (now >= due) {
        if (!p->pinged) {
          p->pinged = 1, p->heard_ns = now;
          hub_frame(p, 9, NULL, 0);
          due = now + (int64_t)p->idle_ms * 1000000;
        } else {
          hub_fail(p, 1001, "", 0);
          progress = 1;
          continue;
        }
      }
      if (next < 0 || due < next) next = due;
    }
  }
  if (progress) return 1;
  if (hub_is_hub && hub_retired) {
    int64_t at = hub_last_take + 600000000ll;
    if (next < 0 || at < next) next = at;
  }
  int n = 0;
  for (int i = 0; i < hub_npeers; i++) n += hub_peers[i].used && !hub_peers[i].ended;
  // kept across calls (a wakeup per message with 10,000 peers must not allocate)
  static struct pollfd* q;
  static int* who;
  static int qcap;
  int need = n + 2 + tcp_count_fds() + http_count_fds();
  if (need > qcap) {
    int c = qcap ? qcap : 64;
    while (c < need) c *= 2;
    struct pollfd* nq = realloc(q, (size_t)c * sizeof(struct pollfd));
    if (nq) q = nq;
    int* nw = realloc(who, (size_t)c * sizeof(int));
    if (nw) who = nw;
    if (!nq || !nw) return 0;
    qcap = c;
  }
  int m = 0;
  for (int i = 0; i < hub_npeers; i++) {
    HubPeer* p = &hub_peers[i];
    if (!p->used || p->ended) continue;
    q[m].fd = p->fd;
    // not read while the program is behind (inbox) or the client is (out buffer over maxBuffered)
    int behind = p->paused || hub_buffered_n(p) > (size_t)p->max_buf;
    q[m].events = (short)((behind ? 0 : POLLIN) | (p->out_off < p->out_n ? POLLOUT : 0));
    q[m].revents = 0;
    who[m++] = i;
  }
  if (hub_watch_fd >= 0) q[m].fd = hub_watch_fd, q[m].events = POLLIN, q[m].revents = 0, who[m++] = -1;
  // std TCP sockets (src/native/tcp.c): a task waits on one of them; and outgoing HTTP requests (tinhost.c http_try)
  m = tcp_pollfds(q, who, m, &next);
  m = http_pollfds(q, who, m);
  // std/mesh (src/native/mesh.c): its threads write to a pipe, its waits have deadlines
  int mesh_at = -1, mesh_fd = th_mesh_fd();
  if (mesh_fd >= 0) {
    mesh_at = m;
    q[m].fd = mesh_fd, q[m].events = POLLIN, q[m].revents = 0, who[m++] = -1;
    int64_t due = th_mesh_deadline(th_clock_mono_ns());
    if (due >= 0 && (next < 0 || due < next)) next = due;
  }
  int timeout = -1;
  if (next >= 0) {
    int64_t left = next - th_clock_mono_ns();
    timeout = left <= 0 ? 0 : (int)((left + 999999) / 1000000);
  }
  // The listening socket belongs to the hub. Losing the supervisor does not wake an idle poll,
  // so recheck its parent at least once a second even without clients or task deadlines.
  if (hub_is_hub && (timeout < 0 || timeout > 1000)) timeout = 1000;
  // a request's tasks wait: a multiplexing worker's idle connections go to other workers if it lasts (th_wait_poll)
  int r = hub_is_hub ? poll(q, (nfds_t)m, timeout) : th_wait_poll(q, (nfds_t)m, timeout);
  int out = 0;
  if (r > 0) {
    for (int j = 0; j < m; j++) {
      if (!q[j].revents) continue;
      if (j == mesh_at) { th_mesh_woke(); out = 1; continue; }
      if (who[j] <= -2) { out = 1; continue; }  // a TCP socket can make progress: the scheduler tries again
      if (who[j] < 0) {
        if (hub_is_hub) { hub_take(hub_watch_fd); hub_last_take = th_clock_mono_ns(); out = 1; } else out = 2;
        continue;
      }
      HubPeer* p = &hub_peers[who[j]];
      if (q[j].revents & POLLOUT) hub_flush(p);
      if (q[j].revents & (POLLIN | POLLHUP | POLLERR)) {
        hub_read(p);
      }
      if (out == 0) out = 1;
    }
  }
  if (out) return out;
  return deadline_ns >= 0 && th_clock_mono_ns() >= deadline_ns ? 0 : 1;
}

// ── the hub process and its hand-offs (th_serve) ───────────────────────────
// The parent makes a unix socket in a private directory (mkdtemp, 0700); the hub process accepts on it. A request
// child connects once per hand-off or publish (one writer per connection, so nothing interleaves):
//   [1, route, maxMessage, maxBuffered, slow, idleMs, head_n, pre_n] + head + pre, the client's fd as SCM_RIGHTS
//   [2, op, topic_n, data_n, except, 0, 0, 0] + topic + data → the hub answers the count (int32)
#include <dirent.h>
#include <sys/un.h>


static int hub_read_all(int fd, void* p, size_t n) {
  size_t got = 0;
  while (got < n) {
    ssize_t r = read(fd, (char*)p + got, n - got);
    if (r <= 0) { if (r < 0 && errno == EINTR) continue; return -1; }
    got += (size_t)r;
  }
  return 0;
}
static int hub_write_all(int fd, const void* p, size_t n) {
  size_t put = 0;
  while (put < n) {
    ssize_t w = write(fd, (const char*)p + put, n - put);
    if (w <= 0) { if (w < 0 && errno == EINTR) continue; return -1; }
    put += (size_t)w;
  }
  return 0;
}

// A server's workers are forked once and live on, so a hub started after them (the last one retired or died) is told
// to them here: the supervisor writes the slot not in use, then flips which one is current. Anonymous shared memory,
// made before the workers fork: like the rest of memory it is gone in a program a handler runs (exec).
static struct HubShared { volatile int at; char path[2][256]; }* hub_shared;
static int hub_in_worker;  // a worker reaches the hub at the shared path; the supervisor and the hub use hub_path

static void hub_publish(void) {
  if (!hub_shared) return;
  int next = !hub_shared->at;
  snprintf(hub_shared->path[next], sizeof hub_shared->path[next], "%s", hub_path);
  __atomic_store_n(&hub_shared->at, next, __ATOMIC_RELEASE);
}

/** The address of a unix socket; -1 when the path does not fit (cut, it would name another socket). */
static int hub_addr(struct sockaddr_un* a, const char* path) {
  size_t n = strlen(path);
  memset(a, 0, sizeof *a);
  a->sun_family = AF_UNIX;
  if (n >= sizeof a->sun_path) { errno = ENAMETOOLONG; return -1; }
  memcpy(a->sun_path, path, n + 1);
  return 0;
}

static int hub_connect(void) {
  char where[256];
  if (hub_in_worker && hub_shared) snprintf(where, sizeof where, "%s", hub_shared->path[__atomic_load_n(&hub_shared->at, __ATOMIC_ACQUIRE)]);
  else snprintf(where, sizeof where, "%s", hub_path);
  if (!where[0]) return -1;
  int s = socket(AF_UNIX, SOCK_STREAM, 0);
  if (s < 0) return -1;
  struct sockaddr_un a;
  if (hub_addr(&a, where) < 0 || connect(s, (struct sockaddr*)&a, sizeof a) < 0) { close(s); return -1; }
  return s;
}

/** A request child: the upgraded connection h goes to the hub (with what it already read past the head). 0 or < 0. */
int th_hub_handoff(int h, int route, int max_msg, int max_buf, int slow, int idle, const char* head, size_t hn) {
  Conn* c = get(h);
  if (!c) return TH_INVALID;
  int s = hub_connect();
  if (s < 0) return err(TH_IO, "the WebSocket hub is not running");
  size_t pre = c->end > c->at ? c->end - c->at : 0;
  int32_t hd[8] = {1, route, max_msg, max_buf, slow, idle, (int32_t)hn, (int32_t)pre};
  struct iovec iv = {hd, sizeof hd};
  char cbuf[CMSG_SPACE(sizeof(int))];
  memset(cbuf, 0, sizeof cbuf);
  struct msghdr m = {0};
  m.msg_iov = &iv, m.msg_iovlen = 1, m.msg_control = cbuf, m.msg_controllen = sizeof cbuf;
  struct cmsghdr* cm = CMSG_FIRSTHDR(&m);
  cm->cmsg_level = SOL_SOCKET, cm->cmsg_type = SCM_RIGHTS, cm->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(cm), &c->fd, sizeof(int));
  int ok = sendmsg(s, &m, 0) == (ssize_t)sizeof hd && hub_write_all(s, head, hn) == 0 && hub_write_all(s, c->in + c->at, pre) == 0;
  // wait until the hub has the connection (its one-byte answer) before this child lets go of it
  char ack = 0;
  if (ok) ok = hub_read_all(s, &ack, 1) == 0 && ack == 1;
  close(s);
  // the hub has its own copy of the fd now: this child lets go of the connection without closing the socket's other end
  close(c->fd);
  c->fd = -1;
  return ok ? 0 : err(TH_IO, "the hand-off to the WebSocket hub failed");
}

/** The hub process accepted a request child's connection: take its hand-off or publish. */
static void hub_take(int listener) {
  int s = accept(listener, NULL, NULL);
  if (s < 0) return;
  // a request child sends its message at once; one that does not (or any other local connector) cannot stall the hub
  struct timeval tv = {1, 0};
  setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
  setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
  int32_t hd[8];
  char cbuf[CMSG_SPACE(sizeof(int))];
  struct iovec iv = {hd, sizeof hd};
  struct msghdr m = {0};
  m.msg_iov = &iv, m.msg_iovlen = 1, m.msg_control = cbuf, m.msg_controllen = sizeof cbuf;
  ssize_t r = recvmsg(s, &m, MSG_WAITALL);
  if (r != (ssize_t)sizeof hd) { close(s); return; }
  if (hd[0] == 1) {
    int fd = -1;
    for (struct cmsghdr* cm = CMSG_FIRSTHDR(&m); cm; cm = CMSG_NXTHDR(&m, cm))
      if (cm->cmsg_level == SOL_SOCKET && cm->cmsg_type == SCM_RIGHTS) memcpy(&fd, CMSG_DATA(cm), sizeof(int));
    size_t hn = (size_t)hd[6], pn = (size_t)hd[7];
    char* head = malloc(hn + 1);
    unsigned char* pre = malloc(pn + 1);
    char ack = 0;
    if (fd >= 0 && head && pre && hub_read_all(s, head, hn) == 0 && hub_read_all(s, pre, pn) == 0) ack = th_hub_add(fd, hd[1], head, hn, pre, pn, hd[2], hd[3], hd[4], hd[5]) > 0;
    else if (fd >= 0) close(fd);
    hub_write_all(s, &ack, 1);
    free(head), free(pre);
  } else if (hd[0] == 3) {
    int32_t n = th_hub_count();
    hub_write_all(s, &n, sizeof n);
  } else if (hd[0] == 2) {
    size_t tn = (size_t)hd[2], dn = (size_t)hd[3];
    char* t = malloc(tn + 1);
    unsigned char* d = malloc(dn + 1);
    int32_t n = 0;
    if (t && d && hub_read_all(s, t, tn) == 0 && hub_read_all(s, d, dn) == 0) n = th_hub_pub(t, tn, hd[1], d, dn, hd[4]);
    hub_write_all(s, &n, sizeof n);
    free(t), free(d);
  }
  close(s);
}

/** A request child, before it switches protocols: may the hub take one more connection? (maxSockets: 503 if not) */
int th_hub_room(void) {
  int s = hub_connect();
  if (s < 0) return 0;
  int32_t hd[8] = {3, 0, 0, 0, 0, 0, 0, 0};
  int32_t n = 0;
  int ok = hub_write_all(s, hd, sizeof hd) == 0 && hub_read_all(s, &n, sizeof n) == 0;
  close(s);
  const char* e = getenv("TIN_WS_MAX_SOCKETS");
  int max = e && *e ? atoi(e) : 10000;  // src/serve.ts DEFAULT_LIMITS.maxSockets
  return ok && n < max;
}

/** wsPublish from a request child: the hub does it; its count. */
static int hub_pub_remote(const char* t, size_t tn, int op, const unsigned char* d, size_t n) {
  int s = hub_connect();
  if (s < 0) return 0;
  int32_t hd[8] = {2, op, (int32_t)tn, (int32_t)n, 0, 0, 0, 0};
  int32_t count = 0;
  if (hub_write_all(s, hd, sizeof hd) == 0 && hub_write_all(s, t, tn) == 0 && hub_write_all(s, d, n) == 0) hub_read_all(s, &count, sizeof count);
  close(s);
  return count;
}

static void (*hub_main_fn)(void);
static pid_t hub_pid;

// Retiring (src/serve.ts WS_PANIC_BUDGET / WS_MEMORY_BUDGET / WS_DRAINING): what a panicking handler allocated stays in
// the hub's memory, so past the budget the hub asks the parent (SIGUSR1) for a fresh one, stops taking hand-offs and
// exits when its last connection ends. The parent keeps at most 4 retired hubs; one more → it tells the one with the
// most panics (SIGUSR2) to close its connections with 1012.
#define HUB_PANIC_BUDGET 64
#define HUB_MEMORY_BUDGET (64ll << 20)
static int hub_panics;
static int64_t hub_mem_base;
static int hub_retired;
static volatile sig_atomic_t hub_restart_now;  // hub: SIGUSR2 from the parent


static void hub_on_usr2(int sig) { (void)sig; hub_restart_now = 1; }

/** A handler of this hub panicked (wsp_panic): count it, and retire past the budget. mem: the module's memory now. */
void th_hub_panicked(int64_t mem) {
  hub_panics++;
  if (hub_mem_base == 0) hub_mem_base = mem;
  if (hub_retired || !hub_is_hub) return;
  if (hub_panics >= HUB_PANIC_BUDGET || mem - hub_mem_base > HUB_MEMORY_BUDGET) {
    hub_retired = 1;
    fprintf(stderr, "ws: hub retired after %s; new connections get a fresh one\n", hub_panics >= HUB_PANIC_BUDGET ? "64 handler panics" : "growing past 64 MiB");
    // still taking hand-offs for a while: request children forked before the parent switched know only this hub
    hub_last_take = th_clock_mono_ns();
    if (getppid() == hub_parent) kill(hub_parent, SIGUSR1);
  }
}
/** The module's memory when the hub took its first connection (the base of the memory budget). */
void th_hub_memory(int64_t mem) { if (hub_mem_base == 0) hub_mem_base = mem; }

/** abi.c (a server with ws handler routes): the function that runs the hub process (the module's __tin_ws_hub). */
void th_serve_hub(void (*fn)(void)) { hub_main_fn = fn; }

static void hub_cleanup(void) {
  if (hub_pid > 0) kill(hub_pid, SIGTERM);
  // a hub killed by the signal cannot remove its own socket: the parent removes every one it made
  for (int i = 0; i < hub_ndraining; i++) kill(hub_draining[i], SIGTERM), hub_unlink(hub_draining_path[i]);
  if (hub_path[0] && !hub_is_hub) {
    unlink(hub_path);
    char* slash = strrchr(hub_path, '/');
    if (slash) { *slash = 0; rmdir(hub_path); *slash = '/'; }
  }
}

static volatile sig_atomic_t hub_want_new;  // parent: SIGUSR1 from a retiring hub
static void hub_on_usr1(int sig) { (void)sig; hub_want_new = 1; }
static int hub_listen_fd = -1;

/** Fork a hub (a fresh unix socket each time: a retired hub keeps nothing new). 0 or -1. */
static int hub_fork(int client_fd) {
  char dir[] = "/tmp/tin-hub-XXXXXX";
  if (!mkdtemp(dir)) { fprintf(stderr, "cannot make the WebSocket hub's directory: %s\n", strerror(errno)); return -1; }
  char path[256];
  snprintf(path, sizeof path, "%s/hub.sock", dir);
  int l = socket(AF_UNIX, SOCK_STREAM, 0);
  struct sockaddr_un a;
  if (l < 0 || hub_addr(&a, path) < 0 || bind(l, (struct sockaddr*)&a, sizeof a) < 0 || listen(l, 512) < 0) { fprintf(stderr, "cannot listen for the WebSocket hub: %s\n", strerror(errno)); return -1; }
  // a dead hub's socket goes now; a retired one's stays until that hub exits (request children forked before this
  // still hand off to it), children forked from now on reach the new one
  if (hub_path[0] && hub_pid > 0 && kill(hub_pid, 0) < 0 && errno == ESRCH) hub_unlink(hub_path);
  // request children know the path from the parent's memory (fork): not in the environment, so programs a handler
  // runs (exec) do not inherit a way into the hub
  snprintf(hub_path, sizeof hub_path, "%s", path);
  pid_t parent = getpid();  // the supervisor may be gone before the child first runs
  pid_t pid = fork();
  if (pid == 0) {
    if (hub_listen_fd >= 0) close(hub_listen_fd);
    // the connection the parent just accepted belongs to its request child: a copy here would keep it open forever
    if (client_fd >= 0) close(client_fd);
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_DFL);
    signal(SIGUSR1, SIG_DFL);
    signal(SIGUSR2, hub_on_usr2);
    hub_is_hub = 1;
    hub_parent = parent;
    hub_ndraining = 0;
    hub_watch_fd = l;
    hub_main_fn();
    _exit(0);
  }
  close(l);
  hub_pid = pid;
  return pid > 0 ? 0 : -1;
}

static void hub_unlink(const char* path) {
  char p[256];
  size_t n = strlen(path);
  if (n >= sizeof p) return;
  memcpy(p, path, n + 1);
  unlink(p);
  char* slash = strrchr(p, '/');
  if (slash) { *slash = 0; rmdir(p); }
}

/** Hub directories of servers that were killed (no atexit): ours whose socket nobody answers. A server that starts at
 *  this moment does not answer yet, so a directory of the last minute stays. */
static void hub_sweep(void) {
  DIR* d = opendir("/tmp");
  if (!d) return;
  struct dirent* e;
  while ((e = readdir(d))) {
    if (strncmp(e->d_name, "tin-hub-", 8) != 0 || strlen(e->d_name) != 8 + 6) continue;
    char dir[300], sock[320];
    snprintf(dir, sizeof dir, "/tmp/%s", e->d_name);
    struct stat st;
    if (stat(dir, &st) != 0 || st.st_uid != getuid() || time(NULL) - st.st_mtime < 60) continue;
    snprintf(sock, sizeof sock, "%s/hub.sock", dir);
    int s = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un a;
    int live = s >= 0 && hub_addr(&a, sock) == 0 && connect(s, (struct sockaddr*)&a, sizeof a) == 0;
    if (s >= 0) close(s);
    if (!live) { unlink(sock); rmdir(dir); }
  }
  closedir(d);
}

/** th_serve, before its accept loop: the hub process (if this server has ws handler routes). */
static void hub_start(int listen_fd) {
  if (!hub_main_fn) return;
  hub_sweep();
  hub_listen_fd = listen_fd;
  signal(SIGUSR1, hub_on_usr1);
  void* m = mmap(NULL, sizeof *hub_shared, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANON, -1, 0);
  if (m != MAP_FAILED) hub_shared = m, memset(m, 0, sizeof *hub_shared);
  if (hub_fork(-1) < 0) return;
  hub_publish();
  atexit(hub_cleanup);
  signal(SIGTERM, (void (*)(int))exit);
  signal(SIGINT, (void (*)(int))exit);
}

/** The supervisor, on each turn of its loop: a fresh hub if the current one retired (it drains) or died. */
static void hub_check(int client_fd) {
  if (!hub_main_fn || hub_pid <= 0) return;
  int dead = kill(hub_pid, 0) < 0 && errno == ESRCH;
  if (!hub_want_new && !dead) return;
  if (hub_want_new && !dead) {
    // the retired hub drains; past HUB_DRAINING of them that still hold connections, the oldest is told to close (1012).
    // A retired hub with none exits by itself (0.5 s after its last hand-off): it does not count.
    if (hub_ndraining == HUB_DRAINING + 1) hub_ndraining--;  // (cannot happen: kept at most HUB_DRAINING below)
    hub_draining[hub_ndraining] = hub_pid;
    snprintf(hub_draining_path[hub_ndraining], 256, "%s", hub_path);
    hub_ndraining++;
    for (int i = 0; i < hub_ndraining;) {
      int gone = kill(hub_draining[i], 0) < 0 && errno == ESRCH;
      int busy = 0;
      if (!gone && hub_ndraining > HUB_DRAINING) {
        // ask it how many connections it has (the same query a request child makes)
        char saved[256];
        snprintf(saved, sizeof saved, "%s", hub_path);
        snprintf(hub_path, sizeof hub_path, "%s", hub_draining_path[i]);
        int s = hub_connect();
        snprintf(hub_path, sizeof hub_path, "%s", saved);
        int32_t hd[8] = {3, 0, 0, 0, 0, 0, 0, 0}, n = 0;
        if (s >= 0 && hub_write_all(s, hd, sizeof hd) == 0 && hub_read_all(s, &n, sizeof n) == 0) busy = n > 0;
        if (s >= 0) close(s);
      } else busy = !gone;
      if (!busy) {
        memmove(hub_draining + i, hub_draining + i + 1, (size_t)(hub_ndraining - i - 1) * sizeof(pid_t));
        memmove(hub_draining_path + i, hub_draining_path + i + 1, (size_t)(hub_ndraining - i - 1) * 256);
        hub_ndraining--;
      } else i++;
    }
    if (hub_ndraining > HUB_DRAINING) {
      kill(hub_draining[0], SIGUSR2);
      memmove(hub_draining, hub_draining + 1, (size_t)(hub_ndraining - 1) * sizeof(pid_t));
      memmove(hub_draining_path, hub_draining_path + 1, (size_t)(hub_ndraining - 1) * 256);
      hub_ndraining--;
    }
  } else fprintf(stderr, "ws: the WebSocket hub stopped; starting a new one\n");
  hub_want_new = 0;
  if (hub_fork(client_fd) == 0) hub_publish();
}
