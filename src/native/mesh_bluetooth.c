// Bluetooth Messaging 0.2.0, included by mesh.c. The core runs under the mesh lock, whether entered by
// Tin or by the radio queue. No radio method is called with that lock held. A device receipt ends a send,
// never an ask. Only a private agent envelope from that device with the pending turn can answer it.
#include <btm.h>
#include "mesh_radio.h"

extern int tin_radio_seed(uint8_t* seed);
extern void* tin_radio_start(btm_node* node, const char* hex);
extern void tin_radio_stop(void* radio);

#define BT_MAX 16384
#define BT_HANDLE (SUBS_MAX + 1)
#define BT_MIME "application/x-btm-agent+json"
#define BT_NEEDS_OPEN "mesh: call mesh.bluetooth(name) before using Bluetooth Messaging"
#ifdef __APPLE__
#define BT_DENIED "mesh: allow Bluetooth access in System Settings"
#define BT_NO_IDENTITY "mesh: cannot load the Bluetooth identity from Keychain"
#else
#define BT_DENIED "mesh: this user may not use Bluetooth (bluetoothd refused; try the bluetooth group)"
#define BT_NO_IDENTITY "mesh: cannot load the Bluetooth identity from ~/.config/bluetooth-messaging (a file of 32 bytes that only you can read)"
#endif
static btm_node* bt_node;
static void* bt_radio;
static char bt_id[33], bt_name[BTM_NAME_MAX + 1];
static int bt_status;
static uint32_t bt_closing;
static MeshGate* bt_gate;
// One FIFO for both kinds of agent work. Only an ask holds a reply slot after next().
#define BT_WAITING 8
static MjBuf bt_jobs[BT_WAITING];
static int bt_waiting;
static struct {
  int used, position;  // 1-based position in bt_jobs, or zero once taken
  char from[33], turn[17];
  int streaming, live, plain, sequence;
  int64_t next_preview;
  MjBuf preview;
  int64_t due;
} bt_ask;
static Sub bt_inbox;
static int64_t bt_announce, bt_last;
static char bt_agents[BTM_MAX_PEERS][33];
static int bt_cursor;

typedef struct {
  uint32_t xfer;
  btm_id peer;
  int ticket, preview;
  MjBuf data; // btm_send borrows until delivery, failure or cancellation
} BtTx;
static BtTx bt_tx[BTM_MAX_TX];
typedef struct {
  uint32_t xfer;
  btm_id peer;
  uint8_t* data;
  size_t size;
} BtRx;
static BtRx bt_rx[BTM_MAX_RX];

static void bt_random(void* user, uint8_t* bytes, size_t len) {
  (void)user;
  // BTM's random callback has no error return. Never continue a handshake with missing entropy.
#ifdef __APPLE__
  arc4random_buf(bytes, len);
#else
  for (size_t n; len; bytes += n, len -= n)
    if (getentropy(bytes, n = len < 256 ? len : 256)) abort();
#endif
}
static uint32_t bt_now(void* user) { (void)user; return (uint32_t)(now_ns() / 1000000); }
static int bt_hex(const char* text, size_t n) {
  for (size_t i = 0; i < n; i++)
    if (!(text[i] >= '0' && text[i] <= '9') && !(text[i] >= 'a' && text[i] <= 'f')) return 0;
  return 1;
}
static int bt_agent(const char* id) {
  for (int i = 0; i < BTM_MAX_PEERS; i++)
    if (!strcmp(bt_agents[i], id)) return i;
  return -1;
}
static void bt_mark(const char* id) {
  if (bt_agent(id) >= 0) return;
  strcpy(bt_agents[bt_cursor], id);
  bt_cursor = (bt_cursor + 1) % BTM_MAX_PEERS;
}

// A bad entry invalidates the whole list. Only the operator can opt in a peer, by its full ID.
static int bt_allowed(const char* id) {
  const char* p = getenv("TIN_MESH_BLUETOOTH_ALLOW");
  if (!p || !*p) return 0;
  int found = 0;
  for (;;) {
    if (!strncmp(p, "btm:", 4)) p += 4;
    size_t n = strcspn(p, ",");
    if (n != 32 || !bt_hex(p, n)) return 0;
    if (!id || !memcmp(p, id, n)) found = 1;
    if (!p[n]) return found;
    p += n + 1;
  }
}

