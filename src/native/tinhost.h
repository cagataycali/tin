// The Tin Host ABI v1 (`tinhost.*`) for native executables — the part
// that does not touch wasm memory. abi.c bounds-checks the guest's pointers and calls these.
//
// One process, one thread for the program: nothing here blocks except th_park (poll(2)) and DNS
// (getaddrinfo, which has no portable non-blocking form; it is done in th_http_request).
// HTTP/1.1 only; TLS by Mbed TLS 3.6 (linked statically, roots from the OS bundle).
// A `server` program: th_serve() listens; a pool of worker processes serves the requests, each in a fresh instance
// (tinhost.c serve_workers).
#pragma once
#include <stddef.h>
#include <stdint.h>

enum { TH_END = -1, TH_IO = -2, TH_DNS = -3, TH_TLS = -4, TH_REFUSED = -5, TH_TIMEOUT = -6, TH_DENIED = -7, TH_INVALID = -8, TH_TOO_BIG = -9 };
#define TH_STDIN 1

// result buffer: the bytes of the last call that returned n >= 0, or the message after an error
const unsigned char* th_result(size_t* len);
void th_result_clear(void);
int th_set_result(const void* p, size_t n);  // returns n

int th_fd_write(int fd, const unsigned char* p, size_t n);
int th_stdin_read(unsigned char* p, size_t cap);
void th_stdin_discard(void);
int th_args(int argc, char** argv);
int th_env(const char* name, size_t len);
void th_env_changed(void);  // after the host changes the environment (setenv): th_env indexes it again
int64_t th_clock_mono_ns(void);
double th_clock_wall_ms(void);
int th_random_fill(unsigned char* p, size_t n);
// digests (ABI v1 additive, HASH; src/native/digest.c): kind is one of TH_SHA1..TH_KECCAK256 (src/prelude.ts hashing),
// the key is read for the HMAC kinds only; th_digest_size(kind) bytes go to out → 1, or 0 for a kind it does not know
enum { TH_SHA1 = 1, TH_SHA256 = 2, TH_SHA512 = 3, TH_HMAC_SHA256 = 4, TH_HMAC_SHA512 = 5, TH_KECCAK256 = 6 };
int th_digest_size(int kind);
int th_digest(int kind, const unsigned char* key, size_t kn, const unsigned char* p, size_t n, unsigned char* out);
// byte encodings (ABI v1 additive): kind 0 base64, 1 hex, of the n bytes (encode) or characters (decode) at s into o; a
// leading part, maybe none, and the answer is how much of the input it was (base64 decode: either alphabet, no '=';
// hex decode: either case; it stops before the first block holding anything else). The prelude does the rest.
int th_bytes_encode(int kind, const unsigned char* s, size_t n, unsigned char* o);
int th_bytes_decode(int kind, const unsigned char* s, size_t n, unsigned char* o);

int th_http_request(const char* m, size_t ml, const char* u, size_t ul, const char* h, size_t hl, const char* b, size_t bl);
int th_http_head(int h);
int th_body_read(int h, unsigned char* p, size_t cap);
int th_body_write(int h, const unsigned char* p, size_t n);
int th_close(int h);
// files (ABI v1 additive, TINC): read/list → n bytes in the result buffer, write → 0; < 0 with the message there
int th_fs_read(const char* p, size_t n);
/* run a program (std exec): result = "status\nN\n" + stdout + stderr; < 0 + message */
int th_proc_run(const char* cmd, size_t cn, const char* args, size_t an, int inherit);
/* a running program (std Command.start) → h > 0, 0 with why in the result. "b" after the clear-env digit of opts: a bridge
   of import py / js (stderr shared, stopped at exit, kept across a server's requests: the same one again is -h) */
int th_proc_spawn(const char* cmd, size_t cn, const char* args, size_t an, const char* opts, size_t on);
/* what: 1 stdout chunk, 2 stderr chunk, 3 stdout line → n bytes in the result, -1 at the end; 4 a line if one is there
   now, else -3 */
