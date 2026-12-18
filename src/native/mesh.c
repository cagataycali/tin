// std/mesh for `tin build --native` (ABI v1 additive: tinhost.mesh_*; wasi-shim/src/mesh.rs calls it), over zenoh-c,
// the release build scripts/install-native.sh pins. src/mesh-zenoh.ts is the reference: the same keys, JSON, waits and
// messages, so a native program and tin run share one mesh (tests/mesh-native*.test.ts hold them to it).
// Its parts: mesh_json.c (JSON off the network), mesh_gate.c (who is admitted), mesh_identity.c (who signed), mesh_nd.c
// (a robot's arrays) and mesh_strands.c (e-stop, devices, rpc: included below).
//
// -DTIN_BTM adds Bluetooth Messaging (mesh_bluetooth.c), joined only by mesh.bluetooth(). Its node shares the
// mesh lock and wake pipe. btm: addresses and btm:// topics never go to Zenoh, even in a build without a radio.
// Without -DTIN_MESH (a program that does not use the mesh) this is stubs and zenoh is not linked.
//
// In a server (-DTIN_SERVE) these operations run in the server's one mesh process, and its requests reach them through
// mesh_ipc.c (included at the end): the server is one peer, as under tin serve.
//
// With a mesh identity on the machine, what is sent is signed, a Tin peer's answer counts only signed by the
// certificate that owns its id, and serve() takes only such asks; an identity that does not load fails every mesh call.
//
// Everything from the network is untrusted: messages are size capped, parsed by mesh_json.c, and queues are bounded.
// zenoh calls back on its own threads: `lock` guards all state below, and no zenoh function is called while it is held
// (a put delivers to this session's own subscribers on the calling thread).
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "tinhost.h"

#ifndef TIN_MESH

static const char NOT_BUILT[] = "-mesh: this executable was built without the mesh";
int th_mesh_start(int op, int handle, const char* a, size_t an, const char* b, size_t bn, const char* c, size_t cn, const char* d, size_t dn, double ms) {
  (void)op, (void)handle, (void)a, (void)an, (void)b, (void)bn, (void)c, (void)cn, (void)d, (void)dn, (void)ms;
  return 1;
}
int th_mesh_try(int ticket) {
  (void)ticket;
  th_set_result(NOT_BUILT, sizeof NOT_BUILT - 1);
  return 1;
}
int th_mesh_sub(const char* key, size_t n) {
  (void)key, (void)n;
  return 0;
}
int th_mesh_events(const char* t, size_t tn, const char* d, size_t dn) {
  (void)t, (void)tn, (void)d, (void)dn;
  return 0;
}
void th_mesh_shutdown(void) {}

#else

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <pthread.h>
#include <pwd.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include <zenoh.h>

#include "mesh_gate.h"
#include "mesh_identity.h"
#include "mesh_json.h"
#include "mesh_nd.h"

#ifdef TIN_SERVE
// a server: the operations below run in its mesh process, and every other process of the server reaches them through
// mesh_ipc.c (included at the end), which defines these four names
#define th_mesh_start mesh_run_start
#define th_mesh_sub mesh_run_sub
#define th_mesh_events mesh_run_events
#define th_mesh_deadline mesh_run_deadline
#endif

enum { OP_PEERS = 1, OP_ASK = 2, OP_PUT = 3, OP_NEXT = 4, OP_SERVE = 5, OP_TAKE = 6, OP_ANSWER = 7, OP_ESTOP = 8, OP_DEVICES = 9, OP_RPC = 10, OP_ACT = 11 };

enum { OP_BT_OPEN = 14, OP_BT_PEERS, OP_BT_SEND, OP_BT_RECEIVE, OP_BT_SERVE, OP_BT_ASK, OP_BT_ANSWER };
#ifndef TIN_BTM
static const char BT_MISSING[] = "mesh: Bluetooth Messaging needs a native build with TIN_MESH_BLUETOOTH=1";
#endif
static int bt_topic(const char* key, size_t n) { return n >= 6 && !memcmp(key, "btm://", 6); }
static int bt_address(const char* id, size_t n) { return n >= 4 && !memcmp(id, "btm:", 4); }

#define HEARTBEAT_MS 5000
#define PEER_STALE_NS 30000000000ll
#define PEERS_MAX 1024
#define TOOLS_MAX 50
#define DISCOVER_MS 6000
#define ID_MAX 128
#define MESSAGE_MAX (4u << 20)   // one message off the wire; a larger one is dropped
#define ANSWER_MAX (16u << 20)   // a streamed answer
#define QUEUE_MAX 1024           // samples waiting in one subscription
#define QUEUE_BYTES (16u << 20)  // and their bytes
#define SUBS_MAX 256
#define OPS_MAX 8192             // 13 bits of a ticket
#define ASKS 4                   // admitted and not yet answered (mesh_gate.c's in-flight limit)
#define ASK_TEXT 64000           // UTF-16 units of an ask the program is handed
#define SERVE_WAIT_NS 1500000000ll  // a new server listens this long for another one with its id

static const char* NAMESPACES[2] = {"tiny", "devduck"};

typedef struct {
  char id[ID_MAX + 1];
  MjBuf host, model, tools;  // JSON text, as peers() prints them; empty until heard
  int fabric;
  int64_t seen;
} Peer;

typedef struct {
  char* p;
  size_t n;
} Sample;

typedef struct {
  Sample q[QUEUE_MAX];
  int head, count;
  size_t bytes;
  int warned;
  char bt_pattern[64];  // non-empty only for Bluetooth subscriptions
  z_owned_subscriber_t sub;
} Sub;

struct Query;  // mesh_strands.c

typedef struct {
  struct Query* q;
  int is_signed;  // an ask whose answer must be signed by the peer's certificate
  int ticket, kind, phase, woke, done, failed, sub;
  int64_t deadline;  // what it waits for next (monotonic ns)
  double ms;
  char peer[ID_MAX + 1];
  MjBuf text, out;  // ask: what to send; its answer (or why it failed)
  MjBuf chunks;
  char turn[17];
} Op;

/** An admitted ask: waiting for the program (queued), or taken and not yet answered. */
typedef struct {
  int used, queued, ns, chunks;
  uint64_t seq;
  char turn[ID_MAX + 1], from[ID_MAX + 1];
  char by[65];  // the signer's name, "" when serving open
  double hop;
  MjBuf text;
  int64_t due;  // when it is answered for the program
} Asked;

static Asked asked[ASKS];
static uint64_t asks_seen;
static MeshGate* gate;
static char serving[ID_MAX + 1];  // the served name, "" while not serving
static char pending[ID_MAX + 1];  // the name of a serve() still waiting
static int serving_open, served_handle, collided;
static char wanted_id[ID_MAX + 1];  // a served agent's stable id, set before the session opens
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static int state;  // 0 not opened, 1 open, -1 failed
static char open_error[1024];  // room for an identity's path
static z_owned_session_t session;
static char my_id[ID_MAX + 1];
static char host_name[256];
static char started[32];
static int64_t opened_ns;
static int wake_r = -1, wake_w = -1, stop_r = -1, stop_w = -1;
static pthread_t beat_thread;
static int beating;
static Peer* peers[PEERS_MAX];
static Sub* subs[SUBS_MAX];
static int nsubs;
static Op* ops[OPS_MAX];
static int generation;
static MjBuf sub_error;
// this machine on either fabric: made with the first session
static int named;  // 0 not yet, 1 made, -1 failed (names_error)
static MjBuf names_error;
static MiIdentity* identity;  // NULL: this machine has none
static int strands_state;  // as `state`, for the strands session
static char strands_error[1024];
static z_owned_session_t strands;
static char strands_peer_id[100];
static int ensure_open(void);
static int ensure_strands(void);

static int64_t now_ns(void) { return th_clock_mono_ns(); }

// a server's mesh process lets go of the subscriptions of a request that ended (mesh_ipc.c): which slots are free again,
// and each slot's generation, part of its samples' context, so a late sample of the old subscription finds no queue
static char sub_freed[SUBS_MAX];
static uintptr_t sub_gen[SUBS_MAX];
/** The slot for a new subscription: one let go of, else the next. Lock held. */
static int sub_slot(void) {
  for (int i = 0; i < nsubs; i++)
    if (sub_freed[i] && !subs[i]) return i;
  return nsubs;
}
/** A subscription's context for zenoh: its slot and the slot's generation. */
static intptr_t sub_context(int i) { return (intptr_t)(i + SUBS_MAX * sub_gen[i]); }
/** The slot a context names, or -1 when that subscription is gone. Lock held. */
static int sub_of(intptr_t c) {
  int i = (int)(c % SUBS_MAX);
  return c >= 0 && (uintptr_t)(c / SUBS_MAX) == sub_gen[i] && i < nsubs ? i : -1;
}

