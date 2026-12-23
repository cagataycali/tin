#include <unistd.h>
// The native host for `tin build --native` over the Tin Host ABI v1 (`tinhost.*`, src/native/tinhost.h).
//
//   Tin → wasm (codegen) + L1 runtime (wasi-shim, feature "abi") → wasm2c → cc + this file + tinhost.c
//
// This file only moves bytes between the module's memory and tinhost.c (which never sees wasm
// memory), bounds-checking every guest pointer, and supplies main(): run `_start` (a program) or
// listen and call `tin_serve(req)` on a fresh instance per connection (a `server` program).
// Traps print the same words and exit code as `tin run`.

#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "wasm-rt.h"
#include "wasm-rt-exceptions.h"
#include "wasm-rt-impl.h"
#include "tin.h"
#include "tinhost.h"

#if defined(TIN_SERVE) && defined(WASM_RT_SETJMP_TRAP_SETBUF) && !defined(_WIN32)
// A server's request (run below) sets its trap target without saving the signal mask: sigsetjmp(…, 1) is a
// sigprocmask system call on every request. A trap that comes through a signal (a guard page: out of bounds, or the
// stack overflowing) then returns with that signal still blocked; run puts the mask back, and the worker leaves after
// the request (th_retire): a jump out of a handler on the signal stack may leave macOS thinking the thread is still
// on it, and a fresh process is sure. A trap Tin raises itself (a panic, unreachable) comes through no signal.
#undef WASM_RT_SETJMP_TRAP_SETBUF
#define WASM_RT_SETJMP_TRAP_SETBUF(buf) sigsetjmp(buf, 0)
#define TIN_TRY_NO_MASK 1
#endif

struct w2c_tinhost {
  w2c_tin* tin;
};

static w2c_tin tin;
static struct w2c_tinhost host = {&tin};
static int g_argc;
static char** g_argv;
static int status;

static u8* mem(struct w2c_tinhost* h) { return h->tin->w2c_memory.data; }
static int ok(struct w2c_tinhost* h, u32 p, u64 n) { return (u64)p + n <= h->tin->w2c_memory.size; }
#define CHECK(h, p, n) do { if (!ok(h, p, n)) return (u32)TH_INVALID; } while (0)

u32 w2c_tinhost_abi_version(struct w2c_tinhost* h) { (void)h; return 1; }

// The client of an event stream this request answers went away (tinhost.c th_client_gone): the request ends here, as
// tin serve stops the instance of a request whose client left. The trap unwinds the instance, which handle() then
// drops: no further model call, tool or task runs for it; run() says nothing about it.
static void end_if_gone(void) {
#ifdef TIN_SERVE
  if (th_client_gone()) wasm_rt_trap(WASM_RT_TRAP_UNREACHABLE);
#endif
}

