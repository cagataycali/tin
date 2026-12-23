// Test-only replacement for mesh_radio.swift and mesh_radio_bluez.c. fd 3 is a private duplex stream to the other test program.
// Each record is a length and one GATT frame. Both ends run the real protocol, with no radio or persistent keys.
#include <btm.h>
#include "mesh_radio.h"
#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <poll.h>
#include <unistd.h>

static pthread_t thread;
static atomic_int stopped;

int tin_radio_seed(uint8_t* out) {
  const char* which = getenv("TEST_RADIO");
  if (!which || !*which) return -1;
  memset(out, *which, 32);
  return 0;
}

static void* run(void* arg) {
  btm_node* node = arg;
  tin_bt_lock();
  btm_link_up(node, 0, *getenv("TEST_RADIO") == 'a', 71);
  tin_bt_unlock();
  struct pollfd fd = {3, POLLIN, 0};
  uint8_t frame[1 + BTM_FRAME_MAX];
  while (!atomic_load(&stopped)) {
    tin_bt_tick();
    for (;;) {
      tin_bt_lock();
      size_t size = btm_link_next(node, 0, frame + 1);
      tin_bt_unlock();
      if (!size) break;
      frame[0] = (uint8_t)size;
      if (write(3, frame, size + 1) != (ssize_t)size + 1) return NULL;
    }
    if (poll(&fd, 1, 4) <= 0) continue;
    if (read(3, frame, 1) != 1 || recv(3, frame + 1, frame[0], MSG_WAITALL) != frame[0]) break;
    tin_bt_lock();
    btm_link_rx(node, 0, frame + 1, frame[0]);
    tin_bt_unlock();
  }
  return NULL;
}
void* tin_radio_start(btm_node* node, const char* id) {
  (void)id;
  tin_bt_state(1);
  if (!getenv("TEST_ID_ONLY") && pthread_create(&thread, NULL, run, node)) return NULL;
  return node;
}
void tin_radio_stop(void* handle) {
  (void)handle;
  if (!getenv("TEST_ID_ONLY")) {
    atomic_store(&stopped, 1);
    shutdown(3, SHUT_RDWR);
    pthread_join(thread, NULL);
  }
}
