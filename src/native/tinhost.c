// Tin Host ABI v1 for native executables: see tinhost.h. Error texts are the ones every Tin host
// prints (src/net-errors.ts has the same table for Node), so `fetch` failures read the same.

#include <arpa/inet.h>
#include <dirent.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/uio.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <limits.h>
#include <time.h>
#include <termios.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <sys/random.h>
#endif

#ifdef TIN_TLS
#include "mbedtls/ctr_drbg.h"
#include "mbedtls/entropy.h"
#include "mbedtls/error.h"
#include "mbedtls/net_sockets.h"
#include "mbedtls/ssl.h"
#include "mbedtls/x509_crt.h"
#include "psa/crypto.h"
#endif

#include "tinhost.h"

extern char** environ;

// ── result buffer ───────────────────────────────────────────────────────────

static unsigned char* res;
static size_t res_len, res_cap;

const unsigned char* th_result(size_t* len) { *len = res_len; return res; }
void th_result_clear(void) { res_len = 0; }
int th_set_result(const void* p, size_t n) {
  if (n > res_cap) { res = realloc(res, n); res_cap = n; }
  if (n) memcpy(res, p, n);
  res_len = n;
  return (int)n;
}
static int err(int code, const char* fmt, ...) {
  char m[600];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(m, sizeof m, fmt, ap);
  va_end(ap);
  th_set_result(m, n < 0 ? 0 : (size_t)n < sizeof m ? (size_t)n : sizeof m - 1);
  return code;
}

// ── files (ABI v1 additive, TINC): the words of src/fs-host.ts fsErrorText ─────

static const char* fs_why(int e) {
  switch (e) {
    case ENOENT: return "no such file or directory";
    case EISDIR: return "is a directory";
    case ENOTDIR: return "not a directory";
    case EACCES: case EPERM: return "permission denied";
    case EEXIST: return "already exists";
    case ENOSPC: return "no space left on the device";
    case EROFS: return "read-only file system";
    case ENAMETOOLONG: return "name too long";
    case ELOOP: return "too many symbolic links";
    case EINVAL: return "invalid path";
    case ENOTEMPTY: return "directory not empty";
    case EXDEV: return "on another file system";
    default: return "I/O error";
  }
}
// "<path>: <why>" in the result buffer → TH_IO
static int fs_fail(const char* path, size_t len, int e) {
  const char* why = fs_why(e);
  size_t wn = strlen(why);
  unsigned char* m = malloc(len + 2 + wn);
  memcpy(m, path, len);
  memcpy(m + len, ": ", 2);
  memcpy(m + len + 2, why, wn);
  th_set_result(m, len + 2 + wn);
  free(m);
  return TH_IO;
}
static char* fs_cpath(const char* p, size_t n) {
  char* c = malloc(n + 1);
  memcpy(c, p, n);
  c[n] = 0;
  return c;
}

int th_fs_stat(const char* p, size_t n) {
  if (n == 0 || memchr(p, 0, n)) return 0;
  char* c = fs_cpath(p, n);
  struct stat st;
  int r = stat(c, &st) != 0 ? 0 : S_ISDIR(st.st_mode) ? 2 : 1;
  free(c);
  return r;
}

int th_fs_read(const char* p, size_t n) {
  char* c = fs_cpath(p, n);
  struct stat st;
  if (stat(c, &st) != 0) { int e = errno; free(c); return fs_fail(p, n, e); }
  if (S_ISDIR(st.st_mode)) { free(c); return fs_fail(p, n, EISDIR); }
  int fd = open(c, O_RDONLY);
  free(c);
  if (fd < 0) return fs_fail(p, n, errno);
  size_t cap = st.st_size > 0 ? (size_t)st.st_size : 4096, len = 0;
  unsigned char* b = malloc(cap);
  for (;;) {
    if (len == cap) { cap *= 2; b = realloc(b, cap); }
    ssize_t k = read(fd, b + len, cap - len);
    if (k < 0) { if (errno == EINTR) continue; int e = errno; close(fd); free(b); return fs_fail(p, n, e); }
    if (k == 0) break;
    len += (size_t)k;
  }
  close(fd);
  th_set_result(b, len);
  free(b);
  return (int)len;
}

// ── programs (ABI v1 additive, TIN-ON-TIN: std exec / execInherit) ──
extern char** environ;
#include <spawn.h>

static int proc_fail(const char* cmd, size_t cn, const char* why) {
  char m[600];
  int k = snprintf(m, sizeof m, "%.*s: %s", (int)(cn > 400 ? 400 : cn), cmd, why);
  th_set_result(m, k < 0 ? 0 : (size_t)k < sizeof m ? (size_t)k : sizeof m - 1);
  return -2;
}

static void buf_add(unsigned char** b, size_t* len, size_t* cap, const void* p, size_t n) {
  if (*len + n > *cap) { while (*len + n > *cap) *cap = *cap ? *cap * 2 : 4096; *b = realloc(*b, *cap); }
  memcpy(*b + *len, p, n);
  *len += n;
}

int th_proc_run(const char* cmd, size_t cn, const char* args, size_t an, int inherit) {
  return th_proc_run2(cmd, cn, args, an, NULL, 0, NULL, 0, inherit);
}

static long long mono_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

/* std command(): opts = cwd, timeout ms, clear-env "0"/"1", then K=V..., each NUL-terminated (NULL: plain exec, the
   child shares stdin); stdin = the bytes it reads (a pipe, closed after them), unless opts is NULL. inherit: 0 pipes
   stdout and stderr, 1 shares both, 2 pipes stdout and shares stderr (a bridge, th_proc_spawn). */
static int proc_start(const char* cmd, size_t cn, const char* args, size_t an, const char* opts, size_t on, int piped_in, int inherit, long long* timeout_out, pid_t* pid_out, int fd_out[3]) {
  if (cn == 0 || memchr(cmd, 0, cn)) return proc_fail(cmd, cn, "no such program");
  // the options: cwd, timeout, clear, env (pointers into a NUL-terminated copy)
  char* ob0 = NULL;
  const char* cwd = "";
  long long timeout = 0;
  int clear = 0;
  char** extra = NULL;
  size_t nextra = 0;
  if (opts) {
    ob0 = malloc(on + 1);
    memcpy(ob0, opts, on);
    ob0[on] = 0;
    size_t field = 0, st = 0;
    extra = calloc(on + 1, sizeof(char*));
    for (size_t i = 0; i < on; i++) {
      if (ob0[i] != 0) continue;
      char* f = ob0 + st;
      if (field == 0) cwd = f; else if (field == 1) timeout = atoll(f); else if (field == 2) clear = f[0] == '1'; else extra[nextra++] = f;
      field++;
      st = i + 1;
    }
    if (cwd[0]) {
      struct stat cs;
      if (stat(cwd, &cs) != 0 || !S_ISDIR(cs.st_mode)) {
        char m[1200];
        int k = snprintf(m, sizeof m, "%.*s: cannot run in %.900s: %s", (int)(cn > 200 ? 200 : cn), cmd, cwd, stat(cwd, &cs) != 0 ? "no such directory" : "not a directory");
        free(ob0); free(extra);
        th_set_result(m, k < 0 ? 0 : (size_t)k < sizeof m ? (size_t)k : sizeof m - 1);
        return -2;
      }
    }
  }
  char* c = malloc(cn + 1);
  memcpy(c, cmd, cn);
  c[cn] = 0;
  // argv: cmd, then each NUL-terminated argument
  size_t argc = 1;
  for (size_t i = 0; i < an; i++) if (args[i] == 0) argc++;
  char** argv = calloc(argc + 1, sizeof(char*));
  char* abuf = malloc(an + 1);
  memcpy(abuf, args, an);
  abuf[an] = 0;
  argv[0] = c;
  size_t k = 1, st = 0;
  for (size_t i = 0; i < an; i++) if (abuf[i] == 0) { argv[k++] = abuf + st; st = i + 1; }
  argv[k] = NULL;
  // envp: this process's (unless clear) without the names set, then the ones set
  char** envp = environ;
  if (opts) {
    size_t ne = 0;
    if (!clear) while (environ[ne]) ne++;
    envp = calloc(ne + nextra + 1, sizeof(char*));
    size_t w = 0;
    for (size_t i = 0; i < ne; i++) {
      const char* eq = strchr(environ[i], '=');
      size_t kl = eq ? (size_t)(eq - environ[i]) : strlen(environ[i]);
      int over = 0;
      for (size_t x = 0; x < nextra && !over; x++) over = strncmp(extra[x], environ[i], kl) == 0 && extra[x][kl] == '=';
      if (!over) envp[w++] = environ[i];
    }
    for (size_t x = 0; x < nextra; x++) envp[w++] = extra[x];
    envp[w] = NULL;
  }
  int outp[2] = {-1, -1}, errp[2] = {-1, -1}, inp[2] = {-1, -1};
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  int bad = 0;
  if (inherit != 1) {
    if (pipe(outp) != 0 || (inherit == 0 && pipe(errp) != 0)) bad = 1;
    else {
      posix_spawn_file_actions_adddup2(&fa, outp[1], 1);
      posix_spawn_file_actions_addclose(&fa, outp[0]);
      if (inherit == 0) {
        posix_spawn_file_actions_adddup2(&fa, errp[1], 2);
        posix_spawn_file_actions_addclose(&fa, errp[0]);
      }
    }
  }
  if (piped_in && !bad) {
    if (pipe(inp) != 0) bad = 1;
    else {
      posix_spawn_file_actions_adddup2(&fa, inp[0], 0);
      posix_spawn_file_actions_addclose(&fa, inp[1]);
    }
  }
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
  if (opts && cwd[0]) posix_spawn_file_actions_addchdir_np(&fa, cwd);
#pragma GCC diagnostic pop
  int e = bad ? EMFILE : 0;
  pid_t pid = 0;
  if (!bad) {
    fflush(stdout);
    fflush(stderr);
    e = posix_spawnp(&pid, c, &fa, NULL, argv, envp);
  }
  posix_spawn_file_actions_destroy(&fa);
  if (envp != environ) free(envp);
  free(argv);
  free(abuf);
  free(c);
  free(extra);
  free(ob0);
  if (e != 0) {
    int fdl[6] = {outp[0], outp[1], errp[0], errp[1], inp[0], inp[1]};
    for (int i = 0; i < 6; i++) if (fdl[i] >= 0) close(fdl[i]);
    return proc_fail(cmd, cn, bad ? "could not start (no pipe)" : e == ENOENT ? "no such program" : e == EACCES ? "permission denied" : strerror(e));
  }
  if (inherit != 1) close(outp[1]);
  if (inherit == 0) close(errp[1]);
  if (piped_in) {
    close(inp[0]);
    signal(SIGPIPE, SIG_IGN);
  }
  *timeout_out = timeout;
  *pid_out = pid;
  fd_out[0] = piped_in ? inp[1] : -1;
  fd_out[1] = inherit == 1 ? -1 : outp[0];
  fd_out[2] = inherit != 0 ? -1 : errp[0];
  return 0;
}

// ── running programs (std Command.start): a table of children with their pipes ──
typedef struct {
  pid_t pid;
  int fd[3];          /* stdin (write), stdout, stderr (read); -1 once closed */
  unsigned char* buf[2];
  size_t len[2], cap[2];
  int used;
  int bridge;         /* started with the "b" option: kept across a server's requests, stopped at exit */
  uint64_t key;       /* a bridge's command, arguments and options, to find it again */
} Proc;
static Proc* procs_tab = NULL;
static int procs_n = 0;

static Proc* proc_get(int h) { return h > 0 && h <= procs_n && procs_tab[h - 1].used ? &procs_tab[h - 1] : NULL; }

/* read what is there from stdout/stderr into their buffers; block until something arrives when wait is set.
   0 = progress (or nothing open), -1 = poll failed */