static void bt_list(MjBuf* m, int count, int dedicated) {
  static btm_peer rows[BTM_MAX_PEERS];
  int n = btm_peers(bt_node, rows, BTM_MAX_PEERS);
  for (int i = 0; i < n; i++) {
    char hex[33];
    btm_id_hex(&rows[i].id, hex);
    int agent = bt_agent(hex) >= 0;
    if (count++) mj_text(m, ",");
    mj_text(m, "{\"id\":\"btm:");
    mj_text(m, hex);
    mj_text(m, dedicated ? "\",\"name\":" : "\",\"host\":");
    MjBuf clean = {0};
    mj_utf8(&clean, (const unsigned char*)rows[i].name, strlen(rows[i].name));
    mj_quote(m, clean.p ? clean.p : "", clean.n);
    mj_drop(&clean);
    if (dedicated) {
      mj_text(m, ",\"hops\":");
      mj_number(m, rows[i].hops);
      mj_text(m, agent ? ",\"agent\":true}" : ",\"agent\":false}");
    } else {
      mj_text(m, ",\"fabric\":\"bluetooth\",\"tools\":[],\"model\":");
      mj_text(m, agent ? "\"btm-agent\"}" : "\"\"}");
    }
  }
}

static int bt_bad_key(const char* key, size_t n, int publish, MjBuf* why) {
  if (n > BTM_TOPIC_MAX) mj_text(why, "mesh: Bluetooth topics take at most 63 bytes");
  else if (n >= 6 && !memcmp(key, "agents", 6) && (n == 6 || key[6] == '/'))
    mj_text(why, "mesh: agents/… belongs to Bluetooth Messaging");
  else return bad_key(key, n, publish, why);
  return 1;
}

static const char* bt_error(void);

static int bt_subscribe(const char* key, size_t n, MjBuf* why) {
  if (bt_bad_key(key, n, 0, why)) return 0;
  const char* error = bt_error();
  if (error) { mj_text(why, error); return 0; }
  int i = sub_slot();
  Sub* q = i < SUBS_MAX ? calloc(1, sizeof *q) : NULL;
  if (!q) { mj_text(why, "mesh: no room for another subscription"); return 0; }
  memcpy(q->bt_pattern, key, n);
  subs[i] = q;
  sub_freed[i] = 0;
  if (i == nsubs) nsubs++;
  return i + 1;
}

static void bt_publication(const btm_event* e, const char* hex) {
  if (!strncmp(e->topic, "agents/", 7)) {
    // The core verified the publication. The identity in the topic must be the publisher's.
    if (strcmp(e->topic + 7, hex)) return;
    MjDoc d;
    if (mj_parse_json(&d, (const char*)e->data, e->len)) return;
    int v = mj_get(&d, 0, "v"), name = mj_get(&d, 0, "name");
    if (v >= 0 && d.nodes[v].kind == MJ_NUMBER && mg_number(d.nodes[v].str, d.nodes[v].str_len) == 1 &&
        name >= 0 && d.nodes[name].kind == MJ_STRING) bt_mark(hex);
    mj_free(&d);
    return;
  }
  MjBuf why = {0};
  if (bt_bad_key(e->topic, strlen(e->topic), 1, &why)) { mj_drop(&why); return; }
  for (int i = 0; i < nsubs; i++) {
    Sub* s = subs[i];
    if (!s || !*s->bt_pattern || !btm_topic_match(s->bt_pattern, e->topic)) continue;
    MjBuf text = {0};
    mj_utf8(&text, e->data, e->len);
    if (!text.bad && text.n) queue_sample(s, &text);
    mj_drop(&text);
    wake();
  }
}

// An error string or NULL. For an automatic protocol refusal there is no waiting operation.
static const char* bt_send(Op* o, const char* hex, const char* type, const char* turn, const char* text, size_t n) {
  if (n > BT_MAX) return "mesh: Bluetooth messages take at most 16384 bytes including the agent envelope";
  btm_id dest;
  if (btm_id_parse(hex, &dest) || !strcmp(hex, bt_id)) return "mesh: expected another Bluetooth device's ID";
  BtTx* tx = NULL;
  for (int i = 0; i < BTM_MAX_TX && !tx; i++) if (!bt_tx[i].xfer) tx = &bt_tx[i];
  if (!tx) return "mesh: too many Bluetooth messages in flight";
  MjBuf* m = &tx->data;
  if (type) {
    mj_text(m, "{\"v\":1,\"type\":\"");
    mj_text(m, type);
    mj_text(m, "\",\"id\":\"");
    mj_text(m, turn);
    mj_text(m, "\",\"path\":[\"");
    mj_text(m, bt_id);
    mj_text(m, "\"]");
    if (!strcmp(type, "progress")) {
      mj_text(m, ",\"seq\":");
      mj_number(m, ++bt_ask.sequence);
    }
    mj_text(m, ",\"text\":");
    mj_quote(m, text, n);
    mj_text(m, "}");
  } else mj_put(m, text, n);
  if (m->bad || m->n > BT_MAX) {
    mj_drop(m);
    return "mesh: Bluetooth messages take at most 16384 bytes including the agent envelope";
  }
  int64_t now = now_ns();
  int64_t deadline = o ? o->deadline : after(now, 5000);
  uint32_t timeout = deadline <= now ? 1 : (uint32_t)((deadline - now + 999999) / 1000000);
  if (btm_send(bt_node, &dest, type ? BTM_DATA : BTM_TEXT, type ? BT_MIME : "text/plain", "",
               (const uint8_t*)m->p, m->n, timeout, &tx->xfer)) {
    mj_drop(m);
    return "mesh: could not start the Bluetooth transfer";
  }
  tx->peer = dest;
  tx->ticket = o ? o->ticket : 0;
  tx->preview = type && !strcmp(type, "progress");
  return NULL;
}

