// BlueZ carries frames on Linux, over D-Bus (sd-bus, part of systemd). Tin owns the protocol node and the bounded
// inboxes, as with mesh_radio.swift. One thread owns the bus, the sockets and the link set. No call on it blocks.
//
// The same transport as Bluetooth Messaging's Python driver. This end connects to others and accepts one connection
// at a time, because BlueZ cannot address a notification to one of several subscribers. It says that it dials
// (BTM_CAP_DIALS): of two links to one peer the one we opened stays and the incoming place is free again.
// When bluetoothd restarts it has forgotten us. Then every link is down and the radio registers again.
//
// Notifications of a peer come as Value signals (StartNotify) and not through a socket (AcquireNotify). When a peer
// refuses the subscription, BlueZ before 5.84 (gatt-client.c register_notify_io_cb) does not answer AcquireNotify, keeps a
// pointer to memory that it has freed, and crashes as it removes the device half a minute later.
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <btm.h>
#include "mesh_radio.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <systemd/sd-bus.h>

#define BLUEZ "org.bluez"
#define ADAPTER BLUEZ ".Adapter1"
#define DEVICE BLUEZ ".Device1"
#define GATT_SERVICE BLUEZ ".GattService1"
#define GATT_CHAR BLUEZ ".GattCharacteristic1"
#define PROPS "org.freedesktop.DBus.Properties"
#define OBJECTS "org.freedesktop.DBus.ObjectManager"
#define APP "/ad/tin/mesh"
#define SERVICE APP "/service0"
#define RX_CHAR SERVICE "/char0"
#define TX_CHAR SERVICE "/char1"
#define ADVERT "/ad/tin/advertisement"

#define LINKS 12
#define DEVICES 64
#define PATH 96
#define TICK 25            // ms between two looks at the protocol node while somebody is linked
#define IDLE 200           // and while nobody is
#define STUCK 10000        // ms without taking a frame, then the link is started again
#define SLOT 12            // ms between two groups of notifications: D-Bus signals give no back-pressure
#define FRAMES_PER_SLOT 4
#define AWAY 10000         // ms without bluetoothd before programs hear that Bluetooth is off

typedef struct {
  char path[PATH], name[9], peer[33];
  int ours, failures;
  int64_t retry, seen;
} Device;

typedef struct {           // a connection that we open
  char path[PATH], rx[PATH], tx[PATH];
  int link, wfd, mtu, waiting;
  int notify, refused;     // BlueZ has been asked for its notifications; BlueZ answered Connect with an error
  int64_t since, resolve, deadline;
  sd_bus_slot* call;       // the one call under way: dropping it drops its answer
} Out;

typedef struct {
  pthread_t thread;
  int wake[2];
  btm_node* node;
  char id[33], local[9];
  sd_bus* bus;
  char adapter[PATH], owner[64];
  int up, told, serving, powered;  // told: the last state that programs heard
  int64_t away, setup, off;  // off: when somebody switched Bluetooth off
  uint32_t links;
  char known[LINKS][33];
  Out out[LINKS];
  int connecting;          // index in out, or -1
  Device devices[DEVICES];
  int in_link, notifying;
  char in_device[PATH];
  int64_t rest, slot;
  int advertising, asking, discovering, traffic, phase;
  int64_t house, tick;
  uint8_t value[BTM_FRAME_MAX];
  size_t value_len;
} Radio;

static void drive(Radio* r);
static void begin_setup(Radio* r);

static int64_t now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}
static void say(Radio* r, int state) {
  if (r->told == state) return;
  r->told = state;
  tin_bt_state(state);
}
static int copy(char* to, size_t size, const char* from) {
  size_t n = strlen(from);
  if (n >= size) return 0;
  memcpy(to, from, n + 1);
  return 1;
}

// ── D-Bus ──