static int proc_pump(Proc* p, int wait) {
  struct pollfd f[2] = {{p->fd[1], POLLIN, 0}, {p->fd[2], POLLIN, 0}};
  if (f[0].fd < 0 && f[1].fd < 0) return 0;
  int r = poll(f, 2, wait ? -1 : 0);
  if (r < 0) return errno == EINTR ? 0 : -1;
  unsigned char tmp[65536];
  for (int i = 0; i < 2; i++) {
    if (f[i].fd < 0 || !(f[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
    ssize_t k = read(f[i].fd, tmp, sizeof tmp);
    if (k < 0 && errno == EINTR) continue;
    if (k <= 0) { close(p->fd[i + 1]); p->fd[i + 1] = -1; continue; }
    buf_add(&p->buf[i], &p->len[i], &p->cap[i], tmp, (size_t)k);
  }
  return 0;
}

static void proc_take(Proc* p, int i, size_t n, size_t skip) {
  th_set_result(p->buf[i], n);
  memmove(p->buf[i], p->buf[i] + n + skip, p->len[i] - n - skip);
  p->len[i] -= n + skip;
}

// ── bridges: the python3 / node processes of import py / import js in a native program (src/wasi-interop.ts) ──
// Started with "b" after the clear-env digit of the options: its stderr is this program's (only stdout is piped), its
// pipes are not handed to programs started later (so it sees the end of its input when this program goes), it is
// stopped (SIGTERM, as tin run's child.kill()) when this program exits, a panic included, and a server's worker keeps
// it from one request to the next: a later spawn of the same command, arguments and options gets it back, as -h.
static int opts_bridge(const char* opts, size_t on) {
  size_t field = 0, st = 0;
  for (size_t i = 0; opts && i < on; i++) {
    if (opts[i] != 0) continue;
    if (field == 2) return i - st >= 2 && opts[st + 1] == 'b';
    field++;
    st = i + 1;
  }
  return 0;
}
// "i" in the same place: its stdin is this program's own (a reader of raw PCM on stdin: tin run --mic -, src/wasi-voice.ts)
static int opts_stdin(const char* opts, size_t on) {
  size_t field = 0, st = 0;
  for (size_t i = 0; opts && i < on; i++) {
    if (opts[i] != 0) continue;
    if (field == 2) return i - st >= 2 && memchr(opts + st + 1, 'i', i - st - 1) != NULL;
    field++;
    st = i + 1;
  }
  return 0;
}
static uint64_t fnv(uint64_t h, const char* p, size_t n) {
  for (size_t i = 0; i < n; i++) h = (h ^ (unsigned char)p[i]) * 1099511628211ull;
  return (h ^ 0xff) * 1099511628211ull;
}
static int proc_alive(Proc* p) {
  if (p->fd[0] < 0 || p->fd[1] < 0) return 0;
  int st = 0;
  pid_t r = waitpid(p->pid, &st, WNOHANG);
  if (r == 0) return 1;
  // reaped already (a server's worker ignores SIGCHLD): it is there while it can be signalled
  if (r < 0 && errno == ECHILD) return kill(p->pid, 0) == 0;
  return 0;
}
static void proc_drop(Proc* p) {
  for (int k = 0; k < 3; k++) if (p->fd[k] >= 0) close(p->fd[k]);
  free(p->buf[0]);
  free(p->buf[1]);
  memset(p, 0, sizeof *p);
}
static void bridges_stop(void) {
  for (int i = 0; i < procs_n; i++) if (procs_tab[i].used && procs_tab[i].bridge) kill(procs_tab[i].pid, SIGTERM);
}

int th_proc_spawn(const char* cmd, size_t cn, const char* args, size_t an, const char* opts, size_t on) {
  long long timeout = 0;
  pid_t pid = 0;
  int pf[3];
  int bridge = opts_bridge(opts, on);
  uint64_t key = 0;
  if (bridge) {
    key = fnv(fnv(fnv(1469598103934665603ull, cmd, cn), args, an), opts, on);
    for (int i = 0; i < procs_n; i++) {
      Proc* q = &procs_tab[i];
      if (!q->used || !q->bridge || q->key != key) continue;
      if (proc_alive(q)) return -(i + 1);
      kill(q->pid, SIGKILL);
      proc_drop(q);
    }
  }
  int r = proc_start(cmd, cn, args, an, opts, on, opts_stdin(opts, on) ? 0 : 1, bridge ? 2 : 0, &timeout, &pid, pf);
  if (r < 0) return 0;
  int h = 0;
  for (int i = 0; i < procs_n && !h; i++) if (!procs_tab[i].used) h = i + 1;
  if (!h) { procs_tab = realloc(procs_tab, sizeof(Proc) * (size_t)(procs_n + 1)); h = ++procs_n; }
  Proc* p = &procs_tab[h - 1];
  memset(p, 0, sizeof *p);
  p->used = 1;
  p->pid = pid;
  memcpy(p->fd, pf, sizeof pf);
  if (bridge) {
    static int hooked;
    p->bridge = 1;
    p->key = key;
    for (int k = 0; k < 2; k++) fcntl(pf[k], F_SETFD, FD_CLOEXEC);
    if (!hooked) atexit(bridges_stop), hooked = 1;
  }
  return h;
}

/* what 1 = a chunk of stdout, 2 = of stderr, 3 = a line of stdout → n ≥ 0 bytes in the result buffer; -1 at the end.
   4 = a line of stdout if a whole one is there now, else -3 and an empty result (a bridge's reader, src/wasi-interop.ts:
   it naps between, so the program's other tasks run meanwhile). 5 = what stdout has now, else -3 (a microphone's
   reader, src/wasi-voice.ts: what stderr says meanwhile is read and dropped, so the program never blocks on it) */
int th_proc_read(int h, int what) {
  Proc* p = proc_get(h);
  if (!p) { th_set_result("this program has already been waited for", 40); return -2; }
  if (what == 5) {
    for (;;) {
      size_t had = p->len[0];
      int open = p->fd[1] >= 0;
      if (proc_pump(p, 0) < 0 || !open || (p->len[0] == had && p->fd[1] >= 0)) break;
    }
    p->len[1] = 0;
    if (p->len[0]) { size_t n = p->len[0]; proc_take(p, 0, n, 0); return (int)n; }
    if (p->fd[1] < 0) return -1;
    th_result_clear();
    return -3;
  }
  int i = what == 2 ? 1 : 0;
  int now = what == 4;
  if (now) {
    // what has arrived, all of it (a pump reads at most 64 KiB)
    for (;;) {
      size_t had = p->len[0];
      int open = p->fd[1] >= 0;
      if (proc_pump(p, 0) < 0 || !open || (p->len[0] == had && p->fd[1] >= 0)) break;
    }
  }
  for (;;) {
    if (what == 3 || now) {
      unsigned char* nl = p->len[0] ? memchr(p->buf[0], '\n', p->len[0]) : NULL;
      if (nl) { size_t n = (size_t)(nl - p->buf[0]); proc_take(p, 0, n, 1); return (int)n; }
      if (p->fd[1] < 0) { if (!p->len[0]) return -1; size_t n = p->len[0]; proc_take(p, 0, n, 0); return (int)n; }
    } else {
      if (p->len[i]) { size_t n = p->len[i]; proc_take(p, i, n, 0); return (int)n; }
      if (p->fd[i + 1] < 0) return -1;
    }
    if (now) { th_result_clear(); return -3; }
    if (proc_pump(p, 1) < 0) return -1;
  }
}

/* → 0, or < 0 with why: its stdin is closed */
int th_proc_write(int h, const unsigned char* d, size_t dn) {
  Proc* p = proc_get(h);
  if (!p) { th_set_result("this program has already been waited for", 40); return -2; }
  size_t at = 0;
  while (at < dn) {
    if (p->fd[0] < 0) { th_set_result("its stdin is closed", 19); return -2; }
    // while it can't take more, read what it says (a child blocked writing stdout would never read its stdin)
    struct pollfd f[3] = {{p->fd[0], POLLOUT, 0}, {p->fd[1], POLLIN, 0}, {p->fd[2], POLLIN, 0}};
    if (poll(f, 3, -1) < 0) { if (errno == EINTR) continue; break; }
    if (f[1].revents || f[2].revents) proc_pump(p, 0);
    if (!(f[0].revents & (POLLOUT | POLLERR | POLLHUP))) continue;
    ssize_t k = (f[0].revents & POLLOUT) ? write(p->fd[0], d + at, dn - at) : -1;
    if (k < 0 && (errno == EINTR || errno == EAGAIN)) continue;
    if (k <= 0) { close(p->fd[0]); p->fd[0] = -1; th_set_result("its stdin is closed", 19); return -2; }
    at += (size_t)k;
  }
  th_result_clear();
  return 0;
}

void th_proc_close(int h) {
  Proc* p = proc_get(h);
  if (p && p->fd[0] >= 0) { close(p->fd[0]); p->fd[0] = -1; }
}

void th_proc_kill(int h) {
  Proc* p = proc_get(h);
  if (p) kill(p->pid, SIGKILL);
}

/* close its stdin, read stdout/stderr to their end (kept for nobody: it was not read), reap it → status; -1 no such */
int th_proc_wait(int h) {
  Proc* p = proc_get(h);
  if (!p) return -1;
  th_proc_close(h);
  while (p->fd[1] >= 0 || p->fd[2] >= 0) {
    if (proc_pump(p, 1) < 0) break;
    p->len[0] = p->len[1] = 0;
  }
  for (int i = 1; i < 3; i++) if (p->fd[i] >= 0) close(p->fd[i]);
  int wst = 0;
  while (waitpid(p->pid, &wst, 0) < 0 && errno == EINTR) {}
  free(p->buf[0]);
  free(p->buf[1]);
  p->used = 0;
  return WIFEXITED(wst) ? WEXITSTATUS(wst) : WIFSIGNALED(wst) ? 128 + WTERMSIG(wst) : 0;
}

int th_proc_run2(const char* cmd, size_t cn, const char* args, size_t an, const char* opts, size_t on, const unsigned char* in, size_t inn, int inherit) {
  int piped_in = opts != NULL && !(inherit && inn == 0);
  long long timeout = 0;
  pid_t pid = 0;
  int pf[3];
  int r0 = proc_start(cmd, cn, args, an, opts, on, piped_in, inherit, &timeout, &pid, pf);
  if (r0 < 0) return r0;
  int outp[2] = {pf[1], -1}, errp[2] = {pf[2], -1}, inp[2] = {-1, pf[0]};

  unsigned char *ob = NULL, *eb = NULL;
  size_t ol = 0, oc = 0, el = 0, ec = 0, inat = 0;
  if (piped_in) {
    fcntl(inp[1], F_SETFL, fcntl(inp[1], F_GETFL) | O_NONBLOCK);
    if (inn == 0) { close(inp[1]); inp[1] = -1; }
  }
  // stdout/stderr read, stdin written, all at once (a child that fills a pipe waits for us); a deadline kills it
  struct pollfd fds[3] = {{inherit ? -1 : outp[0], POLLIN, 0}, {inherit ? -1 : errp[0], POLLIN, 0}, {piped_in ? inp[1] : -1, POLLOUT, 0}};
  long long deadline = timeout > 0 ? mono_ms() + timeout : 0;
  int timed_out = 0, wst = 0, reaped = 0;
  unsigned char tmp[65536];
  for (;;) {
    int open_n = (fds[0].fd >= 0) + (fds[1].fd >= 0) + (fds[2].fd >= 0);
    if (open_n == 0) {
      // only the exit to wait for
      if (!deadline) break;
      pid_t w = waitpid(pid, &wst, WNOHANG);
      if (w == pid) { reaped = 1; break; }
      if (mono_ms() >= deadline) { kill(pid, SIGKILL); timed_out = 1; break; }
      struct timespec nap = {0, 5000000};
      nanosleep(&nap, NULL);
      continue;
    }
    int wait_ms = -1;
    if (deadline) { long long left = deadline - mono_ms(); wait_ms = left > 0 ? (int)left : 0; }
    int pr = poll(fds, 3, wait_ms);
    if (pr < 0) { if (errno == EINTR) continue; break; }
    if (pr == 0 && deadline && mono_ms() >= deadline) { kill(pid, SIGKILL); timed_out = 1; break; }
    for (int i = 0; i < 2; i++) {
      if (fds[i].fd < 0 || !(fds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
      ssize_t r = read(fds[i].fd, tmp, sizeof tmp);
      if (r < 0 && errno == EINTR) continue;
      if (r <= 0) { close(fds[i].fd); fds[i].fd = -1; continue; }
      if (i == 0) buf_add(&ob, &ol, &oc, tmp, (size_t)r); else buf_add(&eb, &el, &ec, tmp, (size_t)r);
    }
    if (fds[2].fd >= 0 && (fds[2].revents & (POLLOUT | POLLHUP | POLLERR))) {
      ssize_t w = (fds[2].revents & POLLOUT) ? write(fds[2].fd, in + inat, inn - inat) : -1;
      if (w > 0) inat += (size_t)w;
      if (w < 0 && (errno == EAGAIN || errno == EINTR)) continue;
      // all written, or the child stopped reading (it closed stdin: the rest is not wanted)
      if (w <= 0 || inat >= inn) { close(fds[2].fd); fds[2].fd = -1; }
    }
  }
  for (int i = 0; i < 3; i++) if (fds[i].fd >= 0) close(fds[i].fd);
  if (!reaped) while (waitpid(pid, &wst, 0) < 0 && errno == EINTR) {}
  if (timed_out) {
    free(ob);
    free(eb);
    char m[400];
    int n = snprintf(m, sizeof m, "%.*s: timed out after %lld ms (killed)", (int)(cn > 200 ? 200 : cn), cmd, timeout);
    th_set_result(m, n < 0 ? 0 : (size_t)n);
    return -2;
  }
  int status = WIFEXITED(wst) ? WEXITSTATUS(wst) : WIFSIGNALED(wst) ? 128 + WTERMSIG(wst) : 0;
  char head[64];
  int hn = snprintf(head, sizeof head, "%d\n%zu\n", status, ol);
  size_t total = (size_t)hn + ol + el;
  unsigned char* all = malloc(total ? total : 1);
  memcpy(all, head, (size_t)hn);
  if (ol) memcpy(all + hn, ob, ol);
  if (el) memcpy(all + hn + ol, eb, el);
  th_set_result(all, total);
  free(all);
  free(ob);
  free(eb);
  return (int)total;
}

int th_fs_write(const char* p, size_t n, const unsigned char* d, size_t dn) {
  char* c = fs_cpath(p, n);
  struct stat st;
  if (stat(c, &st) == 0 && S_ISDIR(st.st_mode)) { free(c); return fs_fail(p, n, EISDIR); }
  int fd = open(c, O_WRONLY | O_CREAT | O_TRUNC, 0666);
  free(c);
  if (fd < 0) return fs_fail(p, n, errno);
  size_t at = 0;
  while (at < dn) {
    ssize_t k = write(fd, d + at, dn - at);
    if (k < 0) { if (errno == EINTR) continue; int e = errno; close(fd); return fs_fail(p, n, e); }
    at += (size_t)k;
  }
  if (close(fd) != 0) return fs_fail(p, n, errno);
  th_result_clear();
  return 0;
}

// ── more file operations (std stat, mkdir, remove, rename, appendFile) ──

static void le64(unsigned char* b, uint64_t x) {
  for (int i = 0; i < 8; i++) b[i] = (unsigned char)(x >> (8 * i));
}

/* stat (follows links) → 18 bytes in the result buffer: kind ('f' file, 'd' directory, 'o' other), size, mtime in unix ms
   (both little-endian u64), 1 when path itself is a link */
int th_fs_info(const char* p, size_t n) {
  char* c = fs_cpath(p, n);
  struct stat st, lst;
  int r = stat(c, &st);
  int link = lstat(c, &lst) == 0 && S_ISLNK(lst.st_mode);
  free(c);
  if (r != 0) return fs_fail(p, n, errno);
  unsigned char b[18];
  b[0] = S_ISDIR(st.st_mode) ? 'd' : S_ISREG(st.st_mode) ? 'f' : 'o';
  le64(b + 1, (uint64_t)st.st_size);
#ifdef __APPLE__
  uint64_t ms = (uint64_t)st.st_mtimespec.tv_sec * 1000 + (uint64_t)st.st_mtimespec.tv_nsec / 1000000;
#else
  uint64_t ms = (uint64_t)st.st_mtim.tv_sec * 1000 + (uint64_t)st.st_mtim.tv_nsec / 1000000;
#endif
  le64(b + 9, ms);
  b[17] = (unsigned char)link;
  th_set_result(b, 18);
  return 18;
}

/* Normalize an absolute path in place: no empty or "." components, ".." taken back (not past the root). */
static void lexnorm(char* s) {
  char* out = s;
  const char* in = s;
  while (*in) {
    while (*in == '/') in++;
    if (!*in) break;
    const char* e = in;
    while (*e && *e != '/') e++;
    size_t len = (size_t)(e - in);
    if (len == 1 && in[0] == '.') {
    } else if (len == 2 && in[0] == '.' && in[1] == '.') {
      while (out > s && *--out != '/') {}
    } else {
      *out++ = '/';
      memmove(out, in, len);
      out += len;
    }
    in = e;
  }
  if (out == s) *out++ = '/';
  *out = 0;
}

/* The path made absolute with its links resolved, for a grants check (src/grants.ts): realpath of the longest part
   that exists (so a link and a ".." after it are followed as the OS will), the rest added as written. */
int th_fs_real(const char* p, size_t n) {
  char* c = fs_cpath(p, n);
  char cwd[PATH_MAX];
  size_t cn = 0;
  if (c[0] != '/') {
    if (!getcwd(cwd, sizeof cwd)) { free(c); return -1; }
    cn = strlen(cwd);
  }
  size_t an = cn + 1 + strlen(c) + 1;
  char* abs = malloc(an);
  if (!abs) { free(c); return -1; }
  if (cn) snprintf(abs, an, "%s/%s", cwd, c); else snprintf(abs, an, "%s", c);
  free(c);
  char res[PATH_MAX];
  size_t cut = strlen(abs);
  for (;;) {
    char keep = abs[cut];
    abs[cut] = 0;
    char* r = realpath(cut ? abs : "/", res);
    abs[cut] = keep;
    if (r || cut == 0) {
      if (!r) strcpy(res, "/");
      break;
    }
    while (cut > 0 && abs[cut - 1] != '/') cut--;
    while (cut > 0 && abs[cut - 1] == '/') cut--;
  }
  size_t rn = strlen(res), tn = strlen(abs + cut);
  char* out = malloc(rn + tn + 2);
  if (!out) { free(abs); return -1; }
  snprintf(out, rn + tn + 2, "%s/%s", res, abs + cut);
  free(abs);
  lexnorm(out);
  int len = (int)strlen(out);
  th_set_result(out, (size_t)len);
  free(out);
  return len;
}

/* op 1 mkdir(p), 2 remove(p) (a file or an empty directory; a link itself), 3 rename(p, q), 4 append q's bytes to p,
   5 set the RIFF and data sizes of the WAV file p (44-byte header) from its length (a speaker's file that grows,
   src/wasi-voice.ts) → 0, or < 0 with "<path>: <why>" in the result buffer */
int th_fs_change(int op, const char* p, size_t n, const unsigned char* q, size_t qn) {
  char* c = fs_cpath(p, n);
  int r = 0, bad = 0;
  if (op == 1) r = mkdir(c, 0777);
  else if (op == 2) {
    struct stat st;
    r = lstat(c, &st);
    if (r == 0) r = S_ISDIR(st.st_mode) ? rmdir(c) : unlink(c);
  } else if (op == 3) {
    char* d = fs_cpath((const char*)q, qn);
    r = rename(c, d);
    free(d);
  } else if (op == 4) {
    struct stat st;
    if (stat(c, &st) == 0 && S_ISDIR(st.st_mode)) { free(c); return fs_fail(p, n, EISDIR); }
    int fd = open(c, O_WRONLY | O_CREAT | O_APPEND, 0666);
    if (fd < 0) r = -1;
    else {
      size_t at = 0;
      while (at < qn && r == 0) {
        ssize_t k = write(fd, q + at, qn - at);
        if (k < 0) { if (errno != EINTR) r = -1; } else at += (size_t)k;
      }
      int e = errno;
      if (close(fd) != 0 && r == 0) r = -1; else errno = e;
    }
  } else if (op == 5) {
    int fd = open(c, O_WRONLY);
    struct stat st;
    if (fd < 0 || fstat(fd, &st) != 0) r = -1;
    else if (st.st_size >= 44 && st.st_size - 8 <= 0xffffffffLL) {
      unsigned char riff[4], data[4];
      uint32_t a = (uint32_t)(st.st_size - 8), d = (uint32_t)(st.st_size - 44);
      for (int k = 0; k < 4; k++) riff[k] = (unsigned char)(a >> (8 * k)), data[k] = (unsigned char)(d >> (8 * k));
      if (pwrite(fd, riff, 4, 4) != 4 || pwrite(fd, data, 4, 40) != 4) r = -1;
    }
    if (fd >= 0) { int e = errno; if (close(fd) != 0 && r == 0) r = -1; else errno = e; }
  } else bad = 1;
  free(c);
  if (bad) return fs_fail(p, n, EINVAL);
  if (r != 0) {
    /* rename: the destination is the one at fault when the source is there (EXDEV, a directory onto a file...) */
    return fs_fail(p, n, errno);
  }
  th_result_clear();
  return 0;
}

int th_fs_list(const char* p, size_t n) {
  char* c = fs_cpath(p, n);
  DIR* dir = opendir(c);
  free(c);
  if (!dir) return fs_fail(p, n, errno);
  size_t cap = 256, len = 0;
  unsigned char* b = malloc(cap);
  struct dirent* e;
  while ((e = readdir(dir))) {
    if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
    size_t k = strlen(e->d_name);
    while (len + k + 1 > cap) { cap *= 2; b = realloc(b, cap); }
    if (len) b[len++] = '\n';
    memcpy(b + len, e->d_name, k);
    len += k;
  }
  closedir(dir);
  th_set_result(b, len);
  free(b);
  return (int)len;
}

// ── stdio, args, env, clocks, random ───────────────────────────────────────

int th_fd_write(int fd, const unsigned char* p, size_t n) {
  if (fd != 1 && fd != 2) return err(TH_INVALID, "fd %d is not stdout or stderr", fd);
  size_t done = 0;
  while (done < n) {
    ssize_t k = write(fd, p + done, n - done);
    if (k < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN) { th_wait_begin(); struct pollfd q = {fd, POLLOUT, 0}; poll(&q, 1, -1); continue; }
      return err(TH_IO, "write failed: %s", strerror(errno));
    }
    done += (size_t)k;
  }
  return (int)n;
}

static int stdin_eof;
int th_stdin_read(unsigned char* p, size_t cap) {
  if (stdin_eof) return TH_END;
  struct pollfd q = {0, POLLIN, 0};
  if (poll(&q, 1, 0) == 0) return 0;  // would block
  ssize_t k;
  do k = read(0, p, cap); while (k < 0 && errno == EINTR);
  if (k < 0 && errno == EAGAIN) return 0;
  if (k <= 0) { stdin_eof = 1; return TH_END; }
  return (int)k;
}

// the terminal's input queue, an unfinished line included; nothing when stdin is not a terminal
void th_stdin_discard(void) {
  if (isatty(0)) tcflush(0, TCIFLUSH);
}

int th_args(int argc, char** argv) {
  size_t n = 0;
  for (int i = 1; i < argc; i++) n += strlen(argv[i]) + (i > 1);
  char* b = malloc(n + 1);
  size_t at = 0;
  for (int i = 1; i < argc; i++) {
    if (i > 1) b[at++] = 0;
    size_t l = strlen(argv[i]);
    memcpy(b + at, argv[i], l);
    at += l;
  }
  th_set_result(b, n);
  free(b);
  return (int)n;
}

// env(name): an index of environ by name, built at the first lookup and again after the host changes the
// environment (th_env_changed, after each setenv here and in abi.c; nothing else changes it: Tin has no setenv). A
// server's request reads several variables (telemetry's OTEL_* among them); a walk of the whole environment with
// strncmp for each was ~4% of a hello request.
#define ENV_SLOTS 1024
static struct { const char* entry; size_t len; } env_ix[ENV_SLOTS];
static char** env_ix_of;
void th_env_changed(void) { env_ix_of = NULL; }
static uint32_t env_hash(const char* p, size_t n) {
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < n; i++) h = (h ^ (unsigned char)p[i]) * 16777619u;
  return h;
}
static int env_index(void) {
  size_t n = 0;
  for (char** e = environ; *e; e++) n++;
  if (n > ENV_SLOTS / 2) return 0;  // too many to index: walk instead
  memset(env_ix, 0, sizeof env_ix);
  for (char** e = environ; *e; e++) {
    const char* eq = strchr(*e, '=');
    if (!eq) continue;
    size_t len = (size_t)(eq - *e);
    uint32_t i = env_hash(*e, len) & (ENV_SLOTS - 1);
    while (env_ix[i].entry && !(env_ix[i].len == len && memcmp(env_ix[i].entry, *e, len) == 0)) i = (i + 1) & (ENV_SLOTS - 1);
    if (!env_ix[i].entry) env_ix[i].entry = *e, env_ix[i].len = len;  // the first of a repeated name, as the walk finds
  }
  env_ix_of = environ;
  return 1;
}
int th_env(const char* name, size_t len) {
  if (env_ix_of == environ || env_index()) {
    uint32_t i = env_hash(name, len) & (ENV_SLOTS - 1);
    for (; env_ix[i].entry; i = (i + 1) & (ENV_SLOTS - 1))
      if (env_ix[i].len == len && memcmp(env_ix[i].entry, name, len) == 0) {
        const char* v = env_ix[i].entry + len + 1;
        return th_set_result(v, strlen(v));
      }
    return TH_END;
  }
  for (char** e = environ; *e; e++)
    if (strncmp(*e, name, len) == 0 && (*e)[len] == '=') return th_set_result(*e + len + 1, strlen(*e + len + 1));
  return TH_END;
}

int64_t th_clock_mono_ns(void) {
#ifdef __APPLE__
  // the uptime clock, as Node's hrtime reads it on macOS: half the cost of CLOCK_MONOTONIC (16.7 ns: it adds the boot
  // time from gettimeofday), and the scheduler of tasks reads the clock several times a task
  return (int64_t)clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
#else
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
#endif
}

double th_clock_wall_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)(ts.tv_nsec / 1000000);
}

int th_random_fill(unsigned char* p, size_t n) {
  for (size_t at = 0; at < n; at += 256)
    if (getentropy(p + at, n - at < 256 ? n - at : 256) != 0) return err(TH_IO, "no random bytes: %s", strerror(errno));
  return 0;
}

// ── byte encodings: the bulk of the prelude's Bytes.base64, base64Bytes, Bytes.hex and hexBytes ────────────────────────
// NEON on arm64, a block at a time (base64: 48 bytes to 64 characters; hex: 16 bytes to 32 digits). Each call does a
// leading part and says how much of its input that was; the prelude does the rest and finds and names every error, so
// a decode only stops early: at the first block with a character that is not one of its alphabet (base64: either
// alphabet, '+' or '-' for 62, '/' or '_' for 63, no '='; hex: either case). SSSE3 on x86-64 (16 characters a step);
// elsewhere none: the prelude's own loops do it all.
#if defined(__aarch64__) && defined(__ARM_NEON)
#include <arm_neon.h>

static const uint8_t B64_ABC[64] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
// a character's base64 value in either alphabet, by c - 43 for '+' (43) to 'j' (106) and by c - 107 for 'k' to 'z'
// (a lookup past either table keeps what it has: 255, not base64)
static const uint8_t B64_VAL_LO[64] = {
  62, 255, 62, 255, 63, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 255,
  255, 255, 255, 255, 255, 255, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
  10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25,
  255, 255, 255, 255, 63, 255, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35,
};
static const uint8_t B64_VAL_HI[16] = {36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51};

// a vector of hex digits as their values; 255 where a byte is not a digit
static inline uint8x16_t hex_vals(uint8x16_t c) {
  uint8x16_t d = vsubq_u8(c, vdupq_n_u8('0'));
  uint8x16_t a = vsubq_u8(vorrq_u8(c, vdupq_n_u8(0x20)), vdupq_n_u8('a' - 10));
  uint8x16_t letter = vandq_u8(vcgeq_u8(a, vdupq_n_u8(10)), vcltq_u8(a, vdupq_n_u8(16)));
  return vbslq_u8(vcltq_u8(d, vdupq_n_u8(10)), d, vbslq_u8(letter, a, vdupq_n_u8(255)));
}

int th_bytes_encode(int kind, const unsigned char* s, size_t n, unsigned char* o) {
  size_t i = 0;
  if (kind == 0) {
    const uint8x16x4_t abc = vld1q_u8_x4(B64_ABC);
    const uint8x16_t six = vdupq_n_u8(63);
    for (; i + 48 <= n; i += 48, o += 64) {
      uint8x16x3_t x = vld3q_u8(s + i);
      uint8x16x4_t r;
      r.val[0] = vqtbl4q_u8(abc, vshrq_n_u8(x.val[0], 2));
      r.val[1] = vqtbl4q_u8(abc, vandq_u8(vsliq_n_u8(vshrq_n_u8(x.val[1], 4), x.val[0], 4), six));
      r.val[2] = vqtbl4q_u8(abc, vandq_u8(vsliq_n_u8(vshrq_n_u8(x.val[2], 6), x.val[1], 2), six));
      r.val[3] = vqtbl4q_u8(abc, vandq_u8(x.val[2], six));
      vst4q_u8(o, r);
    }
  } else if (kind == 1) {
    const uint8x16_t digits = vld1q_u8((const uint8_t*)"0123456789abcdef");
    for (; i + 16 <= n; i += 16, o += 32) {
      uint8x16_t x = vld1q_u8(s + i);
      uint8x16x2_t r = {{vqtbl1q_u8(digits, vshrq_n_u8(x, 4)), vqtbl1q_u8(digits, vandq_u8(x, vdupq_n_u8(15)))}};
      vst2q_u8(o, r);
    }
  }
  return (int)i;
}

int th_bytes_decode(int kind, const unsigned char* s, size_t n, unsigned char* o) {
  size_t i = 0;
  if (kind == 0) {
    const uint8x16x4_t lo = vld1q_u8_x4(B64_VAL_LO);
    const uint8x16_t hi = vld1q_u8(B64_VAL_HI), none = vdupq_n_u8(255), k43 = vdupq_n_u8(43), k107 = vdupq_n_u8(107);
    for (; i + 64 <= n; i += 64, o += 48) {
      uint8x16x4_t x = vld4q_u8(s + i);
      uint8x16_t v[4];
      // (a 16-byte table for 'k' to 'z' costs less than a second 64-byte one: 12% on a block)
      for (int k = 0; k < 4; k++) v[k] = vqtbx1q_u8(vqtbx4q_u8(none, lo, vsubq_u8(x.val[k], k43)), hi, vsubq_u8(x.val[k], k107));
      if (vmaxvq_u8(vorrq_u8(vorrq_u8(v[0], v[1]), vorrq_u8(v[2], v[3]))) > 63) break;
      uint8x16x3_t r;
      r.val[0] = vorrq_u8(vshlq_n_u8(v[0], 2), vshrq_n_u8(v[1], 4));
      r.val[1] = vorrq_u8(vshlq_n_u8(v[1], 4), vshrq_n_u8(v[2], 2));
      r.val[2] = vorrq_u8(vshlq_n_u8(v[2], 6), v[3]);
      vst3q_u8(o, r);
    }
  } else if (kind == 1) {
    for (; i + 32 <= n; i += 32, o += 16) {
      uint8x16x2_t x = vld2q_u8(s + i);
      uint8x16_t h = hex_vals(x.val[0]), l = hex_vals(x.val[1]);
      if (vmaxvq_u8(vorrq_u8(h, l)) > 15) break;
      vst1q_u8(o, vorrq_u8(vshlq_n_u8(h, 4), l));
    }
  }
  return (int)i;
}
#elif defined(__x86_64__) && (defined(__clang__) || defined(__GNUC__))
// SSSE3 (pshufb), when the CPU has it (asked once with cpuid; x86-64's baseline is SSE2): base64 12 bytes to 16
// characters a step, hex 16 bytes to 32 digits. The base64 steps are Wojciech Muła's (as in Alfred Klomp's base64), with
// the decoding's tables made for both alphabets.
#include <cpuid.h>
#include <tmmintrin.h>

static int has_ssse3(void) {
  static int known;  // 0: not asked yet, 1: yes, 2: no
  if (!known) {
    unsigned a = 0, b = 0, c = 0, d = 0;
    known = __get_cpuid(1, &a, &b, &c, &d) && (c & bit_SSSE3) ? 1 : 2;
  }
  return known == 1;
}

__attribute__((target("ssse3"))) static int b64hex_encode(int kind, const unsigned char* s, size_t n, unsigned char* o) {
  size_t i = 0;
  if (kind == 0) {
    // 12 bytes to 16 characters a step (each step reads 16 bytes, so it stops 4 short of the end)
    const __m128i shuf = _mm_setr_epi8(1, 0, 2, 1, 4, 3, 5, 4, 7, 6, 8, 7, 10, 9, 11, 10);
    const __m128i lut = _mm_setr_epi8(65, 71, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -19, -16, 0, 0);
    for (; i + 16 <= n; i += 12, o += 16) {
      __m128i in = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(s + i)), shuf);
      // each 32-bit lane holds a group's bytes b1 b0 b2 b1 (low first): its four 6-bit values to bytes 0..3
      __m128i t0 = _mm_mulhi_epu16(_mm_and_si128(in, _mm_set1_epi32(0x0fc0fc00)), _mm_set1_epi32(0x04000040));
      __m128i t1 = _mm_mullo_epi16(_mm_and_si128(in, _mm_set1_epi32(0x003f03f0)), _mm_set1_epi32(0x01000010));
      __m128i v = _mm_or_si128(t0, t1);
      // 0..25 → +65, 26..51 → +71, 52..61 → -4, 62 → -19, 63 → -16
      __m128i idx = _mm_subs_epu8(v, _mm_set1_epi8(51));
      idx = _mm_sub_epi8(idx, _mm_cmpgt_epi8(v, _mm_set1_epi8(25)));
      _mm_storeu_si128((__m128i*)o, _mm_add_epi8(v, _mm_shuffle_epi8(lut, idx)));
    }
  } else if (kind == 1) {
    for (; i + 16 <= n; i += 16, o += 32) {
      __m128i x = _mm_loadu_si128((const __m128i*)(s + i));
      __m128i hi = _mm_and_si128(_mm_srli_epi16(x, 4), _mm_set1_epi8(15)), lo = _mm_and_si128(x, _mm_set1_epi8(15));
      const __m128i digits = _mm_setr_epi8('0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f');
      hi = _mm_shuffle_epi8(digits, hi);
      lo = _mm_shuffle_epi8(digits, lo);
      _mm_storeu_si128((__m128i*)o, _mm_unpacklo_epi8(hi, lo));
      _mm_storeu_si128((__m128i*)(o + 16), _mm_unpackhi_epi8(hi, lo));
    }
  }
  return (int)i;
}