static void bt_tx_end(BtTx* tx) {
  mj_drop(&tx->data);
  tx->xfer = 0;
}
static void bt_cancel(int ticket) {
  if (!bt_node) return;
  for (int i = 0; i < BTM_MAX_TX; i++) {
    BtTx* tx = &bt_tx[i];
    if (tx->xfer && tx->ticket == ticket) {
      btm_cancel(bt_node, &tx->peer, tx->xfer, 1);
      bt_tx_end(tx);
    }
  }
}

static void bt_receipt(const btm_event* e) {
  for (int i = 0; i < BTM_MAX_TX; i++) {
    BtTx* tx = &bt_tx[i];
    if (!tx->xfer || tx->xfer != e->xfer || memcmp(&tx->peer, &e->peer, sizeof e->peer)) continue;
    Op* o = tx->ticket ? ops[tx->ticket % OPS_MAX] : NULL;
    if (o && o->ticket == tx->ticket && !o->done && now_ns() < o->deadline) {
      if (e->type == BTM_EV_FAILED) fail_with(o, "mesh: Bluetooth delivery failed");
      else if (o->kind != OP_BT_ASK) finish(o, 0, "null", 4);
      wake();
    }
    bt_tx_end(tx);
    return;
  }
}

static void bt_remove_job(int index) {
  mj_drop(&bt_jobs[index]);
  bt_waiting--;
  memmove(bt_jobs + index, bt_jobs + index + 1, (bt_waiting - index) * sizeof *bt_jobs);
  bt_jobs[bt_waiting] = (MjBuf){0};
  if (bt_ask.position > index) bt_ask.position--;
}

static void bt_end_ask(void) {
  // A deadline can expire while the ask is still behind one or more tells.
  if (bt_ask.position) bt_remove_job(bt_ask.position - 1);
  mj_drop(&bt_ask.preview);
  bt_ask.used = bt_ask.position = 0;
  mg_done(bt_gate);
  if (bt_waiting) wake();
}

// The agent protocol caps each sender at ten admitted messages in a rolling minute, even
// when the operator sets higher mesh rates. Never evict a live entry to admit another sender.
static int bt_admit(const char* hex, const char* turn, int hops, double now) {
  static struct { char id[33]; double at; } recent[BTM_MAX_PEERS];
  int slot = -1, count = 0;
  for (int i = 0; i < BTM_MAX_PEERS; i++) {
    if (!recent[i].id[0] || now - recent[i].at >= 60000) slot = i;
    else if (!strcmp(recent[i].id, hex)) count++;
  }
  if (slot < 0 || count >= 10) return 0;
  MjBuf why = {0};
  int admitted = mg_admit(bt_gate, hex, turn, hops, 1, 0, now, &why) == MG_ADMIT;
  mj_drop(&why);
  if (admitted) {
    strcpy(recent[slot].id, hex);
    recent[slot].at = now;
  }
  return admitted;
}