/// An asynchronous call to BlueZ. Without a handler nobody waits for the answer.
static int call(Radio* r, sd_bus_slot** slot, const char* path, const char* iface, const char* member,
                sd_bus_message_handler_t done, void* user, int ms, const char* types, ...) {
  sd_bus_message* m = NULL;
  int k = sd_bus_message_new_method_call(r->bus, &m, BLUEZ, path, iface, member);
  if (k >= 0 && types) {
    va_list ap;
    va_start(ap, types);
    k = sd_bus_message_appendv(m, types, ap);
    va_end(ap);
  }
  // Joining may start bluetoothd. Later it is gone because somebody stopped it, or systemd starts it again.
  if (k >= 0) k = sd_bus_message_set_auto_start(m, !r->told);
  if (k >= 0) k = done ? sd_bus_call_async(r->bus, slot, m, done, user, (uint64_t)ms * 1000) : sd_bus_send(r->bus, m, NULL);
  sd_bus_message_unref(m);
  return k;
}
typedef void (*OnProp)(void* user, const char* key, sd_bus_message* m);
/// Every entry of an a{sv}. The handler reads the variant or leaves it; it is skipped then.
static int each_prop(sd_bus_message* m, OnProp f, void* user) {
  int k = sd_bus_message_enter_container(m, 'a', "{sv}");
  if (k < 0) return k;
  while ((k = sd_bus_message_enter_container(m, 'e', "sv")) > 0) {
    const char* key;
    if ((k = sd_bus_message_read(m, "s", &key)) < 0) return k;
    f(user, key, m);
    if (!sd_bus_message_at_end(m, 0) && (k = sd_bus_message_skip(m, "v")) < 0) return k;
    if ((k = sd_bus_message_exit_container(m)) < 0) return k;
  }
  return k < 0 ? k : sd_bus_message_exit_container(m);
}
static int read_text(sd_bus_message* m, char* to, size_t size) {
  const char* s;
  char type;
  const char* inside;
  if (sd_bus_message_peek_type(m, &type, &inside) <= 0 || (strcmp(inside, "s") && strcmp(inside, "o"))) return 0;
  return sd_bus_message_read(m, "v", inside, &s) >= 0 && copy(to, size, s);
}
static int read_flag(sd_bus_message* m) {
  int on = 0;
  char type;
  const char* inside;
  if (sd_bus_message_peek_type(m, &type, &inside) <= 0 || strcmp(inside, "b")) return 0;
  return sd_bus_message_read(m, "v", "b", &on) >= 0 && on;
}
typedef void (*OnIface)(Radio* r, const char* path, const char* iface, sd_bus_message* m);
static int each_iface(Radio* r, const char* path, sd_bus_message* m, OnIface f) {
  int k = sd_bus_message_enter_container(m, 'a', "{sa{sv}}");
  if (k < 0) return k;
  while ((k = sd_bus_message_enter_container(m, 'e', "sa{sv}")) > 0) {
    const char* iface;
    if ((k = sd_bus_message_read(m, "s", &iface)) < 0) return k;
    f(r, path, iface, m);
    if (!sd_bus_message_at_end(m, 0) && (k = sd_bus_message_skip(m, "a{sv}")) < 0) return k;
    if ((k = sd_bus_message_exit_container(m)) < 0) return k;
  }
  return k < 0 ? k : sd_bus_message_exit_container(m);
}
/// The answer of GetManagedObjects
static int each_object(Radio* r, sd_bus_message* m, OnIface f) {
  int k = sd_bus_message_enter_container(m, 'a', "{oa{sa{sv}}}");
  if (k < 0) return k;
  while ((k = sd_bus_message_enter_container(m, 'e', "oa{sa{sv}}")) > 0) {
    const char* path;
    if ((k = sd_bus_message_read(m, "o", &path)) < 0) return k;
    if ((k = each_iface(r, path, m, f)) < 0) return k;
    if ((k = sd_bus_message_exit_container(m)) < 0) return k;
  }
  return k < 0 ? k : sd_bus_message_exit_container(m);
}

// ── Links ──

static int link_up(Radio* r, int initiator, int mtu) {
  for (int l = 0; l < LINKS; l++) {
    if (r->links & (1u << l)) continue;
    tin_bt_lock();
    int bad = btm_link_up(r->node, l, initiator, mtu);
    tin_bt_unlock();
    if (bad) return -1;
    r->links |= 1u << l;
    r->known[l][0] = 0;
    r->tick = 0;
    return l;
  }
  return -1;
}
static void link_down(Radio* r, int l) {
  if (l < 0 || !(r->links & (1u << l))) return;
  r->links &= ~(1u << l);
  r->known[l][0] = 0;
  tin_bt_lock();
  btm_link_down(r->node, l);
  tin_bt_unlock();
}
static size_t next_frame(Radio* r, int l, uint8_t* buf) {
  tin_bt_lock();
  size_t n = btm_link_next(r->node, l, buf);
  tin_bt_unlock();
  return n;
}
static void received(Radio* r, int l, const uint8_t* data, size_t n) {
  if (l < 0 || !(r->links & (1u << l))) return;
  r->traffic++;
  r->tick = 0;  // answer in this turn of the loop
  tin_bt_lock();
  btm_link_rx(r->node, l, data, n);
  tin_bt_unlock();
}
/// Is there a link to this peer, by its ID or the start of it? "": to anybody who has shown who they are.
static int linked(Radio* r, const char* peer, int except) {
  for (int l = 0; l < LINKS; l++)
    if (l != except && (r->links & (1u << l)) && r->known[l][0] && !strncmp(r->known[l], peer, strlen(peer))) return 1;
  return 0;
}

// ── Devices that BlueZ sees ──

static Device* device(Radio* r, const char* path, int add) {
  Device* old = NULL;
  for (int i = 0; i < DEVICES; i++) {
    Device* d = &r->devices[i];
    if (!strcmp(d->path, path)) return d;
    if (!old || d->seen < old->seen) old = d;
  }
  if (!add || strlen(path) >= PATH) return NULL;
  memset(old, 0, sizeof *old);  // phones change their address all the time: the one not seen for longest goes
  copy(old->path, PATH, path);
  old->seen = now_ms();
  return old;
}
static Out* out_of(Radio* r, const char* path) {
  for (int i = 0; i < LINKS; i++)
    if (r->out[i].path[0] && !strcmp(r->out[i].path, path)) return &r->out[i];
  return NULL;
}
static Out* out_link(Radio* r, int l) {
  for (int i = 0; i < LINKS; i++)
    if (r->out[i].path[0] && r->out[i].link == l) return &r->out[i];
  return NULL;
}

// ── Discovery and advertising ──