static void wake(void) {
  char c = 1;
  if (wake_w >= 0 && write(wake_w, &c, 1) < 0) {}  // full: a wake-up is already waiting
}

// ── the rules src/mesh-host.ts holds ────────────────────────────────────────

/** One key segment a peer may name (MESH_ID). */
static int mesh_id(const char* s, size_t n) {
  if (n < 1 || n > ID_MAX) return 0;
  for (size_t i = 0; i < n; i++) {
    char c = s[i];
    if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '.' || c == ':' || c == '-')) return 0;
  }
  return 1;
}

/** "mesh: ..." into `why` when `key` may not be published on (publish = 1) or subscribed to; 0 when it may. */
static int bad_key(const char* key, size_t n, int publish, MjBuf* why) {
  if (!n) { mj_text(why, "mesh: an empty key"); return 1; }
  for (size_t from = 0, i = 0; i <= n; i++) {
    if (i < n && key[i] != '/') continue;
    const char* seg = key + from;
    size_t sn = i - from;
    from = i + 1;
    if ((sn == 1 && seg[0] == '*') || (sn == 2 && !memcmp(seg, "**", 2)) || mesh_id(seg, sn)) continue;
    mj_text(why, "mesh: key segment ");
    mj_quote(why, seg, sn);
    mj_text(why, " must be letters, digits or _ . : - (or * / **)");
    return 1;
  }
  if (publish && memchr(key, '*', n)) {
    mj_text(why, "mesh: cannot publish on a wildcard key ");
    mj_put(why, key, n);
    return 1;
  }
  // the fabrics' own keys: a first segment that is a reserved root, or a wildcard that would include one
  size_t rn = 0;
  while (rn < n && key[rn] != '/') rn++;
  static const char* reserved[] = {"tiny", "devduck", "strands", "tin"};
  int own = 0;
  for (int i = 0; i < 4; i++)
    if (strlen(reserved[i]) == rn && !memcmp(key, reserved[i], rn)) own = 1;
  int wild = (rn == 1 && key[0] == '*') || (rn == 2 && !memcmp(key, "**", 2));
  if (!own && !wild) return 0;
  mj_text(why, "mesh: ");
  if (own) {
    mj_put(why, key, rn);
    mj_text(why, "/… belongs to the mesh itself");
  } else {
    mj_text(why, "a wildcard first segment (");
    mj_put(why, key, rn);
    mj_text(why, ") would include the mesh's own keys (tiny/…, devduck/…, strands/…, tin/…)");
  }
  mj_text(why, publish ? "; use mesh.ask, mesh.estop or a robot in world: mesh instead of publish" : "; use mesh.peers(), mesh.ask, mesh.events or a robot in world: mesh instead of subscribe");
  return 1;
}

/** Where this machine's identity is (src/mesh-identity.ts identityDir); 0: it has none. */
static int identity_dir(MjBuf* out) {
  const char* named_dir = getenv("TIN_MESH_IDENTITY");
  if (!named_dir || !*named_dir) named_dir = getenv("STRANDS_MESH_IDENTITY");
  if (named_dir && *named_dir) { mj_text(out, named_dir); return 1; }
  const char* home = getenv("HOME");
  if (!home) {
    struct passwd* pw = getpwuid(getuid());  // as os.homedir() does
    home = pw ? pw->pw_dir : NULL;
  }
  if (!home) return 0;
  const char* dirs[] = {".tin/mesh/identity", ".strands/mesh/identity"};
  for (int i = 0; i < 2; i++) {
    MjBuf path = {0};
    struct stat st;
    mj_text(&path, home);
    mj_text(&path, "/");
    mj_text(&path, dirs[i]);
    size_t n = path.n;
    mj_text(&path, "/cert.pem");
    int there = !path.bad && stat(path.p, &st) == 0;
    if (there) mj_put(out, path.p, n);
    mj_drop(&path);
    if (there) return 1;
  }
  return 0;
}

/** Does certificate name `signer` own the peer id: tin-<signer>.…? */
static int owns(const char* signer, const char* id) {
  size_t n = strlen(signer);
  return !strncmp(id, "tin-", 4) && !strncmp(id + 4, signer, n) && id[4 + n] == '.';
}

static const char NO_RELAY[] = "mesh: this program answers unsigned asks (serveOpen), so it may not ask or publish on the mesh itself";

// ── sending ─────────────────────────────────────────────────────────────────

static int put_text(const char* key, const char* p, size_t n) {
  z_view_keyexpr_t ke;
  if (z_view_keyexpr_from_str(&ke, key) < 0) return -1;
  z_owned_bytes_t b;
  if (z_bytes_copy_from_buf(&b, (const uint8_t*)p, n) < 0) return -1;
  return z_put(z_loan(session), z_loan(ke), z_move(b), NULL);
}

static double wall_s(void) { return th_clock_wall_ms() / 1000.0; }

static void beat(void) {
  MjBuf m = {0};
  char num[64];
  mj_text(&m, "{\"instance_id\":");
  mj_quote(&m, my_id, strlen(my_id));
  mj_text(&m, ",\"hostname\":");
  mj_quote(&m, host_name, strlen(host_name));
  char name[ID_MAX + 1];
  pthread_mutex_lock(&lock);
  strcpy(name, serving);
  pthread_mutex_unlock(&lock);
  mj_text(&m, ",\"model\":\"tin");
  if (*name) { mj_text(&m, " ("); mj_text(&m, name); mj_text(&m, ")"); }
  snprintf(num, sizeof num, "\",\"timestamp\":%.3f", wall_s());
  mj_text(&m, num);
#if defined(__APPLE__)
  mj_text(&m, ",\"platform\":\"darwin-");
#else
  mj_text(&m, ",\"platform\":\"linux-");
#endif
#if defined(__aarch64__)
  mj_text(&m, "arm64\"");
#else
  mj_text(&m, "x64\"");
#endif
  // no working directory and no system prompt in presence
  mj_text(&m, ",\"cwd\":\"\",\"started\":");
  mj_quote(&m, started, strlen(started));
  mj_text(&m, ",\"tools\":[");
  if (*name) mj_quote(&m, name, strlen(name));
  mj_text(&m, *name ? "],\"tool_count\":1" : "],\"tool_count\":0");
  mj_text(&m, ",\"system_prompt\":\"\",\"python_version\":\"\",\"node_version\":\"\"}");
  for (int i = 0; i < 2 && !m.bad; i++) {
    char key[200];
    snprintf(key, sizeof key, "%s/presence/%s", NAMESPACES[i], my_id);
    put_text(key, m.p, m.n);  // a heartbeat that does not go out is the next one's job
  }
  mj_drop(&m);
}

// ── receiving (zenoh's threads) ─────────────────────────────────────────────

static Peer* find_peer(const char* id) {
  for (int i = 0; i < PEERS_MAX; i++)
    if (peers[i] && !strcmp(peers[i]->id, id)) return peers[i];
  return NULL;
}

static void drop_peer(int i) {
  mj_drop(&peers[i]->host);
  mj_drop(&peers[i]->model);
  mj_drop(&peers[i]->tools);
  free(peers[i]);
  peers[i] = NULL;
}

static void evict_stale(int64_t now) {
  for (int i = 0; i < PEERS_MAX; i++)
    if (peers[i] && now - peers[i]->seen > PEER_STALE_NS) drop_peer(i);
}

/** The first `max` UTF-16 units of s (JavaScript's slice), appended: half a pair at the cut becomes U+FFFD. */
static void slice16(MjBuf* to, const char* s, size_t n, int max) {
  size_t i = 0;
  int units = 0;
  while (i < n) {
    unsigned char c = (unsigned char)s[i];
    size_t w = c < 0x80 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
    int u = w == 4 ? 2 : 1;
    if (units + u > max || i + w > n) break;
    units += u;
    i += w;
  }
  mj_put(to, s, i);
  if (units == max - 1 && i < n && (unsigned char)s[i] >= 0xf0) mj_text(to, "\xef\xbf\xbd");
}

/** A string's first 256 UTF-16 units, quoted into `to`. */
static void keep_text(MjBuf* to, const MjNode* v) {
  MjBuf cut = {0};
  slice16(&cut, v->str, v->str_len, 256);
  to->n = 0;
  mj_quote(to, cut.p ? cut.p : "", cut.n);
  mj_drop(&cut);
}

static int is_text(const MjDoc* d, int v, const char* s) {
  return v >= 0 && d->nodes[v].kind == MJ_STRING && d->nodes[v].str_len == strlen(s) && !memcmp(d->nodes[v].str, s, d->nodes[v].str_len);
}