static void bt_agent_message(const char* hex, MjDoc* d, int plain) {
  int v = mj_get(d, 0, "v"), id = mj_get(d, 0, "id"), type = mj_get(d, 0, "type");
  int path = mj_get(d, 0, "path"), text = mj_get(d, 0, "text");
  if (v < 0 || d->nodes[v].kind != MJ_NUMBER || mg_number(d->nodes[v].str, d->nodes[v].str_len) != 1 ||
      id < 0 || d->nodes[id].kind != MJ_STRING || d->nodes[id].str_len != 16 || !bt_hex(d->nodes[id].str, 16) ||
      text < 0 || d->nodes[text].kind != MJ_STRING || path < 0 || d->nodes[path].kind != MJ_ARRAY || d->lone) return;
  int hops = 0, loop = 0, last = -1;
  for (int i = path + 1; i < d->nodes[path].next; i = d->nodes[i].next) {
    if (d->nodes[i].kind != MJ_STRING || d->nodes[i].str_len != 32 || !bt_hex(d->nodes[i].str, 32)) return;
    if (is_text(d, i, bt_id)) loop = 1;
    hops++;
    last = i;
  }
  if (!is_text(d, last, hex)) return;
  char turn[17] = {0};
  memcpy(turn, d->nodes[id].str, 16);
  const MjNode* body = &d->nodes[text];
  int error = is_text(d, type, "error");
  if (error || is_text(d, type, "answer")) {
    for (int i = 0; i < OPS_MAX; i++) {
      Op* o = ops[i];
      if (!o || o->kind != OP_BT_ASK || o->done || strcmp(o->peer + 4, hex) || strcmp(o->turn, turn)) continue;
      if (now_ns() >= o->deadline) return;
      if (error) peer_error(o, body->str, body->str_len);
      else finish(o, 0, body->str, body->str_len);
      wake();
      return;
    }
    return;
  }
  int tell = is_text(d, type, "tell");
  if ((!tell && !is_text(d, type, "ask")) || !bt_gate || !bt_allowed(hex)) return;
  if (!plain) bt_mark(hex);
  double now = now_ms();
  if (mg_repeat(bt_gate, hex, turn, now)) return;
  const char* reason = loop || hops > 4 ? "loop" : NULL;
  if (!reason && bt_waiting == BT_WAITING) reason = "busy";
  // Only a question can introduce a cycle of agents waiting on each other.
  if (!reason && !tell) {
    if (bt_ask.used) reason = "busy";
    for (int i = 0; !reason && i < OPS_MAX; i++)
      if (ops[i] && ops[i]->kind == OP_BT_ASK && !ops[i]->done && ops[i]->deadline > now_ns()) reason = "busy";
  }
  if (!reason && !bt_admit(hex, turn, hops, now)) reason = "busy";
  if (reason) { if (!plain) bt_send(NULL, hex, "error", turn, reason, strlen(reason)); return; }

  // The wire ID still counts for duplicate suppression. An empty local turn has no reply.
  MjBuf* msg = &bt_jobs[bt_waiting];
  mj_text(msg, "{\"from\":\"btm:");
  mj_text(msg, hex);
  mj_text(msg, "\",\"turn\":\"");
  if (!tell) mj_text(msg, turn);
  mj_text(msg, "\",\"by\":\"\",\"hop\":");
  mj_number(msg, hops);
  mj_text(msg, ",\"text\":");
  mj_quote(msg, body->str, body->str_len);
  mj_text(msg, "}");
  if (msg->bad) {
    mj_drop(msg);
    mg_done(bt_gate);
    if (!plain) bt_send(NULL, hex, "error", turn, "failed", 6);
    return;
  }
  bt_waiting++;
  if (tell) {
    mg_done(bt_gate);
  } else {
    int stream = mj_get(d, 0, "stream");
    bt_ask.streaming = stream >= 0 && d->nodes[stream].kind == MJ_TRUE;
    bt_ask.plain = plain;
    bt_ask.live = plain || is_text(d, mj_get(d, 0, "live"), "text-v1");
    bt_ask.sequence = 0;
    bt_ask.next_preview = 0;
    bt_ask.used = 1;
    bt_ask.position = bt_waiting;
    bt_ask.due = after(now_ns(), mg_answer_ms());
    strcpy(bt_ask.turn, turn);
    strcpy(bt_ask.from, hex);
  }
  wake();
}