__attribute__((target("ssse3"))) static int b64hex_decode(int kind, const unsigned char* s, size_t n, unsigned char* o) {
  size_t i = 0;
  if (kind == 0) {
    // a character's class by its high and low four bits: base64 where the two tables share a bit (the '+' '-' '/' row,
    // the digits, A-O a-o, P-Z p-z, '_'); then its value: the character plus a roll by its high four bits, the '+' '-' '/'
    // row's by its low four, '_' its own
    const __m128i lut_hi = _mm_setr_epi8(0, 0, 1, 2, 4, 8 | 16, 4, 8, 0, 0, 0, 0, 0, 0, 0, 0);
    const __m128i lut_lo = _mm_setr_epi8(2 | 8, 2 | 4 | 8, 2 | 4 | 8, 2 | 4 | 8, 2 | 4 | 8, 2 | 4 | 8, 2 | 4 | 8, 2 | 4 | 8, 2 | 4 | 8, 2 | 4 | 8, 4 | 8, 1 | 4, 4, 1 | 4, 4, 1 | 4 | 16);
    const __m128i roll_hi = _mm_setr_epi8(0, 0, 0, 4, -65, -65, -71, -71, 0, 0, 0, 0, 0, 0, 0, 0);
    const __m128i roll_lo = _mm_setr_epi8(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 19, 0, 17, 0, 16);
    const __m128i nib = _mm_set1_epi8(15);
    // a step: 16 characters to 12 bytes (written as 8 + 4)
    for (; i + 16 <= n; i += 16, o += 12) {
      __m128i c = _mm_loadu_si128((const __m128i*)(s + i));
      __m128i hi = _mm_and_si128(_mm_srli_epi32(c, 4), nib), lo = _mm_and_si128(c, nib);
      __m128i cls = _mm_and_si128(_mm_shuffle_epi8(lut_lo, lo), _mm_shuffle_epi8(lut_hi, hi));
      if (_mm_movemask_epi8(_mm_cmpeq_epi8(cls, _mm_setzero_si128())) != 0) break;
      __m128i roll = _mm_add_epi8(_mm_shuffle_epi8(roll_hi, hi), _mm_and_si128(_mm_shuffle_epi8(roll_lo, lo), _mm_cmpeq_epi8(hi, _mm_set1_epi8(2))));
      roll = _mm_add_epi8(roll, _mm_and_si128(_mm_cmpeq_epi8(c, _mm_set1_epi8('_')), _mm_set1_epi8(33)));
      __m128i v = _mm_add_epi8(c, roll);
      // four 6-bit values a 32-bit lane (first in the low byte) to its three bytes, then the lanes' bytes in order
      __m128i ab = _mm_maddubs_epi16(v, _mm_set1_epi32(0x01400140));
      __m128i abcd = _mm_madd_epi16(ab, _mm_set1_epi32(0x00011000));
      __m128i out = _mm_shuffle_epi8(abcd, _mm_setr_epi8(2, 1, 0, 6, 5, 4, 10, 9, 8, 14, 13, 12, -1, -1, -1, -1));
      _mm_storel_epi64((__m128i*)o, out);
      uint32_t tail = (uint32_t)_mm_cvtsi128_si32(_mm_srli_si128(out, 8));
      memcpy(o + 8, &tail, 4);
    }
  } else if (kind == 1) {
    for (; i + 32 <= n; i += 32, o += 16) {
      __m128i a = _mm_loadu_si128((const __m128i*)(s + i)), b = _mm_loadu_si128((const __m128i*)(s + i + 16));
      // even bytes (high digits) and odd bytes (low digits) of the 32
      const __m128i even = _mm_setr_epi8(0, 2, 4, 6, 8, 10, 12, 14, -1, -1, -1, -1, -1, -1, -1, -1), odd = _mm_setr_epi8(1, 3, 5, 7, 9, 11, 13, 15, -1, -1, -1, -1, -1, -1, -1, -1);
      __m128i h = _mm_unpacklo_epi64(_mm_shuffle_epi8(a, even), _mm_shuffle_epi8(b, even));
      __m128i l = _mm_unpacklo_epi64(_mm_shuffle_epi8(a, odd), _mm_shuffle_epi8(b, odd));
      __m128i vals[2];
      __m128i cs[2] = {h, l};
      int bad = 0;
      for (int k = 0; k < 2; k++) {
        __m128i c = cs[k];
        __m128i d = _mm_sub_epi8(c, _mm_set1_epi8('0'));
        __m128i x = _mm_sub_epi8(_mm_or_si128(c, _mm_set1_epi8(0x20)), _mm_set1_epi8('a' - 10));
        // unsigned d < 10, 10 <= x < 16: as signed compares after flipping the top bit
        const __m128i flip = _mm_set1_epi8(-128);
        __m128i isd = _mm_cmplt_epi8(_mm_xor_si128(d, flip), _mm_set1_epi8(-128 + 10));
        __m128i isx = _mm_and_si128(_mm_cmpgt_epi8(_mm_xor_si128(x, flip), _mm_set1_epi8(-128 + 9)), _mm_cmplt_epi8(_mm_xor_si128(x, flip), _mm_set1_epi8(-128 + 16)));
        bad |= _mm_movemask_epi8(_mm_or_si128(isd, isx)) ^ 0xFFFF;
        vals[k] = _mm_or_si128(_mm_and_si128(isd, d), _mm_and_si128(isx, x));
      }
      if (bad) break;
      _mm_storeu_si128((__m128i*)o, _mm_or_si128(_mm_slli_epi16(vals[0], 4), vals[1]));
    }
  }
  return (int)i;
}

int th_bytes_encode(int kind, const unsigned char* s, size_t n, unsigned char* o) { return has_ssse3() ? b64hex_encode(kind, s, n, o) : 0; }
int th_bytes_decode(int kind, const unsigned char* s, size_t n, unsigned char* o) { return has_ssse3() ? b64hex_decode(kind, s, n, o) : 0; }
#else
int th_bytes_encode(int kind, const unsigned char* s, size_t n, unsigned char* o) { (void)kind, (void)s, (void)n, (void)o; return 0; }
int th_bytes_decode(int kind, const unsigned char* s, size_t n, unsigned char* o) { (void)kind, (void)s, (void)n, (void)o; return 0; }
#endif

// ── TLS (once) ──────────────────────────────────────────────────────────────

#ifdef TIN_TLS
static int tls_state;
static mbedtls_entropy_context entropy;
static mbedtls_ctr_drbg_context drbg;
static mbedtls_x509_crt roots;
static mbedtls_ssl_config conf;

static int tls_init(void) {
  if (tls_state) return tls_state > 0 ? 0 : -1;
  tls_state = -1;
  psa_crypto_init();
  mbedtls_entropy_init(&entropy);
  mbedtls_ctr_drbg_init(&drbg);
  mbedtls_x509_crt_init(&roots);
  mbedtls_ssl_config_init(&conf);
  if (mbedtls_ctr_drbg_seed(&drbg, mbedtls_entropy_func, &entropy, (const unsigned char*)"tin", 3)) return -1;
  const char* env = getenv("SSL_CERT_FILE");
  const char* tries[] = {env, "/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/ca-bundle.pem"};
  int loaded = 0;
  for (int i = 0; i < 5 && !loaded; i++) {
    if (!tries[i] || !*tries[i]) continue;
    // a positive result counts certificates that did not parse; the rest are loaded
    if (mbedtls_x509_crt_parse_file(&roots, tries[i]) >= 0 && roots.version != 0) loaded = 1;
  }
  if (!loaded) return -2;
  if (mbedtls_ssl_config_defaults(&conf, MBEDTLS_SSL_IS_CLIENT, MBEDTLS_SSL_TRANSPORT_STREAM, MBEDTLS_SSL_PRESET_DEFAULT)) return -1;
  mbedtls_ssl_conf_authmode(&conf, MBEDTLS_SSL_VERIFY_REQUIRED);
  mbedtls_ssl_conf_ca_chain(&conf, &roots, NULL);
  mbedtls_ssl_conf_rng(&conf, mbedtls_ctr_drbg_random, &drbg);
  tls_state = 1;
  return 0;
}
#endif

// ── connections ─────────────────────────────────────────────────────────────

enum { S_FREE, S_CONNECT, S_HANDSHAKE, S_SEND, S_HEAD, S_BODY, S_DONE, S_FAIL, S_IN_BODY, S_IN_RESP, S_WS };

typedef struct {
  int state;
  int fd;
  int incoming;       // a request this server received
  int tls;
  char host[256], port[8];
  struct addrinfo *addrs, *next_addr;
#ifdef TIN_TLS
  mbedtls_ssl_context ssl;
  int ssl_ready;
#endif
  short want;         // POLLIN / POLLOUT the current step waits for
  int fail_code;      // S_FAIL: the error, its message in fail_msg
  char fail_msg[400];
  unsigned char* out; size_t out_len, out_at;   // request bytes still to send
  int status;
  char* head; size_t head_len;                   // response headers / request line+headers
  int chunked; long long left;                   // body framing; left -1 = until close
  int body_eof;
  int resp_chunked, resp_started;                // incoming: how the response body goes out
  int ka, ka_resp, is_head;                      // incoming: keep-alive allowed / promised; a HEAD request
  long long resp_left;                           // incoming, ka_resp: Content-Length bytes still owed (-1: none)
  int stream;                                    // incoming: the response is an event stream (1; 2 = the client sent more)
  int reused, no_keep, keep, keep_ms;            // outgoing keep-alive: on a kept connection; the request said close;
  int64_t idle_until;                            // the response lets the connection stay, and for how long; kept until
  int awaited;                                   // a task waits on it (http_try): th_hub_wait polls its socket once
  // incoming, not an event stream: the response is held here (head, then body) until it is whole and leaves in one
  // write at th_close, framed by its length; one that outgrows HOLD_MAX goes out chunked from then on (ob_release)
  unsigned char* ob; size_t ob_len, ob_cap, ob_head;
  long long ob_body, ob_declared;                // body bytes written (a HEAD's counted, not kept); Content-Length given (-1: none)
  int held, ob_status;
  size_t at, end; unsigned char in[16384];       // read buffer: last, so conn_new clears all before it and not it
} Conn;

// HTTP/1.1 keep-alive (server workers only, serve_workers sets it): the connection outlives the request; what the
// next request's bytes were already read goes with it (kept_*)
static int serve_keepalive;
static int request_trapped;
static int kept_fd = -1;
static unsigned char kept_in[16384];
static size_t kept_n;
// an event stream being answered (th_resp_start), and whether its client went away (abi.c then drops the instance)
static int stream_h = -1;
static int client_gone;
int th_client_gone(void) { return client_gone; }

#define MAX_CONNS 256
static Conn* conns[MAX_CONNS];

static Conn* get(int h) { return h >= 2 && h < MAX_CONNS + 2 ? conns[h - 2] : NULL; }

// Whether the client of the event stream went away: its socket reads as closed (EOF) or broken. Bytes it sent
// instead (a pipelined request) are left for later, and its socket is not watched for reading again.
static int stream_left(Conn* c, short revents) {
  if (revents & (POLLERR | POLLHUP | POLLNVAL)) return 1;
  unsigned char b;
  ssize_t k = recv(c->fd, &b, 1, MSG_PEEK | MSG_DONTWAIT);
  if (k == 0 || (k < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) return 1;
  if (k > 0) c->stream = 2;
  return 0;
}
// The same, asked now without waiting: before a wait and before a new outgoing request, so a client that left during
// work that did not wait (a tool) starts no further model call
static int stream_gone_now(void) {
  Conn* c = get(stream_h);
  if (client_gone || !c || c->stream != 1 || c->fd < 0) return client_gone;
  struct pollfd q = {c->fd, POLLIN, 0};
  if (poll(&q, 1, 0) > 0 && stream_left(c, q.revents)) client_gone = 1;
  return client_gone;
}

// One Conn kept from the last one dropped: a server takes one per request, and a fresh 17 KiB calloc was a page of
// zeroing each time. Reused, it is cleared up to its read buffer, which nothing reads past c->end.
static Conn* spare_conn;
static Conn* conn_new(void) {
  Conn* c = spare_conn;
  if (c) {
    spare_conn = NULL;
    memset(c, 0, offsetof(Conn, in));
  } else if (!(c = calloc(1, sizeof(Conn)))) return NULL;
  c->fd = -1;
  c->left = -1;
  return c;
}

// a handle for c (a kept connection taken from the pool), or for a new one when c is NULL
static int put_conn(Conn* c) {
  for (int i = 0; i < MAX_CONNS; i++)
    if (!conns[i]) {
      if (!c && !(c = conn_new())) return err(TH_TOO_BIG, "out of memory for a connection");
      conns[i] = c;
      return i + 2;
    }
  return err(TH_TOO_BIG, "too many open connections (%d)", MAX_CONNS);
}
static int new_conn(void) { return put_conn(NULL); }

static void drop_conn(Conn* c) {
#ifdef TIN_TLS
  if (c->ssl_ready) mbedtls_ssl_free(&c->ssl);
#endif
  if (c->fd >= 0) close(c->fd);
  if (c->addrs) freeaddrinfo(c->addrs);
  free(c->out);
  free(c->head);
  free(c->ob);
  if (!spare_conn) spare_conn = c;
  else free(c);
}

static void conn_free(int h) {
  Conn* c = get(h);
  if (!c) return;
  drop_conn(c);
  conns[h - 2] = NULL;
}

static int fail(Conn* c, int code, const char* fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(c->fail_msg, sizeof c->fail_msg, fmt, ap);
  va_end(ap);
  c->state = S_FAIL;
  c->fail_code = code;
  return err(code, "%s", c->fail_msg);
}

static int set_nonblock(int fd) { return fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK); }

// raw socket / TLS I/O: n > 0, 0 = would block (c->want set), TH_END = closed, < -1 error
static int net_recv(void* ctx, unsigned char* p, size_t n) {
  ssize_t k = recv(*(int*)ctx, p, n, 0);
  if (k >= 0) return (int)k;
#ifdef TIN_TLS
  if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return MBEDTLS_ERR_SSL_WANT_READ;
  return MBEDTLS_ERR_NET_RECV_FAILED;
#else
  return -1;
#endif
}
static int net_send(void* ctx, const unsigned char* p, size_t n) {
  ssize_t k = send(*(int*)ctx, p, n, 0);
  if (k >= 0) return (int)k;
#ifdef TIN_TLS
  if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return MBEDTLS_ERR_SSL_WANT_WRITE;
  return MBEDTLS_ERR_NET_SEND_FAILED;
#else
  return -1;
#endif
}

static int io_read(Conn* c, unsigned char* p, size_t n) {
#ifdef TIN_TLS
  if (c->tls) {
    int r = mbedtls_ssl_read(&c->ssl, p, n);
    if (r > 0) return r;
    if (r == MBEDTLS_ERR_SSL_WANT_READ) { c->want = POLLIN; return 0; }
    if (r == MBEDTLS_ERR_SSL_WANT_WRITE) { c->want = POLLOUT; return 0; }
#ifdef MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET
    if (r == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET) return io_read(c, p, n);
#endif
    if (r == 0 || r == MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY || r == MBEDTLS_ERR_NET_CONN_RESET) return TH_END;
    return TH_IO;
  }
#endif
  ssize_t k = recv(c->fd, p, n, 0);
  if (k > 0) return (int)k;
  if (k == 0) return TH_END;
  if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) { c->want = POLLIN; return 0; }
  return errno == ECONNRESET ? TH_END : TH_IO;
}

static int io_write(Conn* c, const unsigned char* p, size_t n) {
#ifdef TIN_TLS
  if (c->tls) {
    int r = mbedtls_ssl_write(&c->ssl, p, n);
    if (r > 0) return r;
    if (r == MBEDTLS_ERR_SSL_WANT_READ) { c->want = POLLIN; return 0; }
    if (r == MBEDTLS_ERR_SSL_WANT_WRITE) { c->want = POLLOUT; return 0; }
    return TH_IO;
  }
#endif
  ssize_t k = send(c->fd, p, n, 0);
  if (k > 0) return (int)k;
  if (k < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) { c->want = POLLOUT; return 0; }
  return TH_IO;
}

// bytes already decrypted / buffered, so park must not sleep on the socket
static int buffered(Conn* c) {
  if (c->at < c->end) return 1;
#ifdef TIN_TLS
  if (c->tls && c->ssl_ready && mbedtls_ssl_get_bytes_avail(&c->ssl) > 0) return 1;
#endif
  return 0;
}

// fill c->in if empty: 1 = data, 0 = would block, TH_END, < -1 error
static int fill(Conn* c) {
  if (c->at < c->end) return 1;
  int r = io_read(c, c->in, sizeof c->in);
  if (r <= 0) return r;
  c->at = 0, c->end = (size_t)r;
  return 1;
}

// ── outgoing requests ───────────────────────────────────────────────────────

