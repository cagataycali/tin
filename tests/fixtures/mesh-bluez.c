// A stand-in for bluetoothd on a private bus, for tests/mesh-bluez.test.ts: no radio, no root and no system bus.
// Every program that registers a GATT application and an advertisement becomes a device which all programs on the bus
// see, itself included. A connection to it is a socket for writing and Value signals here, and WriteValue, StartNotify
// and Value there, as BlueZ does it. The first subscription to each device is refused, as phones do at times.
// SIGUSR1 is a person who switches Bluetooth off or on, and POWERED=0 starts with it off. Prints "ready" once it owns
// org.bluez, and one line for each connection.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include <systemd/sd-bus.h>

#define ADAPTER "/org/bluez/hci0"
#define PROPS "org.freedesktop.DBus.Properties"
#define CHAR "org.bluez.GattCharacteristic1"
#define APPS 4
#define MTU 185

typedef struct { char who[64], root[128], advert[128], path[64], name[32], uuid[64]; int shown, notifying, refused; } App;
static uint8_t value[512];
static size_t value_len;
static App apps[APPS];
static struct { int app, from, in, notify; } links[APPS * APPS];  // from writes to app; the program has the other end
static int nlinks;
static sd_bus* bus;
static int power = 1;
static volatile sig_atomic_t flip;
static void on_flip(int s) { (void)s; flip = 1; }

#define CHECK(x) do { int k_ = (x); if (k_ < 0) { fprintf(stderr, "%s: %s\n", #x, strerror(-k_)); exit(1); } } while (0)

static App* sender(sd_bus_message* m, int add) {
  const char* who = sd_bus_message_get_sender(m);
  for (int i = 0; i < APPS; i++)
    if (!strcmp(apps[i].who, who)) return &apps[i];
  for (int i = 0; add && i < APPS; i++)
    if (!apps[i].who[0]) { snprintf(apps[i].who, sizeof apps[i].who, "%s", who); return &apps[i]; }
  return NULL;
}
static App* at(const char* path) {
  for (int i = 0; i < APPS; i++)
    if (apps[i].shown && !strncmp(apps[i].path, path, strlen(apps[i].path))) return &apps[i];
  return NULL;
}
static int tell(App* a, const char* path, const char* member) {
  return sd_bus_call_method_async(bus, NULL, a->who, path, CHAR, member, NULL, NULL, NULL);
}
static void in_app(App* a, char* to, const char* rest) { snprintf(to, 192, "%s/service0/%s", a->root, rest); }

static int powered(sd_bus* b, const char* p, const char* i, const char* n, sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)b; (void)p; (void)i; (void)n; (void)u; (void)e;
  return sd_bus_message_append(m, "b", power);
}
static int set_powered(sd_bus* b, const char* p, const char* i, const char* n, sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)b; (void)p; (void)i; (void)n; (void)u; (void)e;
  int on, k = sd_bus_message_read(m, "b", &on);
  if (k >= 0 && on && !power) puts("a program switched it on");
  if (k >= 0) power = on;
  return k;
}
static int prop(sd_bus* b, const char* path, const char* i, const char* n, sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)b; (void)i; (void)u; (void)e;
  App* a = at(path);
  if (!a) return -ENOENT;
  if (!strcmp(n, "UUIDs")) return sd_bus_message_append(m, "as", 1, a->uuid);
  if (!strcmp(n, "Name")) return sd_bus_message_append(m, "s", a->name);
  if (!strcmp(n, "RSSI")) return sd_bus_message_append(m, "n", -50);
  if (!strcmp(n, "Value")) return sd_bus_message_append_array(m, 'y', value, value_len);
  if (!strcmp(n, "UUID")) return sd_bus_message_append(m, "s", strstr(path, "char0") ? "d69cb6c8-0f90-4021-8ccb-ffe38e88db42" : "7081a1ba-c1a4-4695-9877-924f7222f23b");
  return sd_bus_message_append(m, "b", 1);  // ServicesResolved, Connected
}
static int ok(sd_bus_message* m, void* u, sd_bus_error* e) { (void)u; (void)e; return sd_bus_reply_method_return(m, NULL); }

static int discovery(sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)u; (void)e;
  CHECK(sd_bus_reply_method_return(m, NULL));
  for (int i = 0; i < APPS; i++)
    if (apps[i].shown) CHECK(sd_bus_emit_properties_changed(bus, apps[i].path, "org.bluez.Device1", "RSSI", NULL));
  return 1;
}
static int application(sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)u; (void)e;
  const char* path;
  CHECK(sd_bus_message_read(m, "o", &path));
  App* a = sender(m, 1);
  snprintf(a->root, sizeof a->root, "%s", path);
  return sd_bus_reply_method_return(m, NULL);
}