static void on_presence(int ns, const MjDoc* d) {
  int v = mj_get(d, 0, "instance_id");
  if (v < 0 || d->nodes[v].kind != MJ_STRING || !mesh_id(d->nodes[v].str, d->nodes[v].str_len)) return;
  char id[ID_MAX + 1];
  memcpy(id, d->nodes[v].str, d->nodes[v].str_len);
  id[d->nodes[v].str_len] = 0;
  if (bt_address(id, strlen(id))) return;  // a LAN heartbeat cannot announce a Bluetooth ID
  pthread_mutex_lock(&lock);
  // our own id from another program (not our own heartbeat: a different start time) is a collision
  if (!strcmp(id, my_id) && !is_text(d, mj_get(d, 0, "started"), started)) collided = 1;
  if (strcmp(id, my_id)) {
    int64_t now = now_ns();
    Peer* p = find_peer(id);
    if (!p) {
      evict_stale(now);
      int slot = -1, oldest = 0;
      for (int i = 0; i < PEERS_MAX && slot < 0; i++) {
        if (!peers[i]) slot = i;
        else if (peers[i]->seen < peers[oldest]->seen) oldest = i;
      }
      if (slot < 0) { drop_peer(oldest); slot = oldest; }
      p = peers[slot] = calloc(1, sizeof(Peer));
      if (p) {
        strcpy(p->id, id);
        p->fabric = ns;
      }
    } else if (p->fabric != ns) p->fabric = 0;  // on both: "tiny"
    if (p) {
      int h = mj_get(d, 0, "hostname"), m = mj_get(d, 0, "model"), t = mj_get(d, 0, "tools");
      if (h >= 0 && d->nodes[h].kind == MJ_STRING) keep_text(&p->host, &d->nodes[h]);
      if (m >= 0 && d->nodes[m].kind == MJ_STRING) keep_text(&p->model, &d->nodes[m]);
      if (t >= 0 && d->nodes[t].kind == MJ_ARRAY) {
        p->tools.n = 0;
        mj_text(&p->tools, "[");
        int kept = 0;
        for (int i = t + 1; i < d->nodes[t].next && kept < TOOLS_MAX; i = d->nodes[i].next) {
          const MjNode* x = &d->nodes[i];
          if (x->kind != MJ_STRING || !mesh_id(x->str, x->str_len)) continue;
          if (kept++) mj_text(&p->tools, ",");
          mj_quote(&p->tools, x->str, x->str_len);
        }
        mj_text(&p->tools, "]");
      }
      p->seen = now;
    }
  }
  pthread_mutex_unlock(&lock);
  wake();
}

// ── a served agent ──────────────────────────────────────────────────────────

static double now_ms(void) { return (double)now_ns() / 1e6; }

static int64_t after(int64_t from, double ms) {
  if (!(ms >= 1)) ms = 1;  // as setTimeout
  if (ms > 2147483647.0) ms = 2147483647.0;
  return from + (int64_t)(ms * 1e6);
}

/** One reply to an asker: {"type":type, …} with `field` set to the text, on the namespace the ask came by. */
static void numbered_reply(MjBuf* m, const char* type, const char* turn, const char* field, const char* p, size_t n, int chunks) {
  mj_text(m, "{\"type\":\"");
  mj_text(m, type);
  mj_text(m, "\",\"responder_id\":");
  mj_quote(m, my_id, strlen(my_id));
  mj_text(m, ",\"turn_id\":");
  mj_quote(m, turn, strlen(turn));
  if (field) {
    mj_text(m, ",\"");
    mj_text(m, field);
    mj_text(m, "\":");
    mj_quote(m, p, n);
  }
  if (!strcmp(type, "stream")) { mj_text(m, ",\"chunk_type\":\"text\",\"chunk_num\":"); mj_number(m, chunks); }
  if (!strcmp(type, "turn_end")) { mj_text(m, ",\"chunks_sent\":"); mj_number(m, chunks); }
  char num[48];
  snprintf(num, sizeof num, ",\"timestamp\":%.3f}", wall_s());
  mj_text(m, num);
}

static void reply_message(MjBuf* m, const char* type, const char* turn, const char* field, const char* p, size_t n) {
  numbered_reply(m, type, turn, field, p, n, 0);
}

/** Send a reply built by reply_message; 0 or < 0. Not under the lock. */
static int respond(int ns, const char* from, const char* turn, MjBuf* m) {
  char key[2 * ID_MAX + 40];
  snprintf(key, sizeof key, "%s/response/%s/%s", NAMESPACES[ns], from, turn);
  int r = -1;
  if (!m->bad && identity) {
    // a served agent with an identity signs its replies, so the asker can tell them from a forgery
    MjBuf sealed = {0};
    if (mi_seal(identity, m->p, m->n, &sealed) == 0) r = put_text(key, sealed.p, sealed.n);
    mj_drop(&sealed);
  } else if (!m->bad) r = put_text(key, m->p, m->n);
  mj_drop(m);
  return r;
}

static Asked* open_ask(const char* turn) {
  for (int i = 0; i < ASKS; i++)
    if (asked[i].used && !strcmp(asked[i].turn, turn)) return &asked[i];
  return NULL;
}

static void close_ask(Asked* a) {
  mj_drop(&a->text);
  a->used = 0;
  mg_done(gate);
}

/** Wake the heartbeat thread to look at its deadlines again. */
static void kick(void) {
  char c = 'k';
  if (stop_w >= 0 && write(stop_w, &c, 1) < 0) {}
}

/** An ask for this agent ({ns}/cmd/{id} or {ns}/broadcast), on a zenoh thread. */
static void on_cmd(int ns, const MjDoc* d) {
  int f = mj_get(d, 0, "sender_id"), t = mj_get(d, 0, "turn_id"), c = mj_get(d, 0, "command");
  // the sender's id and turn become key segments of the reply: one segment each
  if (f < 0 || d->nodes[f].kind != MJ_STRING || !mesh_id(d->nodes[f].str, d->nodes[f].str_len)) return;
  if (bt_address(d->nodes[f].str, d->nodes[f].str_len)) return;
  if (t < 0 || d->nodes[t].kind != MJ_STRING || !mesh_id(d->nodes[t].str, d->nodes[t].str_len)) return;
  if (c < 0 || d->nodes[c].kind != MJ_STRING) return;
  char from[ID_MAX + 1] = {0}, turn[ID_MAX + 1] = {0};
  memcpy(from, d->nodes[f].str, d->nodes[f].str_len);
  memcpy(turn, d->nodes[t].str, d->nodes[t].str_len);
  pthread_mutex_lock(&lock);
  double now = now_ms();
  if (!*serving || !strcmp(from, my_id) || mg_repeat(gate, from, turn, now)) { pthread_mutex_unlock(&lock); return; }
  char by[MI_NAME_MAX + 1] = {0};
  if (!serving_open) {
    // signed by a certificate from this mesh's CA, for an id that signer owns, and fresh
    MiSigner signer;
    MjBuf no = {0};
    if (identity && mi_verify(identity, d, &signer, &no) == 0) {
      if (!owns(signer.name, from)) {
        mj_text(&no, signer.name);
        mj_text(&no, " signed an ask for ");
        mj_text(&no, from);
        mj_text(&no, ", which is not its own");
      } else {
        char key[3 * ID_MAX + 3];
        snprintf(key, sizeof key, "%s|%s|%s", signer.name, from, turn);
        if (mg_fresh(gate, key, d, mj_get(d, 0, "timestamp"), th_clock_wall_ms(), &no) == 0) strcpy(by, signer.name);
      }
      mi_signer_free(&signer);
    }
    if (!*by) {
      MjBuf said = {0}, refusal = {0};
      mj_text(&said, "Unverified: ");
      mj_put(&said, no.p ? no.p : "", no.n);
      reply_message(&refusal, "error", turn, "error", said.p ? said.p : "", said.n);
      pthread_mutex_unlock(&lock);
      mj_drop(&no);
      mj_drop(&said);
      respond(ns, from, turn, &refusal);
      return;
    }
    mj_drop(&no);
  }
  double hop = mg_hop(d, mj_get(d, 0, "hop"));
  MjBuf why = {0}, m = {0};
  int verdict = MG_REFUSE;
  if (open_ask(turn)) {
    // one turn, one open ask: the program answers by turn, so a second would take the first one's answer
    mj_text(&why, "a turn with this id is already being answered");
  } else verdict = mg_admit(gate, *by ? by : from, turn, hop, 1, *by != 0, now, &why);
  Asked* a = NULL;
  uint64_t seq = 0;
  if (verdict == MG_ADMIT) {
    for (int i = 0; i < ASKS && !a; i++)
      if (!asked[i].used) a = &asked[i];
    if (a) {
      memset(a, 0, sizeof *a);
      a->used = 1;
      a->ns = ns;
      a->seq = seq = ++asks_seen;
      strcpy(a->from, from);
      strcpy(a->turn, turn);
      strcpy(a->by, by);
      a->hop = hop;
      slice16(&a->text, d->nodes[c].str, d->nodes[c].str_len, ASK_TEXT);
      a->due = after(now_ns(), mg_answer_ms());
      reply_message(&m, "ack", turn, NULL, NULL, 0);
    } else mg_done(gate);
  } else if (verdict == MG_REFUSE) reply_message(&m, "error", turn, "error", why.p ? why.p : "", why.n);
  pthread_mutex_unlock(&lock);
  mj_drop(&why);
  if (m.n) respond(ns, from, turn, &m);
  if (a) {
    // queued once the ack is out, so the answer cannot overtake it
    pthread_mutex_lock(&lock);
    if (a->used && a->seq == seq) a->queued = 1;
    pthread_mutex_unlock(&lock);
    kick();
    wake();
  }
}