u32 w2c_tinhost_fd_write(struct w2c_tinhost* h, u32 fd, u32 p, u32 n) {
  CHECK(h, p, n);
  return (u32)th_fd_write((int)fd, mem(h) + p, n);
}
// ABI v1 (additive, WASI2): 1 when stdin is a terminal (approve asks a person only then)
u32 w2c_tinhost_stdin_is_tty(struct w2c_tinhost* h) {
  (void)h;
  return isatty(0) ? 1 : 0;
}
// ABI v1 (additive): what was typed ahead of an approval question answers nothing
void w2c_tinhost_stdin_discard(struct w2c_tinhost* h) {
  (void)h;
  th_stdin_discard();
}
// (th_wait_begin: an import that may wait on something outside the process — the network, a child process, the
// terminal, a robot — first lets a multiplexing server worker give its idle connections to other workers)
u32 w2c_tinhost_stdin_read(struct w2c_tinhost* h, u32 p, u32 cap) {
  th_wait_begin();
  CHECK(h, p, cap);
  return (u32)th_stdin_read(mem(h) + p, cap);
}
u32 w2c_tinhost_args(struct w2c_tinhost* h) { (void)h; return (u32)th_args(g_argc, g_argv); }
u32 w2c_tinhost_env(struct w2c_tinhost* h, u32 p, u32 n) {
  CHECK(h, p, n);
  return (u32)th_env((const char*)mem(h) + p, n);
}
#ifdef TIN_SERVE
static int g_in_request, g_exit_code = -1;
#endif
void w2c_tinhost_exit(struct w2c_tinhost* h, u32 code) {
  (void)h;
#ifdef TIN_SERVE
  // exit during a server's request (a panic ends so, after its 500 went out): the request ends, not the worker, whose
  // other connections would go with it. The instance is dropped as after any request; the code is the request's.
  if (g_in_request) {
    g_exit_code = (int)code;
    fflush(stdout);
    fflush(stderr);
    wasm_rt_trap(WASM_RT_TRAP_UNREACHABLE);
  }
#endif
  fflush(NULL);
  th_mesh_shutdown();
  exit((int)code);
}
u64 w2c_tinhost_clock_mono_ns(struct w2c_tinhost* h) { (void)h; return (u64)th_clock_mono_ns(); }
f64 w2c_tinhost_clock_wall_ms(struct w2c_tinhost* h) { (void)h; return th_clock_wall_ms(); }
u32 w2c_tinhost_random_fill(struct w2c_tinhost* h, u32 p, u32 n) {
  CHECK(h, p, n);
  return (u32)th_random_fill(mem(h) + p, n);
}
// ABI v1 (additive, HASH): a digest of the bytes at d (an HMAC under the key at k for those kinds) written at out
// (src/native/digest.c, the CPU's SHA instructions); 0 for a kind it does not know, and the module's Tin code does it
u32 w2c_tinhost_digest(struct w2c_tinhost* h, u32 kind, u32 k, u32 kn, u32 d, u32 dn, u32 out) {
  int size = th_digest_size((int)kind);
  if (!size || !ok(h, k, kn) || !ok(h, d, dn) || !ok(h, out, (u64)size)) return 0;
  return (u32)th_digest((int)kind, mem(h) + k, kn, mem(h) + d, dn, mem(h) + out);
}
// byte encodings (ABI v1, additive): a leading part of the prelude's base64 / hex, by tinhost.c (NEON, SSSE3); none (0) when
// either range is outside memory
u32 w2c_tinhost_bytes_encode(struct w2c_tinhost* h, u32 kind, u32 src, u32 n, u32 dst) {
  if (!ok(h, src, n) || !ok(h, dst, kind == 0 ? (u64)n / 3 * 4 : (u64)n * 2)) return 0;
  return (u32)th_bytes_encode((int)kind, mem(h) + src, n, mem(h) + dst);
}
u32 w2c_tinhost_bytes_decode(struct w2c_tinhost* h, u32 kind, u32 src, u32 n, u32 dst) {
  if (!ok(h, src, n) || !ok(h, dst, kind == 0 ? (u64)n / 4 * 3 : (u64)n / 2)) return 0;
  return (u32)th_bytes_decode((int)kind, mem(h) + src, n, mem(h) + dst);
}
u32 w2c_tinhost_result_read(struct w2c_tinhost* h, u32 dst) {
  size_t n;
  const unsigned char* r = th_result(&n);
  CHECK(h, dst, n);
  if (n) memcpy(mem(h) + dst, r, n);
  th_result_clear();
  return (u32)n;
}
// ABI v1 (additive, WASI2): the byte count of the pending result, for the calls whose return value is not it
// (an error code, or http_head's status).
u32 w2c_tinhost_result_len(struct w2c_tinhost* h) {
  (void)h;
  size_t n;
  th_result(&n);
  return (u32)n;
}
u32 w2c_tinhost_http_request(struct w2c_tinhost* h, u32 m, u32 ml, u32 u, u32 ul, u32 hd, u32 hl, u32 b, u32 bl) {
  // (it does not wait: the connection is made without blocking, and a name is looked up after th_wait_dns)
  CHECK(h, m, ml); CHECK(h, u, ul); CHECK(h, hd, hl); CHECK(h, b, bl);
  const char* base = (const char*)mem(h);
  u32 r = (u32)th_http_request(base + m, ml, base + u, ul, base + hd, hl, base + b, bl);
  end_if_gone();
  return r;
}
u32 w2c_tinhost_http_head(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_http_head((int)c); }
u32 w2c_tinhost_body_read(struct w2c_tinhost* h, u32 c, u32 p, u32 cap) {
  CHECK(h, p, cap);
  return (u32)th_body_read((int)c, mem(h) + p, cap);
}
u32 w2c_tinhost_body_write(struct w2c_tinhost* h, u32 c, u32 p, u32 n) {
  CHECK(h, p, n);
  u32 r = (u32)th_body_write((int)c, mem(h) + p, n);
  end_if_gone();
  return r;
}
// ABI v1 (additive, TIN-ON-TIN): programs
u32 w2c_tinhost_proc_run(struct w2c_tinhost* h, u32 c, u32 cn, u32 a, u32 an, u32 inherit) {
  th_wait_begin();
  CHECK(h, c, cn); CHECK(h, a, an);
  return (u32)th_proc_run((const char*)mem(h) + c, cn, (const char*)mem(h) + a, an, (int)inherit);
}
u32 w2c_tinhost_proc_run2(struct w2c_tinhost* h, u32 c, u32 cn, u32 a, u32 an, u32 o, u32 on, u32 i, u32 in, u32 inherit) {
  th_wait_begin();
  CHECK(h, c, cn);
  CHECK(h, a, an);
  CHECK(h, o, on);
  CHECK(h, i, in);
  return (u32)th_proc_run2((const char*)mem(h) + c, cn, (const char*)mem(h) + a, an, (const char*)mem(h) + o, on, mem(h) + i, in, (int)inherit);
}
u32 w2c_tinhost_proc_spawn(struct w2c_tinhost* h, u32 c, u32 cn, u32 a, u32 an, u32 o, u32 on) {
  th_wait_begin();
  CHECK(h, c, cn);
  CHECK(h, a, an);
  CHECK(h, o, on);
  return (u32)th_proc_spawn((const char*)mem(h) + c, cn, (const char*)mem(h) + a, an, (const char*)mem(h) + o, on);
}
u32 w2c_tinhost_proc_read(struct w2c_tinhost* h, u32 p, u32 what) { th_wait_begin(); (void)h; return (u32)th_proc_read((int)p, (int)what); }
u32 w2c_tinhost_proc_write(struct w2c_tinhost* h, u32 p, u32 d, u32 dn) {
  th_wait_begin();
  CHECK(h, d, dn);
  return (u32)th_proc_write((int)p, mem(h) + d, dn);
}
void w2c_tinhost_proc_close(struct w2c_tinhost* h, u32 p) { (void)h; th_proc_close((int)p); }
void w2c_tinhost_proc_kill(struct w2c_tinhost* h, u32 p) { (void)h; th_proc_kill((int)p); }
u32 w2c_tinhost_proc_wait(struct w2c_tinhost* h, u32 p) { th_wait_begin(); (void)h; return (u32)th_proc_wait((int)p); }
// ABI v1 (additive, TINC): files
u32 w2c_tinhost_fs_read(struct w2c_tinhost* h, u32 p, u32 n) {
  CHECK(h, p, n);
  return (u32)th_fs_read((const char*)mem(h) + p, n);
}
u32 w2c_tinhost_fs_write(struct w2c_tinhost* h, u32 p, u32 n, u32 d, u32 dn) {
  CHECK(h, p, n); CHECK(h, d, dn);
  return (u32)th_fs_write((const char*)mem(h) + p, n, mem(h) + d, dn);
}
u32 w2c_tinhost_fs_list(struct w2c_tinhost* h, u32 p, u32 n) {
  CHECK(h, p, n);
  return (u32)th_fs_list((const char*)mem(h) + p, n);
}
u32 w2c_tinhost_fs_stat(struct w2c_tinhost* h, u32 p, u32 n) {
  CHECK(h, p, n);
  return (u32)th_fs_stat((const char*)mem(h) + p, n);
}
u32 w2c_tinhost_fs_info(struct w2c_tinhost* h, u32 p, u32 n) {
  CHECK(h, p, n);
  return (u32)th_fs_info((const char*)mem(h) + p, n);
}
u32 w2c_tinhost_fs_real(struct w2c_tinhost* h, u32 p, u32 n) {
  CHECK(h, p, n);
  return (u32)th_fs_real((const char*)mem(h) + p, n);
}
u32 w2c_tinhost_fs_change(struct w2c_tinhost* h, u32 op, u32 p, u32 n, u32 q, u32 qn) {
  CHECK(h, p, n);
  CHECK(h, q, qn);
  return (u32)th_fs_change((int)op, (const char*)mem(h) + p, n, mem(h) + q, qn);
}
// ABI v1 (additive): robot worlds (src/native/robot.c)
u32 w2c_tinhost_robot_open(struct w2c_tinhost* h, u32 k, u32 kn, u32 w, u32 wn) {
  th_wait_begin();
  CHECK(h, k, kn); CHECK(h, w, wn);
  return (u32)th_robot_open((const char*)mem(h) + k, kn, (const char*)mem(h) + w, wn);
}
void w2c_tinhost_robot_set(struct w2c_tinhost* h, u32 r, u32 i, f64 x) { (void)h; th_robot_set((int)r, (int)i, x); }
void w2c_tinhost_robot_step(struct w2c_tinhost* h, u32 r, f64 s) { th_wait_begin(); (void)h; th_robot_step((int)r, s); }
f64 w2c_tinhost_robot_q(struct w2c_tinhost* h, u32 r, u32 i) { (void)h; return th_robot_q((int)r, (int)i); }
f64 w2c_tinhost_robot_qd(struct w2c_tinhost* h, u32 r, u32 i) { (void)h; return th_robot_qd((int)r, (int)i); }
f64 w2c_tinhost_robot_time(struct w2c_tinhost* h, u32 r) { (void)h; return th_robot_time((int)r); }
f64 w2c_tinhost_robot_base(struct w2c_tinhost* h, u32 r, u32 i) { (void)h; return th_robot_base((int)r, (int)i); }
void w2c_tinhost_robot_close(struct w2c_tinhost* h, u32 r) { (void)h; th_robot_close((int)r); }
void w2c_tinhost_robot_cmd(struct w2c_tinhost* h, u32 r, u32 c, u32 cn) {
  th_wait_begin();
  if (!ok(h, c, cn)) { th_set_result("", 0); return; }
  th_robot_cmd((int)r, (const char*)mem(h) + c, cn);
}
// ABI v1 (additive, SQLITE): std/sqlite (src/native/sqlite.c)
u32 w2c_tinhost_sqlite_open(struct w2c_tinhost* h, u32 p, u32 n) {
  CHECK(h, p, n);
  return (u32)th_sqlite_open((const char*)mem(h) + p, n);
}
u32 w2c_tinhost_sqlite_run(struct w2c_tinhost* h, u32 db, u32 s, u32 sn, u32 v, u32 vn, u32 mode) {
  CHECK(h, s, sn); CHECK(h, v, vn);
  return (u32)th_sqlite_run((int)db, (const char*)mem(h) + s, sn, (const char*)mem(h) + v, vn, (int)mode);
}
void w2c_tinhost_sqlite_close(struct w2c_tinhost* h, u32 db) { (void)h; th_sqlite_close((int)db); }
// ABI v1 (additive, MESH): std/mesh (src/native/mesh.c)
u32 w2c_tinhost_mesh_start(struct w2c_tinhost* h, u32 op, u32 handle, u32 a, u32 an, u32 b, u32 bn, u32 c, u32 cn, u32 d, u32 dn, f64 ms) {
  th_wait_begin();
  CHECK(h, a, an); CHECK(h, b, bn); CHECK(h, c, cn); CHECK(h, d, dn);
  const char* base = (const char*)mem(h);
  return (u32)th_mesh_start((int)op, (int)handle, base + a, an, base + b, bn, base + c, cn, base + d, dn, ms);
}
u32 w2c_tinhost_mesh_try(struct w2c_tinhost* h, u32 t) { (void)h; return (u32)th_mesh_try((int)t); }
u32 w2c_tinhost_mesh_sub(struct w2c_tinhost* h, u32 k, u32 n) {
  th_wait_begin();
  if (!ok(h, k, n)) return 0;
  return (u32)th_mesh_sub((const char*)mem(h) + k, n);
}
u32 w2c_tinhost_mesh_events(struct w2c_tinhost* h, u32 t, u32 tn, u32 d, u32 dn) {
  th_wait_begin();
  CHECK(h, t, tn); CHECK(h, d, dn);
  return (u32)th_mesh_events((const char*)mem(h) + t, tn, (const char*)mem(h) + d, dn);
}
u32 w2c_tinhost_close(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_close((int)c); }
u32 w2c_tinhost_park(struct w2c_tinhost* h, u32 hs, u32 n, u64 deadline) {
  CHECK(h, hs, (u64)n * 4);
  int32_t tmp[256];
  if (n > 256) return (u32)TH_TOO_BIG;
  memcpy(tmp, mem(h) + hs, (size_t)n * 4);
  u32 r = (u32)th_park(tmp, n, (int64_t)deadline);
  end_if_gone();
  return r;
}
u32 w2c_tinhost_serve_head(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_serve_head((int)c); }
u32 w2c_tinhost_resp_start(struct w2c_tinhost* h, u32 c, u32 st, u32 hd, u32 hl) {
  CHECK(h, hd, hl);
  return (u32)th_resp_start((int)c, (int)st, (const char*)mem(h) + hd, hl);
}
u32 w2c_tinhost_upgrade(struct w2c_tinhost* h, u32 c, u32 hd, u32 hl) {
  CHECK(h, hd, hl);
  return (u32)th_upgrade((int)c, (const char*)mem(h) + hd, hl);
}