static int has_ci(const char* s, const char* w);
static int read_body(Conn* c, unsigned char* p, size_t cap);

// the ports browsers and Node's fetch refuse (fetch spec "bad port"), so every host refuses the same
static const int bad_ports[] = {1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109,
  110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554,
  556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
  6668, 6669, 6679, 6697, 10080, 0};

static int start_connect(Conn* c) {
  while (c->next_addr) {
    struct addrinfo* a = c->next_addr;
    c->next_addr = a->ai_next;
    if (c->fd >= 0) close(c->fd);
    c->fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
    if (c->fd < 0) continue;
    set_nonblock(c->fd);
    fcntl(c->fd, F_SETFD, FD_CLOEXEC);  // a kept connection is this process's: a program it starts does not hold it open
#ifdef SO_NOSIGPIPE
    int one = 1;
    setsockopt(c->fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
    int one2 = 1;
    setsockopt(c->fd, IPPROTO_TCP, TCP_NODELAY, &one2, sizeof one2);
    if (connect(c->fd, a->ai_addr, a->ai_addrlen) == 0 || errno == EINPROGRESS) {
      c->state = S_CONNECT;
      c->want = POLLOUT;
      return 0;
    }
  }
  return fail(c, TH_REFUSED, "connection refused by %s:%s", c->host, c->port);
}

static void tls_why(Conn* c, char* out, size_t cap) {
#ifdef TIN_TLS
  uint32_t f = mbedtls_ssl_get_verify_result(&c->ssl);
  if (f == (uint32_t)-1 || f == 0) { snprintf(out, cap, "%s", ""); return; }
  if (f & MBEDTLS_X509_BADCERT_EXPIRED) snprintf(out, cap, "it has expired");
  else if (f & MBEDTLS_X509_BADCERT_FUTURE) snprintf(out, cap, "it is not valid yet");
  else if (f & MBEDTLS_X509_BADCERT_CN_MISMATCH) snprintf(out, cap, "it is for a different host");
  else snprintf(out, cap, "its issuer is not trusted");
#else
  (void)c; snprintf(out, cap, "%s", "");
#endif
}

// parse status + headers once "\r\n\r\n" is in c->head; 1 = done, 0 = need more
static int parse_head(Conn* c) {
  for (;;) {
    char* end = c->head ? strstr(c->head, "\r\n\r\n") : NULL;
    if (!end) return 0;
    size_t used = (size_t)(end - c->head) + 4;
    *end = 0;
    char* line = c->head;
    char* nl = strstr(line, "\r\n");
    if (nl) *nl = 0;
    if (strncmp(line, "HTTP/", 5) != 0 || !strchr(line, ' ')) return fail(c, TH_IO, "%s did not answer with HTTP", c->host), 1;
    int status = atoi(strchr(line, ' ') + 1);
    // the bytes after the head belong to the body: put them back in front of c->in
    size_t extra = c->head_len - used;
    if (status < 200) {  // interim response: drop it, keep reading
      memmove(c->head, c->head + used, extra + 1);
      c->head_len = extra;
      continue;
    }
    c->status = status;
    // keep-alive: HTTP/1.1 unless it says Connection: close (an HTTP/1.0 answer ends with its connection)
    int v11 = strncmp(line, "HTTP/1.1", 8) == 0, closes = 0, keep_s = -1;
    // rewrite headers as "name: value\n", names lower-case; note the framing
    char* out = malloc(c->head_len + 1);
    size_t on = 0;
    c->left = -1;
    for (char* h = nl ? nl + 2 : NULL; h && *h;) {
      char* e = strstr(h, "\r\n");
      if (e) *e = 0;
      char* colon = strchr(h, ':');
      if (colon) {
        for (char* p = h; p < colon; p++) if (*p >= 'A' && *p <= 'Z') *p += 32;
        char* v = colon + 1;
        while (*v == ' ' || *v == '\t') v++;
        if (strncmp(h, "transfer-encoding", 17) == 0 && colon - h == 17 && strstr(v, "chunked")) c->chunked = 1;
        if (strncmp(h, "content-length", 14) == 0 && colon - h == 14) c->left = atoll(v);
        if (strncmp(h, "connection", 10) == 0 && colon - h == 10 && has_ci(v, "close")) closes = 1;
        if (strncmp(h, "keep-alive", 10) == 0 && colon - h == 10) {
          const char* t = strstr(v, "timeout=");
          if (t) keep_s = atoi(t + 8);
        }
        on += (size_t)sprintf(out + on, "%.*s: %s\n", (int)(colon - h), h, v);
      }
      h = e ? e + 2 : NULL;
    }
    if (c->chunked) c->left = 0;
    unsigned char* rest = (unsigned char*)c->head + used;
    if (extra > sizeof c->in) extra = sizeof c->in;  // cannot happen: head reads are at most sizeof c->in
    memcpy(c->in, rest, extra);
    c->at = 0, c->end = extra;
    free(c->head);
    c->head = out;
    c->head_len = on;
    if (!c->chunked && c->left == 0) c->body_eof = 1;
    if (c->status == 204 || c->status == 304) c->body_eof = 1;
    // a body that ends by its framing (not by the connection closing) leaves the connection usable: at most 4 s idle,
    // and a second less than the server's own Keep-Alive timeout when it gives one (timeout=1 or 0: not kept)
    c->keep_ms = keep_s >= 0 ? (keep_s - 1) * 1000 : 4000;
    if (c->keep_ms > 4000) c->keep_ms = 4000;
    c->keep = !c->no_keep && v11 && !closes && c->keep_ms > 0 && (c->chunked || c->left >= 0 || c->body_eof || c->resp_chunked == -1);
    c->state = S_BODY;
    return 1;
  }
}

// read into c->head until the end of the head (outgoing response or incoming request)
static int read_head(Conn* c) {
  for (;;) {
    unsigned char tmp[4096];
    int r = io_read(c, tmp, sizeof tmp);
    if (r == 0) return 0;
    if (r < 0) return -1;
    if (c->head_len + (size_t)r > 64 * 1024) return -2;
    c->head = realloc(c->head, c->head_len + (size_t)r + 1);
    memcpy(c->head + c->head_len, tmp, (size_t)r);
    c->head_len += (size_t)r;
    c->head[c->head_len] = 0;
    if (strstr(c->head, "\r\n\r\n")) return 1;
  }
}

// ── keep-alive for outgoing requests ──
// A response read to its end on a connection the server keeps open (HTTP/1.1, no Connection: close, a body that ends
// by its framing) leaves the connection here, for the next request to the same scheme, host and port: no TCP connect
// and no TLS handshake per model call. A kept connection waits at most 4 s (less when the server's Keep-Alive says so)
// and is looked at before it is used: one the server closed, or that has bytes nobody asked for, reads as readable and
// is dropped. A request whose reused connection closes before any byte of an answer is sent again, once, on a fresh
// connection (the server closed it idle and never read the request; browsers resend the same way). The pool is the
// process's own, like Node's global agent: a server worker keeps it across its requests (th_request_reset).
#define IDLE_MAX 64
static Conn* idle_pool[IDLE_MAX];
static int idle_n;

// the response is read to its end and nothing follows it; what is left of a body already here is read (a reader that
// stopped at its last event), but this never waits
static int finished(Conn* c) {
  if (!c->keep || c->incoming || c->state != S_BODY) return 0;
  unsigned char sink[4096];
  for (int i = 0; i < 16 && !c->body_eof; i++)
    if (read_body(c, sink, sizeof sink) <= 0 && !c->body_eof) return 0;
  if (!c->body_eof) return 0;
  if (c->chunked) {
    // the empty line after the last chunk (no trailers)
    if (c->end - c->at < 2) {
      memmove(c->in, c->in + c->at, c->end - c->at);
      c->end -= c->at, c->at = 0;
      int r = io_read(c, c->in + c->end, sizeof c->in - c->end);
      if (r <= 0) return 0;
      c->end += (size_t)r;
    }
    if (c->end - c->at != 2 || c->in[c->at] != '\r' || c->in[c->at + 1] != '\n') return 0;
    c->at = c->end;
  }
  if (c->at != c->end) return 0;
#ifdef TIN_TLS
  if (c->tls && c->ssl_ready && mbedtls_ssl_get_bytes_avail(&c->ssl) > 0) return 0;
#endif
  return 1;
}

static void pool_drop(int i) {
  drop_conn(idle_pool[i]);
  idle_pool[i] = idle_pool[--idle_n];
}

// keep c for the next request (1), or leave it to be closed (0)
static int pool_put(Conn* c) {
  if (!finished(c)) return 0;
  free(c->out), c->out = NULL, c->out_len = c->out_at = 0;
  free(c->head), c->head = NULL, c->head_len = 0;
  if (c->addrs) freeaddrinfo(c->addrs);
  c->addrs = c->next_addr = NULL;
  c->status = c->chunked = c->body_eof = c->resp_chunked = c->reused = c->keep = c->fail_code = 0;
  c->left = -1, c->at = c->end = 0, c->want = 0;
  c->idle_until = (int64_t)mono_ms() + c->keep_ms;
  if (idle_n == IDLE_MAX) {  // the one kept longest goes
    int old = 0;
    for (int i = 1; i < idle_n; i++) if (idle_pool[i]->idle_until < idle_pool[old]->idle_until) old = i;
    pool_drop(old);
  }
  idle_pool[idle_n++] = c;
  return 1;
}

// a kept connection to this scheme, host and port that is still open and quiet, or NULL
static Conn* pool_take(int tls, const char* host, const char* port) {
  int64_t now = (int64_t)mono_ms();
  for (int i = 0; i < idle_n;) {
    Conn* c = idle_pool[i];
    if (c->idle_until <= now) { pool_drop(i); continue; }
    if (c->tls != tls || strcmp(c->host, host) != 0 || strcmp(c->port, port) != 0) { i++; continue; }
    struct pollfd q = {c->fd, POLLIN, 0};
    if (poll(&q, 1, 0) != 0) { pool_drop(i); continue; }  // closed, reset, or sending what nobody asked for
    idle_pool[i] = idle_pool[--idle_n];
    return c;
  }
  return NULL;
}

// a reused connection closed before any answer: the same request on a fresh connection (1), or failed (0, S_FAIL)
static int retry_fresh(Conn* c) {
  c->reused = 0;
#ifdef TIN_TLS
  if (c->ssl_ready) mbedtls_ssl_free(&c->ssl), c->ssl_ready = 0;
#endif
  if (c->fd >= 0) close(c->fd), c->fd = -1;
  if (c->addrs) freeaddrinfo(c->addrs), c->addrs = NULL;
  struct addrinfo hints = {0};
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  th_wait_dns(c->host);
  if (getaddrinfo(c->host, c->port, &hints, &c->addrs)) { c->addrs = NULL; fail(c, TH_DNS, "cannot resolve host '%s'", c->host); return 0; }
  c->next_addr = c->addrs;
  c->out_at = 0, c->at = c->end = 0;
  free(c->head), c->head = NULL, c->head_len = 0;
  return start_connect(c) == 0;
}

// advance an outgoing request as far as it goes without blocking
static void step(Conn* c) {
  for (;;) {
    switch (c->state) {
      case S_CONNECT: {
        struct pollfd q = {c->fd, POLLOUT, 0};
        if (poll(&q, 1, 0) == 0) { c->want = POLLOUT; return; }
        int e = 0;
        socklen_t el = sizeof e;
        getsockopt(c->fd, SOL_SOCKET, SO_ERROR, &e, &el);
        if (e) {
          if (start_connect(c) < 0) return;  // next address, or refused
          continue;
        }
        if (c->tls) {
#ifdef TIN_TLS
          int t = tls_init();
          if (t == -2) { fail(c, TH_TLS, "no trusted root certificates found (set SSL_CERT_FILE to a PEM bundle)"); return; }
          if (t) { fail(c, TH_TLS, "TLS setup failed"); return; }
          mbedtls_ssl_init(&c->ssl);
          c->ssl_ready = 1;
          if (mbedtls_ssl_setup(&c->ssl, &conf) || mbedtls_ssl_set_hostname(&c->ssl, c->host)) { fail(c, TH_TLS, "TLS setup failed"); return; }
          mbedtls_ssl_set_bio(&c->ssl, &c->fd, net_send, net_recv, NULL);
          c->state = S_HANDSHAKE;
#else
          fail(c, TH_TLS, "this executable was built without TLS");
          return;
#endif
        } else c->state = S_SEND;
        continue;
      }
#ifdef TIN_TLS
      case S_HANDSHAKE: {
        int r = mbedtls_ssl_handshake(&c->ssl);
        if (r == MBEDTLS_ERR_SSL_WANT_READ) { c->want = POLLIN; return; }
        if (r == MBEDTLS_ERR_SSL_WANT_WRITE) { c->want = POLLOUT; return; }
        if (r) {
          char why[80];
          tls_why(c, why, sizeof why);
          if (*why) fail(c, TH_TLS, "TLS certificate for %s is not trusted: %s", c->host, why);
          else fail(c, TH_TLS, "TLS handshake with %s failed", c->host);
          return;
        }
        c->state = S_SEND;
        continue;
      }
#endif
      case S_SEND: {
        while (c->out_at < c->out_len) {
          int r = io_write(c, c->out + c->out_at, c->out_len - c->out_at);
          if (r == 0) return;
          if (r < 0) {
            if (c->reused) { if (retry_fresh(c)) break; return; }
            fail(c, TH_IO, "connection to %s failed while sending", c->host);
            return;
          }
          c->out_at += (size_t)r;
        }
        if (c->state != S_SEND) continue;  // sent again on a fresh connection
        c->state = S_HEAD;
        continue;
      }
      case S_HEAD: {
        int r = read_head(c);
        if (r == 0) return;
        if (r == -2) { fail(c, TH_TOO_BIG, "%s sent more than 64 KB of headers", c->host); return; }
        if (r < 0 && c->reused && c->head_len == 0) {
          if (retry_fresh(c)) continue;
          return;
        }
        if (r < 0) { fail(c, TH_IO, "%s closed the connection before answering", c->host); return; }
        parse_head(c);
        return;
      }
      default:
        return;
    }
  }
}

int th_http_request(const char* m, size_t ml, const char* u, size_t ul, const char* hd, size_t hl, const char* b, size_t bl) {
  if (stream_gone_now()) return err(TH_IO, "the client went away");
  char url[4096];
  if (ul >= sizeof url) return err(TH_INVALID, "invalid URL: longer than 4 KB");
  memcpy(url, u, ul);
  url[ul] = 0;
  int tls;
  const char* rest;
  if (strncasecmp(url, "https://", 8) == 0) tls = 1, rest = url + 8;
  else if (strncasecmp(url, "http://", 7) == 0) tls = 0, rest = url + 7;
  else if (strstr(url, "://")) return err(TH_INVALID, "unsupported URL scheme in '%s' (only http and https)", url);
  else return err(TH_INVALID, "invalid URL '%s'", url);
  const char* slash = strpbrk(rest, "/?#");
  const char* path = slash && *slash == '/' ? slash : "/";
  size_t hostport = slash ? (size_t)(slash - rest) : strlen(rest);
  const char* at = memchr(rest, '@', hostport);
  if (at) hostport -= (size_t)(at + 1 - rest), rest = at + 1;  // user:pass@ is not sent
  char host[256], port[8];
  const char* colon;
  size_t hlen;
  if (rest[0] == '[') {  // [v6]:port
    const char* close = memchr(rest, ']', hostport);
    if (!close) return err(TH_INVALID, "invalid URL '%s'", url);
    hlen = (size_t)(close - rest - 1);
    if (hlen >= sizeof host) return err(TH_INVALID, "invalid URL '%s'", url);
    memcpy(host, rest + 1, hlen);
    colon = close + 1 < rest + hostport && close[1] == ':' ? close + 1 : NULL;
  } else {
    colon = memchr(rest, ':', hostport);
    hlen = colon ? (size_t)(colon - rest) : hostport;
    if (hlen == 0 || hlen >= sizeof host) return err(TH_INVALID, "invalid URL '%s'", url);
    memcpy(host, rest, hlen);
  }
  host[hlen] = 0;
  if (colon && colon + 1 < rest + hostport) {
    size_t pl = (size_t)(rest + hostport - colon - 1);
    if (pl >= sizeof port) return err(TH_INVALID, "invalid URL '%s'", url);
    memcpy(port, colon + 1, pl);
    port[pl] = 0;
    for (size_t i = 0; i < pl; i++) if (port[i] < '0' || port[i] > '9') return err(TH_INVALID, "invalid URL '%s'", url);
    if (atoi(port) > 65535) return err(TH_INVALID, "invalid URL '%s'", url);
  } else strcpy(port, tls ? "443" : "80");
  int pn = atoi(port);
  for (int i = 0; bad_ports[i]; i++)
    if (bad_ports[i] == pn) return err(TH_DENIED, "port %d is blocked for fetch (%s)", pn, url);

  // a connection kept from an earlier request to the same place (keep-alive), else a new one
  Conn* kept = pool_take(tls, host, port);
  int h = put_conn(kept);
  if (h < 0) {
    if (kept) drop_conn(kept);
    return h;
  }
  Conn* c = get(h);
  if (kept) c->reused = 1;
  else {
    c->tls = tls;
    snprintf(c->host, sizeof c->host, "%s", host);
    snprintf(c->port, sizeof c->port, "%s", port);
    struct addrinfo hints = {0};
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    th_wait_dns(host);
    int g = getaddrinfo(host, port, &hints, &c->addrs);
    if (g) {
      c->addrs = NULL;
      conn_free(h);
      return err(TH_DNS, "cannot resolve host '%s'", host);
    }
    c->next_addr = c->addrs;
  }

  // the request bytes (HTTP/1.1 keeps the connection unless the request's own headers say Connection: close)
  size_t cap = 256 + strlen(path) + strlen(host) + hl * 2 + bl;
  c->out = malloc(cap);
  int n = snprintf((char*)c->out, cap, "%.*s %s HTTP/1.1\r\nHost: %s%s%s\r\nUser-Agent: tin\r\n",
                   (int)ml, m, path, host, colon ? ":" : "", colon ? port : "");
  int has_len = 0;
  for (size_t i = 0; i < hl;) {
    size_t j = i;
    while (j < hl && hd[j] != '\n') j++;
    if (j > i) {
      if (j - i >= 15 && strncasecmp(hd + i, "content-length:", 15) == 0) has_len = 1;
      if (j - i >= 11 && strncasecmp(hd + i, "connection:", 11) == 0) {
        char v[64];
        size_t vn = j - i - 11 < sizeof v - 1 ? j - i - 11 : sizeof v - 1;
        memcpy(v, hd + i + 11, vn), v[vn] = 0;
        if (has_ci(v, "close")) c->no_keep = 1;
      }
      memcpy(c->out + n, hd + i, j - i);
      n += (int)(j - i);
      c->out[n++] = '\r', c->out[n++] = '\n';
    }
    i = j + 1;
  }
  int bodyful = bl > 0 || (ml == 4 && strncasecmp(m, "POST", 4) == 0) || (ml == 3 && strncasecmp(m, "PUT", 3) == 0) || (ml == 5 && strncasecmp(m, "PATCH", 5) == 0);
  if (!has_len && bodyful) n += snprintf((char*)c->out + n, cap - (size_t)n, "Content-Length: %zu\r\n", bl);
  c->out[n++] = '\r', c->out[n++] = '\n';
  if (bl) memcpy(c->out + n, b, bl), n += (int)bl;
  c->out_len = (size_t)n;
  if (ml == 4 && strncasecmp(m, "HEAD", 4) == 0) c->body_eof = 1;  // set again after the head: keep a flag
  int head_only = c->body_eof;
  c->body_eof = 0;
  if (kept) {
    c->state = S_SEND;
    c->want = POLLOUT;
  } else if (start_connect(c) < 0) {
    int code = c->fail_code;
    conn_free(h);
    return err(code, "connection refused by %s:%s", host, port);
  }
  if (head_only) c->resp_chunked = -1;  // marker: HEAD request, no body
  step(c);
  return h;
}

int th_http_head(int h) {
  Conn* c = get(h);
  if (!c || c->incoming) return err(TH_INVALID, "not an outgoing request");
  step(c);
  if (c->state == S_FAIL) return err(c->fail_code, "%s", c->fail_msg);
  if (c->state < S_BODY) return 0;
  if (c->resp_chunked == -1) c->body_eof = 1;
  th_set_result(c->head, c->head_len);
  return c->status;
}

// ── tasks waiting on outgoing requests (wasi-shim/src/tasks.rs Wait::Io kinds 12, 13, through th_tcp_try) ──
// With other tasks to run, a task does not wait inside http_head / http_read: it pauses, and the shim's scheduler asks
// here again after th_hub_wait, which polls the sockets of the requests tasks wait on with every other socket. So 16
// tasks asking agents (or fetching) wait for their answers at the same time, as on the JS host.

// h once the head is in (or the request failed: the call says why), kind 12; or once a body read would not wait (bytes
// here or on the socket, the end, a failure), kind 13; else TCP_LATER, and the socket is polled until then
static int http_try(int kind, int h) {
  Conn* c = get(h);
  if (!c || c->incoming) return h;
  step(c);
  if (c->state == S_FAIL) return h;
  if (c->state >= S_BODY) {
    if (kind == 12 || c->state != S_BODY || c->body_eof || buffered(c) || c->fd < 0) return h;
    struct pollfd q = {c->fd, c->want ? c->want : POLLIN, 0};
    if (poll(&q, 1, 0) > 0) return h;
  }
  c->awaited = 1;
  return -2;  // TCP_LATER (src/native/tcp.c)
}
// for th_hub_wait: the sockets tasks wait on (each asked again by the scheduler before every wait)
static int http_count_fds(void) {
  int n = 0;
  for (int i = 0; i < MAX_CONNS; i++) n += conns[i] && conns[i]->awaited;
  return n;
}
static int http_pollfds(struct pollfd* q, int* who, int m) {
  for (int i = 0; i < MAX_CONNS; i++) {
    Conn* c = conns[i];
    if (!c || !c->awaited) continue;
    c->awaited = 0;
    if (c->fd < 0) continue;
    q[m].fd = c->fd, q[m].events = c->want ? c->want : POLLIN, q[m].revents = 0, who[m++] = -2;
  }
  return m;
}

// body bytes with the framing removed: n > 0, 0 would block, TH_END, < -1 error
static int read_body(Conn* c, unsigned char* p, size_t cap) {
  if (c->body_eof) return TH_END;
  if (cap == 0) return 0;
  if (c->chunked && c->left == 0) {
    // chunk size line: "\r\n" after the previous chunk, then "<hex>[;ext]\r\n"
    char line[64];
    size_t ln = 0;
    for (;;) {
      int f = fill(c);
      if (f == 0) return 0;  // may lose a partial line: keep it by not consuming until complete
      if (f < 0) return TH_IO;
      // scan for a full line in the buffer without consuming a partial one
      unsigned char* nl = memchr(c->in + c->at, '\n', c->end - c->at);
      if (!nl) {
        if (c->end - c->at > 60) return TH_IO;
        // move the partial line to the front and read more
        memmove(c->in, c->in + c->at, c->end - c->at);
        c->end -= c->at, c->at = 0;
        int r = io_read(c, c->in + c->end, sizeof c->in - c->end);
        if (r == 0) return 0;
        if (r < 0) return TH_IO;
        c->end += (size_t)r;
        continue;
      }
      ln = (size_t)(nl - (c->in + c->at));
      if (ln >= sizeof line) return TH_IO;
      memcpy(line, c->in + c->at, ln);
      line[ln] = 0;
      c->at += ln + 1;
      if (ln == 0 || (ln == 1 && line[0] == '\r')) continue;  // the CRLF that ends the previous chunk
      break;
    }
    // hex digits, then nothing, a CR or ;extensions: "ZZ" or "-1" is not 0, it is a broken body
    size_t hx = 0;
    while (hx < ln && isxdigit((unsigned char)line[hx])) hx++;
    if (hx == 0 || hx > 15 || (hx < ln && line[hx] != '\r' && line[hx] != ';' && line[hx] != ' ' && line[hx] != '\t')) return TH_IO;
    c->left = strtoll(line, NULL, 16);
    if (c->left == 0) { c->body_eof = 1; return TH_END; }
  }
  int f = fill(c);
  if (f == 0) return 0;
  if (f == TH_END) {
    if (c->left > 0 || c->chunked) return TH_IO;
    c->body_eof = 1;
    return TH_END;
  }
  if (f < 0) return TH_IO;
  size_t n = c->end - c->at;
  if (n > cap) n = cap;
  if (c->left >= 0 && (long long)n > c->left) n = (size_t)c->left;
  memcpy(p, c->in + c->at, n);
  c->at += n;
  if (c->left >= 0) {
    c->left -= (long long)n;
    if (c->left == 0 && !c->chunked) c->body_eof = 1;
  }
  return (int)n;
}

int th_body_read(int h, unsigned char* p, size_t cap) {
  if (h == TH_STDIN) return th_stdin_read(p, cap);
  Conn* c = get(h);
  if (!c) return err(TH_INVALID, "no such handle %d", h);
  if (!c->incoming) {
    step(c);
    if (c->state == S_FAIL) return err(c->fail_code, "%s", c->fail_msg);
    if (c->state < S_BODY) return 0;
  }
  int r = read_body(c, p, cap);
  // the client of an agent's WebSocket left: its conversation is over, as for an event stream's (abi.c end_if_gone ends
  // the request at its next model call or wait, so a question asked for nobody costs nothing)
  if (c->incoming && c->state == S_WS && (r == TH_END || r == TH_IO)) client_gone = 1;
  if (r == TH_IO) return err(TH_IO, "the connection to %s closed before the body was complete", c->incoming ? "the client" : c->host);
  return r;
}

// ── park ────────────────────────────────────────────────────────────────────

static int ready_now(int h) {
  if (h == TH_STDIN) return stdin_eof;
  Conn* c = get(h);
  if (!c) return 1;  // a closed handle is "ready": the next call reports it
  if (!c->incoming) step(c);
  if (c->state == S_FAIL || c->state == S_DONE || c->state == S_IN_RESP) return 1;
  if (!c->incoming && c->state == S_HEAD) return 0;
  if (c->state == S_BODY || c->state == S_IN_BODY || c->state == S_WS) return c->body_eof || buffered(c);
  return 0;
}

int th_park(const int32_t* hs, size_t n, int64_t deadline_ns) {
  for (;;) {
    if (stream_gone_now()) return -1;
    for (size_t i = 0; i < n; i++)
      if (ready_now(hs[i])) return (int)i;
    struct pollfd q[65];
    size_t qn = n < 64 ? n : 64;
    for (size_t i = 0; i < qn; i++) {
      Conn* c = get(hs[i]);
      q[i].fd = hs[i] == TH_STDIN ? 0 : c ? c->fd : -1;
      q[i].events = hs[i] == TH_STDIN ? POLLIN : c ? (c->want ? c->want : POLLIN) : 0;
      if (c && c->state == S_IN_RESP) q[i].events = POLLOUT;
      q[i].revents = 0;
    }
    // while an event stream is answered, whatever this waits for, its client leaving ends the wait (and the request)
    Conn* sc = get(stream_h);
    size_t watch = qn;
    if (sc && sc->stream == 1 && sc->fd >= 0) q[qn++] = (struct pollfd){sc->fd, POLLIN, 0};
    int timeout = -1;
    if (deadline_ns >= 0) {
      // a deadline already past still looks once: what the kernel has for these handles (a poll without waiting)
      int64_t left = deadline_ns - th_clock_mono_ns();
      timeout = left <= 0 ? 0 : (int)((left + 999999) / 1000000);
    }
    int r = th_wait_poll(q, (nfds_t)qn, timeout);
    if (r < 0 && errno != EINTR) return -1;
    if (watch < qn && q[watch].revents) {
      if (stream_left(sc, q[watch].revents)) {
        client_gone = 1;
        return -1;
      }
      qn = watch;
    }
    if (r == 0 && deadline_ns >= 0 && th_clock_mono_ns() >= deadline_ns) return -1;
    for (size_t i = 0; i < qn; i++)
      if (q[i].revents) {
        if (hs[i] == TH_STDIN) return (int)i;
        Conn* c = get(hs[i]);
        if (!c || c->incoming || c->state >= S_BODY) return (int)i;  // body readable / writable
        step(c);  // connect/handshake/send/head progressed: ready only when the head is in
        if (c->state >= S_BODY) return (int)i;
      }
  }
}

// ── incoming requests (server) ──────────────────────────────────────────────

int th_serve_head(int h) {
  Conn* c = get(h);
  if (!c || !c->incoming) return err(TH_INVALID, "not an incoming request");
  return th_set_result(c->head, c->head_len);
}

static const char* reason(int s) {
  switch (s) {
    case 200: return "OK"; case 201: return "Created"; case 202: return "Accepted"; case 204: return "No Content";
    case 301: return "Moved Permanently"; case 302: return "Found"; case 303: return "See Other"; case 304: return "Not Modified";
    case 307: return "Temporary Redirect"; case 308: return "Permanent Redirect";
    case 400: return "Bad Request"; case 401: return "Unauthorized"; case 403: return "Forbidden"; case 404: return "Not Found";
    case 405: return "Method Not Allowed"; case 409: return "Conflict"; case 413: return "Content Too Large"; case 415: return "Unsupported Media Type";
    case 422: return "Unprocessable Content"; case 429: return "Too Many Requests";
    case 500: return "Internal Server Error"; case 501: return "Not Implemented"; case 502: return "Bad Gateway"; case 503: return "Service Unavailable";
    case 504: return "Gateway Timeout";
    default: return "";
  }
}

static int write_all_blocking(Conn* c, const unsigned char* p, size_t n) {
  while (n) {
    int r = io_write(c, p, n);
    if (r < 0) return TH_IO;
    if (r == 0) {
      th_wait_begin();  // a client that reads slowly
      struct pollfd q = {c->fd, POLLOUT, 0};
      poll(&q, 1, 30000);
      continue;
    }
    p += r, n -= (size_t)r;
  }
  return 0;
}

// A response is held (Conn.ob) until it is whole, then leaves in one write framed by its length: a hello answer is one
// segment, not a head, a chunk and a last chunk, each waiting on the client's ACK of the one before (Nagle). Past
// HOLD_MAX it goes out as it is written, chunked (unless the program gave a Content-Length). An event stream is
// never held: each event leaves when it is written.
#define HOLD_MAX (64 * 1024)

static int write_iov(Conn* c, struct iovec* v, int k) {
  while (k > 0) {
    ssize_t r = writev(c->fd, v, k);
    if (r < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) {
        th_wait_begin();  // a client that reads slowly
        struct pollfd q = {c->fd, POLLOUT, 0};
        poll(&q, 1, 30000);
        continue;
      }
      return TH_IO;
    }
    while (k > 0 && (size_t)r >= v->iov_len) r -= (ssize_t)v->iov_len, v++, k--;
    if (k > 0) v->iov_base = (char*)v->iov_base + r, v->iov_len -= (size_t)r;
  }
  return 0;
}

