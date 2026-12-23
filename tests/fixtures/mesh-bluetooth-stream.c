// A phone and two independent relays in series. The only link to Tin is from
// the far relay, over the framed fd used by mesh-bluetooth-radio.c.
#include <btm.h>
#include <assert.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

static btm_node* nodes[3];
static char phone[33], request[256];
static int sent, answered;
static btm_id tin;
static uint32_t transfer;

static void random_bytes(void* user, uint8_t* data, size_t size) { arc4random_buf(data, size); }
static uint32_t now(void* user) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (uint32_t)(t.tv_sec * 1000 + t.tv_nsec / 1000000);
}

static void event(void* user, const btm_event* e) {
  if (user != nodes[0]) {
    // A relay never sees a private datagram or the contents of a private transfer.
    assert(e->type != BTM_EV_DATAGRAM && e->type != BTM_EV_MESSAGE && e->type != BTM_EV_OFFER);
    return;
  }
  if (e->type == BTM_EV_PUBLISH && !sent && !strncmp(e->topic, "agents/", 7)) {
    char id[33];
    btm_id_hex(&e->peer, id);
    assert(!strcmp(id, e->topic + 7));
    tin = e->peer;
    sent = 1;
    // Ordinary private text first, before this peer identifies itself as an agent.
    assert(!btm_send(nodes[0], &tin, BTM_TEXT, "text/plain", "", (const uint8_t*)"hi", 2, 8000, &transfer));
  } else if (e->type == BTM_EV_DATAGRAM) {
    btm_stream_packet packet;
    assert(!memcmp(&tin, &e->peer, sizeof tin));
    assert(!btm_stream_decode(e->data, e->len, &packet));
    assert(packet.codec == BTM_CODEC_TEXT);
    if (packet.flags & BTM_STREAM_END) return;
    int header = answered ? 22 : 0;
    assert(packet.stream == (answered ? 0xcdef : (uint16_t)transfer));
    assert((int)packet.len > header);
    if (header) assert(!memcmp(packet.data, "000000000000cdef:0000:", 22));
    printf("%u:%.*s\n", packet.seq, (int)packet.len - header, packet.data + header);
    fflush(stdout); // the model fixture waits for this fragment before sending another
  } else if (e->type == BTM_EV_MESSAGE) {
    assert(!memcmp(&tin, &e->peer, sizeof tin));
    printf("%.*s\n", (int)e->len, e->data);
    if (!answered++) {
      assert(e->kind == BTM_TEXT);
      int n = snprintf(request, sizeof request,
        "{\"v\":1,\"stream\":true,\"live\":\"text-v1\",\"type\":\"ask\",\"id\":\"000000000000cdef\",\"path\":[\"%s\"],\"text\":\"again\"}", phone);
      assert(!btm_send(nodes[0], &tin, BTM_DATA, "application/x-btm-agent+json", "", (uint8_t*)request, n, 8000, NULL));
    }
  }
}

int main(void) {
  for (int i = 0; i < 3; i++) {
    nodes[i] = malloc(btm_node_size());
    btm_config cfg = {.name = i ? "Relay" : "Phone", .caps = i ? BTM_CAP_RELAY : 0,
      .host = {.user = nodes[i], .random = random_bytes, .now = now, .on_event = event}};
    memset(cfg.seed, i ? 'c' + i : 'a', sizeof cfg.seed);
    assert(nodes[i] && !btm_init(nodes[i], &cfg));
    if (i) btm_link_up(nodes[i], 1, 0, 71);
    btm_link_up(nodes[i], 0, 1, 71);
  }
  btm_peer me;
  btm_self(nodes[0], &me);
  btm_id_hex(&me.id, phone);
  assert(!btm_subscribe(nodes[0], "agents/*"));
  uint8_t frame[1 + BTM_FRAME_MAX];
  struct pollfd fd = {3, POLLIN, 0};
  for (;;) {
    for (int i = 0; i < 3; i++) {
      btm_tick(nodes[i]);
      for (int link = 0; link <= (i != 0); link++) {
        size_t n;
        while ((n = btm_link_next(nodes[i], link, frame + 1))) {
          if (i == 2 && !link) {
            frame[0] = (uint8_t)n;
            if (write(3, frame, n + 1) != (ssize_t)n + 1) goto done;
          } else btm_link_rx(nodes[i + (link ? -1 : 1)], !link, frame + 1, n);
        }
      }
    }
    if (poll(&fd, 1, 3) <= 0) continue;
    if (read(3, frame, 1) != 1 || recv(3, frame + 1, frame[0], MSG_WAITALL) != frame[0]) break;
    btm_link_rx(nodes[2], 0, frame + 1, frame[0]);
  }
done:
  for (int i = 0; i < 3; i++) { btm_wipe(nodes[i]); free(nodes[i]); }
  return answered == 2 ? 0 : 1;
}