// ABI v1 (additive, NET): the WebSocket hub of ws handler routes (src/native/hub.c, wasi-shim/src/hub.rs)
u32 w2c_tinhost_hub_accept(struct w2c_tinhost* h) { th_hub_memory((int64_t)h->tin->w2c_memory.size); return (u32)th_hub_accept(); }
void w2c_tinhost_hub_panic(struct w2c_tinhost* h, u32 c) { (void)c; th_hub_panicked((int64_t)h->tin->w2c_memory.size); }
u32 w2c_tinhost_hub_room(struct w2c_tinhost* h) { (void)h; return (u32)th_hub_room(); }
u32 w2c_tinhost_hub_route(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_hub_route((int)c); }
u32 w2c_tinhost_hub_head(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_hub_head((int)c); }
u32 w2c_tinhost_hub_next(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_hub_next((int)c); }
u32 w2c_tinhost_hub_data(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_hub_data((int)c); }
u32 w2c_tinhost_hub_code(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_hub_code((int)c); }
u32 w2c_tinhost_hub_reason(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_hub_reason((int)c); }
u32 w2c_tinhost_hub_send(struct w2c_tinhost* h, u32 c, u32 op, u32 p, u32 n) {
  CHECK(h, p, n);
  return (u32)th_hub_send((int)c, (int)op, mem(h) + p, n);
}
void w2c_tinhost_hub_close(struct w2c_tinhost* h, u32 c, u32 code, u32 r, u32 n) {
  if (!ok(h, r, n)) return;
  th_hub_close((int)c, (int)code, (const char*)mem(h) + r, n);
}
u32 w2c_tinhost_hub_sub(struct w2c_tinhost* h, u32 c, u32 t, u32 n, u32 on) {
  CHECK(h, t, n);
  return (u32)th_hub_sub((int)c, (const char*)mem(h) + t, n, (int)on);
}
u32 w2c_tinhost_hub_pub(struct w2c_tinhost* h, u32 t, u32 tn, u32 op, u32 p, u32 n, u32 except) {
  CHECK(h, t, tn); CHECK(h, p, n);
  return (u32)th_hub_pub((const char*)mem(h) + t, tn, (int)op, mem(h) + p, n, (int)except);
}
u32 w2c_tinhost_hub_buffered(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_hub_buffered((int)c); }
void w2c_tinhost_hub_done(struct w2c_tinhost* h, u32 c) { (void)h; th_hub_done((int)c); }
u32 w2c_tinhost_hub_wait(struct w2c_tinhost* h, u64 deadline) { (void)h; return (u32)th_hub_wait((int64_t)deadline); }
u32 w2c_tinhost_hub_handoff(struct w2c_tinhost* h, u32 c, u32 route, u32 mm, u32 mb, u32 slow, u32 idle, u32 hd, u32 hn) {
  CHECK(h, hd, hn);
  return (u32)th_hub_handoff((int)c, (int)route, (int)mm, (int)mb, (int)slow, (int)idle, (const char*)mem(h) + hd, hn);
}