static void discover(Radio* r, int on) {
  r->discovering = on;
  if (!r->up) return;
  if (on) {
    call(r, NULL, r->adapter, ADAPTER, "SetDiscoveryFilter", NULL, NULL, 0, "a{sv}", 2,
         "UUIDs", "as", 1, BTM_SERVICE_UUID, "Transport", "s", "le");
    call(r, NULL, r->adapter, ADAPTER, "StartDiscovery", NULL, NULL, 0, NULL);
  } else call(r, NULL, r->adapter, ADAPTER, "StopDiscovery", NULL, NULL, 0, NULL);
}
static int advertised(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Radio* r = user;
  if (!r->asking) return 0;  // an answer from before bluetoothd restarted
  r->asking = 0;
  if (sd_bus_message_is_method_error(m, NULL)) r->advertising = !r->advertising;  // housekeeping tries again
  return 0;
}
static void advertise(Radio* r, int on) {
  if (!r->up || !r->serving || r->asking || on == r->advertising) return;
  int k = on ? call(r, NULL, r->adapter, BLUEZ ".LEAdvertisingManager1", "RegisterAdvertisement", advertised, r, 25000, "oa{sv}", ADVERT, 0)
             : call(r, NULL, r->adapter, BLUEZ ".LEAdvertisingManager1", "UnregisterAdvertisement", advertised, r, 25000, "o", ADVERT);
  if (k < 0) return;
  r->advertising = on;
  r->asking = 1;
}

// ── Central role ──

static void drop_out(Radio* r, Out* o, int failed) {
  if (!o->path[0]) return;
  o->call = sd_bus_slot_unref(o->call);
  if (o->wfd >= 0) close(o->wfd);
  if (o->notify && r->up) call(r, NULL, o->tx, GATT_CHAR, "StopNotify", NULL, NULL, 0, NULL);
  Device* d = device(r, o->path, 0);
  if (d) {
    d->failures = failed ? d->failures + 1 : 0;
    int s = !failed ? 1 : d->failures >= 6 ? 60 : 1 << d->failures;
    d->retry = now_ms() + s * 1000;
  }
  if (r->connecting == o - r->out) r->connecting = -1;
  int l = o->link;
  memset(o, 0, sizeof *o);
  o->link = o->wfd = -1;
  link_down(r, l);
}
static void disconnect(Radio* r, const char* path) {
  if (r->up && path[0]) call(r, NULL, path, DEVICE, "Disconnect", NULL, NULL, 0, NULL);
}
static int connect_failed(Radio* r, Out* o) {
  char path[PATH];
  int ours = !o->refused;
  copy(path, PATH, o->path);
  drop_out(r, o, 1);
  // After a refused Connect there is nothing of ours to end, but the peer may be connecting to us right now.
  if (ours && strcmp(path, r->in_device)) disconnect(r, path);  // both directions share one radio connection
  discover(r, 1);
  return 0;
}

// The steps of opening a connection. Each handler starts the next one. The slot of the call that has just been
// answered is freed first, so that o->call always is the call under way.
typedef struct { Radio* r; Out* o; } Step;
static Step step(sd_bus_message* m, void* user) {
  Radio* r = user;
  Step s = { r, r->connecting >= 0 ? &r->out[r->connecting] : NULL };
  if (s.o) s.o->call = sd_bus_slot_unref(s.o->call);
  if (s.o && sd_bus_message_is_method_error(m, NULL)) {
    s.o->refused = !s.o->deadline && !sd_bus_message_is_method_error(m, SD_BUS_ERROR_NO_REPLY);
    connect_failed(r, s.o);
    s.o = NULL;
  }
  return s;
}
static int take_fd(sd_bus_message* m, int* mtu) {
  int fd;
  uint16_t n;
  if (sd_bus_message_read(m, "hq", &fd, &n) < 0) return -1;
  *mtu = n;
  fd = fcntl(fd, F_DUPFD_CLOEXEC, 3);  // the message owns the other one
  if (fd >= 0) fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
  return fd;
}
static int on_notify(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Step s = step(m, user);
  if (!s.o) return 0;
  if ((s.o->link = link_up(s.r, 1, s.o->mtu)) < 0) return connect_failed(s.r, s.o);
  Device* d = device(s.r, s.o->path, 0);
  if (d) d->failures = 0;
  s.r->connecting = -1;
  discover(s.r, 1);
  return 0;
}
static int on_write(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Step s = step(m, user);
  if (!s.o) return 0;
  int mtu = 0, queue = 8192;  // a short queue keeps latency low
  s.o->wfd = take_fd(m, &mtu);
  if (s.o->wfd < 0) return connect_failed(s.r, s.o);
  setsockopt(s.o->wfd, SOL_SOCKET, SO_SNDBUF, &queue, sizeof queue);
  s.o->mtu = mtu - 3 < BTM_FRAME_MAX ? mtu - 3 : BTM_FRAME_MAX;
  if (call(s.r, &s.o->call, s.o->tx, GATT_CHAR, "StartNotify", on_notify, s.r, 25000, NULL) < 0) return connect_failed(s.r, s.o);
  s.o->notify = 1;
  return 0;
}
static void char_prop(void* user, const char* key, sd_bus_message* m) {
  if (!strcmp(key, "UUID")) read_text(m, user, 37);
}
static void find_char(Radio* r, const char* path, const char* iface, sd_bus_message* m) {
  Out* o = &r->out[r->connecting];
  size_t n = strlen(o->path);
  if (strcmp(iface, GATT_CHAR) || strncmp(path, o->path, n) || path[n] != '/') return;
  char uuid[37] = "";
  each_prop(m, char_prop, uuid);
  if (!strcasecmp(uuid, BTM_RX_UUID)) copy(o->rx, PATH, path);
  if (!strcasecmp(uuid, BTM_TX_UUID)) copy(o->tx, PATH, path);
}
static int on_chars(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Step s = step(m, user);
  if (!s.o) return 0;
  if (each_object(s.r, m, find_char) < 0 || !s.o->rx[0] || !s.o->tx[0] ||
      call(s.r, &s.o->call, s.o->rx, GATT_CHAR, "AcquireWrite", on_write, s.r, 25000, "a{sv}", 0) < 0) return connect_failed(s.r, s.o);
  return 0;
}
static int on_resolved(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Step s = step(m, user);
  if (!s.o) return 0;
  if (read_flag(m)) {
    if (call(s.r, &s.o->call, "/", OBJECTS, "GetManagedObjects", on_chars, s.r, 25000, NULL) < 0) return connect_failed(s.r, s.o);
  } else if (now_ms() > s.o->deadline) return connect_failed(s.r, s.o);
  else s.o->resolve = now_ms() + 100;
  return 0;
}
static int on_connected(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Step s = step(m, user);
  if (!s.o) return 0;
  s.o->deadline = now_ms() + 10000;
  s.o->resolve = now_ms();
  return 0;
}
/// A device was seen just now: connect, unless we already are, or it is us.
static void consider(Radio* r, Device* d) {
  if (!r->up || r->connecting >= 0 || !d->ours || d->retry > now_ms() || out_of(r, d->path)) return;
  // The name of an advertisement is the start of the ID, so a peer with a new address is still known.
  const char* peer = d->peer[0] ? d->peer : strlen(d->name) == 8 ? d->name : NULL;
  if (peer && (!strncmp(r->id, peer, strlen(peer)) || linked(r, peer, r->in_link))) return;
  for (int i = 0; i < LINKS; i++) {
    Out* o = &r->out[i];
    if (o->path[0]) continue;
    copy(o->path, PATH, d->path);
    r->connecting = i;
    discover(r, 0);  // many controllers cannot scan and connect at once
    if (call(r, &o->call, o->path, DEVICE, "Connect", on_connected, r, 25000, NULL) < 0) connect_failed(r, o);
    return;
  }
}