static int link_of(App* a, sd_bus_message* m) {
  App* from = sender(m, 0);
  int l = 0;
  while (l < nlinks && (links[l].app != a - apps || links[l].from != from - apps)) l++;
  if (l == nlinks) { links[l].app = (int)(a - apps); links[l].from = (int)(from - apps); links[l].in = -1; nlinks++; }
  return l;
}
static int acquire_write(sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)u; (void)e;
  int pair[2], l = link_of(at(sd_bus_message_get_path(m)), m);
  CHECK(socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC | SOCK_NONBLOCK, 0, pair));
  links[l].in = pair[0];
  CHECK(sd_bus_reply_method_return(m, "hq", pair[1], MTU));
  close(pair[1]);
  return 1;
}
static void unnotify(int l) {
  App* a = &apps[links[l].app];
  char tx[192];
  if (!links[l].notify) return;
  links[l].notify = 0;
  in_app(a, tx, "char1");
  if (!--a->notifying) CHECK(tell(a, tx, "StopNotify"));
}
static int start_notify(sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)u; (void)e;
  App* a = at(sd_bus_message_get_path(m));
  char tx[192];
  if (!a->refused++) return sd_bus_reply_method_errorf(m, "org.bluez.Error.Failed", "Operation failed with ATT error: 0x0e");
  links[link_of(a, m)].notify = 1;
  CHECK(sd_bus_reply_method_return(m, NULL));
  in_app(a, tx, "char1");
  if (!a->notifying++) CHECK(tell(a, tx, "StartNotify"));
  printf("%s connected to %s\n", sender(m, 0)->name, a->name);
  return 1;
}

static int stop_notify(sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)u; (void)e;
  unnotify(link_of(at(sd_bus_message_get_path(m)), m));
  return sd_bus_reply_method_return(m, NULL);
}

#define PROP(name, type) SD_BUS_PROPERTY(name, type, prop, 0, SD_BUS_VTABLE_PROPERTY_EMITS_CHANGE)
#define METHOD(name, in, out, f) SD_BUS_METHOD(name, in, out, f, SD_BUS_VTABLE_UNPRIVILEGED)
static const sd_bus_vtable device_table[] = { SD_BUS_VTABLE_START(0), PROP("UUIDs", "as"), PROP("Name", "s"), PROP("RSSI", "n"),
  PROP("ServicesResolved", "b"), PROP("Connected", "b"), METHOD("Connect", "", "", ok), METHOD("Disconnect", "", "", ok), SD_BUS_VTABLE_END };
static const sd_bus_vtable char_table[] = { SD_BUS_VTABLE_START(0), PROP("UUID", "s"), PROP("Value", "ay"),
  METHOD("AcquireWrite", "a{sv}", "hq", acquire_write), METHOD("StartNotify", "", "", start_notify), METHOD("StopNotify", "", "", stop_notify), SD_BUS_VTABLE_END };

static int advertised(sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)e;
  App* a = u;
  const char *key, *text;
  if (sd_bus_message_is_method_error(m, NULL)) return 0;
  CHECK(sd_bus_message_enter_container(m, 'a', "{sv}"));
  while (sd_bus_message_enter_container(m, 'e', "sv") > 0) {
    CHECK(sd_bus_message_read(m, "s", &key));
    if (!strcmp(key, "LocalName")) {
      CHECK(sd_bus_message_read(m, "v", "s", &text));
      snprintf(a->name, sizeof a->name, "%s", text);
    } else if (!strcmp(key, "ServiceUUIDs")) {
      CHECK(sd_bus_message_enter_container(m, 'v', "as"));
      CHECK(sd_bus_message_enter_container(m, 'a', "s"));
      CHECK(sd_bus_message_read(m, "s", &text));
      for (int i = 0; text[i] && i < 63; i++) a->uuid[i] = (char)(text[i] | 0x20);  // bluetoothd says them in lower case
      CHECK(sd_bus_message_exit_container(m));
      CHECK(sd_bus_message_exit_container(m));
    } else CHECK(sd_bus_message_skip(m, "v"));
    CHECK(sd_bus_message_exit_container(m));
  }
  if (a->shown) return 0;
  char path[96];
  snprintf(a->path, sizeof a->path, ADAPTER "/dev_%d", (int)(a - apps));
  a->shown = 1;
  CHECK(sd_bus_add_object_vtable(bus, NULL, a->path, "org.bluez.Device1", device_table, NULL));
  for (int i = 0; i < 2; i++) {
    snprintf(path, sizeof path, "%s/service0/char%d", a->path, i);
    CHECK(sd_bus_add_object_vtable(bus, NULL, path, CHAR, char_table, NULL));
  }
  CHECK(sd_bus_emit_object_added(bus, a->path));
  return 0;
}
static int advertisement(sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)u; (void)e;
  const char* path;
  CHECK(sd_bus_message_read(m, "o", &path));
  App* a = sender(m, 1);
  CHECK(sd_bus_reply_method_return(m, NULL));
  CHECK(sd_bus_call_method_async(bus, NULL, a->who, path, PROPS, "GetAll", advertised, a, "s", "org.bluez.LEAdvertisement1"));
  return 1;
}
static const sd_bus_vtable adapter_table[] = { SD_BUS_VTABLE_START(0),
  SD_BUS_WRITABLE_PROPERTY("Powered", "b", powered, set_powered, 0, SD_BUS_VTABLE_UNPRIVILEGED | SD_BUS_VTABLE_PROPERTY_EMITS_CHANGE),
  METHOD("SetDiscoveryFilter", "a{sv}", "", ok), METHOD("StartDiscovery", "", "", discovery), METHOD("StopDiscovery", "", "", ok), SD_BUS_VTABLE_END };
