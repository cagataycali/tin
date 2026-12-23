// std/mesh inside a native server: one mesh process per server, which every request reaches. Part of mesh.c (which
// includes it in a server build, -DTIN_SERVE, with -DTIN_MESH).
//
// The process model, and why (docs/design/mesh.md §8 has the measurements: bench/mesh/server.mjs). A native server answers each request on a
// fresh instance in a pool of long-lived worker processes (tinhost.c serve_workers), or in a process per connection when
// it has ws handler routes. Under tin serve every request of a server shares the server's one MeshHost: one Zenoh
// session, one id and heartbeat, one served name with its gate. Natively the same holds. Before its workers, the server
// forks one mesh process, and that process alone opens Zenoh sessions; every other process of the server (workers,
// request children, the WebSocket hub) is a client of it over a unix socket. Its operations are mesh.c's own, run there,
// so a request reaches the mesh only through the checks a program's calls go through: signed-only admission, the gate,
// serveOpen's no-relay rule, the key rules and the e-stop's QoS all live in the mesh process, and a request has no
// session of its own to go around them. Not chosen:
//  - a session per worker or per request: one server would be several peers with several ids (a served name collides
//    with itself, presence comes and goes with the workers), and each new session waits for a peer's heartbeat (up to
//    5 s) before its first ask reaches it;
//  - a server that does not fork when it uses the mesh: one process gives up what the pool gives (requests side by
//    side, a crash in C ends one request) to save a hop that costs about 20 microseconds;
//  - the supervisor holding the session itself: it forks workers all the time, and every fork of a process running
//    Zenoh's threads would copy their locks and sockets into a worker.
//
// The mesh process opens a session on first use, as tin serve does. The supervisor holds the listening socket, so a
// request that connects while the mesh process is being replaced waits in its backlog; if the mesh process dies, the
// supervisor starts another (what the old one served is gone, and what waited on it fails with the reason).
//
// The wire between them is frames, [u32 payload bytes][u32 kind][u32 a][u32 b] + payload, in this machine's byte order:
//   to the mesh process   START (a: the client's ticket, b: its request) i32 op, i32 handle, f64 ms, four u32 lengths
//                         and the strings, as th_mesh_start takes them; SUB and EVENTS (a: ticket) answered at once
//                         with "+handle" or "-why"; END (a: request) the request is over: its subscriptions go, and its
//                         waits that would take something (an ask's answer, a sample, a served ask) are dropped
//   from it               DONE (a: ticket) '+' and the answer or '-' and why; LATCH (a: world, b: request) an e-stop for
//                         a robot the request serves (1) or its release (0)
// A client reads with a thread of its own, as zenoh's threads deliver in a program: it finishes the wait and wakes the
// scheduler through mesh.c's pipe, and latches the robot's world at once, even while the request computes.

#include <dirent.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/un.h>

// the names mesh.c gave its own operations in a server build (they run in the mesh process)
#undef th_mesh_start
#undef th_mesh_sub
#undef th_mesh_events
#undef th_mesh_deadline

enum { F_START = 1, F_SUB = 2, F_EVENTS = 3, F_END = 4 };  // to the mesh process
enum { F_DONE = 1, F_LATCH = 2 };                           // from it
#define FRAME_MAX (64u << 20)
#define OUT_MAX (256u << 20)  // what may wait for a client that does not read; past it, it is let go

static char ipc_path[160];      // the socket, in a directory only this user may enter; children know it from memory
static int ipc_listen = -1;     // the supervisor's, inherited by the mesh process
static pid_t ipc_owner;         // the supervisor
static pid_t ipc_pid;           // supervisor: the mesh process now
static int ipc_alive_r = -1;    // supervisor: readable (EOF) once that process is gone
static int ipc_http = -1;       // supervisor: the server's listening socket, which the mesh process does not keep
static int64_t ipc_spawned;

static int ipc_read_all(int fd, void* p, size_t n) {
  size_t got = 0;
  while (got < n) {
    ssize_t r = read(fd, (char*)p + got, n - got);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return -1;
    got += (size_t)r;
  }
  return 0;
}

// a request process may not ignore SIGPIPE (the WebSocket hub does not): a mesh process that is gone is an error here
#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0  // macOS: SO_NOSIGPIPE on the socket instead
#endif
static int ipc_write_all(int fd, const void* p, size_t n) {
  size_t put = 0;
  while (put < n) {
    ssize_t w = send(fd, (const char*)p + put, n - put, MSG_NOSIGNAL);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return -1;
    put += (size_t)w;
  }
  return 0;
}