// ── Peripheral role ──

static void subscribed(Radio* r) {
  r->notifying = 1;
  if (r->in_link >= 0) return;
  r->in_link = link_up(r, 0, 0);  // the size is unknown here: the core measures it
  if (r->in_link >= 0) advertise(r, 0);
}
static void unsubscribed(Radio* r) {
  int l = r->in_link;
  r->in_link = -1;
  r->in_device[0] = 0;
  if (l < 0) return;
  link_down(r, l);
  advertise(r, 1);
}
/// Only bluetoothd may call our objects, whatever the policy of the bus says.
static int from_bluez(Radio* r, sd_bus_message* m) {
  const char* who = sd_bus_message_get_sender(m);
  return who && !strcmp(who, r->owner);
}
static void write_option(void* user, const char* key, sd_bus_message* m) {
  if (!strcmp(key, "device")) read_text(m, user, PATH);
}
static int on_write_value(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Radio* r = user;
  const void* data;
  size_t n;
  char from[PATH] = "";
  if (!from_bluez(r, m)) return -EPERM;
  int k = sd_bus_message_read_array(m, 'y', &data, &n);
  if (k < 0 || (k = each_prop(m, write_option, from)) < 0) return k;
  // The end of an old connection can be reported after the beginning of the new one. Then we have dropped the
  // link, while BlueZ does not call StartNotify again and the peer believes in it.
  if (r->in_link < 0 && r->notifying && r->rest <= now_ms()) subscribed(r);
  if (r->in_link >= 0) {
    if (!r->in_device[0]) copy(r->in_device, PATH, from);
    if (strcmp(from, r->in_device)) disconnect(r, from);
    else received(r, r->in_link, data, n);
  }
  return sd_bus_reply_method_return(m, NULL);
}
static int on_start_notify(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  if (!from_bluez(user, m)) return -EPERM;
  subscribed(user);
  return sd_bus_reply_method_return(m, NULL);
}
static int on_stop_notify(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Radio* r = user;
  if (!from_bluez(r, m)) return -EPERM;
  r->notifying = 0;
  unsubscribed(r);
  return sd_bus_reply_method_return(m, NULL);
}
static int on_release(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  if (!from_bluez(user, m)) return -EPERM;
  ((Radio*)user)->advertising = 0;
  return sd_bus_reply_method_return(m, NULL);
}

static int get_prop(sd_bus* b, const char* path, const char* iface, const char* prop, sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)b; (void)iface; (void)e;
  Radio* r = user;
  int rx = !strcmp(path, RX_CHAR);
  if (!strcmp(prop, "UUID")) return sd_bus_message_append(m, "s", !strcmp(path, SERVICE) ? BTM_SERVICE_UUID : rx ? BTM_RX_UUID : BTM_TX_UUID);
  if (!strcmp(prop, "Primary")) return sd_bus_message_append(m, "b", 1);
  if (!strcmp(prop, "Service")) return sd_bus_message_append(m, "o", SERVICE);
  if (!strcmp(prop, "Flags")) return rx ? sd_bus_message_append(m, "as", 2, "write", "write-without-response") : sd_bus_message_append(m, "as", 1, "notify");
  if (!strcmp(prop, "Value")) return sd_bus_message_append_array(m, 'y', r->value, rx ? 0 : r->value_len);
  if (!strcmp(prop, "Type")) return sd_bus_message_append(m, "s", "peripheral");
  if (!strcmp(prop, "ServiceUUIDs")) return sd_bus_message_append(m, "as", 1, BTM_SERVICE_UUID);
  if (!strcmp(prop, "LocalName")) return sd_bus_message_append(m, "s", r->local);
  return -ENOENT;
}
#define CONST_PROP(name, type) SD_BUS_PROPERTY(name, type, get_prop, 0, SD_BUS_VTABLE_PROPERTY_CONST)
#define METHOD(name, in, handler) SD_BUS_METHOD(name, in, "", handler, SD_BUS_VTABLE_UNPRIVILEGED)
static const sd_bus_vtable service_table[] = {
  SD_BUS_VTABLE_START(0), CONST_PROP("UUID", "s"), CONST_PROP("Primary", "b"), SD_BUS_VTABLE_END };