// ABI v1 (additive, NET): std TCP (src/native/tcp.c)
u32 w2c_tinhost_tcp_connect(struct w2c_tinhost* h, u32 p, u32 n, u32 port, u32 ms) { th_wait_begin(); CHECK(h, p, n); return (u32)th_tcp_connect((const char*)mem(h) + p, n, (int)port, (int)ms); }
u32 w2c_tinhost_tcp_listen(struct w2c_tinhost* h, u32 p, u32 n, u32 port) { th_wait_begin(); CHECK(h, p, n); return (u32)th_tcp_listen((const char*)mem(h) + p, n, (int)port); }
u32 w2c_tinhost_tcp_try(struct w2c_tinhost* h, u32 kind, u32 c, u32 arg) { (void)h; return (u32)th_tcp_try((int)kind, (int)c, (int)arg); }
u32 w2c_tinhost_tcp_write(struct w2c_tinhost* h, u32 c, u32 p, u32 n) { th_wait_begin(); CHECK(h, p, n); return (u32)th_tcp_write((int)c, mem(h) + p, n); }
u32 w2c_tinhost_tcp_port(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_tcp_port((int)c); }
u32 w2c_tinhost_tcp_remote(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_tcp_remote((int)c); }
u32 w2c_tinhost_tcp_error(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_tcp_error((int)c); }
u32 w2c_tinhost_tcp_data(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_tcp_data((int)c); }
void w2c_tinhost_tcp_want(struct w2c_tinhost* h, u32 c, u32 max) { (void)h; th_tcp_want((int)c, (int)max); }
void w2c_tinhost_tcp_timeout(struct w2c_tinhost* h, u32 c, u32 ms) { (void)h; th_tcp_timeout((int)c, (int)ms); }
void w2c_tinhost_tcp_close(struct w2c_tinhost* h, u32 c) { (void)h; th_tcp_close((int)c); }
u32 w2c_tinhost_udp_bind(struct w2c_tinhost* h, u32 p, u32 n, u32 port) { th_wait_begin(); CHECK(h, p, n); return (u32)th_udp_bind((const char*)mem(h) + p, n, (int)port); }
u32 w2c_tinhost_udp_port(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_udp_port((int)c); }
u32 w2c_tinhost_udp_send(struct w2c_tinhost* h, u32 c, u32 hp, u32 hn, u32 port, u32 p, u32 n) { th_wait_begin(); CHECK(h, hp, hn); CHECK(h, p, n); return (u32)th_udp_send((int)c, (const char*)mem(h) + hp, hn, (int)port, mem(h) + p, n); }
u32 w2c_tinhost_udp_data(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_udp_data((int)c); }
u32 w2c_tinhost_udp_from(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_udp_from((int)c); }
u32 w2c_tinhost_udp_from_port(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_udp_from_port((int)c); }
u32 w2c_tinhost_udp_error(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_udp_error((int)c); }
void w2c_tinhost_udp_timeout(struct w2c_tinhost* h, u32 c, u32 ms) { (void)h; th_udp_timeout((int)c, (int)ms); }
void w2c_tinhost_udp_close(struct w2c_tinhost* h, u32 c) { (void)h; th_udp_close((int)c); }
u32 w2c_tinhost_dns_resolve(struct w2c_tinhost* h, u32 p, u32 n) { th_wait_begin(); CHECK(h, p, n); return (u32)th_dns_resolve((const char*)mem(h) + p, n); }
// ABI v1 (additive, NET): std wsConnect (src/native/wsc.c); its waits go through tcp_try (kinds 9..11)
u32 w2c_tinhost_wsc_open(struct w2c_tinhost* h, u32 u, u32 un, u32 hd, u32 hn, u32 ms) { th_wait_begin(); CHECK(h, u, un); CHECK(h, hd, hn); return (u32)th_wsc_open((const char*)mem(h) + u, un, (const char*)mem(h) + hd, hn, (int)ms); }
u32 w2c_tinhost_wsc_send(struct w2c_tinhost* h, u32 c, u32 op, u32 p, u32 n) { th_wait_begin(); CHECK(h, p, n); return (u32)th_wsc_send((int)c, (int)op, mem(h) + p, n); }
u32 w2c_tinhost_wsc_data(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_wsc_data((int)c); }
u32 w2c_tinhost_wsc_error(struct w2c_tinhost* h, u32 c) { (void)h; return (u32)th_wsc_error((int)c); }
void w2c_tinhost_wsc_close(struct w2c_tinhost* h, u32 c) { (void)h; th_wsc_close((int)c); }