static void ipc_no_sigpipe(int fd) {
#ifdef SO_NOSIGPIPE
  int one = 1;
  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#else
  (void)fd;
#endif
}

// ── a request's side ────────────────────────────────────────────────────────

static int ipc_fd = -1, ipc_dead;  // the connection (made on first use), and whether its reader has seen it end
static pthread_t ipc_thread;
static uint32_t ipc_epoch = 1;      // which request of this process: the next one gets the next number
static const char IPC_GONE[] = "mesh: the server's mesh process stopped; what this request waited for is gone";
static const char IPC_NONE[] = "mesh: the server's mesh process is not running";

/** The mesh process's frames, on this thread: answers and latches. */
static void* ipc_reader(void* arg) {
  int fd = (int)(intptr_t)arg;
  for (;;) {
    uint32_t h[4];
    if (ipc_read_all(fd, h, sizeof h) || h[0] > FRAME_MAX) break;
    unsigned char* p = malloc(h[0] + 1);
    if (!p || ipc_read_all(fd, p, h[0])) { free(p); break; }
    pthread_mutex_lock(&lock);
    if (h[1] == F_DONE && h[0] >= 1) {
      Op* o = ops[h[2] % OPS_MAX];
      if (o && o->ticket == (int)h[2] && !o->done) finish(o, p[0] == '-', (const char*)p + 1, h[0] - 1);
    } else if (h[1] == F_LATCH && h[0] >= 1 && h[3] == ipc_epoch) {
      // the request that serves the robot is still this process's (th_mesh_reset moves on before its worlds close)
      if (p[0]) th_robot_latch((int)h[2]);
      else th_robot_unlatch((int)h[2]);
    }
    pthread_mutex_unlock(&lock);
    free(p);
    if (h[1] == F_DONE) wake();
  }
  pthread_mutex_lock(&lock);
  for (int i = 0; i < OPS_MAX; i++)
    if (ops[i] && !ops[i]->done) fail_with(ops[i], IPC_GONE);
  ipc_dead = 1;
  pthread_mutex_unlock(&lock);
  wake();
  return NULL;
}

/** The connection to the mesh process, made on first use (and again after it was replaced); 0, or -1. */
static int ipc_connect(void) {
  pthread_mutex_lock(&lock);
  int up = ipc_fd >= 0 && !ipc_dead, old = ipc_fd >= 0 && ipc_dead;
  pthread_mutex_unlock(&lock);
  if (up) return 0;
  if (old) {
    pthread_join(ipc_thread, NULL);
    close(ipc_fd);
    ipc_fd = -1;
    ipc_dead = 0;
  }
  if (!ipc_path[0] || (wake_r < 0 && make_pipe(&wake_r, &wake_w))) return -1;
  int s = socket(AF_UNIX, SOCK_STREAM, 0);
  if (s < 0) return -1;
  fcntl(s, F_SETFD, FD_CLOEXEC);
  ipc_no_sigpipe(s);
  struct sockaddr_un a = {0};
  a.sun_family = AF_UNIX;
  snprintf(a.sun_path, sizeof a.sun_path, "%s", ipc_path);
  if (connect(s, (struct sockaddr*)&a, sizeof a) < 0) { close(s); return -1; }
  ipc_fd = s;
  if (pthread_create(&ipc_thread, NULL, ipc_reader, (void*)(intptr_t)s)) { close(s); ipc_fd = -1; return -1; }
  return 0;
}

/** One frame to the mesh process (only the request's thread writes). 0, or -1. */
static int ipc_send(uint32_t kind, uint32_t a, uint32_t b, const void* p, size_t n) {
  if (n > FRAME_MAX || ipc_connect()) return -1;
  unsigned char* f = malloc(16 + n);
  if (!f) return -1;
  uint32_t h[4] = {(uint32_t)n, kind, a, b};
  memcpy(f, h, 16);
  if (n) memcpy(f + 16, p, n);
  int r = ipc_write_all(ipc_fd, f, 16 + n);
  free(f);
  // half a frame went out: the connection is no use any more (its reader ends, the next call makes a new one)
  if (r) shutdown(ipc_fd, SHUT_RDWR);
  return r;
}

/** A wait of this process for an answer of the mesh process: its ticket (kind 0: nothing here moves it on). Lock held. */
static Op* ipc_op(double ms) {
  Op* o = new_op(0);
  // only new_op's clean-up reads it: the mesh process answers every wait within its own time
  if (o) o->deadline = now_ns() + (int64_t)((ms > 0 && ms < 864e5 ? ms : 0) * 1e6) + 600000000000ll;
  return o;
}