static const sd_bus_vtable gatt_table[] = { SD_BUS_VTABLE_START(0), METHOD("RegisterApplication", "oa{sv}", "", application), SD_BUS_VTABLE_END };
static const sd_bus_vtable advert_table[] = { SD_BUS_VTABLE_START(0), METHOD("RegisterAdvertisement", "oa{sv}", "", advertisement),
  METHOD("UnregisterAdvertisement", "o", "", ok), SD_BUS_VTABLE_END };

/// A program notifies: BlueZ cannot say whom, so everybody who is connected to it gets the frame.
static int notified(sd_bus_message* m, void* u, sd_bus_error* e) {
  (void)u; (void)e;
  App* a = sender(m, 0);
  const char *iface, *key;
  const void* data;
  size_t n;
  if (!a || sd_bus_message_read(m, "s", &iface) < 0 || strcmp(iface, CHAR)) return 0;
  CHECK(sd_bus_message_enter_container(m, 'a', "{sv}"));
  while (sd_bus_message_enter_container(m, 'e', "sv") > 0) {
    CHECK(sd_bus_message_read(m, "s", &key));
    CHECK(sd_bus_message_enter_container(m, 'v', "ay"));
    CHECK(sd_bus_message_read_array(m, 'y', &data, &n));
    value_len = n < sizeof value ? n : sizeof value;
    memcpy(value, data, value_len);
    char tx[96];
    snprintf(tx, sizeof tx, "%s/service0/char1", a->path);
    if (a->notifying) CHECK(sd_bus_emit_properties_changed(bus, tx, CHAR, "Value", NULL));
    CHECK(sd_bus_message_exit_container(m));
    CHECK(sd_bus_message_exit_container(m));
  }
  return 0;
}
static void frames(int l) {
  uint8_t buf[512];
  App *a = &apps[links[l].app], *from = &apps[links[l].from];
  ssize_t n = recv(links[l].in, buf, sizeof buf, 0);
  if (n < 0 && errno == EAGAIN) return;
  char rx[192];
  if (n <= 0) {  // the program closed the connection
    close(links[l].in);
    links[l].in = -1;
    unnotify(l);
    return;
  }
  sd_bus_message* m = NULL;
  in_app(a, rx, "char0");
  CHECK(sd_bus_message_new_method_call(bus, &m, a->who, rx, CHAR, "WriteValue"));
  CHECK(sd_bus_message_append_array(m, 'y', buf, (size_t)n));
  CHECK(sd_bus_message_append(m, "a{sv}", 1, "device", "o", from->path));
  CHECK(sd_bus_send(bus, m, NULL));
  sd_bus_message_unref(m);
}

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (getenv("POWERED") && !strcmp(getenv("POWERED"), "0")) power = 0;
  sigaction(SIGUSR1, &(struct sigaction){ .sa_handler = on_flip }, NULL);
  CHECK(sd_bus_open_system(&bus));
  CHECK(sd_bus_add_object_manager(bus, NULL, "/"));
  CHECK(sd_bus_add_object_vtable(bus, NULL, ADAPTER, "org.bluez.Adapter1", adapter_table, NULL));
  CHECK(sd_bus_add_object_vtable(bus, NULL, ADAPTER, "org.bluez.GattManager1", gatt_table, NULL));
  CHECK(sd_bus_add_object_vtable(bus, NULL, ADAPTER, "org.bluez.LEAdvertisingManager1", advert_table, NULL));
  CHECK(sd_bus_match_signal(bus, NULL, NULL, NULL, PROPS, "PropertiesChanged", notified, NULL));
  CHECK(sd_bus_request_name(bus, "org.bluez", 0));
  puts("ready");
  for (;;) {
    int k;
    while ((k = sd_bus_process(bus, NULL)) > 0) {}
    CHECK(k);
    if (flip) {
      flip = 0;
      power = !power;
      CHECK(sd_bus_emit_properties_changed(bus, ADAPTER, "org.bluez.Adapter1", "Powered", NULL));
      CHECK(sd_bus_flush(bus));
    }
    struct pollfd p[1 + APPS * APPS] = { { sd_bus_get_fd(bus), (short)sd_bus_get_events(bus), 0 } };
    for (int l = 0; l < nlinks; l++) p[1 + l] = (struct pollfd){ links[l].in, POLLIN, 0 };
    int n = nlinks;
    if (poll(p, (nfds_t)n + 1, 1000) <= 0) continue;
    for (int l = 0; l < n; l++)
      if (p[1 + l].revents && links[l].in >= 0) frames(l);
  }
}