// The words `tin run` uses for the same traps (runtime.ts describeError).
static const char* describe(wasm_rt_trap_t t) {
  switch (t) {
    case WASM_RT_TRAP_DIV_BY_ZERO: return "division by zero";
    case WASM_RT_TRAP_INT_OVERFLOW: return "integer overflow in division";
#if WASM_RT_MERGED_OOB_AND_EXHAUSTION_TRAPS
    case WASM_RT_TRAP_OOB: return "stack overflow (infinite recursion?)";
#else
    case WASM_RT_TRAP_OOB: return "memory access out of bounds";
    case WASM_RT_TRAP_EXHAUSTION: return "stack overflow (infinite recursion?)";
#endif
    case WASM_RT_TRAP_UNREACHABLE: return "reached unreachable code";
    default: return wasm_rt_strerror(t);
  }
}

// Tin recursion runs on the C stack: Tin code gets a thread with a big one (reserved, not committed)
#define BIG_STACK ((size_t)512 << 20)
static char* stack_top;  // of that thread; NULL: there is none, and Tin runs on the process's own stack
static void* big_thread(void* fn) {
  stack_top = __builtin_frame_address(0);
  return ((void* (*)(void*))fn)(NULL);
}
static void on_big_stack(void* (*fn)(void*)) {
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setstacksize(&attr, BIG_STACK);
  pthread_t thread;
  if (pthread_create(&thread, &attr, big_thread, (void*)fn) != 0) fn(NULL);
  else pthread_join(thread, NULL);
}

#if WASM_RT_STACK_EXHAUSTION_HANDLER && !WASM_RT_MERGED_OOB_AND_EXHAUSTION_TRAPS
// The runtime's own handler goes by the signal's code: SEGV_ACCERR is an access out of bounds, anything else a stack
// overflow. But the guard pages below a thread's stack give SEGV_ACCERR as well (seen on Linux on arm64). Where it
// happened is certain: in the big stack or just below it, or not.
static void on_fault(int sig, siginfo_t* si, void* context) {
  (void)sig, (void)context;
  uintptr_t at = (uintptr_t)si->si_addr, top = (uintptr_t)stack_top;
  int overflow = top ? at < top && top - at <= BIG_STACK + ((size_t)1 << 20) : si->si_code != SEGV_ACCERR;
  wasm_rt_trap(overflow ? WASM_RT_TRAP_EXHAUSTION : WASM_RT_TRAP_OOB);
}
static void catch_faults(void) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_flags = SA_SIGINFO | SA_ONSTACK;
  sigemptyset(&sa.sa_mask);
  sa.sa_sigaction = on_fault;
  sigaction(SIGSEGV, &sa, NULL);
  sigaction(SIGBUS, &sa, NULL);
}
#else
static void catch_faults(void) {}
#endif