int th_proc_read(int h, int what);
int th_proc_write(int h, const unsigned char* d, size_t dn);
void th_proc_close(int h);
void th_proc_kill(int h);
int th_proc_wait(int h);
int th_proc_run2(const char* cmd, size_t cn, const char* args, size_t an, const char* opts, size_t on, const unsigned char* in, size_t inn, int inherit);
int th_fs_write(const char* p, size_t n, const unsigned char* d, size_t dn);
int th_fs_list(const char* p, size_t n);
int th_fs_stat(const char* p, size_t n);
int th_fs_info(const char* p, size_t n);
/* the path made absolute with its links resolved (a grants check, src/grants.ts) → n bytes in the result buffer */
int th_fs_real(const char* p, size_t n);
int th_fs_change(int op, const char* p, size_t n, const unsigned char* q, size_t qn);
int th_park(const int32_t* hs, size_t n, int64_t deadline_ns);
// SQLite (ABI v1 additive, SQLITE; src/native/sqlite.c): open → handle > 0, or 0 with "-" + the reason in the result
// buffer; run → 0 with the answer ("+" JSON or "-" why, src/sqlite-host.ts) in the result buffer
int th_sqlite_open(const char* path, size_t n);
int th_sqlite_run(int h, const char* sql, size_t sn, const char* vals, size_t vn, int mode);
void th_sqlite_close(int h);
// robot worlds (ABI v1 additive, ROBOT-SIM; src/native/robot.c): open → handle > 0, or 0 with the reason in the result buffer
int th_set_result(const void* p, size_t n);
int th_robot_open(const char* kind, size_t kn, const char* world, size_t wn);
void th_robot_set(int h, int i, double x);
void th_robot_step(int h, double seconds);
double th_robot_q(int h, int i);
double th_robot_qd(int h, int i);
double th_robot_time(int h);
double th_robot_base(int h, int i);
void th_robot_close(int h);
void th_robot_cmd(int h, const char* c, size_t n);
// an e-stop over the mesh for a robot the program serves (mesh_strands.c): the world holds until the program resumes it
void th_robot_latch(int h);
void th_robot_unlatch(int h);
int th_serve_head(int h);
// the response: status and "name: value\n" lines; without a content-length the body is chunked, each body_write one
// chunk sent at once. A content-type of text/event-stream makes it a live stream: TCP_NODELAY, and its client is
// watched while the request waits (th_park); one that goes away sets th_client_gone, and abi.c ends the request there
int th_resp_start(int h, int status, const char* headers, size_t len);
int th_client_gone(void);
int th_upgrade(int h, const char* headers, size_t len);