/** An admitted ask the program never answers is answered for it, and its place freed. */
static void expire(int64_t now) {
  for (int i = 0; i < ASKS; i++) {
    pthread_mutex_lock(&lock);
    Asked* a = &asked[i];
    if (!a->used || a->due > now) { pthread_mutex_unlock(&lock); continue; }
    MjBuf why = {0}, m = {0};
    mj_text(&why, "no answer within ");
    mj_number(&why, mg_answer_ms());
    mj_text(&why, " ms");
    int ns = a->ns;
    char from[ID_MAX + 1], turn[ID_MAX + 1];
    strcpy(from, a->from);
    strcpy(turn, a->turn);
    reply_message(&m, "error", turn, "error", why.p ? why.p : "", why.n);
    close_ask(a);
    pthread_mutex_unlock(&lock);
    mj_drop(&why);
    respond(ns, from, turn, &m);
  }
}

/** The background thread: a heartbeat every 5 s, and the asks whose time is up (the program may be busy or asleep). */
static void* heart(void* arg) {
  (void)arg;
  int64_t beat_at = now_ns() + HEARTBEAT_MS * 1000000ll;
  for (;;) {
    int64_t due = beat_at;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < ASKS; i++)
      if (asked[i].used && asked[i].due < due) due = asked[i].due;
    pthread_mutex_unlock(&lock);
    int64_t left = due - now_ns();
    struct pollfd q = {stop_r, POLLIN, 0};
    if (poll(&q, 1, left <= 0 ? 0 : (int)((left + 999999) / 1000000)) > 0) {
      char buf[64];
      ssize_t n = read(stop_r, buf, sizeof buf);
      for (ssize_t i = 0; i < n; i++)
        if (buf[i] == 'q') return NULL;
    }
    int64_t now = now_ns();
    if (now >= beat_at) {
      beat();
      beat_at = now + HEARTBEAT_MS * 1000000ll;
    }
    expire(now);
  }
}


static void finish(Op* o, int failed, const char* p, size_t n) {
  o->done = 1;
  o->failed = failed;
  o->out.n = 0;
  mj_put(&o->out, p, n);
}

static void fail_with(Op* o, const char* why) { finish(o, 1, why, strlen(why)); }

/** "mesh: <peer>: <what>" as the answer of a failed ask. */
static void peer_error(Op* o, const char* what, size_t n) {
  MjBuf m = {0};
  mj_text(&m, "mesh: ");
  mj_text(&m, o->peer);
  mj_text(&m, ": ");
  mj_put(&m, what, n);
  finish(o, 1, m.p ? m.p : "", m.n);
  mj_drop(&m);
}

static void on_response(const MjDoc* d) {
  int turn = mj_get(d, 0, "turn_id");
  if (turn < 0 || d->nodes[turn].kind != MJ_STRING) return;
  pthread_mutex_lock(&lock);
  for (int i = 0; i < OPS_MAX; i++) {
    Op* o = ops[i];
    if (!o || o->kind != OP_ASK || o->phase != 1 || o->done || !is_text(d, turn, o->turn)) continue;
    // only the peer that was asked answers its turn
    if (!is_text(d, mj_get(d, 0, "responder_id"), o->peer)) break;
    // a Tin peer asked with a signature answers with one, by the certificate that owns its id
    if (o->is_signed) {
      MiSigner signer;
      MjBuf why = {0};
      int ok = mi_verify(identity, d, &signer, &why) == 0;
      if (ok) ok = owns(signer.name, o->peer), mi_signer_free(&signer);
      mj_drop(&why);
      if (!ok) break;
    }
    int type = mj_get(d, 0, "type");
    if (is_text(d, type, "stream")) {
      int data = mj_get(d, 0, "data"), ct = mj_get(d, 0, "chunk_type");
      if (data >= 0 && d->nodes[data].kind == MJ_STRING && (ct < 0 || d->nodes[ct].kind == MJ_NULL || is_text(d, ct, "text"))) {
        if (d->nodes[data].str_len > ANSWER_MAX - o->chunks.n) peer_error(o, "the answer is over 16 MiB", 25);
        else mj_put(&o->chunks, d->nodes[data].str, d->nodes[data].str_len);
      }
    } else if (is_text(d, type, "turn_end")) {
      int r = mj_get(d, 0, "result");
      if (r >= 0 && d->nodes[r].kind == MJ_STRING && d->nodes[r].str_len) finish(o, 0, d->nodes[r].str, d->nodes[r].str_len);
      else finish(o, 0, o->chunks.p ? o->chunks.p : "", o->chunks.n);
    } else if (is_text(d, type, "error")) {
      int e = mj_get(d, 0, "error");
      const MjNode* x = e < 0 ? NULL : &d->nodes[e];
      if (!x || x->kind == MJ_NULL) peer_error(o, "error", 5);
      else if (x->kind == MJ_STRING || x->kind == MJ_NUMBER) peer_error(o, x->str, x->str_len);
      else if (x->kind == MJ_TRUE) peer_error(o, "true", 4);
      else if (x->kind == MJ_FALSE) peer_error(o, "false", 5);
      else peer_error(o, "[object Object]", 15);
    }
    break;
  }
  pthread_mutex_unlock(&lock);
  wake();
}

/** The payload as text (invalid UTF-8 replaced); 0 when it is over the cap or memory ran out. */
static int payload_text(const z_loaned_bytes_t* body, MjBuf* out) {
  size_t n = z_bytes_len(body);
  if (n > MESSAGE_MAX) {
    static int said;
    if (!said) said = 1, fprintf(stderr, "mesh: dropped a message of %zu bytes (the limit is %u)\n", n, MESSAGE_MAX);
    return 0;
  }
  unsigned char* raw = malloc(n ? n : 1);
  if (!raw) return 0;
  z_bytes_reader_t r = z_bytes_get_reader(body);
  size_t got = z_bytes_reader_read(&r, raw, n);
  mj_utf8(out, raw, got);
  free(raw);
  return !out->bad;
}

/** Move a sample onto a bounded queue. Lock held. */
static void queue_sample(Sub* q, MjBuf* text) {
  // oldest first out when the program does not keep up
  while (q->count && (q->count == QUEUE_MAX || q->bytes + text->n > QUEUE_BYTES)) {
    if (!q->warned) q->warned = 1, fprintf(stderr, "mesh: a subscription is full; dropping its oldest samples\n");
    q->bytes -= q->q[q->head].n;
    free(q->q[q->head].p);
    q->head = (q->head + 1) % QUEUE_MAX;
    q->count--;
  }
  Sample* x = &q->q[(q->head + q->count) % QUEUE_MAX];
  x->p = text->p;
  x->n = text->n;
  q->count++;
  q->bytes += text->n;
  text->p = NULL;
}

// context: 0, 1 = presence of that namespace; 2 = a response; 3, 4 = an ask by that namespace; 16 + sub_context(i) =
// subscription i
static void on_sample(z_loaned_sample_t* s, void* context) {
  intptr_t what = (intptr_t)context;
  MjBuf text = {0};
  if (!payload_text(z_sample_payload(s), &text)) { mj_drop(&text); return; }
  if (what >= 16) {
    pthread_mutex_lock(&lock);
    int i = sub_of(what - 16);
    Sub* q = i >= 0 ? subs[i] : NULL;
    if (q) queue_sample(q, &text);
    pthread_mutex_unlock(&lock);
    wake();
  } else {
    MjDoc d;
    if (mj_parse_json(&d, text.p ? text.p : "", text.n) == 0) {
      if (what < 2) on_presence((int)what, &d);
      else if (what == 2) on_response(&d);
      else on_cmd((int)what - 3, &d);
      mj_free(&d);
    }
  }
  mj_drop(&text);
}

static int subscribe(const char* key, intptr_t what, z_owned_subscriber_t* sub) {
  char* k = strdup(key);
  if (!k) return -1;
  z_view_keyexpr_t ke;
  int r = z_view_keyexpr_from_str_autocanonize(&ke, k);
  if (r >= 0) {
    z_owned_closure_sample_t cb;
    z_closure_sample(&cb, on_sample, NULL, (void*)what);
    r = z_declare_subscriber(z_loan(session), sub, z_loan(ke), z_move(cb), NULL);
  }
  free(k);
  return r;
}

// ── the session ─────────────────────────────────────────────────────────────