// the head as it goes out at once: its framing (the Content-Length given, else chunked) and Connection; b has room
static int head_now(Conn* c, int h, char* b, int n, size_t cap, int status, long long declared, int events) {
  c->resp_left = declared;
  c->resp_chunked = declared < 0 && status != 204 && status != 304;
  // keep the connection only when this response's end is unambiguous and the request was read to its end
  int nobody = c->is_head || status == 204 || status == 304;
  if (nobody) c->resp_left = 0;
  // (a HEAD response has no body, but its framing here may say chunked: one request per connection)
  c->ka_resp = serve_keepalive && c->ka && !c->is_head && c->body_eof && (c->resp_chunked || c->resp_left >= 0 || nobody) && status >= 200;
  n += snprintf(b + n, cap - (size_t)n, "%sConnection: %s\r\n\r\n", c->resp_chunked ? "Transfer-Encoding: chunked\r\n" : "", c->ka_resp ? "keep-alive" : "close");
  // an event stream (text/event-stream) goes out as it is written: no Nagle delay on its small writes, and its client
  // is watched while the request waits (th_park), so one that leaves ends the request (abi.c). Its body is chunked
  // like any body without a length, not delimited by closing the connection: the client can tell a whole stream (the
  // last chunk) from one cut short, and a worker keeps the connection for the next request once the stream ends.
  if (events && c->resp_chunked) {
    c->stream = 1;
    stream_h = h;
  }
  int r = write_all_blocking(c, (unsigned char*)b, (size_t)n);
  if (r && c->stream) client_gone = 1;
  return r ? err(TH_IO, "the client went away") : 0;
}

int th_resp_start(int h, int status, const char* headers, size_t len) {
  Conn* c = get(h);
  if (!c || !c->incoming) return err(TH_INVALID, "not an incoming request");
  if (c->resp_started) return err(TH_INVALID, "the response has already started");
  if (status < 100 || status > 599) return err(TH_INVALID, "bad status %d", status);
  size_t cap = len * 2 + 200;
  char* b = malloc(cap);
  int n = snprintf(b, cap, "HTTP/1.1 %d %s\r\n", status, reason(status));
  int events = 0;
  long long declared = -1;
  for (size_t i = 0; i < len;) {
    size_t j = i;
    while (j < len && headers[j] != '\n') j++;
    if (j > i) {
      if (j - i >= 15 && strncasecmp(headers + i, "content-length:", 15) == 0) declared = atoll(headers + i + 15);
      if (j - i >= 13 && strncasecmp(headers + i, "content-type:", 13) == 0) {
        size_t v = i + 13;
        while (v < j && headers[v] == ' ') v++;
        events = j - v >= 17 && strncasecmp(headers + v, "text/event-stream", 17) == 0;
      }
      memcpy(b + n, headers + i, j - i);
      n += (int)(j - i);
      b[n++] = '\r', b[n++] = '\n';
    }
    i = j + 1;
  }
  c->resp_started = 1;
  c->state = S_IN_RESP;
  if (!events) {
    c->held = 1, c->ob = (unsigned char*)b, c->ob_len = c->ob_head = (size_t)n, c->ob_cap = cap;
    c->ob_body = 0, c->ob_declared = declared, c->ob_status = status;
    return 0;
  }
  int r = head_now(c, h, b, n, cap, status, declared, events);
  free(b);
  return r;
}

// a body's bytes as they go out now: a chunk (size line, bytes, CRLF; one write when small, so one segment), or as
// they are under a Content-Length
static int body_now(Conn* c, const unsigned char* p, size_t n) {
  if (c->resp_chunked) {
    unsigned char one[16384 + 32];
    int k = snprintf((char*)one, 24, "%zx\r\n", n);
    int bad;
    if (n <= 16384) {
      memcpy(one + k, p, n);
      memcpy(one + k + n, "\r\n", 2);
      bad = write_all_blocking(c, one, (size_t)k + n + 2);
    } else bad = write_all_blocking(c, one, (size_t)k) || write_all_blocking(c, p, n) || write_all_blocking(c, (const unsigned char*)"\r\n", 2);
    if (bad) {
      if (c->stream) client_gone = 1;
      return err(TH_IO, "the client went away");
    }
  } else {
    if (c->resp_left >= 0) c->resp_left -= (long long)n;  // past the declared length: the connection is not kept
    if (write_all_blocking(c, p, n)) { c->ka_resp = 0; return err(TH_IO, "the client went away"); }
  }
  return (int)n;
}

// a held response that outgrew HOLD_MAX: its head now, then what it held of the body, and the rest as it comes
static int ob_release(Conn* c, int h) {
  unsigned char* ob = c->ob;
  size_t head = c->ob_head, body = c->ob_len - c->ob_head;
  c->held = 0, c->ob = NULL, c->ob_len = c->ob_cap = c->ob_head = 0;
  char* b = malloc(head + 128);
  memcpy(b, ob, head);
  int r = head_now(c, h, b, (int)head, head + 128, c->ob_status, c->ob_declared, 0);
  free(b);
  if (!r && body) r = body_now(c, ob + head, body) < 0 ? TH_IO : 0;
  free(ob);
  return r;
}

// A WebSocket upgrade (RFC 6455 4.2.2): "101 Switching Protocols" with the given headers, then the connection carries
// raw bytes both ways (body_read until the client closes, body_write unframed); the frames are the shim's
// (wasi-shim/src/ws.rs), so no frame parsing happens in C
int th_upgrade(int h, const char* headers, size_t len) {
  Conn* c = get(h);
  if (!c || !c->incoming) return err(TH_INVALID, "not an incoming request");
  if (c->resp_started) return err(TH_INVALID, "the response has already started");
  size_t cap = len * 2 + 64;
  char* b = malloc(cap);
  int n = snprintf(b, cap, "HTTP/1.1 101 Switching Protocols\r\n");
  for (size_t i = 0; i < len;) {
    size_t j = i;
    while (j < len && headers[j] != '\n') j++;
    if (j > i) {
      memcpy(b + n, headers + i, j - i);
      n += (int)(j - i);
      b[n++] = '\r', b[n++] = '\n';
    }
    i = j + 1;
  }
  b[n++] = '\r', b[n++] = '\n';
  int r = write_all_blocking(c, (unsigned char*)b, (size_t)n);
  free(b);
  c->resp_started = 1;
  c->resp_chunked = 0;
  c->chunked = 0;
  c->left = -1;  // the rest of the connection
  c->body_eof = 0;
  c->state = S_WS;  // read and written both ways from now on
  return r ? err(TH_IO, "the client went away") : 0;
}

int th_body_write(int h, const unsigned char* p, size_t n) {
  Conn* c = get(h);
  if (!c || !c->incoming || !c->resp_started) return err(TH_INVALID, "body_write needs resp_start first");
  if (n == 0) return 0;
  if (c->held) {
    c->ob_body += (long long)n;
    // no body goes out for a HEAD (its length is counted: the Content-Length a GET would get), a 204 or a 304
    if (c->is_head || c->ob_status == 204 || c->ob_status == 304) return (int)n;
    if (c->ob_len - c->ob_head + n <= HOLD_MAX) {
      if (c->ob_len + n > c->ob_cap) {
        size_t cap = c->ob_cap * 2 > c->ob_len + n ? c->ob_cap * 2 : c->ob_len + n;
        unsigned char* grown = realloc(c->ob, cap);
        if (!grown) return err(TH_IO, "out of memory holding a response");
        c->ob = grown, c->ob_cap = cap;
      }
      memcpy(c->ob + c->ob_len, p, n);
      c->ob_len += n;
      return (int)n;
    }
    int r = ob_release(c, h);
    if (r) return r;
  }
  return body_now(c, p, n);
}

// A server request trapped (abi.c run): its connection is not kept for the next request. An event stream it was
// answering ends with the error event tin serve sends for it, {"message": why}, then its last chunk (th_close).
// a trap that came through a signal (abi.c run): this worker serves no further request, a fresh one takes its place
static int retire_now;
void th_retire(void) { retire_now = 1; }

// what the trap was, for the 500 a request that trapped before it answered gets (th_close)
static char trap_why[256];

void th_request_trap(const char* why) {
  request_trapped = 1;
  snprintf(trap_why, sizeof trap_why, "%s", why);
  Conn* c = get(stream_h);
  if (!c || client_gone || !c->resp_chunked) return;
  char ev[512];
  size_t n = (size_t)snprintf(ev, sizeof ev, "event: error\ndata: {\"message\":\"");
  for (const char* w = why; *w && n < sizeof ev - 16; w++) {
    unsigned char ch = (unsigned char)*w;
    if (ch == '"' || ch == '\\') ev[n++] = '\\', ev[n++] = (char)ch;
    else if (ch < 0x20) n += (size_t)snprintf(ev + n, 7, "\\u%04x", ch);
    else ev[n++] = (char)ch;
  }
  memcpy(ev + n, "\"}\n\n", 4);
  th_body_write(stream_h, (const unsigned char*)ev, n + 4);
}

int th_close(int h) {
  Conn* c = get(h);
  if (!c) return 0;
  if (h == stream_h) stream_h = -1;
  if (c->incoming) {
    if (!c->resp_started && request_trapped) {
      // it trapped before it answered (a stack overflow): 500 with the trap's words, the JSON problem tin serve gives
      static const char ct[] = "content-type: application/json; charset=utf-8\n";
      char body[600];
      size_t n = (size_t)snprintf(body, sizeof body, "{\n  \"error\": \"");
      for (const char* w = trap_why; *w && n < sizeof body - 16; w++) {
        if (*w == '"' || *w == '\\') body[n++] = '\\';
        body[n++] = *w;
      }
      memcpy(body + n, "\"\n}\n", 4);
      th_resp_start(h, 500, ct, sizeof ct - 1);
      th_body_write(h, (const unsigned char*)body, n + 4);
    }
    if (!c->resp_started) th_resp_start(h, 204, "", 0);
    if (c->held) {
      // the whole response in one write: its head, the framing (its length, unless the program gave one), the body
      int st = c->ob_status, nobody = st == 204 || st == 304;
      // a Content-Length the program gave that is not what it wrote: the connection is not kept (as when it streamed)
      int whole = nobody || c->ob_declared < 0 || c->ob_declared == c->ob_body;
      int keep = serve_keepalive && c->ka && c->body_eof && st >= 200 && whole && !request_trapped && kept_fd < 0;
      char tail[96];
      // (a HEAD's body is never sent, so its length goes only when the program wrote one: the router writes none)
      // (written by hand: snprintf was a few percent of a hello request)
      int tn = 0;
      if (!(nobody || c->ob_declared >= 0 || (c->is_head && !c->ob_body))) {
        memcpy(tail, "Content-Length: ", 16);
        tn = 16;
        char d[24];
        int dn = 0;
        long long v = c->ob_body;
        do d[dn++] = (char)('0' + v % 10), v /= 10; while (v > 0);
        while (dn) tail[tn++] = d[--dn];
        tail[tn++] = '\r', tail[tn++] = '\n';
      }
      static const char ka[] = "Connection: keep-alive\r\n\r\n", cl[] = "Connection: close\r\n\r\n";
      if (keep) memcpy(tail + tn, ka, sizeof ka - 1), tn += (int)sizeof ka - 1;
      else memcpy(tail + tn, cl, sizeof cl - 1), tn += (int)sizeof cl - 1;
      struct iovec v[3] = {{c->ob, c->ob_head}, {tail, (size_t)tn}, {c->ob + c->ob_head, c->ob_len - c->ob_head}};
      int bad = write_iov(c, v, v[2].iov_len ? 3 : 2);
      free(c->ob);
      c->ob = NULL, c->held = 0;
      if (keep && !bad) {
        kept_n = c->end - c->at;
        memcpy(kept_in, c->in + c->at, kept_n);
        kept_fd = c->fd;
        c->fd = -1;
      } else shutdown(c->fd, SHUT_WR);
      conn_free(h);
      return 0;
    }
    int bad = c->resp_chunked && write_all_blocking(c, (const unsigned char*)"0\r\n\r\n", 5);
    if (c->ka_resp && !bad && !request_trapped && c->state == S_IN_RESP && (c->resp_chunked || c->resp_left == 0) && kept_fd < 0) {
      // the response is whole: the connection waits for the next request (serve_workers)
      kept_n = c->end - c->at;
      memcpy(kept_in, c->in + c->at, kept_n);
      kept_fd = c->fd;
      c->fd = -1;
    } else shutdown(c->fd, SHUT_WR);
  } else if (pool_put(c)) {
    conns[h - 2] = NULL;  // kept for the next request to the same place
    return 0;
  }
  conn_free(h);
  return 0;
}

