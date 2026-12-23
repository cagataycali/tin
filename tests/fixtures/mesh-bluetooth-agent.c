// A second implementation of the agent protocol for mesh-bluetooth.test.ts.
// Run the fixture's frame pump on this thread. No radio, persisted identity or shared state.
#include "mesh-bluetooth-radio.c"
#include <assert.h>
#include <stdio.h>
#include <time.h>

static btm_node* node;
static char me[33], payload[256];
static int sequence;
static uint32_t outgoing;

void tin_bt_lock(void) {}
void tin_bt_unlock(void) {}
void tin_bt_state(int status) { (void)status; }
uint32_t tin_bt_tick(void) { btm_tick(node); return 0; }

static void random_bytes(void* user, uint8_t* data, size_t size) { arc4random_buf(data, size); }
static uint32_t now(void* user) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (uint32_t)(t.tv_sec * 1000 + t.tv_nsec / 1000000);
}

// A question, then a burst while the program holds it open. Repeat the first tell
// with a new transport transfer but the same agent ID. The ninth distinct tell is over capacity.
static void send_next(const btm_id* peer) {
  if (sequence == 11) {
    const char* done = "done";
    assert(!btm_send(node, peer, BTM_TEXT, "text/plain", "", (const uint8_t*)done, 4, 5000, NULL));
    return;
  }
  int id = sequence > 1 ? sequence - 1 : sequence;
  int n = snprintf(payload, sizeof payload,
    "{\"v\":1,\"stream\":true,\"type\":\"%s\",\"id\":\"%016x\",\"path\":[\"%s\"],\"text\":\"job %d\"}",
    id ? "tell" : "ask", id, me, id);
  assert(!btm_send(node, peer, BTM_DATA, "application/x-btm-agent+json", "", (const uint8_t*)payload, n, 5000, &outgoing));
}

static void event(void* user, const btm_event* e) {
  if (e->type == BTM_EV_MESSAGE) {
    if (e->kind == BTM_TEXT) send_next(&e->peer);  // "start" and "taken" from Tin
    else printf("%.*s\n", (int)e->len, (const char*)e->data);
  } else if (e->type == BTM_EV_DELIVERED && e->xfer == outgoing) {
    if (sequence++ > 0) send_next(&e->peer);
  }
}

int main(void) {
  btm_config cfg = {.name = "Agent", .host = {.random = random_bytes, .now = now, .on_event = event}};
  assert(!tin_radio_seed(cfg.seed));
  node = malloc(btm_node_size());
  assert(node && !btm_init(node, &cfg));
  btm_peer self;
  btm_self(node, &self);
  btm_id_hex(&self.id, me);
  run(node);
  btm_wipe(node);
  free(node);
}