/** `"a","b"` for each comma-separated endpoint in the variable. */
static int endpoints(MjBuf* out, const char* v) {
  int n = 0;
  while (v && *v) {
    const char* end = strchr(v, ',');
    size_t len = end ? (size_t)(end - v) : strlen(v);
    if (len) {
      if (n++) mj_text(out, ",");
      mj_quote(out, v, len);
    }
    v = end ? end + 1 : NULL;
  }
  return n;
}

static int make_pipe(int* r, int* w) {
  int fd[2];
  if (pipe(fd)) return -1;
  for (int i = 0; i < 2; i++) {
    fcntl(fd[i], F_SETFD, FD_CLOEXEC);
    fcntl(fd[i], F_SETFL, fcntl(fd[i], F_GETFL) | O_NONBLOCK);
  }
  *r = fd[0], *w = fd[1];
  return 0;
}

static void read_host_name(void) {
  char raw[sizeof host_name] = {0};
  if (gethostname(raw, sizeof raw - 1)) strcpy(raw, "tin");
  MjBuf h = {0};
  mj_utf8(&h, (const unsigned char*)raw, strlen(raw));
  snprintf(host_name, sizeof host_name, "%s", h.p ? h.p : "tin");
  mj_drop(&h);
}

/** The host name up to its first dot, as one part of an id. */
static void host_part(char* out, size_t cap, const char* name) {
  size_t n = 0;
  for (const char* p = name; *p && *p != '.' && n < cap - 1; p++)
    out[n++] = (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9') || *p == '_' || *p == '-' ? *p : '-';
  out[n] = 0;
}

/** This machine on the mesh: its identity, host name, id, start time, and the pipes. Once; 0, or names_error. */
static int make_names(void) {
  if (named) return named == 1 ? 0 : -1;
  named = -1;
  MjBuf dir = {0};
  if (identity_dir(&dir)) {
    identity = dir.bad ? NULL : mi_load(dir.p, &names_error);
    mj_drop(&dir);
    if (!identity) { mj_put(&names_error, "", 0); return -1; }
  }
  unsigned char rnd[19];
  if (th_random_fill(rnd, sizeof rnd) != 0) { mj_text(&names_error, "mesh: the system gave no random bytes"); return -1; }
  read_host_name();
  // with an identity the id says whose it is, tin-<cert name>.<6 hex>; else tin-<host>-<6 hex>, no dot (no signer's)
  char part[100];
  host_part(part, sizeof part, host_name);
  if (identity) snprintf(my_id, sizeof my_id, "tin-%s.%02x%02x%02x", mi_name(identity), rnd[0], rnd[1], rnd[2]);
  else snprintf(my_id, sizeof my_id, "tin-%s-%02x%02x%02x", part, rnd[0], rnd[1], rnd[2]);
  // strands' peer id: <cert name>.<16 hex> with an identity (the signer owns it), else 32 hex
  size_t at = 0;
  if (identity) at = (size_t)snprintf(strands_peer_id, sizeof strands_peer_id, "%s.", mi_name(identity));
  for (int i = identity ? 8 : 0; i < 16; i++) at += (size_t)snprintf(strands_peer_id + at, sizeof strands_peer_id - at, "%02x", rnd[3 + i]);
  struct timeval tv;
  gettimeofday(&tv, NULL);
  struct tm tm;
  time_t secs = tv.tv_sec;
  gmtime_r(&secs, &tm);
  size_t sn = strftime(started, sizeof started, "%Y-%m-%dT%H:%M:%S", &tm);
  snprintf(started + sn, sizeof started - sn, ".%03dZ", (int)(tv.tv_usec / 1000));
  if ((wake_r < 0 && make_pipe(&wake_r, &wake_w)) || make_pipe(&stop_r, &stop_w)) { mj_text(&names_error, "mesh: could not make a pipe"); return -1; }
  named = 1;
  return 0;
}

/** A peer session scouting `group`; 0, or "mesh: could not …" in why. */
static int open_session(z_owned_session_t* s, const char* group, const char* connect, const char* listen, char* why, size_t cap) {
  // TIN_MESH_SCOUTING=off: no multicast, no gossip, and only the endpoints named are listened on or connected to
  const char* scout_env = getenv("TIN_MESH_SCOUTING");
  int scout = !(scout_env && !strcmp(scout_env, "off"));
  MjBuf conf = {0}, c = {0}, l = {0};
  int nc = endpoints(&c, connect), nl = endpoints(&l, listen);
  mj_text(&conf, "{mode:\"peer\",scouting:{multicast:{enabled:");
  mj_text(&conf, scout ? "true" : "false");
  mj_text(&conf, ",address:\"");
  mj_text(&conf, group);
  mj_text(&conf, "\"}");
  if (!scout) mj_text(&conf, ",gossip:{enabled:false}");
  // no shared memory: what arrives comes over a socket
  mj_text(&conf, "},transport:{shared_memory:{enabled:false}}");
  if (nc) { mj_text(&conf, ",connect:{endpoints:["); mj_put(&conf, c.p, c.n); mj_text(&conf, "]}"); }
  if (nl || !scout) { mj_text(&conf, ",listen:{endpoints:["); if (nl) mj_put(&conf, l.p, l.n); mj_text(&conf, "]}"); }
  mj_text(&conf, "}");
  mj_drop(&c);
  mj_drop(&l);
  z_owned_config_t config;
  const char* what = "read the configuration (check the TIN_MESH_*CONNECT and *LISTEN endpoints)";
  int r = conf.bad ? -1 : zc_config_from_str(&config, conf.p);
  mj_drop(&conf);
  if (r >= 0) {
    what = "open a Zenoh session";
    r = z_open(s, z_move(config), NULL);
  }
  if (r < 0) snprintf(why, cap, "mesh: could not %s (zenoh error %d)", what, r);
  return r < 0 ? -1 : 0;
}

/** Join the mesh on first use (the tiny / devduck group), as src/mesh-zenoh.ts tinySession does. */
static int ensure_open(void) {
  if (state) return state == 1 ? 0 : -1;
  state = -1;
  if (make_names()) { snprintf(open_error, sizeof open_error, "%s", names_error.p); return -1; }
  if (*wanted_id) strcpy(my_id, wanted_id);
  const char* connect = getenv("TIN_MESH_CONNECT");
  if (!connect) connect = getenv("ZENOH_CONNECT");
  if (open_session(&session, "224.0.0.224:7446", connect, getenv("TIN_MESH_LISTEN"), open_error, sizeof open_error)) return -1;
  state = 1;
  opened_ns = now_ns();
  static z_owned_subscriber_t own[4];
  for (int ns = 0; ns < 2; ns++) {
    char key[220];
    snprintf(key, sizeof key, "%s/presence/*", NAMESPACES[ns]);
    int r = subscribe(key, ns, &own[ns * 2]);
    if (r >= 0) {
      snprintf(key, sizeof key, "%s/response/%s/*", NAMESPACES[ns], my_id);
      r = subscribe(key, 2, &own[ns * 2 + 1]);
    }
    if (r < 0) {
      z_close(z_loan_mut(session), NULL);
      z_drop(z_move(session));
      state = -1;
      snprintf(open_error, sizeof open_error, "mesh: could not subscribe (zenoh error %d)", r);
      return -1;
    }
  }
  beat();
  beating = pthread_create(&beat_thread, NULL, heart, NULL) == 0;
  return 0;
}

/** Join the strands fabric (its own group, 7447) on first use. */
static int ensure_strands(void) {
  if (strands_state) return strands_state == 1 ? 0 : -1;
  strands_state = -1;
  if (make_names()) { snprintf(strands_error, sizeof strands_error, "%s", names_error.p); return -1; }
  if (open_session(&strands, "224.0.0.224:7447", getenv("TIN_MESH_STRANDS_CONNECT"), getenv("TIN_MESH_STRANDS_LISTEN"), strands_error, sizeof strands_error)) return -1;
  strands_state = 1;
  return 0;
}

#ifdef TIN_BTM
#include "mesh_bluetooth.c"
#endif

/** At the end of the program: stop the heartbeat and close the sessions, which sends what is still queued. */
void th_mesh_shutdown(void) {
  static int done;
  if (done) return;
  done = 1;
#ifdef TIN_BTM
  bt_shutdown();
#endif
  if (state == 1) {
    if (beating) {
      char x = 'q';
      if (write(stop_w, &x, 1) == 1) pthread_join(beat_thread, NULL);
    }
    z_close(z_loan_mut(session), NULL);
    z_drop(z_move(session));
  }
  if (strands_state == 1) {
    z_close(z_loan_mut(strands), NULL);
    z_drop(z_move(strands));
  }
}

// ── the operations ──────────────────────────────────────────────────────────

#ifdef TIN_SERVE
static int ipc_keeper;                               // this process is a server's mesh process (mesh_ipc.c)
static void ipc_latch(int mount, int world, int on);  // an e-stop for a robot a request serves, to that request
#endif
#include "mesh_strands.c"

static void free_op(int i) {
#ifdef TIN_BTM
  bt_cancel(ops[i]->ticket);
#endif
  mj_drop(&ops[i]->text);
  mj_drop(&ops[i]->out);
  mj_drop(&ops[i]->chunks);
  free_query(ops[i]->q);
  free(ops[i]);
  ops[i] = NULL;
}

// called with the lock held
static Op* new_op(int kind) {
  int slot = -1;
  for (int i = 0; i < OPS_MAX && slot < 0; i++)
    if (!ops[i]) slot = i;
  if (slot < 0) {
    // full: let go of waits whose task was stopped (nobody asked for their answer long after it was due)
    int64_t old = now_ns() - 60000000000ll;
    for (int i = 0; i < OPS_MAX; i++)
      if (ops[i]->deadline < old) { free_op(i); slot = i; }
  }
  if (slot < 0) return NULL;
  Op* o = ops[slot] = calloc(1, sizeof(Op));
  if (!o) return NULL;
  generation = (generation + 1) & 0x3ffff;
  if (!generation) generation = 1;
  o->ticket = generation * OPS_MAX + slot;
  o->kind = kind;
  o->deadline = now_ns();
  return o;
}

static int64_t discover_ns(void) {
  const char* v = getenv("TIN_MESH_DISCOVER_MS");
  char* end = NULL;
  double ms = v ? strtod(v, &end) : 0;
  if (!v || !end || *end || !(ms > -1e12 && ms < 1e12) || ms == 0) ms = DISCOVER_MS;
  return (int64_t)(ms * 1e6);
}

/** A number as JavaScript prints it (for the milliseconds in a message). */
static void number_text(char* out, size_t cap, double x) {
  for (int p = 1; p <= 17; p++) {
    snprintf(out, cap, "%.*g", p, x);
    if (strtod(out, NULL) == x && (x >= 1e21 || !strchr(out, 'e') || x < 1e-6)) return;
  }
  snprintf(out, cap, "%.0f", x);
}

static void publish(Op* o, const char* key, size_t kn, const char* json, size_t jn) {
  MjBuf why = {0};
  if (bad_key(key, kn, 1, &why)) finish(o, 1, why.p ? why.p : "", why.n);
  else if (serving_open) fail_with(o, NO_RELAY);
  else {
    pthread_mutex_unlock(&lock);
    char* k = malloc(kn + 1);
    int r = -1, opened = ensure_open();
    if (k) memcpy(k, key, kn), k[kn] = 0;
    if (!opened && k) {
      z_view_keyexpr_t ke;
      r = z_view_keyexpr_from_str_autocanonize(&ke, k);
      if (r >= 0) {
        z_owned_bytes_t b;
        r = z_bytes_copy_from_buf(&b, (const uint8_t*)json, jn);
        if (r >= 0) r = z_put(z_loan(session), z_loan(ke), z_move(b), NULL);
      }
    }
    free(k);
    pthread_mutex_lock(&lock);
    if (opened) fail_with(o, open_error);
    else if (r < 0) fail_with(o, "mesh: the publish did not go out");
    else finish(o, 0, "null", 4);
  }
  mj_drop(&why);
}

static void no_open_ask(Op* o, const char* turn, size_t n) {
  MjBuf m = {0};
  mj_text(&m, "mesh: no open ask ");
  mj_put(&m, turn, n);
  finish(o, 1, m.p ? m.p : "", m.n);
  mj_drop(&m);
}

/** serve(name, open): the checks and the session now, the rest after SERVE_WAIT_NS (serve_step). Lock held. */
static void serve_start(Op* o, const char* name, size_t n, int open) {
  const char* trusted = getenv("TIN_MESH_TRUSTED");
  // unsigned asks only on a network the person running the program vouches for
  if (open && !(trusted && !strcmp(trusted, "1"))) {
    fail_with(o, "mesh: serveOpen answers unsigned asks from anyone on the network; run with TIN_MESH_TRUSTED=1 only on a network you trust (signed serving comes with mesh identities)");
    return;
  }
  if (!mesh_id(name, n)) {
    MjBuf m = {0};
    mj_text(&m, "mesh: agent name ");
    mj_quote(&m, name, n);
    mj_text(&m, " must be letters, digits or _ . : -");
    finish(o, 1, m.p ? m.p : "", m.n);
    mj_drop(&m);
    return;
  }
  if (*serving || *pending) {
    char why[ID_MAX + 60];
    snprintf(why, sizeof why, "mesh: this program already serves %s", *serving ? serving : pending);
    fail_with(o, why);
    return;
  }
  if (make_names()) { fail_with(o, names_error.p); return; }
  if (!open && !identity) {
    fail_with(o, "mesh: serve() answers only signed asks, and this machine has no mesh identity: make one with `tin mesh cert NAME` (or serveOpen on a network you trust)");
    return;
  }
  memcpy(o->peer, name, n);
  o->peer[n] = 0;
  // a served agent keeps one id across runs, tin-<cert>.<name> or tin-<host>-<name>, so others can name it: set
  // before the session opens
  if (!state) {
    char part[100], id[2 * ID_MAX];
    host_part(part, sizeof part, host_name);
    if (identity) snprintf(id, sizeof id, "tin-%s.%s", mi_name(identity), o->peer);
    else snprintf(id, sizeof id, "tin-%s-%s", part, o->peer);
    if (mesh_id(id, strlen(id))) strcpy(wanted_id, id);
  }
  strcpy(pending, o->peer);
  pthread_mutex_unlock(&lock);
  int opened = ensure_open();
  pthread_mutex_lock(&lock);
  if (opened) pending[0] = 0, fail_with(o, open_error);
  else o->deadline = now_ns() + SERVE_WAIT_NS;
}

static void serve_step(Op* o) {
  pending[0] = 0;
  // another program already answering as this id: refuse rather than split its asks
  if (collided) {
    MjBuf m = {0};
    mj_text(&m, "mesh: ");
    mj_text(&m, my_id);
    mj_text(&m, " is already on the mesh (another program serves ");
    mj_text(&m, o->peer);
    mj_text(&m, " from this machine)");
    finish(o, 1, m.p ? m.p : "", m.n);
    mj_drop(&m);
    return;
  }
  if (!gate) gate = mg_new(now_ms());
  if (!gate || nsubs >= SUBS_MAX) { fail_with(o, "mesh: no room for another handle"); return; }
  subs[nsubs++] = NULL;  // handles are one sequence, as under tin run
  served_handle = nsubs;
  serving_open = o->sub != 0;
  strcpy(serving, o->peer);
  pthread_mutex_unlock(&lock);
  static z_owned_subscriber_t own[4];
  int r = 0;
  for (int ns = 0; ns < 2 && r >= 0; ns++) {
    char key[220];
    snprintf(key, sizeof key, "%s/cmd/%s", NAMESPACES[ns], my_id);
    r = subscribe(key, 3 + ns, &own[ns * 2]);
    if (r >= 0) {
      snprintf(key, sizeof key, "%s/broadcast", NAMESPACES[ns]);
      r = subscribe(key, 3 + ns, &own[ns * 2 + 1]);
    }
  }
  if (r >= 0) {
    beat();
    // who this program now answers as, and how (the name is a run-time value, tin caps cannot show it)
    fprintf(stderr, "mesh: serving %s as %s (%s; the tiny fabric is cleartext)\n", o->peer, my_id, o->sub ? "open: unsigned asks" : "signed asks only");
  }
  pthread_mutex_lock(&lock);
  if (r < 0) fail_with(o, "mesh: could not subscribe to this agent's asks");
  else {
    char h[16];
    snprintf(h, sizeof h, "%d", served_handle);
    finish(o, 0, h, strlen(h));
  }
}

/** The oldest ask waiting for the program, as std/mesh's Ask. Lock held. */
static void take_step(Op* o, int64_t now) {
  Asked* a = NULL;
  for (int i = 0; i < ASKS; i++)
    if (asked[i].used && asked[i].queued && (!a || asked[i].seq < a->seq)) a = &asked[i];
  if (!a) {
    if (now >= o->deadline) finish(o, 0, "", 0);
    return;
  }
  a->queued = 0;
  MjBuf m = {0};
  mj_text(&m, "{\"turn\":");
  mj_quote(&m, a->turn, strlen(a->turn));
  mj_text(&m, ",\"from\":");
  mj_quote(&m, a->from, strlen(a->from));
  mj_text(&m, ",\"hop\":");
  if (isfinite(a->hop)) mj_number(&m, a->hop); else mj_text(&m, "null");
  mj_text(&m, ",\"by\":");
  mj_quote(&m, a->by, strlen(a->by));
  mj_text(&m, ",\"text\":");
  mj_quote(&m, a->text.p ? a->text.p : "", a->text.n);
  mj_text(&m, "}");
  if (m.bad || a->text.bad) fail_with(o, "mesh: out of memory");
  else finish(o, 0, m.p, m.n);
  mj_drop(&m);
}

/** answer(turn, text, ok): the text as the answer, or as why not. Lock held. */
static void answer(Op* o, int handle, const char* turn, size_t tn, const char* text, size_t n, int ok) {
  Asked* a = NULL;
  for (int i = 0; i < ASKS && handle == served_handle && *serving; i++)
    if (asked[i].used && strlen(asked[i].turn) == tn && !memcmp(asked[i].turn, turn, tn)) a = &asked[i];
  if (!a) { no_open_ask(o, turn, tn); return; }
  int ns = a->ns;
  char from[ID_MAX + 1], t[ID_MAX + 1];
  strcpy(from, a->from);
  strcpy(t, a->turn);
  int partial = ok == 2, send_chunk = partial || (ok && !a->chunks);
  if (send_chunk) a->chunks++;
  int chunks = a->chunks;
  if (!partial) close_ask(a);
  MjBuf clean = {0}, first = {0}, last = {0};
  mj_utf8(&clean, (const unsigned char*)text, n);
  const char* p = clean.p ? clean.p : "";
  if (send_chunk) numbered_reply(&first, "stream", t, "data", p, clean.n, chunks);
  if (!partial) {
    if (ok) numbered_reply(&last, "turn_end", t, "result", p, clean.n, chunks);
    else reply_message(&last, "error", t, "error", p, clean.n);
  }
  int bad = clean.bad;
  pthread_mutex_unlock(&lock);
  int r = 0;
  if (send_chunk) r = respond(ns, from, t, &first);
  if (!partial) {
    if (r >= 0) r = respond(ns, from, t, &last);
    else mj_drop(&last);
  }
  mj_drop(&clean);
  pthread_mutex_lock(&lock);
  if (bad || r < 0) fail_with(o, "mesh: the answer did not go out");
  else if (partial) finish(o, 0, "true", 4);
  else finish(o, 0, "null", 4);
}

/** Start an operation; its ticket for th_mesh_try. a, b, c, d: ask (peer, text), put (key, JSON), serve (name; handle
 *  = open), answer (turn, text; ms = ok), estop (tenant, selector), devices (tenant), rpc and act (tenant, device,
 *  name, JSON arguments). */
int th_mesh_start(int op, int handle, const char* a, size_t an, const char* b, size_t bn, const char* c, size_t cn, const char* d, size_t dn, double ms) {
  pthread_mutex_lock(&lock);
  Op* o = new_op(op);
  if (!o) { pthread_mutex_unlock(&lock); return TH_TOO_BIG; }
  o->ms = ms;
  o->sub = handle;
  if ((op >= OP_BT_OPEN && op <= OP_BT_SERVE) || (op == OP_ASK && bt_address(a, an)) || (op == OP_PUT && bt_topic(a, an))) {
#ifdef TIN_BTM
    bt_start(o, a, an, b, bn);
#else
    fail_with(o, BT_MISSING);
#endif
#ifdef TIN_BTM
  } else if ((op == OP_TAKE || op == OP_ANSWER) && handle == BT_HANDLE) {
    if (!bt_gate) fail_with(o, "mesh: not serving over Bluetooth");
    else if (op == OP_TAKE) o->deadline = after(now_ns(), ms);
    else bt_answer(o, a, an, b, bn, ms);
#endif
  } else if (op == OP_ANSWER && ms == 2 && mount_of(handle)) {
    // A partial reply can never finish a device RPC.
    finish(o, 0, "false", 5);
  } else if (op == OP_PEERS) {
    pthread_mutex_unlock(&lock);
    int opened = ensure_open();
    pthread_mutex_lock(&lock);
    if (opened) fail_with(o, open_error);
    else o->deadline = opened_ns + discover_ns();
  } else if (op == OP_ASK) {
    if (serving_open) fail_with(o, NO_RELAY);
    else if (!mesh_id(a, an)) {
      MjBuf m = {0};
      mj_text(&m, "mesh: peer id ");
      mj_quote(&m, a, an);
      mj_text(&m, " must be letters, digits or _ . : -");
      finish(o, 1, m.p ? m.p : "", m.n);
      mj_drop(&m);
    } else {
      memcpy(o->peer, a, an);
      o->peer[an] = 0;
      mj_utf8(&o->text, (const unsigned char*)b, bn);
      pthread_mutex_unlock(&lock);
      int opened = ensure_open();
      pthread_mutex_lock(&lock);
      if (opened) fail_with(o, open_error);
      else {
        int64_t window = opened_ns + discover_ns(), limit = now_ns() + (int64_t)((ms > 0 ? (ms < 2147483647.0 ? ms : 2147483647.0) : 0) * 1e6);
        o->deadline = window < limit ? window : limit;
      }
    }
  } else if (op == OP_PUT) {
    publish(o, a, an, b, bn);
  } else if (op == OP_NEXT) {
    if (handle == 0) finish(o, 1, sub_error.p ? sub_error.p : "", sub_error.n);
    else if (handle < 1 || handle > nsubs || !subs[handle - 1]) fail_with(o, "mesh: not a subscription");
    else o->deadline = after(now_ns(), ms);
  } else if (op == OP_SERVE) {
    serve_start(o, a, an, handle);
  } else if (op == OP_TAKE) {
    if (mount_of(handle)) o->deadline = after(now_ns(), ms);
    else if (!*serving || handle != served_handle) fail_with(o, "mesh: not serving");
    else o->deadline = after(now_ns(), ms);
  } else if (op == OP_ANSWER) {
    if (mount_of(handle)) mount_answer(o, mount_of(handle), a, an, b, bn, ms != 0);
    else answer(o, handle, a, an, b, bn, ms == 2 ? 2 : ms != 0);
  } else if (op == OP_ESTOP) {
    estop(o, (Str){a, an}, (Str){b, bn});
  } else if (op == OP_DEVICES || op == OP_RPC || op == OP_ACT) {
    query_start(o, (Str){a, an}, (Str){b, bn}, (Str){c, cn}, (Str){d, dn});
  } else if (op == 12) {
    // mesh_mount: a robot served as a strands-robots device (mesh_strands.c)
    mount_start(o, handle, (Str){a, an}, (Str){b, bn}, (Str){c, cn}, ms != 0);
  } else if (op == 13) {
    emit_start(o, handle, (Str){a, an}, (Str){b, bn});
  } else fail_with(o, "mesh: unknown operation");
  int t = o->ticket;
  pthread_mutex_unlock(&lock);
  return t;
}

static int by_id(const void* x, const void* y) { return strcmp((*(Peer* const*)x)->id, (*(Peer* const*)y)->id); }

static void list_peers(Op* o, int64_t now) {
  evict_stale(now);
  static Peer* sorted[PEERS_MAX];
  int n = 0;
  for (int i = 0; i < PEERS_MAX; i++)
    if (peers[i]) sorted[n++] = peers[i];
  qsort(sorted, (size_t)n, sizeof sorted[0], by_id);
  MjBuf m = {0};
  mj_text(&m, "[");
  for (int i = 0; i < n; i++) {
    Peer* p = sorted[i];
    mj_text(&m, i ? ",{\"id\":" : "{\"id\":");
    mj_quote(&m, p->id, strlen(p->id));
    mj_text(&m, ",\"host\":");
    if (p->host.n) mj_put(&m, p->host.p, p->host.n); else mj_text(&m, "\"\"");
    mj_text(&m, ",\"model\":");
    if (p->model.n) mj_put(&m, p->model.p, p->model.n); else mj_text(&m, "\"\"");
    mj_text(&m, ",\"tools\":");
    if (p->tools.n) mj_put(&m, p->tools.p, p->tools.n); else mj_text(&m, "[]");
    mj_text(&m, ",\"fabric\":\"");
    mj_text(&m, NAMESPACES[p->fabric]);
    mj_text(&m, "\"}");
  }
#ifdef TIN_BTM
  if (bt_node) bt_list(&m, n, 0);
#endif
  mj_text(&m, "]");
  if (m.bad) fail_with(o, "mesh: out of memory");
  else finish(o, 0, m.p, m.n);
  mj_drop(&m);
}

/** An ask that is waiting for its peer to be seen: send it once it is (or the wait is over). Lock held. */
static void ask_step(Op* o, int64_t now) {
  // a served name: serve("helper") is heard as tin-<cert>.helper, so ask("helper") goes to that peer when exactly one
  // tin peer serves it; an exact id always wins
  int exact = find_peer(o->peer) != NULL, served = 0;
  const char* hits[PEERS_MAX];
  size_t want = strlen(o->peer);
  if (!exact)
    for (int i = 0; i < PEERS_MAX; i++) {
      if (!peers[i]) continue;
      const char* id = peers[i]->id;
      size_t n = strlen(id);
      if (n > want && !strncmp(id, "tin-", 4) && id[n - want - 1] == '.' && !strcmp(id + n - want, o->peer)) hits[served++] = id;
    }
  if (!exact && !served && now < o->deadline) return;
  if (served > 1) {
    for (int i = 1; i < served; i++)  // sorted, as the message lists them
      for (int j = i; j > 0 && strcmp(hits[j - 1], hits[j]) > 0; j--) { const char* t = hits[j]; hits[j] = hits[j - 1]; hits[j - 1] = t; }
    MjBuf m = {0};
    char num[32];
    snprintf(num, sizeof num, "mesh: %d peers serve ", served);
    mj_text(&m, num);
    mj_quote(&m, o->peer, want);
    mj_text(&m, " (");
    for (int i = 0; i < served; i++) { if (i) mj_text(&m, ", "); mj_text(&m, hits[i]); }
    mj_text(&m, "): ask one by its id");
    finish(o, 1, m.p ? m.p : "", m.n);
    mj_drop(&m);
    return;
  }
  if (served == 1) snprintf(o->peer, sizeof o->peer, "%s", hits[0]);
  unsigned char rnd[4];
  if (th_random_fill(rnd, sizeof rnd) != 0) { fail_with(o, "mesh: the system gave no random bytes"); return; }
  snprintf(o->turn, sizeof o->turn, "%02x%02x%02x%02x", rnd[0], rnd[1], rnd[2], rnd[3]);
  MjBuf m = {0};
  mj_text(&m, "{\"sender_id\":");
  mj_quote(&m, my_id, strlen(my_id));
  mj_text(&m, ",\"turn_id\":\"");
  mj_text(&m, o->turn);
  mj_text(&m, "\",\"command\":");
  mj_quote(&m, o->text.p ? o->text.p : "", o->text.n);
  char num[64];
  snprintf(num, sizeof num, ",\"hop\":1,\"timestamp\":%.3f}", wall_s());
  mj_text(&m, num);
  if (m.bad || o->text.bad) { fail_with(o, "mesh: out of memory"); mj_drop(&m); return; }
  // signed when this machine has an identity (tiny and devduck ignore the extra member); a Tin peer then signs back
  o->is_signed = identity && !strncmp(o->peer, "tin-", 4);
  if (identity) {
    MjBuf sealed = {0};
    if (mi_seal(identity, m.p, m.n, &sealed)) { fail_with(o, "mesh: could not sign the ask"); mj_drop(&sealed); mj_drop(&m); return; }
    mj_drop(&m);
    m = sealed;
  }
  // in place before it is sent: the answer may arrive on another thread at once
  o->phase = 1;
  o->woke = 0;
  o->deadline = after(now, o->ms);
  char peer[ID_MAX + 1];
  strcpy(peer, o->peer);
  pthread_mutex_unlock(&lock);
  // the same turn on both namespaces: a peer that speaks both runs it once
  int r = 0;
  for (int i = 0; i < 2 && r >= 0; i++) {
    char key[220];
    snprintf(key, sizeof key, "%s/cmd/%s", NAMESPACES[i], peer);
    r = put_text(key, m.p, m.n);
  }
  mj_drop(&m);
  pthread_mutex_lock(&lock);
  if (r < 0 && !o->done) {
    char why[240];
    snprintf(why, sizeof why, "mesh: could not send to %s: zenoh error %d", peer, r);
    fail_with(o, why);
  }
}

/** 0: not yet. 1: done, and the result buffer holds '+' and the answer, or '-' and why. */
int th_mesh_try(int ticket) {
  pthread_mutex_lock(&lock);
  Op* o = ticket > 0 ? ops[ticket % OPS_MAX] : NULL;
  if (!o || o->ticket != ticket) {
    pthread_mutex_unlock(&lock);
    static const char gone[] = "-mesh: too many mesh calls waiting at once";
    th_set_result(gone, sizeof gone - 1);
    return 1;
  }
  int64_t now = now_ns();
  if (!o->done) {
#ifdef TIN_BTM
    if (o->kind >= OP_BT_OPEN || (o->kind == OP_TAKE && o->sub == BT_HANDLE)) bt_step(o, now);
    else
#endif
    if (o->kind == OP_PEERS) {
      if (now >= o->deadline) list_peers(o, now);
    } else if (o->kind == OP_SERVE) {
      if (now >= o->deadline) serve_step(o);
    } else if (o->kind == OP_TAKE) {
      if (mount_of(o->sub)) mount_take_step(o, mount_of(o->sub), now);
      else take_step(o, now);
    } else if (o->kind == OP_DEVICES) {
      devices_step(o, now);
    } else if (o->kind == OP_RPC || o->kind == OP_ACT) {
      // zenoh ends a get itself (on_get_done); this only if it never does
      if (now >= o->deadline) fail_with(o, "mesh: the query was not answered");
    } else if (o->kind == OP_ASK) {
      if (o->phase == 0) ask_step(o, now);
      else if (now >= o->deadline) {
        char num[40], why[260];
        number_text(num, sizeof num, o->ms);
        snprintf(why, sizeof why, "mesh: %s did not answer within %s ms", o->peer, num);
        fail_with(o, why);
      }
    } else if (o->kind == OP_NEXT) {
      Sub* q = subs[o->sub - 1];
      if (q->count) {
        Sample x = q->q[q->head];
        q->head = (q->head + 1) % QUEUE_MAX;
        q->count--;
        q->bytes -= x.n;
        finish(o, 0, x.p ? x.p : "", x.n);
        free(x.p);
      } else if (now >= o->deadline) finish(o, 0, "", 0);
    }
  }
  if (!o->done) {
    o->woke = 0;
    pthread_mutex_unlock(&lock);
    return 0;
  }
  MjBuf r = {0};
  mj_put(&r, o->failed ? "-" : "+", 1);
  mj_put(&r, o->out.p ? o->out.p : "", o->out.n);
  if (o->out.bad || r.bad) { r.n = 0; r.bad = 0; mj_text(&r, "-mesh: out of memory"); }
  free_op(ticket % OPS_MAX);
  pthread_mutex_unlock(&lock);
  th_set_result(r.p ? r.p : "-", r.p ? r.n : 1);
  mj_drop(&r);
  return 1;
}

/** subscribe(key): its handle, or 0 (th_mesh_start NEXT on handle 0 then answers why). */
int th_mesh_sub(const char* key, size_t n) {
  MjBuf why = {0};
  int handle = 0;
  if (bt_topic(key, n)) {
#ifdef TIN_BTM
    pthread_mutex_lock(&lock);
    handle = bt_subscribe(key + 6, n - 6, &why);
    pthread_mutex_unlock(&lock);
#else
    mj_text(&why, BT_MISSING);
#endif
  } else if (!bad_key(key, n, 0, &why)) {
    if (ensure_open()) mj_text(&why, open_error);
    else {
      pthread_mutex_lock(&lock);
      int i = sub_slot();
      Sub* q = i < SUBS_MAX ? calloc(1, sizeof(Sub)) : NULL;
      if (q) subs[i] = q, sub_freed[i] = 0, nsubs = i == nsubs ? nsubs + 1 : nsubs;
      pthread_mutex_unlock(&lock);
      char* k = malloc(n + 1);
      if (!q) mj_text(&why, "mesh: too many subscriptions (256)");
      else if (!k) mj_text(&why, "mesh: out of memory");
      else {
        memcpy(k, key, n);
        k[n] = 0;
        int r = subscribe(k, 16 + sub_context(i), &q->sub);
        if (r < 0) {
          char num[80];
          snprintf(num, sizeof num, "mesh: could not subscribe (zenoh error %d)", r);
          mj_text(&why, num);
        } else handle = i + 1;
      }
      free(k);
    }
  }
  if (!handle) {
    pthread_mutex_lock(&lock);
    mj_drop(&sub_error);
    sub_error = why;
    pthread_mutex_unlock(&lock);
  } else mj_drop(&why);
  return handle;
}

// ── waiting (src/native/hub.c th_hub_wait) ──────────────────────────────────

int th_mesh_fd(void) { return wake_r; }

/** When a waiting operation is next due (-1: none). One already due and not looked at since is "now", once. */
int64_t th_mesh_deadline(int64_t now) {
  int64_t next = -1;
  pthread_mutex_lock(&lock);
  for (int i = 0; i < OPS_MAX; i++) {
    Op* o = ops[i];
    if (!o || o->done) continue;
    int64_t at = o->deadline;
    if (at <= now) {
      if (o->woke) continue;
      o->woke = 1;
      at = now;
    }
    if (next < 0 || at < next) next = at;
  }
  pthread_mutex_unlock(&lock);
  return next;
}

void th_mesh_woke(void) {
  char buf[256];
  while (wake_r >= 0 && read(wake_r, buf, sizeof buf) > 0) {}
}

#ifdef TIN_SERVE
#include "mesh_ipc.c"
#endif

#endif