// ── server loop ─────────────────────────────────────────────────────────────

// does s contain w, any case (strcasestr is not in C99 / glibc without _GNU_SOURCE)
static int has_ci(const char* s, const char* w) {
  size_t n = strlen(w);
  for (; *s; s++) if (strncasecmp(s, w, n) == 0) return 1;
  return 0;
}

// the whole request head must arrive within head_ms of its first wait (a slow-headers client is cut off)
static int64_t head_ms = 30000;
// A head that is not HTTP/1.1 as RFC 9112 reads it: say so (400, or 431 for a head over 64 KiB), stop sending, and
// read what the client still sends for a moment, so it sees the answer instead of a reset. Then the caller closes.
// Two parsers that read one request differently is how requests are smuggled: Content-Length with Transfer-Encoding,
// two lengths, a folded or nameless header line all get this answer, as Node's parser (tin serve on Node) gives them.
static int reject_head(Conn* c, int h, int code, const char* why) {
  char body[200], b[512];
  int bn = snprintf(body, sizeof body, "{\"error\": \"%s\"}", why);
  int n = snprintf(b, sizeof b, "HTTP/1.1 %d %s\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
                   code, code == 431 ? "Request Header Fields Too Large" : "Bad Request", bn, body);
  write_all_blocking(c, (const unsigned char*)b, (size_t)n);
  shutdown(c->fd, SHUT_WR);
  int64_t end = th_clock_mono_ns() + 200000000ll;
  unsigned char sink[4096];
  th_wait_begin();
  for (int64_t left; (left = end - th_clock_mono_ns()) > 0;) {
    struct pollfd q = {c->fd, POLLIN, 0};
    if (poll(&q, 1, (int)(left / 1000000) + 1) <= 0) break;
    if (read(c->fd, sink, sizeof sink) <= 0) break;
  }
  c->fd = -1;
  conn_free(h);
  return -1;
}

// the offset of the CRLF CRLF that ends a head in c->head, or -1
static long head_end(Conn* c) {
  if (!c->head) return -1;
  for (size_t i = 0; i + 3 < c->head_len; i++)
    if (c->head[i] == '\r' && c->head[i + 1] == '\n' && c->head[i + 2] == '\r' && c->head[i + 3] == '\n') return (long)i;
  return -1;
}

static int all_digits(const char* v, size_t n) {
  if (n == 0 || n > 18) return 0;
  for (size_t i = 0; i < n; i++) if (v[i] < '0' || v[i] > '9') return 0;
  return 1;
}

static int accept_request_pre(int fd, const unsigned char* pre, size_t pre_n) {
  int h = new_conn();
  if (h < 0) return h;
  Conn* c = get(h);
  c->fd = fd;
  c->incoming = 1;
  memcpy(c->host, "client", 7);
  if (pre_n) {  // the bytes of this request that came with the previous one on a kept connection
    c->head = malloc(pre_n + 1);
    memcpy(c->head, pre, pre_n);
    c->head_len = pre_n;
    c->head[pre_n] = 0;
  }
  int64_t deadline = 0;  // set at the first wait (a head that came whole needs no clock)
  for (;;) {
    // where the head ends (bytes, not a C string: a NUL must not hide it); what follows is the body's
    long he = head_end(c);
    if (he >= 0) {
      if (memchr(c->head, 0, (size_t)he)) return reject_head(c, h, 400, "a NUL byte in the request head");
      break;
    }
    if (c->head_len > 64 * 1024) return reject_head(c, h, 431, "the request head is over 64 KiB");
    if (c->head && memchr(c->head, 0, c->head_len)) return reject_head(c, h, 400, "a NUL byte in the request head");
    if (c->head && strstr(c->head, "\n\n")) return reject_head(c, h, 400, "lines of a request head end with CRLF");
    int r = read_head(c);
    if (r == 1) continue;  // the checks above: a whole head, or one to refuse
    // all that came so far, and a head to refuse now (a NUL, bare LF lines) instead of waiting out head_ms
    if (r == 0 && c->head && (memchr(c->head, 0, c->head_len) || strstr(c->head, "\n\n"))) continue;
    if (r == -2) return reject_head(c, h, 431, "the request head is over 64 KiB");
    if (r < 0) { c->fd = -1; conn_free(h); return -1; }
    if (!deadline) deadline = th_clock_mono_ns() + head_ms * 1000000;
    int64_t left = deadline - th_clock_mono_ns();
    if (left <= 0) { c->fd = -1; conn_free(h); return -1; }
    th_wait_begin();  // the rest of the head is still on its way
    struct pollfd q = {fd, POLLIN, 0};
    poll(&q, 1, (int)(left / 1000000) + 1);
  }
  // request line "METHOD /path HTTP/1.1" → "METHOD /path\n"; headers as "name: value\n"
  char* end = strstr(c->head, "\r\n\r\n");
  size_t used = (size_t)(end - c->head) + 4, extra = c->head_len - used;
  *end = 0;
  char* out = malloc(c->head_len + 2);
  size_t on = 0;
  char* line = c->head;
  char* nl = strstr(line, "\r\n");
  if (nl) *nl = 0;
  char* sp = strrchr(line, ' ');
  c->ka = sp && strcmp(sp, " HTTP/1.1") == 0;  // HTTP/1.0 and older: one request per connection
  c->is_head = strncmp(line, "HEAD ", 5) == 0;
  if (sp && strncmp(sp, " HTTP/", 6) == 0) *sp = 0;
  // (copied, not printed: sprintf was ~4% of a hello request)
  size_t ln = strlen(line);
  memcpy(out, line, ln);
  out[ln] = '\n', out[ln + 1] = 0;
  on += ln + 1;
  c->left = 0;
  int has_te = 0;
  long long cl = -1;
  for (char* hh = nl ? nl + 2 : NULL; hh && *hh;) {
    char* e = strstr(hh, "\r\n");
    if (e) *e = 0;
    char* colon = strchr(hh, ':');
    if (*hh == ' ' || *hh == '\t') { free(out); return reject_head(c, h, 400, "a folded header line (obs-fold)"); }
    if (!colon || colon == hh) { free(out); return reject_head(c, h, 400, "a header line without a name and a colon"); }
    if (colon[-1] == ' ' || colon[-1] == '\t') { free(out); return reject_head(c, h, 400, "space before the colon of a header"); }
    if (colon) {
      for (char* p = hh; p < colon; p++) if (*p >= 'A' && *p <= 'Z') *p += 32;
      char* v = colon + 1;
      while (*v == ' ' || *v == '\t') v++;
      size_t vn = strlen(v);
      while (vn && (v[vn - 1] == ' ' || v[vn - 1] == '\t')) vn--;
      if (colon - hh == 17 && strncmp(hh, "transfer-encoding", 17) == 0) {
        // only chunked, and only once: a coding Tin does not undo would hand the program bytes it cannot read
        if (has_te || vn != 7 || strncasecmp(v, "chunked", 7) != 0) { free(out); return reject_head(c, h, 400, "Transfer-Encoding other than chunked"); }
        has_te = 1, c->chunked = 1;
      }
      if (colon - hh == 14 && strncmp(hh, "content-length", 14) == 0) {
        if (!all_digits(v, vn)) { free(out); return reject_head(c, h, 400, "Content-Length is not a number"); }
        long long n = atoll(v);
        if (cl >= 0 && n != cl) { free(out); return reject_head(c, h, 400, "two different Content-Length headers"); }
        cl = n, c->left = n;
      }
      if (colon - hh == 10 && strncmp(hh, "connection", 10) == 0 && (has_ci(v, "close") || has_ci(v, "upgrade"))) c->ka = 0;
      if (colon - hh == 7 && strncmp(hh, "upgrade", 7) == 0) c->ka = 0;
      if (colon - hh == 6 && strncmp(hh, "expect", 6) == 0 && strncasecmp(v, "100-continue", 12) == 0)
        write_all_blocking(c, (const unsigned char*)"HTTP/1.1 100 Continue\r\n\r\n", 25);
      size_t nn = (size_t)(colon - hh), all = strlen(v);  // the value as received, up to its line's end
      memcpy(out + on, hh, nn);
      out[on + nn] = ':', out[on + nn + 1] = ' ';
      memcpy(out + on + nn + 2, v, all);
      out[on + nn + 2 + all] = '\n';
      on += nn + 3 + all;
      out[on] = 0;
    }
    hh = e ? e + 2 : NULL;
  }
  if (has_te && cl >= 0) { free(out); return reject_head(c, h, 400, "both Content-Length and Transfer-Encoding"); }
  if (c->chunked) c->left = 0, c->ka = 0;  // its trailers are not read: one request per connection
  else if (c->left == 0) c->body_eof = 1;
  memcpy(c->in, c->head + used, extra < sizeof c->in ? extra : sizeof c->in);
  c->at = 0, c->end = extra;
  free(c->head);
  c->head = out;
  c->head_len = on;
  c->state = S_IN_BODY;
  return h;
}

static void hub_start(int listen_fd);
static void hub_check(int client_fd);
static int hub_in_worker;  // hub.c: a worker reaches the hub at the path the supervisor shares

// ── server workers ──────────────────────────────────────────────────────────
// Each request still runs in a FRESH instance (new globals and table, a linear memory as a new one holds it: abi.c handle
// recycles the worker's mapping zeroed, src/native/wasm-rt-mem.c), so nothing a request does in Tin reaches the next
// one. What used to be a fork per connection (~0.9 ms on macOS, ~93% of a hello request) is now a pool of long-lived worker processes on the one listening socket. Between two requests a worker drops what
// the request left in the host (th_request_reset: connections, child-process pipes, sqlite, robot worlds), as the
// exit of the per-connection process did. A worker that dies (a crash in C) is replaced; when every worker is busy
// (a slow or stuck request), the supervisor starts another, up to TIN_SERVE_MAX, so one stuck request never stops
// the server — what the fork per connection gave. Extra workers leave after 5 s idle. TIN_SERVE_PROCS = base workers
// (default: cores; multiplexing workers, worker_mux, the default: a quarter of the cores, at least 2). A worker is
// recycled after TIN_SERVE_RECYCLE requests (default 100000; multiplexing, 1000000), so a host-side leak stays bounded.
// "Busy", for a multiplexing worker, is waiting or running long (it takes new connections between requests anyway).

// sqlite.c and robot.c define these; a host built without them (tests/native-tinhost.test.ts) has nothing to reset
__attribute__((weak)) void th_sqlite_reset(void) {}
__attribute__((weak)) void th_robot_reset(void) {}
// a build without robots: an e-stop over the mesh has no world to hold (src/native/robot.c th_robot_latch)
__attribute__((weak)) void th_robot_latch(int h) { (void)h; }
__attribute__((weak)) void th_robot_unlatch(int h) { (void)h; }
static void th_tcp_reset(void);
// std/mesh in a server (src/native/mesh_ipc.c): its one mesh process. A server that does not use the mesh has none.
__attribute__((weak)) void th_mesh_serve_begin(int listen_fd) { (void)listen_fd; }
__attribute__((weak)) void th_mesh_serve_check(void) {}
__attribute__((weak)) void th_mesh_serve_end(void) {}
__attribute__((weak)) void th_mesh_reset(void) {}

void th_request_reset(void) {
  th_mesh_reset();  // first: an e-stop for a robot of this request must not reach the world of the next one
  for (int i = 0; i < MAX_CONNS; i++) if (conns[i]) conn_free(i + 2);
  stream_h = -1;
  client_gone = 0;
  for (int i = 0; i < procs_n; i++) {
    Proc* p = &procs_tab[i];
    // a bridge (import py / js) stays for the worker's next request: its externs were checked once
    if (!p->used || p->bridge) continue;
    proc_drop(p);
  }
  th_tcp_reset();
  th_sqlite_reset();
  th_robot_reset();
  if (res) memset(res, 0, res_len);
  res_len = 0;    // the last host result is the request's own: the next instance cannot read it
  stdin_eof = 0;  // as a fresh process saw it
  fflush(stdout);  // (the host opens no other stream it writes to)
  fflush(stderr);
}

#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/ioctl.h>
#define MAX_WORKERS 256
static volatile int* worker_busy;
static void (*serve_handle)(int req);

static pid_t supervisor;
static long ka_idle_ms = 5000, ka_max = 1000;

// ── where workers take connections ──────────────────────────────────────────
// macOS holds at most kern.ipc.somaxconn (128) connections in a listen queue and resets the rest, so a burst of a few
// hundred, arriving while every worker was busy, was mostly refused. There the acceptor, a process of its own that
// never forks, takes each connection off the kernel's queue as it arrives and keeps it, in arrival order, until a
// worker takes it from a unix socket (SCM_RIGHTS). Elsewhere (Linux holds up to 1024 here, somaxconn permitting, and a
// full queue drops a SYN for the client to send again, it does not reset) workers accept from the listening socket.
// TIN_SERVE_EAGER=1 or 0 picks either way.
static int eager_on, conn_src = -1;  // conn_src: the listening socket, or the workers' end of the acceptor's socket
static int hand[2] = {-1, -1};       // the acceptor writes connections into hand[0]; workers read them from hand[1]
// multiplexing workers (worker_mux) give idle connections back to the acceptor: written at back[1], read at back[0]
static int mux_on, back[2] = {-1, -1};
static pid_t acceptor_pid;

static int send_fd(int s, int fd) {
  char b = 0;
  struct iovec io = {&b, 1};
  union { struct cmsghdr h; char buf[CMSG_SPACE(sizeof(int))]; } u;
  memset(&u, 0, sizeof u);
  struct msghdr m;
  memset(&m, 0, sizeof m);
  m.msg_iov = &io, m.msg_iovlen = 1, m.msg_control = u.buf, m.msg_controllen = sizeof u.buf;
  struct cmsghdr* c = CMSG_FIRSTHDR(&m);
  c->cmsg_level = SOL_SOCKET, c->cmsg_type = SCM_RIGHTS, c->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(c), &fd, sizeof(int));
  return sendmsg(s, &m, 0) == 1 ? 0 : -1;
}

static int recv_fd(int s) {
  char b;
  struct iovec io = {&b, 1};
  union { struct cmsghdr h; char buf[CMSG_SPACE(sizeof(int))]; } u;
  struct msghdr m;
  memset(&m, 0, sizeof m);
  m.msg_iov = &io, m.msg_iovlen = 1, m.msg_control = u.buf, m.msg_controllen = sizeof u.buf;
  if (recvmsg(s, &m, 0) != 1) return -1;
  struct cmsghdr* c = CMSG_FIRSTHDR(&m);
  if (!c || c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_RIGHTS || c->cmsg_len < CMSG_LEN(sizeof(int))) return -1;
  int fd;
  memcpy(&fd, CMSG_DATA(c), sizeof fd);
  return fd;
}

/** A worker's next connection, or -1 (another worker took it, or the client left). From the acceptor, a byte back
 * says it was taken, so the acceptor lets go of its copy at once (acceptor below). */
static int take_conn(void) {
  int fd;
  if (!eager_on) fd = accept(conn_src, NULL, NULL);
  else if ((fd = recv_fd(conn_src)) >= 0) {
    char b = 1;
    if (write(conn_src, &b, 1) < 0) {}  // full: the acceptor looks again within 5 ms anyway
  }
  // every response leaves in as few writes as it can (th_close), so none waits on Nagle for the client's ACK; and the
  // connection is read without blocking from now on (accept_request_pre), for all its requests. A program a request
  // starts does not inherit it (nor a multiplexing worker's other connections)
  if (fd >= 0) {
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    set_nonblock(fd);
    fcntl(fd, F_SETFD, FD_CLOEXEC);
  }
  return fd;
}

/** Connections sent on the acceptor's socket that no worker has taken yet: its data bytes, one a connection (macOS's
 * FIONREAD counts the descriptors' control bytes too; SO_NREAD does not). -1 if it cannot tell. */
static int hand_queued(int in) {
  int n = 0;
#ifdef SO_NREAD
  socklen_t sl = sizeof n;
  if (getsockopt(in, SOL_SOCKET, SO_NREAD, &n, &sl) != 0) return -1;
#else
  if (ioctl(in, FIONREAD, &n) != 0) return -1;
#endif
  return n;
}

/** The acceptor: every connection off the listening socket as it arrives, to the workers in arrival order. It holds
 * as many as its file limit allows (raised to the hard limit); past that, the rest wait in the kernel's queue.
 * It keeps its own copy of each connection it sent until a worker has taken it. macOS's collector of descriptors in
 * flight (unp_gc, run whenever any process closes a unix socket while some are in flight) follows only sockets that
 * were themselves in flight, so it took connections waiting in this socket, held by nothing else, for garbage and
 * flushed them: their recv failed with EINVAL. A copy held here keeps each one reachable. */
static void acceptor(int lsock, int out, int in, int given) {
  signal(SIGTERM, SIG_DFL);
  signal(SIGINT, SIG_DFL);
  struct rlimit rl;
  if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur < rl.rlim_max) {
    rlim_t was = rl.rlim_cur;
    rl.rlim_cur = rl.rlim_max;
    if (setrlimit(RLIMIT_NOFILE, &rl) != 0) {  // macOS refuses more than OPEN_MAX this way
      rl.rlim_cur = was > 10240 ? was : 10240;
      if (rl.rlim_cur > rl.rlim_max) rl.rlim_cur = rl.rlim_max;
      setrlimit(RLIMIT_NOFILE, &rl);
    }
  }
  enum { CAP = 16384 };
  static int q[CAP];  // from head: `sent` connections on their way to a worker, then n - sent not sent yet
  int head = 0, n = 0, sent = 0, out_of_fds = 0, stalled = 0;
  for (;;) {
    // a worker that took one says so (a byte back); while some are on their way, look every 5 ms too
    struct pollfd p[3] = {{lsock, (short)(n < CAP && !out_of_fds ? POLLIN : 0), 0}, {out, (short)(POLLIN | (n > sent && !stalled ? POLLOUT : 0)), 0}, {given, POLLIN, 0}};
    int r = poll(p, given >= 0 ? 3 : 2, stalled ? 1 : sent ? 5 : 500);
    if (getppid() != supervisor) _exit(0);  // the server is gone: so are the connections it had not served
    if (r < 0 && errno != EINTR) _exit(1);
    if (r == 0) out_of_fds = 0, stalled = 0;
    if (p[0].revents & POLLIN)
      while (n < CAP) {
        int fd = accept(lsock, NULL, NULL);
        if (fd < 0) {
          if (errno == EMFILE || errno == ENFILE) out_of_fds = 1;  // until one is handed on
          break;  // EAGAIN: the queue is empty
        }
        q[(head + n++) % CAP] = fd;
      }
    if (p[1].revents & POLLIN) {
      char said[4096];
      while (read(out, said, sizeof said) == (ssize_t)sizeof said) {}
    }
    // idle connections a multiplexing worker gave back before a request of its waited: to another worker, as new
    if (given >= 0 && (p[2].revents & POLLIN))
      for (int fd; (fd = recv_fd(given)) >= 0;) {
        if (n < CAP) q[(head + n++) % CAP] = fd;
        else close(fd);
      }
    // the oldest sent are the ones workers took (they read in order): let go of those copies
    int waiting = sent ? hand_queued(in) : 0;
    if (waiting >= 0 && waiting < sent)
      for (int taken = sent - waiting; taken > 0; taken--) {
        close(q[head]);
        head = (head + 1) % CAP, n--, sent--, out_of_fds = 0;
      }
    while (n > sent) {
      if (send_fd(out, q[(head + sent) % CAP]) < 0) {
        stalled = errno != EAGAIN && errno != EWOULDBLOCK;  // not just full (too many in flight): try again in 1 ms
        break;
      }
      sent++;
    }
  }
}

/** Started first and again if it dies (its connections then go with it). */
static void acceptor_check(int lsock) {
  if (acceptor_pid > 0 && !(kill(acceptor_pid, 0) < 0 && errno == ESRCH)) return;
  pid_t p = fork();
  if (p == 0) acceptor(lsock, hand[0], hand[1], back[0]);  // hand[1] only to count what waits in it
  acceptor_pid = p > 0 ? p : 0;
}

static void acceptor_stop(void) {
  if (getpid() == supervisor && acceptor_pid > 0) kill(acceptor_pid, SIGKILL);  // it holds the port: free it now
}