static void bt_message(const char* hex, const btm_event* e, const uint8_t* data, size_t n) {
  MjBuf text = {0};
  mj_utf8(&text, data, n);
  if (text.bad || text.n != n || (n && memcmp(text.p, data, n))) goto reject;
  if (e->kind == BTM_DATA) {
    MjDoc doc;
    if (!mj_parse_json(&doc, text.p ? text.p : "", n)) {
      bt_agent_message(hex, &doc, 0);
      mj_free(&doc);
    }
  } else if (bt_gate && bt_allowed(hex) && bt_agent(hex) < 0 &&
             getenv("TIN_MESH_BLUETOOTH_CHAT") && !strcmp(getenv("TIN_MESH_BLUETOOTH_CHAT"), "1")) {
    // A private chat is an ask only on explicit opt-in. Reuse the same admission and
    // duplicate checks. Ignore plain text from known agents to avoid reply loops.
    char header[160];
    snprintf(header, sizeof header,
      "{\"v\":1,\"type\":\"ask\",\"stream\":true,\"id\":\"%016x\",\"path\":[\"%s\"],\"text\":", e->xfer, hex);
    MjBuf request = {0};
    mj_text(&request, header);
    mj_quote(&request, text.p ? text.p : "", n);
    mj_text(&request, "}");
    MjDoc doc;
    if (!request.bad && !mj_parse_json(&doc, request.p, request.n)) {
      bt_agent_message(hex, &doc, 1);
      mj_free(&doc);
    }
    mj_drop(&request);
  } else {
    MjBuf msg = {0};
    mj_text(&msg, "{\"from\":\"btm:");
    mj_text(&msg, hex);
    mj_text(&msg, "\",\"text\":");
    mj_quote(&msg, text.p ? text.p : "", n);
    mj_text(&msg, "}");
    // A confirmed private message cannot be silently evicted by the next message.
    if (msg.bad || bt_inbox.count >= QUEUE_MAX || bt_inbox.bytes + msg.n > QUEUE_BYTES) {
      mj_drop(&msg);
      goto reject;
    }
    queue_sample(&bt_inbox, &msg);
    wake();
  }
  mj_drop(&text);
  return;
reject:
  mj_drop(&text);
  btm_reject(bt_node, &e->peer, e->xfer);
}

// No files. Reassemble only text and agent data, keyed by sender AND transfer, including out-of-order chunks.
static void bt_event(void* user, const btm_event* e) {
  (void)user;
  char hex[33];
  btm_id_hex(&e->peer, hex);
  switch (e->type) {
    case BTM_EV_LINK_CLOSE: bt_closing |= 1u << e->link; break;
    case BTM_EV_PEER_UP:
      if (bt_gate && bt_announce > bt_last + 10000000000ll) bt_announce = bt_last + 10000000000ll;
      wake();
      break;
    case BTM_EV_PEER_DOWN: {
      int i = bt_agent(hex);
      if (i >= 0) bt_agents[i][0] = 0;
      wake();
      break;
    }
    case BTM_EV_PUBLISH: bt_publication(e, hex); break;
    case BTM_EV_DELIVERED: bt_receipt(e); break;
    case BTM_EV_OFFER:
    case BTM_EV_MESSAGE:
      if (e->size <= BT_MAX && (e->kind == BTM_TEXT || (e->kind == BTM_DATA && !strcmp(e->mime, BT_MIME)))) {
        if (e->type == BTM_EV_MESSAGE) { bt_message(hex, e, e->data, e->len); break; }
        for (int i = 0; i < BTM_MAX_RX; i++) {
          BtRx* r = &bt_rx[i];
          if (r->xfer) continue;
          r->data = malloc((size_t)e->size);
          if (!r->data) break;
          r->xfer = e->xfer;
          r->peer = e->peer;
          r->size = (size_t)e->size;
          btm_accept(bt_node, &e->peer, e->xfer);
          return;
        }
      }
      btm_reject(bt_node, &e->peer, e->xfer);
      break;
    case BTM_EV_FAILED:
    case BTM_EV_CHUNK:
    case BTM_EV_RECEIVED:
      if (e->type == BTM_EV_FAILED && e->outgoing) { bt_receipt(e); break; }
      for (int i = 0; i < BTM_MAX_RX; i++) {
        BtRx* r = &bt_rx[i];
        if (r->xfer != e->xfer || memcmp(&r->peer, &e->peer, sizeof e->peer)) continue;
        if (e->type == BTM_EV_CHUNK) {
          if (e->offset <= r->size && e->len <= r->size - e->offset) memcpy(r->data + e->offset, e->data, e->len);
          else {
            btm_cancel(bt_node, &e->peer, e->xfer, 0);
            free(r->data);
            *r = (BtRx){0};
          }
          return;
        }
        if (e->type == BTM_EV_RECEIVED) bt_message(hex, e, r->data, r->size);
        free(r->data);
        *r = (BtRx){0};
        break;
      }
      break;
    default: break;
  }
}

void tin_bt_lock(void) { pthread_mutex_lock(&lock); }
void tin_bt_unlock(void) { pthread_mutex_unlock(&lock); }

void tin_bt_state(int status) {
  tin_bt_lock();
  bt_status = status;
  wake();
  tin_bt_unlock();
}