// the WebSocket hub of ws handler routes (ABI v1 additive, NET; src/native/hub.c): one process holds every connection
int th_hub_add(int fd, int route, const char* head, size_t hn, const unsigned char* pre, size_t pn, int max_msg, int max_buf, int slow_close, int idle_ms);
int th_hub_accept(void);
int th_hub_route(int h);
int th_hub_head(int h);
int th_hub_count(void);
int th_hub_next(int h);
int th_hub_data(int h);
int th_hub_code(int h);
int th_hub_reason(int h);
int th_hub_send(int h, int op, const unsigned char* d, size_t n);
void th_hub_close(int h, int code, const char* r, size_t rn);
int th_hub_buffered(int h);
void th_hub_done(int h);
int th_hub_sub(int h, const char* t, size_t tn, int on);
int th_hub_pub(const char* t, size_t tn, int op, const unsigned char* d, size_t n, int except);
void th_hub_watch(int fd);
int th_hub_wait(int64_t deadline_ns);
int th_hub_handoff(int h, int route, int max_msg, int max_buf, int slow, int idle, const char* head, size_t hn);
void th_serve_hub(void (*fn)(void));
int th_hub_room(void);
// std/mesh (ABI v1 additive, MESH; src/native/mesh.c over zenoh-c). start (op: mesh.c OP_*) → a ticket; try → 0 not yet, 1 with '+' and
// the answer or '-' and why in the result buffer. sub → a handle, or 0 (a NEXT on handle 0 answers why). th_hub_wait
// also waits on fd (-1: none) until deadline (-1: none), then calls woke.
int th_mesh_start(int op, int handle, const char* a, size_t an, const char* b, size_t bn, const char* c, size_t cn, const char* d, size_t dn, double ms);
int th_mesh_try(int ticket);
int th_mesh_sub(const char* key, size_t n);
int th_mesh_events(const char* tenant, size_t tn, const char* device, size_t dn);
int th_mesh_fd(void);
int64_t th_mesh_deadline(int64_t now_ns);
void th_mesh_woke(void);
void th_mesh_shutdown(void);
// std/mesh in a server (src/native/mesh_ipc.c): the supervisor starts, watches and ends its one mesh process; a request
// process lets go of what its request held (th_request_reset)
void th_mesh_serve_begin(int listen_fd);
void th_mesh_serve_check(void);
void th_mesh_serve_end(void);
void th_mesh_reset(void);
// std TCP (ABI v1 additive, NET; src/native/tcp.c): try returns an answer or -2 (not yet; th_hub_wait waits for it)
int th_tcp_connect(const char* host, size_t hn, int port, int ms);
int th_tcp_listen(const char* addr, size_t an, int port);
int th_tcp_try(int kind, int h, int arg);
int th_tcp_write(int h, const unsigned char* d, size_t n);
int th_tcp_port(int h);
int th_tcp_remote(int h);
int th_tcp_error(int h);
int th_tcp_data(int h);
void th_tcp_want(int h, int max);
void th_tcp_timeout(int h, int ms);
void th_tcp_close(int h);
int th_udp_bind(const char* addr, size_t an, int port);
int th_udp_port(int h);
int th_udp_send(int h, const char* host, size_t hn, int port, const unsigned char* d, size_t n);
int th_udp_data(int h);
int th_udp_from(int h);
int th_udp_from_port(int h);
int th_udp_error(int h);
void th_udp_timeout(int h, int ms);
void th_udp_close(int h);
int th_dns_resolve(const char* host, size_t hn);
// std wsConnect (ABI v1 additive, NET; src/native/wsc.c): open → h > 0 (the handshake goes on in th_tcp_try kind 9),
// or -h with why in th_wsc_error; send queues a frame (0, or -1 when it is not open); th_tcp_try kind 10 waits for the
// frames to go out, kind 11 for the next message (1 text, 2 binary: th_wsc_data; 0 closed; -1 failed: th_wsc_error)
int th_wsc_open(const char* url, size_t un, const char* head, size_t hn, int ms);
int th_wsc_send(int h, int op, const unsigned char* d, size_t n);
int th_wsc_data(int h);
int th_wsc_error(int h);
void th_wsc_close(int h);
void th_hub_panicked(int64_t mem);
void th_hub_memory(int64_t mem);

// server mode: listen on port (0 = $PORT or fallback), call handle(req) in a fresh child per connection.
// Returns only on a listen error (message on stderr).
int th_serve(int fallback_port, void (*handle)(int req));
// the program's guarded tools, comma-separated, for what th_serve says about TIN_APPROVE when it starts (abi.c)
void th_approve_note(const char* guarded);
// a server request trapped (abi.c run, why: the trap's words): its connection is closed, not kept for the next request;
// an event stream it was answering gets an error event with them first
void th_request_trap(const char* why);
// the trap came through a signal (a guard page): the worker leaves after this request, a fresh one takes its place
void th_retire(void);
// a server request is about to wait on something outside its worker (a fetch, a timer, a child process, a slow
// client): a multiplexing worker gives its idle connections to other workers first (tinhost.c worker_mux)
void th_wait_begin(void);
// poll(2) for such a wait: a multiplexing worker gives its idle connections away only once it has waited a moment;
// and the same before a host name is looked up (not for an address or localhost)
#include <poll.h>
int th_wait_poll(struct pollfd* q, nfds_t n, int timeout);
void th_wait_dns(const char* host);