#ifdef TIN_SERVE
static int g_req;
// src/native/wasm-rt-mem.c: a worker's memory, recycled between requests
extern int tin_mem_recycle;
extern uint64_t tin_mem_dirty;
#endif

static void* run(void* arg) {
  (void)arg;
#ifndef TIN_SERVE
  wasm_rt_init_thread();
#endif
  wasm2c_tin_instantiate(&tin, &host);
  wasm_rt_trap_t trap = wasm_rt_impl_try();
#ifdef TIN_SERVE
  g_in_request = 0;  // (set while tin_serve runs: back here, from a trap or not, the request is over)
#endif
  if (trap == WASM_RT_TRAP_NONE) {
#ifdef TIN_SERVE
    g_in_request = 1;
    w2c_tin_tin_serve(&tin, (u32)g_req);
    g_in_request = 0;
#else
    w2c_tin_0x5Fstart(&tin);
#endif
    status = 0;
#ifdef TIN_SERVE
  } else if (g_exit_code >= 0) {  // the request called exit (above): what it had to say is said
    status = g_exit_code;
    g_exit_code = -1;
  } else if (th_client_gone()) {
    status = 0;  // the client of its event stream left (end_if_gone): nothing went wrong here
#endif
  } else {
#ifdef TIN_TRY_NO_MASK
    if (trap == WASM_RT_TRAP_OOB || trap == WASM_RT_TRAP_EXHAUSTION) {
      sigset_t m;
      sigemptyset(&m);
      sigaddset(&m, SIGSEGV);
      sigaddset(&m, SIGBUS);
      pthread_sigmask(SIG_UNBLOCK, &m, NULL);
      th_retire();
    }
#endif
    // where it happened, from the shadow stack (the shim's trap_backtrace, TIN_TRAP_BT); if that traps too, the line
    // ends there
    static int shown;
    fflush(stdout);
    if (!shown) {
      shown = 1;
      fprintf(stderr, "\nruntime error: %s", describe(trap));
#ifdef TIN_TRAP_BT
      fflush(stderr);
      w2c_tin_trap_backtrace(&tin);
#else
      fputs("\n", stderr);
#endif
    } else fputs("\n", stderr);
    status = 1;
#ifdef TIN_SERVE
    th_request_trap(describe(trap));  // its response may be cut short: the connection is not kept
#endif
  }
  return NULL;
}

#ifdef TIN_SERVE
// The server runs on one big stack from the start (serve_thread): the supervisor, and every worker forked from it,
// whose requests run right there, with no thread to start per request
static void handle(int req) {
  // a worker's own signal stack, once (macOS does not carry the forking thread's across fork): a trap on a guard
  // page is caught on it
  static int alt;
  if (!alt) {
    alt = 1;
    stack_t ss;
    if (sigaltstack(NULL, &ss) == 0 && (ss.ss_flags & SS_DISABLE)) {
      ss.ss_sp = malloc(SIGSTKSZ), ss.ss_size = SIGSTKSZ, ss.ss_flags = 0;
      if (ss.ss_sp) sigaltstack(&ss, NULL);
    }
  }
  g_req = req;
  run(NULL);
  // a worker serves many requests (tinhost.c serve_workers): this request's instance — its globals, table and linear
  // memory — goes with it, and the next request instantiates afresh. Its memory is recycled (src/native/wasm-rt-mem.c):
  // zeroed up to the top of Tin's heap, the highest byte the request could have written, then handed to the next
  // instance, whose data segments are written into it again as into a new one
  tin_mem_recycle = 1;
  tin_mem_dirty = *w2c_tin_tin_heap(&tin);
  wasm2c_tin_free(&tin);
  memset(&tin, 0, sizeof tin);
}
static int serve_status;
// (the supervisor runs no wasm: a worker installs its own signal stack at its first request, handle above)
static void* serve_thread(void* arg) {
  (void)arg;
  serve_status = th_serve(TIN_SERVE, handle);
  return NULL;
}
static int serve_big_stack(void) {
  on_big_stack(serve_thread);
  return serve_status;
}
#endif
#ifdef TIN_WS_HUB
// the WebSocket hub process (src/native/hub.c hub_start): the module's __tin_ws_hub through the shim's tin_ws_hub
static void* run_hub(void* arg) {
  (void)arg;
  wasm_rt_init_thread();
  wasm2c_tin_instantiate(&tin, &host);
  wasm_rt_trap_t trap = wasm_rt_impl_try();
  if (trap == WASM_RT_TRAP_NONE) w2c_tin_tin_ws_hub(&tin);
  else fprintf(stderr, "WebSocket hub: runtime error: %s\n", describe(trap));
  return NULL;
}
static void hub(void) { on_big_stack(run_hub); }
#endif

#if defined(TIN_CEILING) && defined(__APPLE__)
/* main's grants, held by the OS too (src/grants.ts, src/native.ts): before the program runs, this process asks macOS
   (Seatbelt, sandbox_init) to keep it, and every program it starts, inside them. TIN_CEILING is main's clause, one
   grant per line, "kind\targ\targ...". On top of everything else allowed:
   - without fs.read, or with fs.read of some paths: files are read only in the system's folders (/usr, /System,
     /Library, /bin, /sbin, /private/etc, /private/var/db, /dev, /opt/homebrew, /Applications), the install of each
     program proc names (ceil_installs), xcrun's cache and the paths granted;
   - without fs.write, or with fs.write of some paths: files are written only in /dev and the paths granted;
   - without proc (or js, py, mcp): no program is started;
   - with no grant that reaches the network: nothing is reached on it; without net.listen (or mesh) nothing listens.
   Outside code (js, py, mcp), the mesh, robots and audio read and write their own files, so with one of those granted
   the file rules are left to Tin's own check. */