uint32_t tin_bt_tick(void) {
  tin_bt_lock();
  btm_tick(bt_node);
  int64_t now = now_ns();
  if (bt_gate && now >= bt_announce) {
    char topic[64];
    snprintf(topic, sizeof topic, "agents/%s", bt_id);
    MjBuf ann = {0};
    mj_text(&ann, "{\"v\":1,\"name\":");
    mj_quote(&ann, bt_name, strlen(bt_name));
    mj_text(&ann, ",\"does\":\"Tin agent\"}");
    if (!ann.bad) btm_publish(bt_node, topic, (const uint8_t*)ann.p, ann.n, NULL);
    mj_drop(&ann);
    bt_last = now;
    bt_announce = now + 300000000000ll;
  }
  if (bt_ask.used && now >= bt_ask.due) {
    if (!bt_ask.plain) bt_send(NULL, bt_ask.from, "error", bt_ask.turn, "failed", 6);
    bt_end_ask();
  }
  uint32_t close = bt_closing;
  bt_closing = 0;
  tin_bt_unlock();
  return close;
}

static const char* bt_error(void) {
  if (!bt_node) return BT_NEEDS_OPEN;
  if (!bt_status) return "mesh: Bluetooth is still starting";
  if (bt_status == -1) return "mesh: Bluetooth is off";
  if (bt_status == -2) return BT_DENIED;
  if (bt_status < 0) return "mesh: Bluetooth is not supported on this device";
  return NULL;
}

static void bt_shutdown(void) {
  if (!bt_node) return;
  if (bt_radio) tin_radio_stop(bt_radio);
  btm_wipe(bt_node);
  free(bt_node);
  bt_node = NULL;
  for (int i = 0; i < BTM_MAX_TX; i++) bt_tx_end(&bt_tx[i]);
  for (int i = 0; i < BTM_MAX_RX; i++) free(bt_rx[i].data);
  for (int i = 0; i < bt_inbox.count; i++) free(bt_inbox.q[(bt_inbox.head + i) % QUEUE_MAX].p);
  for (int i = 0; i < bt_waiting; i++) mj_drop(&bt_jobs[i]);
  mj_drop(&bt_ask.preview);
  mg_free(bt_gate);
}

static void bt_open(Op* o, const char* name, size_t n) {
  if (!n || n > BTM_NAME_MAX || memchr(name, 0, n)) {
    fail_with(o, "mesh: Bluetooth names take 1 to 32 UTF-8 bytes without NUL");
    return;
  }
  o->deadline = after(now_ns(), 30000);
  if (bt_node) {
    if (strlen(bt_name) != n || memcmp(bt_name, name, n)) fail_with(o, "mesh: Bluetooth is already running under another name");
    return;
  }
  if (wake_r < 0 && make_pipe(&wake_r, &wake_w)) { fail_with(o, "mesh: could not make a pipe"); return; }
  btm_config cfg = {0};
  cfg.host.random = bt_random;
  cfg.host.now = bt_now;
  cfg.host.on_event = bt_event;
  cfg.unix_time = (uint32_t)time(NULL);
  const char* relay = getenv("TIN_MESH_BLUETOOTH_RELAY");
  if (relay && !strcmp(relay, "1")) cfg.caps = BTM_CAP_RELAY;
#ifdef __linux__
  cfg.caps |= BTM_CAP_DIALS;  // BlueZ accepts one connection at a time (mesh_radio_bluez.c)
#endif
  memcpy(bt_name, name, n);
  bt_name[n] = 0;
  cfg.name = bt_name;
  tin_bt_unlock();
  int r = tin_radio_seed(cfg.seed);
  tin_bt_lock();
  if (r) {
    fail_with(o, r == -1 ? "mesh: Bluetooth disabled by TIN_MESH_SCOUTING=off" : BT_NO_IDENTITY);
    return;
  }
  bt_node = malloc(btm_node_size());
  int failed = !bt_node || btm_init(bt_node, &cfg) || btm_subscribe(bt_node, "**");
#ifdef __APPLE__
  memset_s(cfg.seed, sizeof cfg.seed, 0, sizeof cfg.seed);
#else
  explicit_bzero(cfg.seed, sizeof cfg.seed);
#endif
  if (failed) {
    if (bt_node) btm_wipe(bt_node);
    free(bt_node);
    bt_node = NULL;
    fail_with(o, "mesh: cannot start Bluetooth Messaging");
    return;
  }
  btm_peer me;
  btm_self(bt_node, &me);
  btm_id_hex(&me.id, bt_id);
  tin_bt_unlock();
  bt_radio = tin_radio_start(bt_node, bt_id);
  tin_bt_lock();
  if (!bt_radio) { bt_status = -3; fail_with(o, "mesh: could not start the Bluetooth radio"); }
}