static void ipc_failed(int ticket, const char* why) {
  pthread_mutex_lock(&lock);
  Op* o = ops[ticket % OPS_MAX];
  if (o && o->ticket == ticket && !o->done) fail_with(o, why);
  pthread_mutex_unlock(&lock);
}

static void put_u32(MjBuf* b, uint32_t x) { mj_put(b, (const char*)&x, 4); }

int th_mesh_start(int op, int handle, const char* a, size_t an, const char* b, size_t bn, const char* c, size_t cn, const char* d, size_t dn, double ms) {
  if (ipc_keeper) return mesh_run_start(op, handle, a, an, b, bn, c, cn, d, dn, ms);
  pthread_mutex_lock(&lock);
  Op* o = ipc_op(ms);
  if (!o) { pthread_mutex_unlock(&lock); return TH_TOO_BIG; }
  int t = o->ticket;
  // a subscription that failed: why is this process's own (th_mesh_sub kept it)
  int here = op == OP_NEXT && handle == 0;
  if (here) finish(o, 1, sub_error.p ? sub_error.p : "", sub_error.n);
  uint32_t epoch = ipc_epoch;
  pthread_mutex_unlock(&lock);
  if (here) return t;
  MjBuf f = {0};
  int32_t head[2] = {op, handle};
  mj_put(&f, (const char*)head, sizeof head);
  mj_put(&f, (const char*)&ms, sizeof ms);
  put_u32(&f, (uint32_t)an), put_u32(&f, (uint32_t)bn), put_u32(&f, (uint32_t)cn), put_u32(&f, (uint32_t)dn);
  mj_put(&f, a, an), mj_put(&f, b, bn), mj_put(&f, c, cn), mj_put(&f, d, dn);
  if (f.bad || ipc_send(F_START, (uint32_t)t, epoch, f.p, f.n)) ipc_failed(t, f.bad ? "mesh: out of memory" : ipc_fd < 0 ? IPC_NONE : IPC_GONE);
  mj_drop(&f);
  return t;
}

/** SUB or EVENTS: the handle, answered at once, or 0 with why kept for the NEXT on it. */
static int ipc_handle(uint32_t kind, const char* a, size_t an, const char* b, size_t bn) {
  pthread_mutex_lock(&lock);
  Op* o = ipc_op(0);
  int t = o ? o->ticket : 0;
  pthread_mutex_unlock(&lock);
  if (!o) {
    pthread_mutex_lock(&lock);
    mj_drop(&sub_error);
    mj_text(&sub_error, "mesh: too many mesh calls waiting at once");
    pthread_mutex_unlock(&lock);
    return 0;
  }
  MjBuf f = {0};
  if (kind == F_EVENTS) put_u32(&f, (uint32_t)an);
  mj_put(&f, a, an);
  if (b) mj_put(&f, b, bn);
  if (f.bad || ipc_send(kind, (uint32_t)t, ipc_epoch, f.p, f.n)) ipc_failed(t, f.bad ? "mesh: out of memory" : ipc_fd < 0 ? IPC_NONE : IPC_GONE);
  mj_drop(&f);
  for (;;) {
    pthread_mutex_lock(&lock);
    o = ops[t % OPS_MAX];
    if (!o || o->ticket != t) { pthread_mutex_unlock(&lock); return 0; }
    if (o->done) break;
    pthread_mutex_unlock(&lock);
    struct pollfd q = {wake_r, POLLIN, 0};
    poll(&q, 1, 1000);
    th_mesh_woke();  // the scheduler looks at every wait before it waits again: a wake taken here is not lost
  }
  int h = 0;
  if (!o->failed) {
    char num[16] = {0};
    memcpy(num, o->out.p ? o->out.p : "", o->out.n < 15 ? o->out.n : 15);
    h = atoi(num);
  } else {
    mj_drop(&sub_error);
    mj_put(&sub_error, o->out.p ? o->out.p : "", o->out.n);
  }
  free_op(t % OPS_MAX);
  pthread_mutex_unlock(&lock);
  return h;
}

int th_mesh_sub(const char* key, size_t n) {
  if (ipc_keeper) return mesh_run_sub(key, n);
  return ipc_handle(F_SUB, key, n, NULL, 0);
}

int th_mesh_events(const char* t, size_t tn, const char* dev, size_t dn) {
  if (ipc_keeper) return mesh_run_events(t, tn, dev, dn);
  return ipc_handle(F_EVENTS, t, tn, dev, dn);
}

/** A request process waits on nothing of its own: the mesh process keeps the time of every wait. */
int64_t th_mesh_deadline(int64_t now) {
  if (ipc_keeper) return mesh_run_deadline(now);
  return -1;
}