#include <limits.h>
#include <sys/stat.h>
#include <unistd.h>
int sandbox_init(const char* profile, uint64_t flags, char** errorbuf);
static int ceil_has(const char* kind) {
  const char* s = TIN_CEILING;
  size_t n = strlen(kind);
  for (const char* line = s; *line; ) {
    const char* end = strchr(line, '\n');
    size_t len = end ? (size_t)(end - line) : strlen(line);
    if (len >= n && strncmp(line, kind, n) == 0 && (len == n || line[n] == '\t')) return len == n ? 1 : 2;
    if (!end) break;
    line = end + 1;
  }
  return 0;
}
/* the grant's paths, each made absolute with its links resolved as far as it exists, quoted for the profile */
static void ceil_paths(const char* kind, const char* rule, char* out, size_t cap) {
  const char* s = TIN_CEILING;
  size_t n = strlen(kind);
  for (const char* line = s; *line; ) {
    const char* end = strchr(line, '\n');
    size_t len = end ? (size_t)(end - line) : strlen(line);
    if (len > n && strncmp(line, kind, n) == 0 && line[n] == '\t') {
      const char* a = line + n + 1;
      while (a < line + len) {
        const char* e = memchr(a, '\t', (size_t)(line + len - a));
        if (!e) e = line + len;
        char path[PATH_MAX], abs[PATH_MAX], real[PATH_MAX];
        size_t pn = (size_t)(e - a) < sizeof path - 1 ? (size_t)(e - a) : sizeof path - 1;
        memcpy(path, a, pn);
        path[pn] = 0;
        if (path[0] == '/') snprintf(abs, sizeof abs, "%s", path);
        else {
          char cwd[PATH_MAX];
          if (!getcwd(cwd, sizeof cwd)) cwd[0] = 0;
          snprintf(abs, sizeof abs, "%s/%s", cwd, path);
        }
        size_t an = strlen(abs);
        while (an > 1 && abs[an - 1] == '/') abs[--an] = 0;
        const char* use = realpath(abs, real) ? real : abs;
        char q[PATH_MAX * 2];
        size_t k = 0;
        for (const char* c = use; *c && k < sizeof q - 2; c++) {
          if (*c == '"' || *c == '\\') q[k++] = '\\';
          q[k++] = *c;
        }
        q[k] = 0;
        size_t used = strlen(out);
        snprintf(out + used, cap - used, "(allow %s (subpath \"%s\"))\n", rule, q);
        a = e + 1;
      }
    }
    if (!end) break;
    line = end + 1;
  }
}
/* xcrun's cache files, which Apple's shims in /usr/bin write in the user's temporary folder (nothing else there) */
#define XCRUN_CACHE(rule) "(allow " rule " (regex #\"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db\"))\n"
/* path, made absolute with its links followed, a file this process may run: into real */
static int ceil_exe(const char* path, char* real) {
  struct stat st;
  return realpath(path, real) && stat(real, &st) == 0 && S_ISREG(st.st_mode) && access(real, X_OK) == 0;
}
/* where each program proc names is installed (src/fs-node.ts installRoots): found on PATH, links followed, the folder
   above its bin folder, else its own; never the home folder or one above it (then its own file only) */