static void bt_start(Op* o, const char* a, size_t an, const char* b, size_t bn) {
  if (o->kind == OP_BT_OPEN) { bt_open(o, a, an); return; }
  const char* error = bt_error();
  if (error) { fail_with(o, error); return; }
  if (o->kind == OP_BT_PEERS) {
    MjBuf m = {0};
    mj_text(&m, "[");
    bt_list(&m, 0, 1);
    mj_text(&m, "]");
    if (m.bad) fail_with(o, "mesh: out of memory");
    else finish(o, 0, m.p, m.n);
    mj_drop(&m);
    return;
  }
  o->deadline = after(now_ns(), o->ms);
  if (o->kind == OP_BT_RECEIVE) return;
  if (o->kind == OP_BT_SERVE) {
    if (!bt_allowed(NULL)) { fail_with(o, "mesh: set TIN_MESH_BLUETOOTH_ALLOW to the comma-separated device IDs allowed to ask"); return; }
    if (bt_gate) { fail_with(o, "mesh: already serving over Bluetooth"); return; }
    bt_gate = mg_new(now_ms());
    if (!bt_gate) { fail_with(o, "mesh: out of memory"); return; }
    char handle[16];
    snprintf(handle, sizeof handle, "%d", BT_HANDLE);
    finish(o, 0, handle, strlen(handle));
    return;
  }
  if (serving_open) { fail_with(o, NO_RELAY); return; }
  if (o->kind == OP_PUT) {
    MjBuf why = {0};
    if (bt_bad_key(a + 6, an - 6, 1, &why)) finish(o, 1, why.p ? why.p : "", why.n);
    else if (bn > BTM_PUBLISH_MAX) fail_with(o, "mesh: Bluetooth publications take at most 320 bytes");
    else {
      char topic[BTM_TOPIC_MAX + 1] = {0};
      memcpy(topic, a + 6, an - 6);
      int sent = btm_publish_flags(bt_node, topic, (const uint8_t*)b, bn, NULL, 0);
      if (sent <= 0) fail_with(o, "mesh: no Bluetooth neighbour took the publication");
      else finish(o, 0, "null", 4);
    }
    mj_drop(&why);
    return;
  }
  if (an != 36 || !bt_address(a, an) || !bt_hex(a + 4, 32)) {
    fail_with(o, "mesh: expected btm: and 32 lowercase hex digits");
    return;
  }
  memcpy(o->peer, a, an);
  o->peer[an] = 0;
  if (o->kind == OP_ASK) {
    // An inbound ask may not start another Bluetooth turn without its path.
    if (bt_ask.used) { fail_with(o, "mesh: answer the current Bluetooth ask before asking another peer"); return; }
    o->kind = OP_BT_ASK;
    uint8_t bytes[8];
    bt_random(NULL, bytes, sizeof bytes);
    for (size_t i = 0; i < sizeof bytes; i++) snprintf(o->turn + 2 * i, 3, "%02x", bytes[i]);
  }
  error = bt_send(o, o->peer + 4, o->kind == OP_BT_ASK ? "ask" : NULL, o->turn, b, bn);
  if (error) fail_with(o, error);
}

// Live data is an encrypted unicast, never a topic. Each fragment repeats as much
// recent UTF-8 as fits. A full radio queue drops the preview, never the final answer.
static int bt_live(MjBuf* m) {
  // Plain chat clients already understand ordinary live typing. Program clients
  // request an additional header with the full turn and the UTF-8 window offset.
  const size_t header = bt_ask.plain ? 0 : 22;
  size_t start = m->n > BTM_STREAM_MAX - header ? m->n - (BTM_STREAM_MAX - header) : 0;
  while (start < m->n && ((unsigned char)m->p[start] & 0xc0) == 0x80) start++;
  uint8_t data[BTM_STREAM_MAX], wire[BTM_STREAM_HEADER + BTM_STREAM_MAX];
  if (header) snprintf((char*)data, sizeof data, "%s:%04x:", bt_ask.turn, (unsigned)start);
  memcpy(data + header, m->p + start, m->n - start);
  uint16_t seq = (uint16_t)bt_ask.sequence++;
  btm_stream_packet packet = {BTM_CODEC_TEXT, seq ? 0 : BTM_STREAM_START,
    (uint16_t)strtoul(bt_ask.turn + 12, NULL, 16), seq, data, (uint32_t)(header + m->n - start)};
  int len = btm_stream_encode(&packet, wire);
  btm_id dest;
  return len > 0 && !btm_id_parse(bt_ask.from, &dest) &&
         !btm_datagram(bt_node, &dest, wire, (size_t)len, 1);
}