static const sd_bus_vtable rx_table[] = {
  SD_BUS_VTABLE_START(0), CONST_PROP("UUID", "s"), CONST_PROP("Service", "o"), CONST_PROP("Flags", "as"),
  METHOD("WriteValue", "aya{sv}", on_write_value), SD_BUS_VTABLE_END };
static const sd_bus_vtable tx_table[] = {
  SD_BUS_VTABLE_START(0), CONST_PROP("UUID", "s"), CONST_PROP("Service", "o"), CONST_PROP("Flags", "as"),
  SD_BUS_PROPERTY("Value", "ay", get_prop, 0, SD_BUS_VTABLE_PROPERTY_EMITS_CHANGE),
  METHOD("StartNotify", "", on_start_notify), METHOD("StopNotify", "", on_stop_notify), SD_BUS_VTABLE_END };
static const sd_bus_vtable advert_table[] = {
  SD_BUS_VTABLE_START(0), CONST_PROP("Type", "s"), CONST_PROP("ServiceUUIDs", "as"), CONST_PROP("LocalName", "s"),
  METHOD("Release", "", on_release), SD_BUS_VTABLE_END };

// ── Frames ──

static void close_link(Radio* r, int l) {
  char path[PATH] = "";
  if (l == r->in_link) {  // nobody answers there
    copy(path, PATH, r->in_device);
    r->rest = now_ms() + STUCK;
    unsubscribed(r);
    if (!out_of(r, path)) disconnect(r, path);
    return;
  }
  Out* o = out_link(r, l);
  if (!o) return;
  copy(path, PATH, o->path);
  drop_out(r, o, 0);
  if (strcmp(path, r->in_device)) disconnect(r, path);
}
static void flush(Radio* r, int l) {
  if (l == r->in_link) {
    if (r->slot > now_ms()) return;
    for (int i = 0; i < FRAMES_PER_SLOT; i++) {
      r->value_len = next_frame(r, l, r->value);
      if (!r->value_len) return;
      r->traffic++;
      sd_bus_emit_properties_changed(r->bus, TX_CHAR, GATT_CHAR, "Value", NULL);
    }
    r->slot = now_ms() + SLOT;
    return;
  }
  Out* o = out_link(r, l);
  if (!o || o->wfd < 0 || o->waiting) return;
  for (;;) {
    // Ask before taking a frame: a frame that does not fit would be lost.
    struct pollfd p = { o->wfd, POLLOUT, 0 };
    if (poll(&p, 1, 0) <= 0 || !(p.revents & POLLOUT)) {
      o->waiting = 1;
      o->since = now_ms();
      return;
    }
    uint8_t buf[BTM_FRAME_MAX];
    size_t n = next_frame(r, l, buf);
    if (!n) return;
    r->traffic++;
    // One that is lost is sent again by the transfer layer.
    if (send(o->wfd, buf, n, MSG_NOSIGNAL) < 0 && errno != EAGAIN) { drop_out(r, o, 0); return; }
  }
}
/// Runs the protocol's timers, closes what it gave up, and sends what is waiting.
static void drive(Radio* r) {
  uint32_t close = tin_bt_tick();
  for (int l = 0; l < LINKS; l++) {
    if (!(r->links & (1u << l))) continue;
    if (close & (1u << l)) { close_link(r, l); continue; }
    btm_id id;
    tin_bt_lock();
    int who = !r->known[l][0] && !btm_link_peer(r->node, l, &id);
    int pending = btm_link_pending(r->node, l);
    tin_bt_unlock();
    if (who) {
      btm_id_hex(&id, r->known[l]);
      Out* o = out_link(r, l);
      const char* path = l == r->in_link ? r->in_device : o ? o->path : "";
      Device* d = path[0] ? device(r, path, 1) : NULL;
      if (d) copy(d->peer, sizeof d->peer, r->known[l]);
    }
    if (pending) flush(r, l);
  }
}
static void housekeeping(Radio* r) {
  int busy = r->traffic > 20;
  r->traffic = 0;
  r->phase = (r->phase + 1) % 8;
  int64_t now = now_ms();
  for (int i = 0; i < LINKS; i++) {
    Out* o = &r->out[i];
    if (o->path[0] && o->waiting && now - o->since > STUCK) close_link(r, o->link);
  }
  advertise(r, r->in_link < 0);
  if (r->connecting >= 0) return;
  // Discovery shares the radio with our connections. While the incoming place is taken, keep looking so that we
  // can free it.
  int want = !busy && (!linked(r, "", -1) || r->in_link >= 0 || r->phase < 2);
  if (want != r->discovering || (want && r->phase % 4 == 0)) discover(r, want);
}

// ── What BlueZ tells us ──