static void ceil_installs(char* out, size_t cap) {
  const char* s = TIN_CEILING;
  const char* home = getenv("HOME");
  const char* path = getenv("PATH");
  for (const char* line = s; *line; ) {
    const char* end = strchr(line, '\n');
    size_t len = end ? (size_t)(end - line) : strlen(line);
    if (len > 4 && strncmp(line, "proc\t", 5) == 0) {
      const char* a = line + 5;
      while (a < line + len) {
        const char* e = memchr(a, '\t', (size_t)(line + len - a));
        if (!e) e = line + len;
        char name[PATH_MAX], real[PATH_MAX];
        size_t nn = (size_t)(e - a) < sizeof name - 1 ? (size_t)(e - a) : sizeof name - 1;
        memcpy(name, a, nn);
        name[nn] = 0;
        int found = 0;
        if (strchr(name, '/')) {
          char abs[PATH_MAX], cwd[PATH_MAX];
          if (name[0] == '/') snprintf(abs, sizeof abs, "%s", name);
          else {
            if (!getcwd(cwd, sizeof cwd)) cwd[0] = 0;
            snprintf(abs, sizeof abs, "%s/%s", cwd, name);
          }
          found = ceil_exe(abs, real);
        } else {
          for (const char* d = path ? path : ""; *d && !found; ) {
            const char* c = strchr(d, ':');
            size_t dl = c ? (size_t)(c - d) : strlen(d);
            if (dl > 0) {
              char cand[PATH_MAX];
              snprintf(cand, sizeof cand, "%.*s/%s", (int)dl, d, name);
              found = ceil_exe(cand, real);
            }
            if (!c) break;
            d = c + 1;
          }
        }
        if (found) {
          char dir[PATH_MAX];
          snprintf(dir, sizeof dir, "%s", real);
          for (int up = 0; up < 2; up++) {
            char* sl = strrchr(dir, '/');
            if (up == 1) {
              size_t dl = strlen(dir);
              if (!((dl >= 4 && strcmp(dir + dl - 4, "/bin") == 0) || (dl >= 5 && strcmp(dir + dl - 5, "/sbin") == 0))) break;
            }
            if (sl == dir) dir[1] = 0;
            else if (sl) *sl = 0;
          }
          int open = strcmp(dir, "/") != 0;
          if (open && home && *home) {
            char h[PATH_MAX];
            snprintf(h, sizeof h, "%s", home);
            size_t hl = strlen(h);
            while (hl > 1 && h[hl - 1] == '/') h[--hl] = 0;
            size_t dl = strlen(dir);
            if (strncmp(h, dir, dl) == 0 && (h[dl] == '/' || h[dl] == 0)) open = 0;
          }
          const char* use = open ? dir : real;
          char q[PATH_MAX * 2];
          size_t k = 0;
          for (const char* c = use; *c && k < sizeof q - 2; c++) {
            if (*c == '"' || *c == '\\') q[k++] = '\\';
            q[k++] = *c;
          }
          q[k] = 0;
          size_t used = strlen(out);
          snprintf(out + used, cap - used, "(allow file-read-data (subpath \"%s\"))\n", q);
        }
        a = e + 1;
      }
    }
    if (!end) break;
    line = end + 1;
  }
}
static void tin_ceiling(void) {
  static char profile[1 << 16];
  snprintf(profile, sizeof profile, "(version 1)\n(allow default)\n");
  int outside = ceil_has("js") || ceil_has("py") || ceil_has("mcp") || ceil_has("mesh") || ceil_has("robot") || ceil_has("mic") || ceil_has("speaker");
  if (!outside && ceil_has("fs.read") != 1) {
    strncat(profile, "(deny file-read-data)\n(allow file-read-data (literal \"/\") (literal \"/private\") (literal \"/private/var\") (subpath \"/usr\") (subpath \"/System\") (subpath \"/Library\") (subpath \"/bin\") (subpath \"/sbin\") (subpath \"/private/etc\") (subpath \"/private/var/db\") (subpath \"/dev\") (subpath \"/opt/homebrew\") (subpath \"/Applications\"))\n", sizeof profile - strlen(profile) - 1);
    ceil_paths("fs.read", "file-read-data", profile, sizeof profile);
    ceil_paths("fs.write", "file-read-data", profile, sizeof profile);
    /* what each program it may start needs to read to start: its own install, and xcrun's cache */
    ceil_installs(profile, sizeof profile);
    strncat(profile, XCRUN_CACHE("file-read-data"), sizeof profile - strlen(profile) - 1);
    /* the folders above the working one, listed only (a program finds where it is: getcwd) */
    char cwd[PATH_MAX], real[PATH_MAX];
    if (getcwd(cwd, sizeof cwd) && realpath(cwd, real)) {
      for (char* p = real + 1; *p; p++) {
        if (*p != '/') continue;
        *p = 0;
        char q[PATH_MAX * 2];
        size_t k = 0;
        for (const char* c = real; *c && k < sizeof q - 2; c++) {
          if (*c == '"' || *c == '\\') q[k++] = '\\';
          q[k++] = *c;
        }
        q[k] = 0;
        size_t used = strlen(profile);
        snprintf(profile + used, sizeof profile - used, "(allow file-read-data (literal \"%s\"))\n", q);
        *p = '/';
      }
    }
  }
  if (!outside && ceil_has("fs.write") != 1) {
    strncat(profile, "(deny file-write*)\n(allow file-write* (subpath \"/dev\"))\n" XCRUN_CACHE("file-write*"), sizeof profile - strlen(profile) - 1);
    ceil_paths("fs.write", "file-write*", profile, sizeof profile);
  }
  if (!ceil_has("proc") && !ceil_has("js") && !ceil_has("py") && !ceil_has("mcp")) strncat(profile, "(deny process-exec*)\n", sizeof profile - strlen(profile) - 1);
  int out = ceil_has("net.fetch") || ceil_has("net.connect") || ceil_has("model") || ceil_has("mesh") || ceil_has("js") || ceil_has("py") || ceil_has("mcp");
  int in = ceil_has("net.listen") || ceil_has("mesh");
  if (!out) strncat(profile, "(deny network-outbound)\n", sizeof profile - strlen(profile) - 1);
  if (!in) strncat(profile, "(deny network-bind)\n(deny network-inbound)\n", sizeof profile - strlen(profile) - 1);
  char* err = NULL;
  if (sandbox_init(profile, 0, &err) != 0) {
    fprintf(stderr, "this program's grants could not be held by macOS: %s\n", err ? err : "sandbox_init failed");
    exit(70);
  }
  if (getenv("TIN_CEILING_SHOW")) fputs(profile, stderr);
}
#endif

int main(int argc, char** argv) {
  g_argc = argc;
  g_argv = argv;
#if defined(TIN_CEILING) && defined(__APPLE__)
  tin_ceiling();
#endif
  wasm_rt_init();
  catch_faults();
#ifdef TIN_SERVE
  // a server takes --port N (or --port=N); it wins over $PORT, as with tin serve
  for (int i = 1; i < argc; i++) {
    const char* v = NULL;
    if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) v = argv[++i];
    else if (strncmp(argv[i], "--port=", 7) == 0) v = argv[i] + 7;
    else {
      fprintf(stderr, "%s: unknown argument '%s' (a server takes --port <n>, or PORT in the environment)\n", argv[0], argv[i]);
      return 2;
    }
    char* end;
    long n = strtol(v, &end, 10);
    if (*v == 0 || *end != 0 || n < 0 || n > 65535) {
      fprintf(stderr, "%s: --port takes a number from 0 to 65535, not '%s'\n", argv[0], v);
      return 2;
    }
    setenv("PORT", v, 1);
    th_env_changed();
  }
#ifdef TIN_WS_HUB
  th_serve_hub(hub);
#endif
#ifdef TIN_GUARDED
  th_approve_note(TIN_GUARDED);  // the build's guarded tools (src/native.ts), for the TIN_APPROVE note at the start
#endif
  return serve_big_stack();
#else
  on_big_stack(run);
  fflush(NULL);
  th_mesh_shutdown();
  return status;
#endif
}