static int dev_on(void);
/** Before the first connection: eager or not, and the acceptor's socket. */
static int eager_setup(int lsock) {
  const char* e = getenv("TIN_SERVE_EAGER");
  const char* m = getenv("TIN_SERVE_MUX");
#ifdef __APPLE__
  eager_on = 1;
#endif
  // multiplexing workers (worker_mux, TIN_SERVE_MUX=0 turns them off) give connections back through the acceptor, so
  // they take it everywhere; TIN_SERVE_EAGER=0 asks for none, and so for one connection per worker
  mux_on = !(m && *m && atoi(m) == 0) && !(e && *e && atoi(e) == 0);
  if (mux_on) eager_on = 1;
  if (e && *e) eager_on = atoi(e) != 0;
  if (dev_on()) eager_on = 0, mux_on = 0;  // tin serve execs the new build on the same socket: nothing may be held across it
  supervisor = getpid();
  conn_src = lsock;
  if (!eager_on) return 0;
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, hand) != 0) { fprintf(stderr, "cannot start the acceptor: %s\n", strerror(errno)); return -1; }
  for (int k = 0; k < 2; k++) set_nonblock(hand[k]), fcntl(hand[k], F_SETFD, FD_CLOEXEC);  // a lost race is EAGAIN
  if (mux_on && socketpair(AF_UNIX, SOCK_STREAM, 0, back) != 0) mux_on = 0, back[0] = back[1] = -1;
  if (mux_on) for (int k = 0; k < 2; k++) set_nonblock(back[k]), fcntl(back[k], F_SETFD, FD_CLOEXEC);
  set_nonblock(lsock);
  conn_src = hand[1];
  atexit(acceptor_stop);
  acceptor_check(lsock);
  return 0;
}

/** A kept connection between two requests: wait for its next request's first bytes. The worker counts as busy, so
 * the supervisor starts another for new connections. Only when the pool is full (TIN_SERVE_MAX workers, all busy)
 * does a connection waiting in the listen queue win over an idle kept one, so idle keep-alive clients never starve
 * new ones. Returns the fd to serve next (the kept one, or a new one, *fresh = 1), or -1. */
#ifdef __APPLE__
#include <sys/event.h>
// macOS's poll(2) builds a kqueue, registers the descriptors and tears it all down on every call: between two requests
// a worker waits on a kqueue of its own instead, one call (register and wait) per wait
static int ka_kq = -1;
static int ka_poll(int fd, int also, int ms) {
  if (ka_kq < 0 && (ka_kq = kqueue()) >= 0) fcntl(ka_kq, F_SETFD, FD_CLOEXEC);
  if (ka_kq < 0) {
    struct pollfd q[2] = {{fd, POLLIN, 0}, {also, POLLIN, 0}};
    int r = poll(q, also >= 0 ? 2 : 1, ms);
    return r <= 0 ? r : (q[0].revents ? 1 : 0) | (also >= 0 && q[1].revents ? 2 : 0);
  }
  struct kevent ch[2], ev[2];
  int n = 0;
  EV_SET(&ch[n++], fd, EVFILT_READ, EV_ADD | EV_ONESHOT, 0, 0, NULL);
  if (also >= 0) EV_SET(&ch[n++], also, EVFILT_READ, EV_ADD | EV_ONESHOT, 0, 0, NULL);
  struct timespec t = {ms / 1000, (long)(ms % 1000) * 1000000};
  int r = kevent(ka_kq, ch, n, ev, 2, &t);
  if (r <= 0) return r;
  int got = 0;
  for (int i = 0; i < r; i++) got |= ev[i].ident == (uintptr_t)fd ? 1 : 2;
  // a one-shot registration that did not fire stays until it does: take it back, so a later wait sees only its own
  if (also >= 0 && got != 3) {
    EV_SET(&ch[0], got & 1 ? also : fd, EVFILT_READ, EV_DELETE, 0, 0, NULL);
    kevent(ka_kq, ch, 1, NULL, 0, NULL);
  }
  return got;
}
#else
static int ka_poll(int fd, int also, int ms) {
  struct pollfd q[2] = {{fd, POLLIN, 0}, {also, POLLIN, 0}};
  int r = poll(q, also >= 0 ? 2 : 1, ms);
  return r <= 0 ? r : (q[0].revents ? 1 : 0) | (also >= 0 && q[1].revents ? 2 : 0);
}
#endif

static int ka_wait(int fd, int* fresh) {
  int64_t end = th_clock_mono_ns() + ka_idle_ms * 1000000;
  for (;;) {
    int64_t left = end - th_clock_mono_ns();
    if (left <= 0) break;
    int full = worker_busy[MAX_WORKERS], ms = (int)(left / 1000000) + 1;
    int r = ka_poll(fd, full ? conn_src : -1, ms < 50 ? ms : 50);  // 50 ms: look at the pool again
    if (r < 0 && errno != EINTR) break;
    if (r > 0 && (r & 1)) return fd;  // its next request (or its close: accept_request_pre sees it)
    if (getppid() != supervisor) break;
    // a kept connection idle 1 s+ gives way (a client mid-request is rarely idle that long)
    if (full && r > 0 && (r & 2) && th_clock_mono_ns() - (end - ka_idle_ms * 1000000) >= 1000000000ll) {
      int nfd = take_conn();
      if (nfd >= 0) { close(fd); *fresh = 1; return nfd; }
    }
  }
  close(fd);  // idle too long
  return -1;
}