/** tinhost.c th_request_reset: the request is over. Its waits here go, and the mesh process lets go of what it held. */
void th_mesh_reset(void) {
  if (ipc_keeper || ipc_fd < 0) return;
  pthread_mutex_lock(&lock);
  uint32_t ended = ipc_epoch++;
  for (int i = 0; i < OPS_MAX; i++)
    if (ops[i]) free_op(i);
  mj_drop(&sub_error);
  int up = !ipc_dead;
  pthread_mutex_unlock(&lock);
  if (up) ipc_send(F_END, ended, 0, NULL, 0);
}

// ── the mesh process ────────────────────────────────────────────────────────

typedef struct Out {
  struct Out* next;
  size_t n;
  unsigned char b[];
} Out;

typedef struct {
  int fd;  // -1: a free slot
  uint32_t gen, ended;  // ended: every request below it is over
  unsigned char* in;
  size_t in_n, in_cap;
  Out *head, *tail;  // the head is written up to `at`
  size_t at, queued;
} Client;

/** An operation a client waits for. */
typedef struct {
  int client, ticket, op;
  uint32_t gen, req, epoch;
} Wait;

/** A subscription a request made: it goes when the request ends. */
typedef struct {
  int client, handle;
  uint32_t gen, epoch;
} Owned;

static Client* clients;
static int nclients;
static Wait* waits;
static size_t nwaits, cap_waits;
static Owned* owned;
static size_t nowned, cap_owned;
// the out queues: zenoh's threads add latches to them
static pthread_mutex_t out_lock = PTHREAD_MUTEX_INITIALIZER;
// who serves each mounted robot: 0 nobody (a latch goes nowhere), 1 being mounted (a latch waits for its owner), 2 owned
static struct {
  int state, client, latch;  // latch: 0 none waiting, 1 release, 2 hold
  uint32_t gen, epoch;
} owners[MOUNTS];
static volatile sig_atomic_t keeper_stop;

/** Write what a client's queue holds, as far as its socket takes it. out_lock held. */
static void keeper_flush(Client* x) {
  while (x->fd >= 0 && x->head) {
    Out* f = x->head;
    ssize_t w = send(x->fd, f->b + x->at, f->n - x->at, MSG_NOSIGNAL);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return;
    x->at += (size_t)w;
    if (x->at < f->n) return;
    x->head = f->next;
    if (!x->head) x->tail = NULL;
    x->queued -= f->n;
    x->at = 0;
    free(f);
  }
}

/** A frame for client c; `urgent` goes right after the one being written (a latch must not wait behind an answer). */
static void keeper_frame(int c, uint32_t kind, uint32_t a, uint32_t b, const void* p, size_t n, int urgent) {
  Client* x = &clients[c];
  if (x->fd < 0 || x->queued > OUT_MAX) return;
  Out* f = malloc(sizeof(Out) + 16 + n);
  if (!f) return;
  uint32_t h[4] = {(uint32_t)n, kind, a, b};
  memcpy(f->b, h, 16);
  if (n) memcpy(f->b + 16, p, n);
  f->n = 16 + n;
  f->next = NULL;
  if (urgent && x->head) {
    // after the frame being written, or first when none has started
    Out** at = x->at ? &x->head->next : &x->head;
    f->next = *at;
    *at = f;
    if (!f->next) x->tail = f;
  } else {
    if (x->tail) x->tail->next = f;
    else x->head = f;
    x->tail = f;
  }
  x->queued += f->n;
}

/** A zenoh thread: a robot a request serves was e-stopped (on) or released. To that request, at once. */
static void ipc_latch(int mount, int world, int on) {
  if (world <= 0 || mount < 0 || mount >= MOUNTS) return;  // the built-in world: the program latches it when told
  pthread_mutex_lock(&out_lock);
  if (owners[mount].state == 1) owners[mount].latch = on ? 2 : 1;
  else if (owners[mount].state == 2) {
    int c = owners[mount].client;
    if (c < nclients && clients[c].gen == owners[mount].gen) {
      unsigned char v = (unsigned char)on;
      keeper_frame(c, F_LATCH, (uint32_t)world, owners[mount].epoch, &v, 1, 1);
      keeper_flush(&clients[c]);
    }
  }
  pthread_mutex_unlock(&out_lock);
  wake();
}

static void keeper_done(const Wait* w, const unsigned char* r, size_t n) {
  pthread_mutex_lock(&out_lock);
  Client* x = &clients[w->client];
  if (x->fd >= 0 && x->gen == w->gen && w->epoch >= x->ended) keeper_frame(w->client, F_DONE, w->req, 0, r, n, 0);
  pthread_mutex_unlock(&out_lock);
}