typedef struct { Radio* r; const char* path; Device* d; int seen, gone, off, on; } Change;  // on: Powered, or a link
static void device_prop(void* user, const char* key, sd_bus_message* m) {
  Change* c = user;
  if (!strcmp(key, "UUIDs")) {
    char** uuids = NULL;
    if (sd_bus_message_enter_container(m, 'v', "as") < 0) return;
    if (sd_bus_message_read_strv(m, &uuids) >= 0 && uuids)
      for (char** u = uuids; *u; u++) {
        if (!strcasecmp(*u, BTM_SERVICE_UUID)) {
          if (!c->d) c->d = device(c->r, c->path, 1);
          if (c->d) c->d->ours = 1;
          c->seen = 1;
        }
        free(*u);
      }
    free(uuids);
    sd_bus_message_exit_container(m);
  } else if (!strcmp(key, "Name")) {
    // BlueZ sorts the names of an object's properties as it likes, so the device may not be known to be ours yet.
    char name[256];
    if (!read_text(m, name, sizeof name) || strlen(name) != 8) return;
    if (!c->d) c->d = device(c->r, c->path, 1);
    if (c->d) copy(c->d->name, sizeof c->d->name, name);
  } else if (!strcmp(key, "RSSI")) c->seen = 1;
  else if (!strcmp(key, "Connected")) c->gone = !read_flag(m);
}
static void value_prop(void* user, const char* key, sd_bus_message* m) {
  Change* c = user;
  const void* data;
  size_t n;
  if (strcmp(key, "Value") || sd_bus_message_enter_container(m, 'v', "ay") < 0) return;
  if (sd_bus_message_read_array(m, 'y', &data, &n) >= 0) received(c->r, c->on, data, n);
  sd_bus_message_exit_container(m);
}
/// A notification of a peer that we have connected to
static void notified(Radio* r, const char* path, sd_bus_message* m) {
  for (int i = 0; i < LINKS; i++) {
    Out* o = &r->out[i];
    if (o->link < 0 || strcmp(o->tx, path)) continue;
    Change c = { r, path, NULL, 0, 0, 0, o->link };
    each_prop(m, value_prop, &c);
    return;
  }
}
static void device_changed(Radio* r, const char* path, sd_bus_message* m, int fresh) {
  Change c = { r, path, device(r, path, 0), 0, 0, 0, 0 };
  if (each_prop(m, device_prop, &c) < 0) return;
  if (c.gone && !fresh) {
    Out* o = out_of(r, path);
    if (o && o->link >= 0) drop_out(r, o, 0);
    if (!strcmp(path, r->in_device)) unsubscribed(r);
  }
  if (c.d && c.seen) {
    c.d->seen = now_ms();
    consider(r, c.d);
  }
}
static void adapter_prop(void* user, const char* key, sd_bus_message* m) {
  Change* c = user;
  if (strcmp(key, "Powered")) return;
  if (read_flag(m)) c->on = 1; else c->off = 1;
}
/// Every link is gone, and BlueZ knows nothing of us.
static void forget(Radio* r) {
  r->up = r->serving = r->advertising = r->asking = r->discovering = r->notifying = 0;
  for (int i = 0; i < LINKS; i++) drop_out(r, &r->out[i], 0);
  unsubscribed(r);
  for (int i = 0; i < DEVICES; i++) r->devices[i].path[0] = 0;
  r->adapter[0] = 0;
}
static void lost(Radio* r) {
  forget(r);
  r->away = now_ms() + AWAY;
  r->setup = now_ms() + 1000;
}
static void new_iface(Radio* r, const char* path, const char* iface, sd_bus_message* m) {
  if (!strcmp(iface, DEVICE)) device_changed(r, path, m, 1);
}
static int on_signal(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Radio* r = user;
  const char *path = sd_bus_message_get_path(m), *iface;
  if (sd_bus_message_is_signal(m, OBJECTS, "InterfacesAdded")) {
    if (r->up && sd_bus_message_read(m, "o", &path) >= 0) each_iface(r, path, m, new_iface);
  } else if (sd_bus_message_is_signal(m, OBJECTS, "InterfacesRemoved")) {
    if (r->up && sd_bus_message_read(m, "o", &path) >= 0 && !strcmp(path, r->adapter)) lost(r);  // unplugged
  } else if (sd_bus_message_read(m, "s", &iface) >= 0) {
    if (!strcmp(iface, DEVICE)) {
      if (r->up) device_changed(r, path, m, 0);
    } else if (!strcmp(iface, GATT_CHAR)) {
      if (r->up) notified(r, path, m);
    } else if (!strcmp(iface, ADAPTER)) {
      Change c = { r, path, NULL, 0, 0, 0, 0 };
      each_prop(m, adapter_prop, &c);
      if (r->up && c.off && !strcmp(path, r->adapter)) {  // a person switched Bluetooth off: it is theirs to switch on
        forget(r);
        r->away = 0;
        r->off = now_ms();
        say(r, -1);
      } else if (!r->up && !r->setup && !r->adapter[0] && c.on) r->setup = now_ms() + 500;
    }
  }
  return 0;
}
static int on_owner(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Radio* r = user;
  const char *name, *was, *is;
  if (sd_bus_message_read(m, "sss", &name, &was, &is) < 0) return 0;
  copy(r->owner, sizeof r->owner, is);
  if (now_ms() - r->off < 5000) r->off = 0;  // not a person: bluetoothd switches the adapter off as it stops
  lost(r);
  return 0;
}

// ── Joining BlueZ ──