// ── tin serve: reload when a source file changes ────────────────────────────
// Only in the build tin serve makes (-DTIN_DEV): a built server reads none of these variables.
// compiler/serverun.tin starts the server with TIN_SERVE_RELOAD (its own path), TIN_SERVE_STATE (a file naming the
// files the program is built from, one per line) and TIN_SERVE_DEV_PROG. When one of them changes, the supervisor runs
// `$TIN_SERVE_RELOAD __serve-reload $TIN_SERVE_STATE`; if that builds, it execs the new executable on the same listening
// socket, and the workers of the old one finish what they are doing and leave. If it does not, this one keeps serving.
static volatile int* dev_retire;  // shared with the workers: 1 = take no more connections
static void hub_cleanup(void);    // hub.c
#ifdef TIN_DEV
static const char* dev_env(const char* name) { return getenv(name); }
#else
static const char* dev_env(const char* name) { (void)name; return NULL; }
#endif
static int dev_on(void) { const char* e = dev_env("TIN_SERVE_RELOAD"); return e && *e; }
#ifdef TIN_DEV
static uint64_t dev_signature(void) {
  const char* state = getenv("TIN_SERVE_STATE");
  if (!state) return 0;
  FILE* f = fopen(state, "r");
  if (!f) return 0;
  uint64_t h = 1469598103934665603ull;
  char line[4096];
  while (fgets(line, sizeof line, f)) {
    line[strcspn(line, "\n")] = 0;
    if (!*line) continue;
    struct stat st;
    uint64_t v[4] = {0, 0, 0, 0};
    if (stat(line, &st) == 0) {
#if defined(__APPLE__)
      v[0] = (uint64_t)st.st_mtimespec.tv_sec, v[1] = (uint64_t)st.st_mtimespec.tv_nsec;
#else
      v[0] = (uint64_t)st.st_mtim.tv_sec, v[1] = (uint64_t)st.st_mtim.tv_nsec;
#endif
      v[2] = (uint64_t)st.st_size, v[3] = (uint64_t)st.st_ino;
    }
    for (int i = 0; i < 4; i++) h = (h ^ v[i]) * 1099511628211ull;
  }
  fclose(f);
  return h;
}
static void stop_workers(int sig);
static uint64_t seen;
static pid_t starter;
// before the startup lines: a file saved right after them is a change
static void dev_start(void) {
  starter = getppid();
  seen = dev_signature();
}
static void dev_check(int s) {
  static int64_t next;
  if (getppid() != starter) {  // tin serve itself was stopped: so is the server
    hub_cleanup();
    stop_workers(SIGTERM);
  }
  int64_t t = th_clock_mono_ns();
  if (t < next) return;
  next = t + 200000000;
  uint64_t now = dev_signature();
  if (now == seen) return;
  poll(NULL, 0, 50);  // an editor may still be writing
  // Remember the files the compiler is about to read. On failure a save can arrive between
  // the diagnostic and waitpid returning. The next check must still see that save.
  // On success the new supervisor reads the updated import list in dev_start.
  seen = dev_signature();
  const char* tin = getenv("TIN_SERVE_RELOAD");
  const char* state = getenv("TIN_SERVE_STATE");
  fflush(NULL);
  void (*chld)(int) = signal(SIGCHLD, SIG_DFL);  // waited for here, whatever the server does with children
  pid_t pid = fork();
  if (pid == 0) {
    close(s);
    execl(tin, tin, "__serve-reload", state, (char*)NULL);
    _exit(127);
  }
  int st = 1;
  while (pid > 0 && waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
  signal(SIGCHLD, chld);
  if (pid <= 0 || !WIFEXITED(st) || WEXITSTATUS(st) != 0) return;
  char exe[4096] = {0}, path[4200];
  snprintf(path, sizeof path, "%s.exe", state);
  FILE* f = fopen(path, "r");
  if (!f) return;
  if (!fgets(exe, sizeof exe, f)) exe[0] = 0;
  fclose(f);
  exe[strcspn(exe, "\n")] = 0;
  if (!*exe || access(exe, X_OK) != 0) return;
  if (dev_retire) *dev_retire = 1;
  hub_cleanup();  // a WebSocket hub of the old program goes with it
  th_mesh_serve_end();  // and its mesh process: the new program starts its own
  poll(NULL, 0, 150);  // idle workers leave before the new program takes connections
  char fd[16];
  snprintf(fd, sizeof fd, "%d", s);
  setenv("TIN_SERVE_FD", fd, 1);
  th_env_changed();
  const char* said = getenv("TIN_SERVE_RELOADED");
  setenv("TIN_SERVE_BANNER", said ? said : "", 1);
  th_env_changed();
  signal(SIGTERM, SIG_DFL);
  signal(SIGINT, SIG_DFL);
  execl(exe, exe, (char*)NULL);
  fprintf(stderr, "tin serve: cannot start the new build: %s\n", strerror(errno));
  exit(1);
}
#else
static void dev_start(void) {}
static void dev_check(int s) { (void)s; }
#endif

static void worker(int idx, int extra, long recycle) {
  signal(SIGCHLD, SIG_IGN);  // the programs a request starts are reaped by the kernel, as before
  signal(SIGTERM, SIG_DFL);
  signal(SIGINT, SIG_DFL);
  signal(SIGUSR1, SIG_DFL);
  hub_in_worker = 1;  // a ws upgrade goes to the hub the supervisor runs now
  if (eager_on) close(hand[0]);
  int idle = 0;
  long served = 0;
  int dev = dev_retire != NULL;
  while (served < recycle && !(dev && *dev_retire)) {
    struct pollfd q = {conn_src, POLLIN, 0};
    int r = poll(&q, 1, dev ? 100 : 1000);
    if (getppid() != supervisor) _exit(0);  // the supervisor is gone: so is the server
    if (r == 0) {
      if (extra && ++idle >= (dev ? 50 : 5)) _exit(0);  // an extra worker, idle 5 s: leave
      continue;
    }
    idle = 0;
    if (r < 0) { if (errno == EINTR) continue; _exit(1); }
    int fd = take_conn();
    if (fd < 0) continue;  // another worker took it (EAGAIN), or the client left
    // one connection: its requests, one after the other (keep-alive), each on a fresh instance
    long on_conn = 0;
    unsigned char pre[sizeof kept_in];
    size_t pre_n = 0;
    while (fd >= 0) {
      worker_busy[idx] = 1;
      served++, on_conn++;
      // the last request this worker or this connection takes says Connection: close
      // and while the pool is full, every response says Connection: close (keep-alive is shed, without a race)
      serve_keepalive = ka_max > 1 && on_conn < ka_max && served < recycle && !worker_busy[MAX_WORKERS] && !(dev && *dev_retire);
      request_trapped = 0;
      kept_fd = -1;
      int h = accept_request_pre(fd, pre, pre_n);
      if (h >= 0) {
        serve_handle(h);
        if (get(h)) th_close(h);
      } else close(fd);
      fd = kept_fd;
      kept_fd = -1;
      pre_n = kept_n;
      if (pre_n) memcpy(pre, kept_in, pre_n);
      th_request_reset();
      if (retire_now) {  // (its response was not kept-alive: request_trapped)
        if (fd >= 0) close(fd);
        fd = -1, served = recycle;
      }
      if (fd < 0) worker_busy[idx] = 0;
      if (fd >= 0 && dev && *dev_retire) { close(fd); fd = -1; }
      if (fd >= 0 && pre_n == 0) {
        int fresh = 0;
        fd = ka_wait(fd, &fresh);
        if (fresh) on_conn = 0;
      }
    }
    worker_busy[idx] = 0;
  }
  _exit(0);
}

// ── multiplexing workers ────────────────────────────────────────────────────
// A worker that keeps one connection at a time sleeps between its requests, and every request of a busy server wakes
// another process: on macOS ~143k requests a second at most, whatever the program. A multiplexing worker (the default;
// TIN_SERVE_MUX=0 for the other) keeps every connection it took, idle between requests, in a kqueue (epoll on Linux,
// poll elsewhere) with the acceptor's socket, and serves whichever has a request: one request at a time, each still on
// a fresh instance, as before. A request that waits — a fetch, a timer, a child process, a slow client — would hold up
// the others: before its first wait (th_wait_begin, from th_park, the waits of tinhost.c and abi.c's imports that may
// block) the worker gives its idle connections back to the acceptor, which hands them to other workers as new ones,
// and keeps its own copies until the acceptor holds them (unp_gc: see acceptor). A worker that leaves gives its
// connections back the same way, so keep-alive clients never see a connection close under them.
#include <pthread.h>
#if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__NetBSD__) || defined(__DragonFly__)
#include <sys/event.h>
#define MX_KQUEUE 1
#elif defined(__linux__)
#include <sys/epoll.h>
#define MX_EPOLL 1
#endif

typedef struct {
  int pos;        // its place in mx_idle, -1 when it is not idle here
  int watched;    // registered with mx
  int reqs;       // requests served on it (TIN_SERVE_KEEPALIVE_MAX)
  uint32_t gen;   // bumped whenever it is registered anew: an event of an earlier registration is stale
  int64_t seen;   // when it went idle
} MxFd;
static int mx = -1, mx_cap;
// the worker's own timing (a request's age, idle connections)
static int64_t mx_now(void) { return th_clock_mono_ns(); }
static MxFd* mxf;                                    // by fd, [0, mx_cap)
static int* mx_idle;                                 // the idle connections, mx_n of them
static int mx_n;
static int* mx_given;                                // given back during this request, closed by mux_settle
static int mx_given_n;

static int mx_room(int fd) {
  if (fd < 0) return 0;
  if (fd < mx_cap) return 1;
  int cap = mx_cap ? mx_cap : 1024;
  while (cap <= fd) cap *= 2;
  MxFd* f = realloc(mxf, (size_t)cap * sizeof(MxFd));
  if (!f) return 0;
  mxf = f;
  int* a = realloc(mx_idle, (size_t)cap * sizeof(int));
  if (!a) return 0;
  mx_idle = a;
  int* b = realloc(mx_given, (size_t)cap * sizeof(int));
  if (!b) return 0;
  mx_given = b;
  for (int i = mx_cap; i < cap; i++) mxf[i] = (MxFd){-1, 0, 0, 0, 0};
  mx_cap = cap;
  return 1;
}

// watched for reading, level-triggered, until closed (or mx_forget): a connection kept after its request is still
// watched, so serving a request costs no registration
static int mx_watch(int fd) {
  if (!mx_room(fd)) return -1;
  uint32_t g = ++mxf[fd].gen;
  mxf[fd].watched = 1;
#ifdef MX_KQUEUE
  struct kevent ch;
  EV_SET(&ch, fd, EVFILT_READ, EV_ADD, 0, 0, (void*)(uintptr_t)g);
  return kevent(mx, &ch, 1, NULL, 0, NULL);
#elif defined(MX_EPOLL)
  struct epoll_event ev;
  memset(&ev, 0, sizeof ev);
  ev.events = EPOLLIN;
  ev.data.u64 = (uint64_t)(uint32_t)fd | (uint64_t)g << 32;
  return epoll_ctl(mx, EPOLL_CTL_ADD, fd, &ev);
#else
  return 0;
#endif
}

// before closing a connection another process may hold too (one given back): epoll watches the socket, not the
// descriptor, so it would go on reporting it. (kqueue forgets a descriptor when it is closed.)
static void mx_forget(int fd) {
#ifdef MX_EPOLL
  if (mxf[fd].watched) epoll_ctl(mx, EPOLL_CTL_DEL, fd, NULL);
#endif
  mxf[fd].watched = 0;
  mxf[fd].gen++;
}

static void mx_idle_add(int fd) {
  if (!mx_room(fd) || (!mxf[fd].watched && mx_watch(fd) != 0)) { close(fd); return; }
  mxf[fd].pos = mx_n;
  mxf[fd].seen = mx_now();
  mx_idle[mx_n++] = fd;
}

static void mx_idle_del(int fd) {
  int at = mxf[fd].pos;
  if (at < 0) return;
  int last = mx_idle[--mx_n];
  mx_idle[at] = last;
  mxf[last].pos = at;
  mxf[fd].pos = -1;
}

// the fds with something to read (the acceptor's socket, idle connections), at most max; ms to wait at most
static int mx_wait(int* fds, int max, int ms) {
#ifdef MX_KQUEUE
  struct kevent ev[64];
  struct timespec t = {ms / 1000, (long)(ms % 1000) * 1000000};
  int n = kevent(mx, NULL, 0, ev, max < 64 ? max : 64, &t), k = 0;
  for (int i = 0; i < n; i++) {
    int fd = (int)ev[i].ident;
    if (fd < mx_cap && mxf[fd].watched && mxf[fd].gen == (uint32_t)(uintptr_t)ev[i].udata) fds[k++] = fd;
  }
  return n < 0 ? -1 : k;
#elif defined(MX_EPOLL)
  struct epoll_event ev[64];
  int n = epoll_wait(mx, ev, max < 64 ? max : 64, ms), k = 0;
  for (int i = 0; i < n; i++) {
    int fd = (int)(uint32_t)ev[i].data.u64;
    if (fd < mx_cap && mxf[fd].watched && mxf[fd].gen == (uint32_t)(ev[i].data.u64 >> 32)) fds[k++] = fd;
  }
  return n < 0 ? -1 : k;
#else
  static struct pollfd* q;
  static int qcap;
  if (qcap < mx_n + 1) {
    struct pollfd* g = realloc(q, (size_t)(mx_n + 64) * sizeof *q);
    if (!g) return -1;
    q = g, qcap = mx_n + 64;
  }
  q[0] = (struct pollfd){conn_src, POLLIN, 0};
  for (int i = 0; i < mx_n; i++) q[i + 1] = (struct pollfd){mx_idle[i], POLLIN, 0};
  int n = poll(q, (nfds_t)(mx_n + 1), ms), k = 0;
  for (int i = 0; i <= mx_n && n > 0 && k < max; i++) if (q[i].revents) fds[k++] = q[i].fd;
  return n < 0 ? -1 : k;
#endif
}

// A request that computes for long without waiting would hold up the worker's idle connections as much as one that
// waits: a watchdog thread gives them back once a request has run MUX_SLICE_MS. The request itself runs on, alone.
// mx_lock guards the idle list against the watchdog while a request runs (between requests only this thread uses it).
#define MUX_SLICE_MS 10
static pthread_mutex_t mx_lock = PTHREAD_MUTEX_INITIALIZER;
static volatile int64_t mx_req_since;  // when the running request started (ns), 0 between requests
static int mx_idx;                     // this worker's slot in worker_busy

// the idle connections, to the acceptor (from th_wait_begin and when the worker leaves). What the channel has no room
// for stays here, served after this request.
static void mux_give(void) {
  while (mx_n > 0) {
    int fd = mx_idle[mx_n - 1];
    if (send_fd(back[1], fd) != 0) break;
    mx_idle_del(fd);
    mx_given[mx_given_n++] = fd;
  }
}

/** A request of a multiplexing worker is about to wait on something outside this worker: its idle connections go to
 * other workers first (see above). Nothing to do in any other process, or with none idle. */
void th_wait_begin(void) {
  if (!mux_on || mx < 0) return;
  worker_busy[mx_idx] = 1;  // it waits: the supervisor may start another worker for new connections
  if (back[1] < 0 || mx_n == 0) return;
  pthread_mutex_lock(&mx_lock);
  mux_give();
  pthread_mutex_unlock(&mx_lock);
}

/** poll(2) for a request's wait: a multiplexing worker gives its idle connections away first, and counts as busy, so the
 * supervisor starts more workers while requests wait. (Waiting a moment first, so a quick upstream would not move them,
 * halved an agent route's throughput: requests that wait on a model need workers more than they need their place.) */
int th_wait_poll(struct pollfd* q, nfds_t n, int timeout) {
  if (timeout != 0) th_wait_begin();
  return poll(q, n, timeout);
}

/** Before a name is looked up (getaddrinfo blocks while DNS answers): the wait above, unless it is an address
 * already, or localhost (/etc/hosts). */
void th_wait_dns(const char* host) {
  unsigned char a[16];
  if (!host || !strcmp(host, "localhost") || inet_pton(AF_INET, host, a) == 1 || inet_pton(AF_INET6, host, a) == 1) return;
  th_wait_begin();
}

static void* mux_watchdog(void* arg) {
  (void)arg;
  for (;;) {
    struct timespec t = {0, MUX_SLICE_MS * 1000000L / 2};
    nanosleep(&t, NULL);
    int64_t since = mx_req_since;
    if (!since || mx_now() - since < MUX_SLICE_MS * 1000000ll) continue;
    pthread_mutex_lock(&mx_lock);
    if (mx_req_since) {  // (the request may have ended meanwhile: then the list is the worker's again)
      mux_give();
      worker_busy[mx_idx] = 1;  // a long request: the supervisor may start another worker for new connections
    }
    pthread_mutex_unlock(&mx_lock);
  }
  return NULL;
}

// once the acceptor has the connections given back (it reads them within a moment), this worker's copies go
static void mux_settle(void) {
  if (!mx_given_n) return;
  for (int i = 0; i < 200 && hand_queued(back[0]) > 0; i++) poll(NULL, 0, 1);
  for (int i = 0; i < mx_given_n; i++) {
    mx_forget(mx_given[i]);
    close(mx_given[i]);
  }
  mx_given_n = 0;
}

// one connection's request, and the ones it already sent after it (pipelined); then it waits idle, or it is closed
static void mux_serve(int idx, int fd, long* served, long recycle) {
  unsigned char pre[sizeof kept_in];
  size_t pre_n = 0;
  int dev = dev_retire != NULL;
  while (fd >= 0) {
    // (busy, for the supervisor, only once the request waits or runs long: th_wait_begin, mux_watchdog. A worker that
    // computes takes new connections between requests anyway; counting it busy started workers that only competed)
    ++*served;
    int on_conn = ++mxf[fd].reqs;
    // the last request this connection takes says Connection: close, and while the pool is full every response does
    // (keep-alive is shed, without a race)
    // (unlike worker's, the worker's own last request keeps it: a leaving worker gives its connections back)
    serve_keepalive = ka_max > 1 && on_conn < ka_max && !worker_busy[MAX_WORKERS] && !(dev && *dev_retire);
    request_trapped = 0;
    kept_fd = -1;
    mx_req_since = mx_now();
    int h = accept_request_pre(fd, pre, pre_n);
    if (h >= 0) {
      serve_handle(h);
      if (get(h)) th_close(h);
    } else close(fd);
    pthread_mutex_lock(&mx_lock);  // the watchdog gives nothing more away from here
    mx_req_since = 0;
    pthread_mutex_unlock(&mx_lock);
    int was = fd;
    fd = kept_fd;
    kept_fd = -1;
    pre_n = kept_n;
    if (pre_n) memcpy(pre, kept_in, pre_n);
    th_request_reset();
    mux_settle();
    worker_busy[idx] = 0;  // (set while it waited or ran long)
    if (fd < 0 || retire_now || (dev && *dev_retire)) {
      if (fd >= 0) close(fd);
      if (mx_room(was)) mxf[was].watched = 0, mxf[was].gen++, mxf[was].pos = -1;  // closed: kqueue forgot it
      if (retire_now) *served = recycle;
      return;
    }
    if (pre_n == 0) {
      mx_idle_add(fd);
      return;
    }
  }
}

// a connection's first bytes are here already (a client sends its request as it connects): served now, not after
// one more wait
static int has_bytes(int fd) {
  unsigned char b;
  return recv(fd, &b, 1, MSG_PEEK | MSG_DONTWAIT) > 0;
}

static void worker_mux(int idx, int extra, long recycle) {
  mx_idx = idx;
  signal(SIGCHLD, SIG_IGN);  // the programs a request starts are reaped by the kernel, as before
  signal(SIGTERM, SIG_DFL);
  signal(SIGINT, SIG_DFL);
  signal(SIGUSR1, SIG_DFL);
  hub_in_worker = 1;  // a ws upgrade goes to the hub the supervisor runs now
  close(hand[0]);
#ifdef MX_KQUEUE
  mx = kqueue();
#elif defined(MX_EPOLL)
  mx = epoll_create1(EPOLL_CLOEXEC);
#else
  mx = 0;
#endif
  if (mx < 0 || mx_watch(conn_src) != 0) { worker(idx, extra, recycle); return; }
#ifdef MX_KQUEUE
  fcntl(mx, F_SETFD, FD_CLOEXEC);
#endif
  pthread_t wd;
  pthread_attr_t wa;
  pthread_attr_init(&wa);
  pthread_attr_setstacksize(&wa, 64 * 1024);
  pthread_attr_setdetachstate(&wa, PTHREAD_CREATE_DETACHED);
  if (pthread_create(&wd, &wa, mux_watchdog, NULL) != 0) {}  // without it, only waits give connections back
  long served = 0;
  int quiet = 0;
  unsigned turns = 0;
  int64_t sweep = mx_now() + 1000000000ll;
  while (served < recycle && !retire_now && !(dev_retire && *dev_retire)) {
    int ready[64];
    int n = mx_wait(ready, 64, 1000);
    // the supervisor is gone: so is the server (asked once a second when busy, and on every quiet turn)
    if ((n <= 0 || ++turns % 4096 == 0) && getppid() != supervisor) _exit(0);
    if (n < 0) { if (errno == EINTR) continue; break; }
    if (n == 0) {
      if (extra && mx_n == 0 && ++quiet >= 5) break;  // an extra worker, idle 5 s with nothing kept: leave
    } else quiet = 0;
    for (int i = 0; i < n && served < recycle && !retire_now; i++) {
      int fd = ready[i];
      if (fd == conn_src) {
        int nfd = take_conn();
        if (nfd < 0 || !mx_room(nfd)) { if (nfd >= 0) close(nfd); continue; }  // another worker took it, or the client left
        mxf[nfd] = (MxFd){-1, 0, 0, mxf[nfd].gen + 1, 0};
        if (has_bytes(nfd)) mux_serve(idx, nfd, &served, recycle);
        else mx_idle_add(nfd);
      } else if (mxf[fd].pos >= 0) {
        mx_idle_del(fd);
        mux_serve(idx, fd, &served, recycle);
      }
    }
    // kept connections idle past TIN_SERVE_KEEPALIVE_MS are closed (once a second)
    int64_t now = mx_now();
    if (now >= sweep) {
      sweep = now + 1000000000ll;
      for (int i = mx_n - 1; i >= 0; i--) {
        int fd = mx_idle[i];
        if (now - mxf[fd].seen < ka_idle_ms * 1000000ll) continue;
        mx_idle_del(fd);
        mx_forget(fd);
        close(fd);
      }
    }
  }
  // leaving (recycled, retired, idle, or tin serve's reload): the kept connections go to other workers
  mux_give();
  mux_settle();
  for (int i = 0; i < mx_n; i++) close(mx_idle[i]);  // what the acceptor had no room for
  _exit(0);
}

static pid_t pids[MAX_WORKERS];
// SIGTERM / SIGINT to the server: its workers go too
static void stop_workers(int sig) {
  th_mesh_serve_end();
  hub_cleanup();  // a WebSocket hub, and the retired ones still draining
  for (int i = 0; i < MAX_WORKERS; i++) if (pids[i] > 0) kill(pids[i], SIGKILL);
  if (acceptor_pid > 0) kill(acceptor_pid, SIGKILL);
  signal(sig, SIG_DFL);
  raise(sig);
}

static int serve_workers(int s) {
  long cores = sysconf(_SC_NPROCESSORS_ONLN), base = 0, max = 0, recycle = 0;
  const char* e;
  if ((e = getenv("TIN_SERVE_PROCS")) && *e) base = atol(e);
  if ((e = getenv("TIN_SERVE_MAX")) && *e) max = atol(e);
  if ((e = getenv("TIN_SERVE_RECYCLE")) && *e) recycle = atol(e);
  // keep-alive: idle ms a kept connection waits for its next request; requests per connection (1: no keep-alive);
  // ms the whole head of a request may take to arrive (slow-headers clients)
  if ((e = getenv("TIN_SERVE_KEEPALIVE_MS")) && *e) ka_idle_ms = atol(e);
  if ((e = getenv("TIN_SERVE_KEEPALIVE_MAX")) && *e) ka_max = atol(e);
  if ((e = getenv("TIN_SERVE_HEAD_MS")) && *e) head_ms = atol(e);
  if (ka_idle_ms < 1) ka_max = 1;
  if (head_ms < 1) head_ms = 30000;
  set_nonblock(s);  // workers poll, then accept; a lost race is EAGAIN, not a block
  worker_busy = mmap(NULL, sizeof(int) * (MAX_WORKERS + 1), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANON, -1, 0);
  if (worker_busy == MAP_FAILED) { fprintf(stderr, "cannot share worker state: %s\n", strerror(errno)); return 1; }
  supervisor = getpid();
  if (dev_on()) {
    void* m = mmap(NULL, sizeof(int), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANON, -1, 0);
    if (m != MAP_FAILED) dev_retire = m, *dev_retire = 0;
  }
  if (eager_setup(s) != 0) return 1;
  // base workers: one a core; multiplexing ones, a quarter of the cores (at least 2): each serves many connections, more
  // processes only contend for the network stack (hello on 15 cores: 2-6 of them 152k requests a second, 15 of them
  // 142k), and the supervisor starts more while requests wait or run long
  if (base < 1) base = mux_on ? (cores / 4 > 2 ? cores / 4 : 2) : cores;
  // recycled after this many requests, so a leak in the host stays bounded: a multiplexing worker serves a few hundred
  // thousand a second and gives its connections back as it goes, so it goes after a million (100000: a recycle every
  // 0.7 s cost hello ~5%)
  if (recycle < 1 && !getenv("TIN_SERVE_RECYCLE")) recycle = mux_on ? 1000000 : 100000;
  if (recycle < 1) recycle = 1;
  if (base < 1) base = 1;
  if (base > MAX_WORKERS) base = MAX_WORKERS;
  if (max < base) max = base * 16 > MAX_WORKERS ? base * 16 : MAX_WORKERS;
  if (max > MAX_WORKERS) max = MAX_WORKERS;
  signal(SIGTERM, stop_workers);
  signal(SIGINT, stop_workers);
  for (;;) {
    int live = 0, busy = 0, free_extra = -1, spawned = 0;
    if (eager_on) acceptor_check(s);
    for (long i = 0; i < max; i++) {
      if (pids[i] > 0) { live++; busy += worker_busy[i]; }
      else if (i < base) {  // a base worker: (re)start it
        worker_busy[i] = 0;
        pid_t p = fork();
        if (p == 0) (mux_on ? worker_mux : worker)((int)i, 0, recycle);
        if (p > 0) { pids[i] = p; live++; }
      } else if (free_extra < 0) free_extra = (int)i;
    }
    worker_busy[MAX_WORKERS] = busy >= live && free_extra < 0;  // the pool is full (ka_wait)
    if (busy >= live && free_extra >= 0) {  // everyone is busy: one more
      worker_busy[free_extra] = 0;
      pid_t p = fork();
      if (p == 0) (mux_on ? worker_mux : worker)(free_extra, 1, recycle);
      if (p > 0) pids[free_extra] = p;
      spawned = 1;
    }
    int st;
    pid_t d;
    while ((d = waitpid(-1, &st, WNOHANG)) > 0) {
      if (d == acceptor_pid) acceptor_pid = 0;  // started again at the top of the loop
      for (long i = 0; i < max; i++) if (pids[i] == d) { pids[i] = 0; worker_busy[i] = 0; }
    }
    th_mesh_serve_check();
    hub_check(-1);  // ws routes: a fresh hub when the current one retired or died (its pid is reaped above)
    poll(NULL, 0, spawned ? 1 : 10);  // a burst: grow fast
    if (dev_retire) dev_check(s);
  }
}

// tin serve listens on one address (TIN_SERVE_HOST, 127.0.0.1 unless --host); a built server on every interface
static int listen_host(const char* host, int port) {
  char ps[16];
  snprintf(ps, sizeof ps, "%d", port);
  struct addrinfo hints, *all = NULL;
  memset(&hints, 0, sizeof hints);
  hints.ai_socktype = SOCK_STREAM;
  hints.ai_flags = AI_PASSIVE;
  if (getaddrinfo(host, ps, &hints, &all) != 0) { errno = EADDRNOTAVAIL; return -1; }
  int s = -1, why = EADDRNOTAVAIL;
  for (struct addrinfo* a = all; a && s < 0; a = a->ai_next) {
    int fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
    if (fd < 0) { why = errno; continue; }
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    if (bind(fd, a->ai_addr, a->ai_addrlen) < 0 || listen(fd, 1024) < 0) { why = errno; close(fd); continue; }
    s = fd;
  }
  freeaddrinfo(all);
  if (s < 0) errno = why;
  return s;
}

// TIN_APPROVE's start note (src/serve-approve.ts approvalNote, the same lines): which guarded tools run without asking,
// names in it that are none of this program's, and a warning when the server listens beyond this machine (a built
// server listens on every address: 0.0.0.0). The guarded tools come from the build (abi.c, TIN_GUARDED); without them
// nothing is said.
static const char* approve_guarded;
void th_approve_note(const char* guarded) { approve_guarded = guarded; }
// list split at commas, each name trimmed, into names (malloc'd, freed by the caller with note_free): how many
static size_t note_names(const char* list, char*** names) {
  size_t n = 0, cap = 0;
  *names = NULL;
  for (const char* p = list; *p;) {
    const char* e = strchr(p, ',');
    size_t l = e ? (size_t)(e - p) : strlen(p);
    const char* q = p;
    while (l && (*q == ' ' || *q == '\t' || *q == '\n' || *q == '\r')) q++, l--;
    while (l && (q[l - 1] == ' ' || q[l - 1] == '\t' || q[l - 1] == '\n' || q[l - 1] == '\r')) l--;
    if (n == cap) {
      char** g = realloc(*names, (cap = cap ? cap * 2 : 8) * sizeof(char*));
      if (!g) break;
      *names = g;
    }
    char* name = malloc(l + 1);
    if (!name) break;
    memcpy(name, q, l);
    name[l] = 0;
    (*names)[n++] = name;
    if (!e) break;
    p = e + 1;
  }
  return n;
}
static void note_free(char** names, size_t n) {
  for (size_t i = 0; i < n; i++) free(names[i]);
  free(names);
}
// "a", "a and b", "a, b and c"
static void note_and(char* out, size_t cap, char** names, size_t n) {
  size_t at = 0;
  out[0] = 0;
  for (size_t i = 0; i < n && at < cap; i++)
    at += (size_t)snprintf(out + at, cap - at, "%s%s", i == 0 ? "" : i == n - 1 ? " and " : ", ", names[i]);
}
// localhost, 127.x.y.z, ::1 (src/serve-approve.ts isLoopback)
static int note_loopback(const char* h) {
  if (!strcasecmp(h, "localhost") || !strcmp(h, "::1") || !strcmp(h, "[::1]")) return 1;
  if (strncmp(h, "127", 3)) return 0;
  const char* p = h + 3;
  for (int g = 0; g < 3; g++) {
    if (*p++ != '.') return 0;
    int d = 0;
    while (*p >= '0' && *p <= '9' && d < 4) p++, d++;
    if (d < 1 || d > 3) return 0;
  }
  return *p == 0;
}
static void say_approvals(const char* host) {
  const char* policy = getenv("TIN_APPROVE");
  if (!approve_guarded || !policy) return;
  char **guarded, **named;
  size_t gn = note_names(approve_guarded, &guarded), pn = note_names(policy, &named);
  char** yes = calloc(gn + 1, sizeof(char*));
  char** strangers = calloc(pn + 1, sizeof(char*));
  size_t yn = 0, sn = 0;
  int all = !strcmp(policy, "all");
  for (size_t i = 0; i < gn && yes; i++) {
    if (!*guarded[i]) continue;
    int on = all;
    for (size_t k = 0; k < pn && !on; k++) on = !strcmp(named[k], guarded[i]);
    if (on) yes[yn++] = guarded[i];
  }
  // the names it gives that are none of this program's guarded tools (once each, in its order)
  for (size_t k = 0; k < pn && !all && strangers; k++) {
    if (!*named[k] || !strcmp(named[k], "none")) continue;
    int known = 0, twice = 0;
    for (size_t i = 0; i < gn && !known; i++) known = !strcmp(named[k], guarded[i]);
    for (size_t i = 0; i < sn && !twice; i++) twice = !strcmp(named[k], strangers[i]);
    if (!known && !twice) strangers[sn++] = named[k];
  }
  char list[4096], not[4200] = "";
  if (sn) {
    note_and(list, sizeof list, strangers, sn);
    snprintf(not, sizeof not, "; %s %s of this program", list, sn == 1 ? "is not a guarded tool" : "are not guarded tools");
  }
  size_t real = 0;
  for (size_t i = 0; i < gn; i++) real += *guarded[i] != 0;
  if (!yn) {
    printf("TIN_APPROVE=%s: no guarded tool runs without asking%s%s\n", policy, real ? "" : " (this program has none)", not);
  } else {
    note_and(list, sizeof list, yes, yn);
    printf("TIN_APPROVE=%s: %s %s without asking, for anyone who can reach this server%s\n", policy, list, yn == 1 ? "runs" : "run", not);
    if (!note_loopback(host))
      printf("warning: this server listens on %s, not only on this machine: anyone who can reach it can make %s run with no person saying yes. Set TIN_APPROVE only for tools you would run for anyone who can reach the server.\n", host, list);
  }
  fflush(stdout);
  free(yes), free(strangers);
  note_free(guarded, gn), note_free(named, pn);
}

// what to say once listening: TIN_SERVE_BANNER with {port} filled in (empty: nothing), else the plain line
static void say_listening(int port) {
  const char* b = dev_env("TIN_SERVE_BANNER");
  if (!b) { fprintf(stderr, "listening on http://localhost:%d\n", port); return; }
  const char* at;
  while ((at = strstr(b, "{port}")) != NULL) {
    fwrite(b, 1, (size_t)(at - b), stdout);
    printf("%d", port);
    b = at + 6;
  }
  fputs(b, stdout);
  fflush(stdout);
}

int th_serve(int fallback_port, void (*handle)(int req)) {
  serve_handle = handle;
  const char* p = getenv("PORT");
  int port = p && *p ? atoi(p) : fallback_port;
  const char* host = dev_env("TIN_SERVE_HOST");
  const char* inherited = dev_env("TIN_SERVE_FD");  // a reloaded tin serve: the socket it already listens on
  int s, r = 0;
  if (inherited && *inherited) {
    s = atoi(inherited);
  } else if (host && *host) {
    s = listen_host(host, port);
    if (s < 0) { fprintf(stderr, "tin serve: cannot listen on %s port %d: %s\n", host, port, strerror(errno)); return 1; }
  } else {
    s = socket(AF_INET6, SOCK_STREAM, 0);
    int v6 = s >= 0;
    if (!v6) s = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1, zero = 0;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    if (v6) {
      setsockopt(s, IPPROTO_IPV6, IPV6_V6ONLY, &zero, sizeof zero);
      struct sockaddr_in6 a = {0};
      a.sin6_family = AF_INET6;
      a.sin6_port = htons((uint16_t)port);
      a.sin6_addr = in6addr_any;
      r = bind(s, (struct sockaddr*)&a, sizeof a);
    } else {
      struct sockaddr_in a = {0};
      a.sin_family = AF_INET;
      a.sin_port = htons((uint16_t)port);
      a.sin_addr.s_addr = htonl(INADDR_ANY);
      r = bind(s, (struct sockaddr*)&a, sizeof a);
    }
    if (r < 0 || listen(s, 1024) < 0) {  // the kernel caps it (somaxconn)
      fprintf(stderr, "cannot listen on port %d: %s\n", port, strerror(errno));
      return 1;
    }
  }
  if (port == 0) {  // an ephemeral port: say which one was picked
    struct sockaddr_storage ss;
    socklen_t sl = sizeof ss;
    if (getsockname(s, (struct sockaddr*)&ss, &sl) == 0)
      port = ntohs(ss.ss_family == AF_INET6 ? ((struct sockaddr_in6*)&ss)->sin6_port : ((struct sockaddr_in*)&ss)->sin_port);
  }
  if (dev_on()) dev_start();
  say_approvals(host && *host ? host : "0.0.0.0");
  say_listening(port);
  if (dev_on()) { char now[16]; snprintf(now, sizeof now, "%d", port); setenv("PORT", now, 1); th_env_changed(); }
  th_mesh_serve_begin(s);  // before any request process: they all reach the mesh through it
  // a server with ws routes also runs a WebSocket hub process: workers hand each upgraded connection to it (hub.c
  // th_hub_handoff), and the supervisor starts a fresh one when it retires or dies (hub_check)
  hub_start(s);
  signal(SIGPIPE, SIG_IGN);
  return serve_workers(s);
}

// ── the WebSocket hub of ws handler routes ───────────
#include "hub.c"
#include "tcp.c"
// ── std wsConnect: the WebSocket client ───────────
#include "wsc.c"
// ── digests: SHA-1, SHA-2 and their HMACs on the CPU's hash instructions, Keccak-256 ───────────
#include "digest.c"