static int bt_preview(const char* text, size_t n) {
  if (!bt_ask.streaming || !n) return 0;
  MjBuf* m = &bt_ask.preview;
  if (n > BT_MAX - m->n) { bt_ask.streaming = 0; return 0; }
  mj_put(m, text, n);
  if (m->bad) { bt_ask.streaming = 0; return 0; }
  int live = bt_ask.live && bt_live(m);
  // For long answers a periodic full snapshot can also fill gaps larger than
  // the overlap window. Older streaming clients receive only these snapshots.
  if (bt_ask.plain || (bt_ask.live && m->n <= BTM_STREAM_MAX - 22)) return live;
  int64_t now = now_ns();
  if (now < bt_ask.next_preview) return live;
  int free_slots = 0;
  for (int i = 0; i < BTM_MAX_TX; i++) {
    if (!bt_tx[i].xfer) free_slots++;
    else if (bt_tx[i].preview) return live;
  }
  if (free_slots < 2) return live;
  bt_ask.next_preview = now + (bt_ask.live ? 2000000000ll : 250000000ll);
  return !bt_send(NULL, bt_ask.from, "progress", bt_ask.turn, m->p, m->n) || live;
}

static void bt_answer(Op* o, const char* turn, size_t tn, const char* text, size_t n, double mode) {
  if (!bt_ask.used || bt_ask.position || now_ns() >= bt_ask.due || tn != 16 || memcmp(turn, bt_ask.turn, tn)) {
    fail_with(o, "mesh: no such open Bluetooth ask");
    return;
  }
  if (mode == 2) {
    if (bt_preview(text, n)) finish(o, 0, "true", 4);
    else finish(o, 0, "false", 5);
    return;
  }
  if (bt_ask.plain && bt_ask.sequence) {
    btm_id dest;
    uint8_t wire[BTM_STREAM_HEADER];
    btm_stream_packet end = {BTM_CODEC_TEXT, BTM_STREAM_END, (uint16_t)strtoul(bt_ask.turn + 12, NULL, 16),
      (uint16_t)bt_ask.sequence, NULL, 0};
    int len = btm_stream_encode(&end, wire);
    if (len > 0 && !btm_id_parse(bt_ask.from, &dest))
      for (int i = 0; i < 3; i++) btm_datagram(bt_node, &dest, wire, (size_t)len, 1);
  }
  int ok = mode != 0;
  o->kind = OP_BT_ANSWER;
  o->deadline = bt_ask.due;
  // Bluetooth Messaging errors use only the protocol's public error texts.
  const char* error = bt_send(o, bt_ask.from, bt_ask.plain ? NULL : (ok ? "answer" : "error"), bt_ask.turn, ok ? text : "failed", ok ? n : 6);
  if (error) {
    if (!bt_ask.plain) bt_send(NULL, bt_ask.from, "error", bt_ask.turn, "too long", 8);
    fail_with(o, error);
  }
  bt_end_ask();
}

static void bt_step(Op* o, int64_t now) {
  const char* error = o->kind == OP_BT_OPEN && !bt_status ? NULL : bt_error();
  if (error) { fail_with(o, error); return; }
  if (o->kind == OP_BT_OPEN && bt_status == 1) {
    char id[37];
    snprintf(id, sizeof id, "btm:%s", bt_id);
    finish(o, 0, id, 36);
  } else if (o->kind == OP_TAKE && bt_waiting && (!bt_ask.used || (bt_ask.position && now < bt_ask.due))) {
    finish(o, 0, bt_jobs[0].p, bt_jobs[0].n);
    bt_remove_job(0);
  } else if (o->kind == OP_BT_RECEIVE && bt_inbox.count) {
    Sample x = bt_inbox.q[bt_inbox.head];
    bt_inbox.head = (bt_inbox.head + 1) % QUEUE_MAX;
    bt_inbox.count--;
    bt_inbox.bytes -= x.n;
    finish(o, 0, x.p, x.n);
    free(x.p);
  } else if (now >= o->deadline) {
    if (o->kind == OP_BT_RECEIVE || o->kind == OP_TAKE) finish(o, 0, "", 0);
    else if (o->kind == OP_BT_ASK) fail_with(o, "mesh: Bluetooth peer did not answer in time");
    else if (o->kind == OP_BT_OPEN) fail_with(o, "mesh: Bluetooth did not start within 30 seconds");
    else fail_with(o, "mesh: Bluetooth delivery was not confirmed in time");
  }
}