static void keeper_answer(int c, uint32_t req, const char* text) {
  Wait w = {c, 0, 0, clients[c].gen, req, clients[c].ended};
  keeper_done(&w, (const unsigned char*)text, strlen(text));
}

/** Let go of subscription h (a request that made it is over). */
static void mesh_unsub(int h) {
  pthread_mutex_lock(&lock);
  Sub* q = h >= 1 && h <= nsubs ? subs[h - 1] : NULL;
  EventSub* e = q ? event_subs[h - 1] : NULL;
  if (q) {
    subs[h - 1] = NULL;
    event_subs[h - 1] = NULL;
    sub_freed[h - 1] = 1;
    sub_gen[h - 1]++;  // a sample of the old subscription still on its way finds no queue
  }
  pthread_mutex_unlock(&lock);
  if (!q) return;
  if (!*q->bt_pattern) z_drop(z_move(q->sub));
  for (int i = 0; i < q->count; i++) free(q->q[(q->head + i) % QUEUE_MAX].p);
  free(q);
  free(e);
}

/** Drop a wait nobody will read: what it would take (an answer, a sample, a served ask) stays for others. */
static void mesh_forget(int ticket) {
  pthread_mutex_lock(&lock);
  Op* o = ticket > 0 ? ops[ticket % OPS_MAX] : NULL;
  if (o && o->ticket == ticket) free_op(ticket % OPS_MAX);
  pthread_mutex_unlock(&lock);
}

/** Requests of client c below `upto` are over (all of them when it left). */
static void keeper_end(int c, uint32_t upto) {
  Client* x = &clients[c];
  if (upto > x->ended) x->ended = upto;
  for (size_t i = 0; i < nowned;) {
    Owned* s = &owned[i];
    if (s->client == c && s->gen == x->gen && s->epoch < x->ended) {
      mesh_unsub(s->handle);
      owned[i] = owned[--nowned];
    } else i++;
  }
  for (size_t i = 0; i < nwaits;) {
    Wait* w = &waits[i];
    // a serve in progress finishes (the name is the server's, as under tin serve); the rest waits for nothing now
    int takes = w->op == OP_BT_RECEIVE || w->op == OP_BT_SEND || w->op == OP_PEERS || w->op == OP_ASK || w->op == OP_NEXT || w->op == OP_TAKE || w->op == OP_DEVICES || w->op == OP_RPC || w->op == OP_ACT;
    if (w->client == c && w->gen == x->gen && w->epoch < x->ended && takes) {
      mesh_forget(w->ticket);
      waits[i] = waits[--nwaits];
    } else i++;
  }
  pthread_mutex_lock(&out_lock);
  for (int i = 0; i < MOUNTS; i++)
    if (owners[i].state == 2 && owners[i].client == c && owners[i].gen == x->gen && owners[i].epoch < x->ended) owners[i].state = 0;
  pthread_mutex_unlock(&out_lock);
}

static void keeper_close(int c) {
  keeper_end(c, UINT32_MAX);
  pthread_mutex_lock(&out_lock);
  Client* x = &clients[c];
  close(x->fd);
  x->fd = -1;
  x->gen++;
  free(x->in);
  x->in = NULL, x->in_n = x->in_cap = 0;
  while (x->head) { Out* f = x->head; x->head = f->next; free(f); }
  x->tail = NULL, x->at = x->queued = 0;
  pthread_mutex_unlock(&out_lock);
}

static void keeper_wait(int c, uint32_t req, uint32_t epoch, int ticket, int op) {
  if (nwaits == cap_waits) {
    size_t n = cap_waits ? cap_waits * 2 : 64;
    Wait* w = realloc(waits, n * sizeof(Wait));
    if (!w) { mesh_forget(ticket); keeper_answer(c, req, "-mesh: out of memory"); return; }
    waits = w, cap_waits = n;
  }
  waits[nwaits++] = (Wait){c, ticket, op, clients[c].gen, req, epoch};
}