static void setup_failed(Radio* r, sd_bus_message* m, int state) {
  const sd_bus_error* e = m ? sd_bus_message_get_error(m) : NULL;
  if (e && sd_bus_error_has_name(e, SD_BUS_ERROR_ACCESS_DENIED)) state = -2;
  // After a restart BlueZ needs a moment to find its adapter. At the start there is no reason to wait.
  if (r->told != 1) say(r, state);
  r->setup = now_ms() + 2000;
}
static int on_registered(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Radio* r = user;
  if (!r->adapter[0]) return 0;
  // Without it nobody can connect to us, but we still can connect to others.
  r->serving = !sd_bus_message_is_method_error(m, NULL);
  r->up = 1;
  r->away = 0;
  advertise(r, 1);
  discover(r, 1);
  say(r, 1);
  return 0;
}
static int on_powered(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Radio* r = user;
  if (!r->adapter[0]) return 0;
  if (sd_bus_message_is_method_error(m, NULL)) { r->adapter[0] = 0; setup_failed(r, m, -1); return 0; }
  if (call(r, NULL, r->adapter, BLUEZ ".GattManager1", "RegisterApplication", on_registered, r, 25000, "oa{sv}", APP, 0) < 0) setup_failed(r, NULL, -3);
  return 0;
}
static void first_objects(Radio* r, const char* path, const char* iface, sd_bus_message* m) {
  if (!strcmp(iface, ADAPTER) && !r->adapter[0]) {
    Change c = { r, path, NULL, 0, 0, 0, 0 };
    copy(r->adapter, PATH, path);
    each_prop(m, adapter_prop, &c);
    r->powered = c.on;
  }
  if (!strcmp(iface, DEVICE)) device_changed(r, path, m, 1);
}
static int on_objects(sd_bus_message* m, void* user, sd_bus_error* e) {
  (void)e;
  Radio* r = user;
  if (r->up) return 0;
  if (sd_bus_message_is_method_error(m, NULL) || each_object(r, m, first_objects) < 0) { setup_failed(r, m, -1); return 0; }  // no bluetoothd
  const char* who = sd_bus_message_get_sender(m);
  if (who) copy(r->owner, sizeof r->owner, who);
  if (!r->adapter[0]) { setup_failed(r, NULL, -3); return 0; }
  if (r->off && !r->powered) { r->adapter[0] = 0; return 0; }  // on_signal hears when it is on again
  r->off = 0;
  if (call(r, NULL, r->adapter, PROPS, "Set", on_powered, r, 25000, "ssv", ADAPTER, "Powered", "b", 1) < 0) setup_failed(r, NULL, -1);
  return 0;
}
static void begin_setup(Radio* r) {
  r->setup = 0;
  r->adapter[0] = 0;
  if (call(r, NULL, "/", OBJECTS, "GetManagedObjects", on_objects, r, 10000, NULL) < 0) setup_failed(r, NULL, -3);
}

static int open_bus(Radio* r) {
  const char* match = "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.bluez'";
  return sd_bus_open_system(&r->bus) < 0 ||
    sd_bus_add_object_manager(r->bus, NULL, APP) < 0 ||
    sd_bus_add_object_vtable(r->bus, NULL, SERVICE, GATT_SERVICE, service_table, r) < 0 ||
    sd_bus_add_object_vtable(r->bus, NULL, RX_CHAR, GATT_CHAR, rx_table, r) < 0 ||
    sd_bus_add_object_vtable(r->bus, NULL, TX_CHAR, GATT_CHAR, tx_table, r) < 0 ||
    sd_bus_add_object_vtable(r->bus, NULL, ADVERT, BLUEZ ".LEAdvertisement1", advert_table, r) < 0 ||
    sd_bus_match_signal_async(r->bus, NULL, BLUEZ, NULL, OBJECTS, "InterfacesAdded", on_signal, NULL, r) < 0 ||
    sd_bus_match_signal_async(r->bus, NULL, BLUEZ, NULL, PROPS, "PropertiesChanged", on_signal, NULL, r) < 0 ||
    sd_bus_match_signal_async(r->bus, NULL, BLUEZ, NULL, OBJECTS, "InterfacesRemoved", on_signal, NULL, r) < 0 ||
    sd_bus_add_match_async(r->bus, NULL, match, on_owner, NULL, r) < 0;
}