/** START: the operation, run here as a program's own call. 0, or -1 for a frame that is not one. */
static int keeper_start(int c, uint32_t req, uint32_t epoch, const unsigned char* p, size_t n) {
  if (n < 32) return -1;
  int32_t op, handle;
  double ms;
  uint32_t len[4];
  memcpy(&op, p, 4), memcpy(&handle, p + 4, 4), memcpy(&ms, p + 8, 8), memcpy(len, p + 16, 16);
  size_t total = 32;
  for (int i = 0; i < 4; i++) total += len[i];
  if (total != n) return -1;
  const char* s[4];
  size_t at = 32;
  for (int i = 0; i < 4; i++) s[i] = (const char*)p + at, at += len[i];
  int mount = op == 12;
  if (mount) {
    pthread_mutex_lock(&out_lock);
    for (int i = 0; i < MOUNTS; i++)
      if (!mounts[i].used) owners[i].state = 1, owners[i].latch = 0;
    pthread_mutex_unlock(&out_lock);
  }
  int t = mesh_run_start(op, handle, s[0], len[0], s[1], len[1], s[2], len[2], s[3], len[3], ms);
  if (mount) {
    pthread_mutex_lock(&out_lock);
    for (int i = 0; i < MOUNTS; i++) {
      if (owners[i].state != 1) continue;
      if (!mounts[i].used) { owners[i].state = 0; continue; }
      owners[i].state = 2, owners[i].client = c, owners[i].gen = clients[c].gen, owners[i].epoch = epoch;
      if (owners[i].latch && mounts[i].world > 0) {
        unsigned char v = owners[i].latch == 2;
        keeper_frame(c, F_LATCH, (uint32_t)mounts[i].world, epoch, &v, 1, 1);
      }
    }
    pthread_mutex_unlock(&out_lock);
  }
  keeper_wait(c, req, epoch, t, op);
  return 0;
}

/** SUB / EVENTS: the handle now. */
static int keeper_handle(int c, uint32_t kind, uint32_t req, uint32_t epoch, const unsigned char* p, size_t n) {
  int h;
  if (kind == F_SUB) h = mesh_run_sub((const char*)p, n);
  else {
    uint32_t tn;
    if (n < 4) return -1;
    memcpy(&tn, p, 4);
    if (tn > n - 4) return -1;
    h = mesh_run_events((const char*)p + 4, tn, (const char*)p + 4 + tn, n - 4 - tn);
  }
  MjBuf r = {0};
  if (h > 0) {
    char num[24];
    snprintf(num, sizeof num, "+%d", h);
    mj_text(&r, num);
    if (nowned == cap_owned) {
      size_t m = cap_owned ? cap_owned * 2 : 64;
      Owned* o = realloc(owned, m * sizeof(Owned));
      if (o) owned = o, cap_owned = m;
    }
    if (nowned < cap_owned) owned[nowned++] = (Owned){c, h, clients[c].gen, epoch};
  } else {
    pthread_mutex_lock(&lock);
    mj_text(&r, "-");
    mj_put(&r, sub_error.p ? sub_error.p : "", sub_error.n);
    pthread_mutex_unlock(&lock);
  }
  Wait w = {c, 0, 0, clients[c].gen, req, epoch};
  keeper_done(&w, (const unsigned char*)(r.p ? r.p : "-mesh: out of memory"), r.p ? r.n : 20);
  mj_drop(&r);
  return 0;
}

/** Read what client c sent and do it; a frame that is not one ends the connection. */
static void keeper_read(int c) {
  Client* x = &clients[c];
  int gone = 0;
  for (int rounds = 0; rounds < 16; rounds++) {
    if (x->in_cap - x->in_n < 65536) {
      size_t m = x->in_cap ? x->in_cap * 2 : 131072;
      unsigned char* b = realloc(x->in, m);
      if (!b) { gone = 1; break; }
      x->in = b, x->in_cap = m;
    }
    ssize_t r = read(x->fd, x->in + x->in_n, x->in_cap - x->in_n);
    if (r < 0 && errno == EINTR) continue;
    if (r == 0 || (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) { gone = 1; break; }
    if (r < 0) break;
    x->in_n += (size_t)r;
    if ((size_t)r < 65536) break;
  }
  size_t at = 0;
  while (!gone && x->in_n - at >= 16) {
    uint32_t h[4];
    memcpy(h, x->in + at, 16);
    if (h[0] > FRAME_MAX) { gone = 1; break; }
    if (x->in_n - at - 16 < h[0]) break;
    const unsigned char* p = x->in + at + 16;
    int bad = 0;
    if (h[1] == F_START) bad = keeper_start(c, h[2], h[3], p, h[0]);
    else if (h[1] == F_SUB || h[1] == F_EVENTS) bad = keeper_handle(c, h[1], h[2], h[3], p, h[0]);
    else if (h[1] == F_END) keeper_end(c, h[2] + 1);
    else bad = 1;
    if (bad) { gone = 1; break; }
    at += 16 + h[0];
  }
  if (gone) { keeper_close(c); return; }
  if (at) memmove(x->in, x->in + at, x->in_n - at), x->in_n -= at;
}

/** Every wait whose operation is done: its answer to its client. */
static void keeper_sweep(void) {
  for (size_t i = 0; i < nwaits;) {
    if (!th_mesh_try(waits[i].ticket)) { i++; continue; }
    size_t n;
    const unsigned char* r = th_result(&n);
    keeper_done(&waits[i], r, n);
    waits[i] = waits[--nwaits];
  }
}

static void keeper_accept(void) {
  for (;;) {
    int fd = accept(ipc_listen, NULL, NULL);
    if (fd < 0) return;
    fcntl(fd, F_SETFD, FD_CLOEXEC);
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
    ipc_no_sigpipe(fd);
    pthread_mutex_lock(&out_lock);
    int c = -1;
    for (int i = 0; i < nclients && c < 0; i++)
      if (clients[i].fd < 0) c = i;
    if (c < 0) {
      Client* more = realloc(clients, (size_t)(nclients + 1) * sizeof(Client));
      if (more) {
        clients = more;
        c = nclients++;
        memset(&clients[c], 0, sizeof(Client));
        clients[c].fd = -1;
      }
    }
    if (c >= 0) clients[c].fd = fd, clients[c].ended = 0;
    pthread_mutex_unlock(&out_lock);
    if (c < 0) close(fd);
  }
}

static void keeper_on_signal(int sig) { (void)sig; keeper_stop = 1; }

/** The mesh process: clients in, mesh.c's operations, answers out, until the server stops. */
static void keeper_main(void) {
  ipc_keeper = 1;
  pid_t parent = getppid();
  signal(SIGTERM, keeper_on_signal);
  signal(SIGINT, keeper_on_signal);
  signal(SIGPIPE, SIG_IGN);
  signal(SIGCHLD, SIG_DFL);
  fcntl(ipc_listen, F_SETFL, fcntl(ipc_listen, F_GETFL) | O_NONBLOCK);
  struct pollfd* q = NULL;
  int* who = NULL;
  int cap = 0;
  while (!keeper_stop && getppid() == parent) {
    if (nclients + 2 > cap) {
      int m = (nclients + 2) * 2;
      struct pollfd* nq = realloc(q, (size_t)m * sizeof *q);
      if (nq) q = nq;
      int* nw = realloc(who, (size_t)m * sizeof *who);
      if (nw) who = nw;
      if (!nq || !nw) break;
      cap = m;
    }
    int m = 0;
    q[m] = (struct pollfd){ipc_listen, POLLIN, 0}, who[m++] = -1;
    if (wake_r >= 0) q[m] = (struct pollfd){wake_r, POLLIN, 0}, who[m++] = -2;
    pthread_mutex_lock(&out_lock);
    for (int c = 0; c < nclients; c++)
      if (clients[c].fd >= 0) q[m] = (struct pollfd){clients[c].fd, (short)(POLLIN | (clients[c].head ? POLLOUT : 0)), 0}, who[m++] = c;
    pthread_mutex_unlock(&out_lock);
    int timeout = 200;  // and look at the parent again
    int64_t now = now_ns(), due = mesh_run_deadline(now);
    if (due >= 0) {
      int64_t left = due - now;
      int ms = left <= 0 ? 0 : (int)((left + 999999) / 1000000);
      if (ms < timeout) timeout = ms;
    }
    if (poll(q, (nfds_t)m, timeout) < 0 && errno != EINTR) break;
    for (int j = 0; j < m; j++) {
      if (!q[j].revents) continue;
      if (who[j] == -1) keeper_accept();
      else if (who[j] == -2) th_mesh_woke();
      else if (clients[who[j]].fd == q[j].fd && (q[j].revents & (POLLIN | POLLHUP | POLLERR))) keeper_read(who[j]);
    }
    keeper_sweep();
    pthread_mutex_lock(&out_lock);
    for (int c = 0; c < nclients; c++) {
      keeper_flush(&clients[c]);
      if (clients[c].fd >= 0 && clients[c].queued > OUT_MAX) {
        pthread_mutex_unlock(&out_lock);
        keeper_close(c);  // it reads nothing any more
        pthread_mutex_lock(&out_lock);
      }
    }
    pthread_mutex_unlock(&out_lock);
  }
  th_mesh_shutdown();
  _exit(0);
}

// ── the supervisor's side (tinhost.c th_serve) ──────────────────────────────

static void ipc_spawn(void) {
  int alive[2];
  if (pipe(alive)) alive[0] = alive[1] = -1;
  fflush(NULL);
  pid_t p = fork();
  if (p == 0) {
    if (ipc_http >= 0) close(ipc_http);
    if (alive[0] >= 0) close(alive[0]);
    if (alive[1] >= 0) fcntl(alive[1], F_SETFD, FD_CLOEXEC);  // held until this process ends
    keeper_main();
  }
  if (alive[1] >= 0) close(alive[1]);
  if (ipc_alive_r >= 0) close(ipc_alive_r);
  ipc_alive_r = alive[0];
  if (ipc_alive_r >= 0) fcntl(ipc_alive_r, F_SETFD, FD_CLOEXEC);
  ipc_pid = p;
  ipc_spawned = th_clock_mono_ns();
  if (p < 0) fprintf(stderr, "mesh: cannot start the server's mesh process: %s\n", strerror(errno));
}

static void ipc_unlink(void) {
  if (!ipc_path[0]) return;
  unlink(ipc_path);
  char* slash = strrchr(ipc_path, '/');
  if (slash) { *slash = 0; rmdir(ipc_path); *slash = '/'; }
}

/** Mesh directories of servers that were killed: ours whose socket nobody answers. A server that starts at this moment
 *  does not answer yet, so a directory of the last minute stays. */
static void ipc_sweep(void) {
  DIR* d = opendir("/tmp");
  if (!d) return;
  struct dirent* e;
  while ((e = readdir(d))) {
    if (strncmp(e->d_name, "tin-mesh-", 9) != 0 || strlen(e->d_name) != 9 + 6) continue;
    char dir[300], sock[320];
    snprintf(dir, sizeof dir, "/tmp/%s", e->d_name);
    struct stat st;
    if (stat(dir, &st) != 0 || st.st_uid != getuid() || time(NULL) - st.st_mtime < 60) continue;
    snprintf(sock, sizeof sock, "%s/mesh.sock", dir);
    int s = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un a = {0};
    a.sun_family = AF_UNIX;
    snprintf(a.sun_path, sizeof a.sun_path, "%s", sock);
    int live = s >= 0 && connect(s, (struct sockaddr*)&a, sizeof a) == 0;
    if (s >= 0) close(s);
    if (!live) { unlink(sock); rmdir(dir); }
  }
  closedir(d);
}

void th_mesh_serve_end(void);
static void ipc_at_exit(void) { th_mesh_serve_end(); }

/** th_serve, before the workers (or the first request child): the server's mesh process. */
void th_mesh_serve_begin(int http_fd) {
  ipc_sweep();
  char dir[] = "/tmp/tin-mesh-XXXXXX";
  if (!mkdtemp(dir)) { fprintf(stderr, "mesh: cannot make the mesh process's directory: %s\n", strerror(errno)); return; }
  snprintf(ipc_path, sizeof ipc_path, "%s/mesh.sock", dir);
  int l = socket(AF_UNIX, SOCK_STREAM, 0);
  struct sockaddr_un a = {0};
  a.sun_family = AF_UNIX;
  snprintf(a.sun_path, sizeof a.sun_path, "%s", ipc_path);
  if (l < 0 || bind(l, (struct sockaddr*)&a, sizeof a) < 0 || listen(l, 1024) < 0) {
    fprintf(stderr, "mesh: cannot listen for the server's requests: %s\n", strerror(errno));
    if (l >= 0) close(l);
    ipc_unlink();
    ipc_path[0] = 0;
    return;
  }
  fcntl(l, F_SETFD, FD_CLOEXEC);
  ipc_listen = l;
  ipc_http = http_fd;
  ipc_owner = getpid();
  atexit(ipc_at_exit);
  ipc_spawn();
}

/** The supervisor, now and then: a mesh process that ended is replaced (at most once a second). */
void th_mesh_serve_check(void) {
  if (ipc_pid <= 0 || getpid() != ipc_owner || ipc_alive_r < 0) return;
  struct pollfd q = {ipc_alive_r, POLLIN, 0};
  if (poll(&q, 1, 0) <= 0) return;
  if (th_clock_mono_ns() - ipc_spawned < 1000000000ll) return;
  fprintf(stderr, "mesh: the server's mesh process stopped; starting a new one (what it served is gone)\n");
  ipc_spawn();
}

/** The server stops (or tin serve reloads it): so does its mesh process, and its socket goes. */
void th_mesh_serve_end(void) {
  if (getpid() != ipc_owner || !ipc_path[0]) return;
  if (ipc_pid > 0) kill(ipc_pid, SIGTERM);
  ipc_pid = 0;
  ipc_unlink();
  ipc_path[0] = 0;
}