static void* run(void* user) {
  Radio* r = user;
  if (open_bus(r)) say(r, -3);
  else begin_setup(r);
  for (int stop = 0; !stop;) {
    int k = 0;
    if (r->bus) {
      while ((k = sd_bus_process(r->bus, NULL)) > 0) {}
      if (k < 0) {  // the bus itself is gone
        forget(r);
        r->bus = sd_bus_unref(r->bus);
        r->setup = r->away = 0;
        say(r, -1);
      }
    }
    int64_t now = now_ms();
    if (r->bus && r->setup && now >= r->setup) begin_setup(r);
    if (r->away && now >= r->away) { r->away = 0; say(r, -1); }
    if (r->connecting >= 0) {
      Out* o = &r->out[r->connecting];
      if (o->resolve && now >= o->resolve) {
        o->resolve = 0;
        if (call(r, &o->call, o->path, PROPS, "Get", on_resolved, r, 25000, "ss", DEVICE, "ServicesResolved") < 0) connect_failed(r, o);
      }
    }
    if (now >= r->tick) {
      drive(r);
      r->tick = now + (r->links ? TICK : IDLE);
    } else if (r->in_link >= 0 && r->slot && now >= r->slot) {
      r->slot = 0;
      flush(r, r->in_link);
    }
    if (r->up && now >= r->house) { housekeeping(r); r->house = now + 2000; }

    struct pollfd p[2 + LINKS] = { { r->wake[0], POLLIN, 0 } };
    Out* whose[2 + LINKS] = { 0 };
    int n = 1;
    int64_t next = r->tick;
    if (r->in_link >= 0 && r->slot && r->slot < next) next = r->slot;
    int wait = next > now ? (int)(next - now) : 0;
    if (r->bus) {
      uint64_t due;
      int events = sd_bus_get_events(r->bus);
      p[n++] = (struct pollfd){ sd_bus_get_fd(r->bus), (short)(events < 0 ? POLLIN : events), 0 };
      if (sd_bus_get_timeout(r->bus, &due) >= 0 && due != UINT64_MAX) {
        int64_t ms = (int64_t)(due / 1000) - now;
        if (ms < wait) wait = ms > 0 ? (int)ms : 0;
      }
    }
    for (int i = 0; i < LINKS; i++) {
      Out* o = &r->out[i];
      if (o->link < 0) continue;
      whose[n] = o;
      p[n++] = (struct pollfd){ o->wfd, o->waiting ? POLLOUT : 0, 0 };
    }
    if (poll(p, (nfds_t)n, wait) < 0) continue;
    if (p[0].revents) stop = 1;
    for (int i = 1; i < n; i++) {
      Out* o = whose[i];
      if (!o || !p[i].revents || o->link < 0) continue;
      if (p[i].revents & (POLLHUP | POLLERR | POLLNVAL)) drop_out(r, o, 0);  // the peer is gone
      else { o->waiting = 0; flush(r, o->link); }
    }
  }
  for (int i = 0; i < LINKS; i++)
    if (r->out[i].path[0]) disconnect(r, r->out[i].path);
  if (r->bus) sd_bus_flush(r->bus);
  forget(r);
  r->bus = sd_bus_flush_close_unref(r->bus);  // BlueZ forgets the service and the advertisement with the connection
  return NULL;
}

// ── What mesh_bluetooth.c calls ──

/// TIN_MESH_BLUETOOTH_KEYCHAIN names a file with the private key next to those of Bluetooth Messaging's other programs.
/// Otherwise each process gets a fresh identity.
static int read_seed(const char* name, uint8_t* seed) {
  if (name[0] == '.' || strchr(name, '/') || strlen(name) > 64) return -2;
  char dir[1024], path[1200], fresh[1240];
  const char *config = getenv("XDG_CONFIG_HOME"), *home = getenv("HOME");
  int n = config && config[0] == '/' ? snprintf(dir, sizeof dir, "%s", config)
        : home && home[0] == '/' ? snprintf(dir, sizeof dir, "%s/.config", home) : -1;
  if (n < 0 || n > (int)sizeof dir - 32) return -2;
  mkdir(dir, 0700);
  strcat(dir, "/bluetooth-messaging");
  mkdir(dir, 0700);
  snprintf(path, sizeof path, "%s/tin.mesh.%s", dir, name);
  for (int attempt = 0; attempt < 2; attempt++) {
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd >= 0) {
      struct stat s;
      uint8_t more;
      // A key that others can read or that is cut short is no identity.
      int good = !fstat(fd, &s) && S_ISREG(s.st_mode) && s.st_uid == geteuid() && !(s.st_mode & 077) &&
        read(fd, seed, 32) == 32 && read(fd, &more, 1) == 0;
      close(fd);
      return good ? 0 : -2;
    }
    if (errno != ENOENT || getentropy(seed, 32)) return -2;
    // Written whole under another name first: a second program starting now reads all of it or makes none.
    snprintf(fresh, sizeof fresh, "%s.%ld", path, (long)getpid());
    fd = open(fresh, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0) return -2;
    int bad = write(fd, seed, 32) != 32 || fsync(fd);
    bad |= close(fd);
    if (!bad && link(fresh, path) && errno != EEXIST) bad = 1;
    unlink(fresh);
    if (bad) return -2;
  }
  return -2;
}
int tin_radio_seed(uint8_t* seed) {
  const char *scouting = getenv("TIN_MESH_SCOUTING"), *name = getenv("TIN_MESH_BLUETOOTH_KEYCHAIN");
  if (scouting && !strcmp(scouting, "off")) return -1;
  if (name && *name) return read_seed(name, seed);
  return getentropy(seed, 32) ? -2 : 0;
}
void* tin_radio_start(btm_node* node, const char* hex) {
  Radio* r = calloc(1, sizeof *r);
  if (!r || pipe2(r->wake, O_CLOEXEC)) { free(r); return NULL; }
  r->node = node;
  copy(r->id, sizeof r->id, hex);
  memcpy(r->local, hex, 8);
  r->connecting = r->in_link = -1;
  for (int i = 0; i < LINKS; i++) r->out[i].link = r->out[i].wfd = -1;
  if (pthread_create(&r->thread, NULL, run, r)) {
    close(r->wake[0]);
    close(r->wake[1]);
    free(r);
    return NULL;
  }
  return r;
}
void tin_radio_stop(void* handle) {
  Radio* r = handle;
  if (write(r->wake[1], "", 1) < 0) {}
  pthread_join(r->thread, NULL);
  close(r->wake[0]);
  close(r->wake[1]);
  free(r);
}
