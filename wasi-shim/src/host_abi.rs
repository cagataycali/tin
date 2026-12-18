//! L2 as imports: the Tin Host ABI v1 (`tinhost.*`, spec in src/native/tinhost.h).
//! For hosts that are not WASI: src/native/abi.c + tinhost.c (--native) and tests/tinhost.mjs answer these.

use super::tin_alloc;

#[link(wasm_import_module = "tinhost")]
extern "C" {
    fn fd_write(fd: i32, p: *const u8, n: usize) -> i32;
    fn stdin_read(p: *mut u8, cap: usize) -> i32;
    fn args() -> i32;
    #[link_name = "env"]
    fn env_get(p: *const u8, n: usize) -> i32;
    #[link_name = "exit"]
    fn host_exit(code: i32) -> !;
    fn clock_mono_ns() -> i64;
    fn clock_wall_ms() -> f64;
    fn random_fill(p: *mut u8, n: usize) -> i32;
    /// ABI v1 (additive, HASH): a digest of the bytes at d (an HMAC under k for the HMAC kinds) written at out → 1, or 0
    /// for a kind the host does not know (src/native/digest.c th_digest)
    #[link_name = "digest"]
    fn host_digest(kind: i32, k: *const u8, kn: usize, d: *const u8, dn: usize, out: *mut u8) -> i32;
    fn park(handles: *const i32, n: usize, deadline_ns: i64) -> i32;
    fn result_read(dst: *mut u8) -> i32;
    fn result_len() -> i32;
    /// ABI v1 (additive, WASI2): 1 when stdin is a terminal
    #[link_name = "stdin_is_tty"]
    fn host_stdin_is_tty() -> i32;
    /// ABI v1 (additive): drop the terminal's pending input (approve, before its question)
    #[link_name = "stdin_discard"]
    fn host_stdin_discard();
    #[link_name = "http_request"]
    fn host_http_request(m: *const u8, ml: usize, u: *const u8, ul: usize, h: *const u8, hl: usize, b: *const u8, bl: usize) -> i32;
    #[link_name = "http_head"]
    fn host_http_head(h: i32) -> i32;
    #[link_name = "body_read"]
    fn host_body_read(h: i32, p: *mut u8, cap: usize) -> i32;
    #[link_name = "close"]
    fn host_close(h: i32) -> i32;
    /// ABI v1 (additive, TINC): files. read/list → n ≥ 0 with the bytes in the result buffer, write → 0;
    /// < 0 = an error, and the result buffer holds the message ("<path>: no such file or directory").
    #[link_name = "fs_read"]
    fn host_fs_read(p: *const u8, n: usize) -> i32;
    #[link_name = "fs_write"]
    fn host_fs_write(p: *const u8, n: usize, d: *const u8, dn: usize) -> i32;
    #[link_name = "fs_list"]
    fn host_fs_list(p: *const u8, n: usize) -> i32;
    /// 0 nothing there, 1 a file, 2 a directory
    #[link_name = "fs_stat"]
    fn host_fs_stat(p: *const u8, n: usize) -> i32;
    /// ABI v1 (additive): stat → 17 bytes (kind, size, mtime ms) in the result buffer; change → 0; < 0 = why
    #[link_name = "fs_info"]
    fn host_fs_info(p: *const u8, n: usize) -> i32;
    #[link_name = "fs_change"]
    fn host_fs_change(op: i32, p: *const u8, n: usize, q: *const u8, qn: usize) -> i32;
    /// ABI v1 (additive): the path made absolute with its links resolved → n bytes in the result buffer
    #[link_name = "fs_real"]
    fn host_fs_real(p: *const u8, n: usize) -> i32;
    /// ABI v1 (additive): robot worlds. open → handle > 0, or 0 with the reason in the result buffer.
    /// ABI v1 (additive, TIN-ON-TIN): run a program. args = each argument followed by a NUL; inherit 1 = the child gets
    /// this process's stdin/stdout/stderr. → n ≥ 0 with "status\nN\n" + N bytes of stdout + stderr in the result buffer,
    /// or < 0 and the message ("<cmd>: no such program").
    #[link_name = "proc_run"]
    fn host_proc_run(c: *const u8, cn: usize, a: *const u8, an: usize, inherit: i32) -> i32;
    /// ABI v1 (additive): with options (cwd, timeout ms, clear-env, K=V..., each NUL-terminated) and stdin bytes
    /// ABI v1 (additive): running programs. spawn → handle > 0, or 0 with why in the result buffer; read(h, 1 stdout
    /// | 2 stderr | 3 a stdout line) → n ≥ 0 bytes in the result buffer, -1 at the end; write → 0 or < 0 with why
    #[link_name = "proc_spawn"]
    fn host_proc_spawn(c: *const u8, cn: usize, a: *const u8, an: usize, o: *const u8, on: usize) -> i32;
    #[link_name = "proc_read"]
    fn host_proc_read(h: i32, what: i32) -> i32;
    #[link_name = "proc_write"]
    fn host_proc_write(h: i32, d: *const u8, dn: usize) -> i32;
    #[link_name = "proc_close"]
    fn host_proc_close(h: i32);
    #[link_name = "proc_kill"]
    fn host_proc_kill(h: i32);
    #[link_name = "proc_wait"]
    fn host_proc_wait(h: i32) -> i32;
    #[link_name = "proc_run2"]
    fn host_proc_run2(c: *const u8, cn: usize, a: *const u8, an: usize, o: *const u8, on: usize, i: *const u8, inn: usize, inherit: i32) -> i32;
    #[link_name = "robot_open"]
    fn host_robot_open(k: *const u8, kn: usize, w: *const u8, wn: usize) -> i32;
    #[link_name = "robot_set"]
    fn host_robot_set(h: i32, i: i32, x: f64);
    #[link_name = "robot_step"]
    fn host_robot_step(h: i32, s: f64);
    #[link_name = "robot_q"]
    fn host_robot_q(h: i32, i: i32) -> f64;
    #[link_name = "robot_qd"]
    fn host_robot_qd(h: i32, i: i32) -> f64;
    #[link_name = "robot_time"]
    fn host_robot_time(h: i32) -> f64;
    #[link_name = "robot_base"]
    fn host_robot_base(h: i32, i: i32) -> f64;
    #[link_name = "robot_close"]
    fn host_robot_close(h: i32);
    /// ABI v1 (additive, SQLITE): std/sqlite. open → handle > 0, or 0 with "-" + the reason in the result buffer;
    /// run → 0 with the answer ("+" JSON or "-" why; src/sqlite-host.ts) in the result buffer.
    #[link_name = "sqlite_open"]
    fn host_sqlite_open(p: *const u8, n: usize) -> i32;
    #[link_name = "sqlite_run"]
    fn host_sqlite_run(h: i32, s: *const u8, sn: usize, v: *const u8, vn: usize, mode: i32) -> i32;
    #[link_name = "sqlite_close"]
    fn host_sqlite_close(h: i32);
}

// SQLite: the answer is the pending result
pub fn sqlite_open(path: &[u8]) -> i32 { unsafe { host_sqlite_open(path.as_ptr(), path.len()) } }
pub fn sqlite_answer() -> i32 { result_str(b"") }
pub fn sqlite_run(h: i32, sql: &[u8], vals: &[u8], mode: i32) -> i32 {
    unsafe { host_sqlite_run(h, sql.as_ptr(), sql.len(), vals.as_ptr(), vals.len(), mode) };
    result_str(b"")
}
pub fn sqlite_close(h: i32) { unsafe { host_sqlite_close(h) } }

// robot worlds: thin wrappers; the reason for a refused open is the pending result
pub fn robot_open(kind: &[u8], world: &[u8]) -> i32 { unsafe { host_robot_open(kind.as_ptr(), kind.len(), world.as_ptr(), world.len()) } }
pub fn robot_error() -> i32 { result_str(b"") }
pub fn robot_set(h: i32, i: i32, x: f64) { unsafe { host_robot_set(h, i, x) } }
pub fn robot_step(h: i32, s: f64) { unsafe { host_robot_step(h, s) } }
pub fn robot_q(h: i32, i: i32) -> f64 { unsafe { host_robot_q(h, i) } }
pub fn robot_qd(h: i32, i: i32) -> f64 { unsafe { host_robot_qd(h, i) } }
pub fn robot_time(h: i32) -> f64 { unsafe { host_robot_time(h) } }
pub fn robot_base(h: i32, i: i32) -> f64 { unsafe { host_robot_base(h, i) } }
pub fn robot_close(h: i32) { unsafe { host_robot_close(h) } }

pub fn proc_spawn(cmd: &[u8], args: &[u8], opts: &[u8]) -> i32 {
    unsafe { host_proc_spawn(cmd.as_ptr(), cmd.len(), args.as_ptr(), args.len(), opts.as_ptr(), opts.len()) }
}
pub fn proc_error() -> i32 {
    result_str(b"")
}
pub fn proc_read(h: i32, what: i32) -> i32 {
    match unsafe { host_proc_read(h, what) } {
        -1 => crate::fs::concat(&[b"."]),
        n if n >= 0 => result_str(b"+"),
        _ => result_str(b"-"),
    }
}
pub fn proc_write(h: i32, data: &[u8]) -> i32 {
    if unsafe { host_proc_write(h, data.as_ptr(), data.len()) } >= 0 {
        return crate::fs::concat(&[]);
    }
    result_str(b"")
}
pub fn proc_close(h: i32) {
    unsafe { host_proc_close(h) }
}
pub fn proc_kill(h: i32) {
    unsafe { host_proc_kill(h) }
}
pub fn proc_wait(h: i32) -> i32 {
    unsafe { host_proc_wait(h) }
}

pub fn proc_run2(cmd: &[u8], args: &[u8], opts: &[u8], stdin: &[u8], inherit: bool) -> i32 {
    let n = unsafe { host_proc_run2(cmd.as_ptr(), cmd.len(), args.as_ptr(), args.len(), opts.as_ptr(), opts.len(), stdin.as_ptr(), stdin.len(), inherit as i32) };
    result_str(if n >= 0 { b"+" } else { b"-" })
}

pub fn proc_run(cmd: &[u8], args: &[u8], inherit: bool) -> i32 {
    let n = unsafe { host_proc_run(cmd.as_ptr(), cmd.len(), args.as_ptr(), args.len(), inherit as i32) };
    result_str(if n >= 0 { b"+" } else { b"-" })
}

/// The pending result as a Tin string, after `prefix`.
/** The host's result buffer as a new Tin string. */
#[allow(dead_code)]
pub fn result_string() -> i32 {
    result_str(b"")
}

fn result_str(prefix: &[u8]) -> i32 {
    unsafe {
        let n = result_len().max(0) as usize;
        let (s, data) = crate::fs::str_with(prefix.len() + n);
        core::ptr::copy_nonoverlapping(prefix.as_ptr(), data, prefix.len());
        result_read(data.add(prefix.len()));
        s
    }
}

pub fn fs_read(path: &[u8]) -> i32 {
    let n = unsafe { host_fs_read(path.as_ptr(), path.len()) };
    result_str(if n >= 0 { b"+" } else { b"-" })
}

pub fn fs_write(path: &[u8], data: &[u8]) -> i32 {
    if unsafe { host_fs_write(path.as_ptr(), path.len(), data.as_ptr(), data.len()) } >= 0 {
        return crate::fs::concat(&[]);
    }
    result_str(b"")
}

pub fn fs_list(path: &[u8]) -> i32 {
    let n = unsafe { host_fs_list(path.as_ptr(), path.len()) };
    result_str(if n >= 0 { b"+" } else { b"-" })
}

pub fn fs_info(path: &[u8]) -> i32 {
    let n = unsafe { host_fs_info(path.as_ptr(), path.len()) };
    result_str(if n >= 0 { b"+" } else { b"-" })
}

pub fn fs_real(path: &[u8]) -> i32 {
    if unsafe { host_fs_real(path.as_ptr(), path.len()) } < 0 {
        return crate::fs::concat(&[]);
    }
    result_str(b"")
}

pub fn fs_change(op: i32, a: &[u8], b: &[u8]) -> i32 {
    if unsafe { host_fs_change(op, a.as_ptr(), a.len(), b.as_ptr(), b.len()) } >= 0 {
        return crate::fs::concat(&[]);
    }
    result_str(b"")
}

pub fn fs_stat(path: &[u8]) -> i32 {
    unsafe { host_fs_stat(path.as_ptr(), path.len()) }
}

const STDIN: i32 = 1;

/// Is stdin a terminal? Only then may a person be asked (approve).
pub fn stdin_is_tty() -> bool {
    unsafe { host_stdin_is_tty() == 1 }
}

/// Drop what was typed ahead of a question (the terminal's input queue, an unfinished line too).
pub fn discard_input() {
    unsafe { host_stdin_discard() }
}

pub fn write_all(fd: i32, b: &[u8]) {
    unsafe { fd_write(fd, b.as_ptr(), b.len()) };
}

/// Read stdin into buf; 0 at end of input (or on an error). Parks while nothing is there.
pub fn read(buf: &mut [u8]) -> usize {
    loop {
        let n = unsafe { stdin_read(buf.as_mut_ptr(), buf.len()) };
        if n > 0 {
            return n as usize;
        }
        if n < 0 {
            return 0;
        }
        unsafe { park(&STDIN, 1, -1) };
    }
}

pub fn exit(code: i32) -> ! {
    unsafe { host_exit(code) }
}

pub fn random_u64() -> u64 {
    let mut b = [0u8; 8];
    // no secure random source: stop rather than hand out zeros (randomBytes makes keys and salts)
    if unsafe { random_fill(b.as_mut_ptr(), 8) } != 0 { crate::fatal(b"randomBytes: the system gave no random bytes") }
    u64::from_le_bytes(b)
}

/// digest(kind, key, data, out) of lib.rs tin_digest: the native host's (the CPU's SHA instructions)
pub fn digest(kind: i32, key: i32, data: i32, out: i32) -> i32 {
    unsafe {
        let (k, d) = (super::bytes_of(key), super::bytes_of(data));
        (host_digest(kind, k.as_ptr(), k.len(), d.as_ptr(), d.len(), out as usize as *mut u8) == 1) as i32
    }
}

pub fn wall_ms() -> f64 {
    unsafe { clock_wall_ms() }
}

pub fn mono_ns() -> u64 {
    unsafe { clock_mono_ns() as u64 }
}

pub fn sleep_ns(ns: u64) {
    let deadline = mono_ns() + ns;
    while mono_ns() < deadline {
        unsafe { park(core::ptr::null(), 0, deadline as i64) };
    }
}

/// The pending result as bytes in Tin's memory (copied once; callers cache what they keep).
unsafe fn take(n: i32) -> &'static [u8] {
    let p = tin_alloc(n.max(1)) as usize as *mut u8;
    result_read(p);
    core::slice::from_raw_parts(p, n as usize)
}

pub fn env(name: &[u8]) -> Option<&'static [u8]> {
    unsafe {
        let n = env_get(name.as_ptr(), name.len());
        if n < 0 { None } else { Some(take(n)) }
    }
}

pub fn for_each_arg(f: &mut dyn FnMut(&[u8])) {
    unsafe {
        let n = args();
        if n <= 0 {
            return;
        }
        for a in take(n).split(|&c| c == 0) {
            f(a)
        }
    }
}

// ── outgoing HTTP (the L1 net code in lib.rs drives these) ─────────────────

/// Error codes of the ABI: after one, the result buffer holds the message.
pub const END: i32 = -1;

/// Start a request → handle > 1, or Err(message).
pub fn http_request(method: &[u8], url: &[u8], headers: &[u8], body: &[u8]) -> Result<i32, (i32, &'static [u8])> {
    unsafe {
        let h = host_http_request(method.as_ptr(), method.len(), url.as_ptr(), url.len(), headers.as_ptr(), headers.len(), body.as_ptr(), body.len());
        if h > 0 { Ok(h) } else { Err((h, error_text(h))) }
    }
}

/// The message an error left in the result buffer (ABI v1: every error leaves one).
unsafe fn error_text(_code: i32) -> &'static [u8] {
    let n = result_len();
    if n > 0 { take(n) } else { b"network error" }
}

/// Wait for the status line → (status, headers), or Err(message).
pub fn http_head(h: i32) -> Result<(i32, &'static [u8]), (i32, &'static [u8])> {
    loop {
        let n = unsafe { host_http_head(h) };
        if n == 0 {
            unsafe { park(&h, 1, -1) };
            continue;
        }
        return unsafe {
            if n > 0 {
                let l = result_len();
                Ok((n, if l > 0 { take(l) } else { b"" }))
            } else {
                Err((n, error_text(n)))
            }
        };
    }
}

/// The next body bytes into buf: Ok(n>0), Ok(0) at the end, Err(message).
pub fn body_read(h: i32, buf: &mut [u8]) -> Result<usize, (i32, &'static [u8])> {
    loop {
        let n = unsafe { host_body_read(h, buf.as_mut_ptr(), buf.len()) };
        if n > 0 { return Ok(n as usize) }
        if n == END { return Ok(0) }
        if n == 0 { unsafe { park(&h, 1, -1) }; continue }
        return Err((n, unsafe { error_text(n) }));
    }
}

pub fn close(h: i32) {
    unsafe { host_close(h) };
}

// ── a `server` over the Host ABI (feature "abiserve": `tin build --native` of a server) ──────
//
// The host accepts a connection and calls the export `tin_serve(req)` on a fresh instance (the PHP model).
// Routing and the response encoding are Tin code (src/wasi-serve.ts, the module's `__tin_serve`), as for
// `wasmtime serve`; this only moves bytes between the ABI and that function.

#[cfg(feature = "abiserve")]
#[link(wasm_import_module = "tinhost")]
extern "C" {
    #[link_name = "serve_head"]
    fn host_serve_head(req: i32) -> i32;
    #[link_name = "resp_start"]
    fn host_resp_start(req: i32, status: i32, h: *const u8, hl: usize) -> i32;
    #[link_name = "body_write"]
    fn host_body_write(req: i32, p: *const u8, n: usize) -> i32;
}


/// serve.ts DEFAULT_LIMITS.maxBodyBytes
#[cfg(feature = "abiserve")]
const MAX_BODY: usize = 1 << 20;

#[cfg(feature = "abiserve")]
unsafe fn respond(req: i32, status: i32, head: &[u8], body: &[u8]) {
    REQ = -1;
    host_resp_start(req, status, head.as_ptr(), head.len());
    let mut rest = body;
    while !rest.is_empty() {
        let n = host_body_write(req, rest.as_ptr(), rest.len());
        if n < 0 { break } // the client went away
        if n == 0 { park(&req, 1, -1); continue }
        rest = &rest[n as usize..];
    }
    host_close(req);
}

/// The request being answered (-1 once its response has started).
#[cfg(feature = "abiserve")]
static mut REQ: i32 = -1;

/// The request whose response is a stream (sse.rs), -1: none.
#[cfg(feature = "abiserve")]
static mut STREAM: i32 = -1;

/// Answer the request being answered with a stream: the status and "name: value\n" lines now; its body is what
/// stream_write writes, and stream_end ends it. false: it was answered already. tinhost.c sends a body without a
/// length chunked (each write one chunk, sent at once), and when the response is an event stream and its client goes
/// away, it ends the request there (src/native/abi.c drops the instance: no more model calls or tools).
#[cfg(feature = "abiserve")]
pub unsafe fn stream_start(status: i32, head: &[u8]) -> bool {
    let req = ANSWER_TO;
    if req < 0 || REQ < 0 {
        return false;
    }
    ANSWER_TO = -1;
    REQ = -1;
    STREAM = req;
    host_resp_start(req, status, head.as_ptr(), head.len());
    true
}

/// Bytes of the stream's body; false when its client went away.
#[cfg(feature = "abiserve")]
pub unsafe fn stream_write(p: &[u8]) -> bool {
    let mut rest = p;
    while !rest.is_empty() {
        let n = host_body_write(STREAM, rest.as_ptr(), rest.len());
        if n < 0 {
            return false;
        }
        if n == 0 {
            park(core::ptr::addr_of!(STREAM), 1, -1);
            continue;
        }
        rest = &rest[n as usize..];
    }
    true
}

/// The end of the stream: the last chunk, and the connection kept or closed (tinhost.c th_close).
#[cfg(feature = "abiserve")]
pub unsafe fn stream_end() {
    if STREAM >= 0 {
        host_close(STREAM);
        STREAM = -1;
    }
}

/// A Tin panic during a request: 500 with serve.ts's JSON problem, {"error": "panic: <message>"} (as host_p2_serve.rs);
/// after an event stream started, its error event (sse.rs).
#[cfg(feature = "abiserve")]
pub fn serve_panic(msg: &[u8]) {
    unsafe {
        if crate::sse::is_open() {
            return crate::sse::panic(msg);
        }
        if REQ < 0 {
            return;
        }
        let req = REQ;
        REQ = -1;
        let mut cap = 64 + msg.len() * 6;
        let p = tin_alloc(cap as i32) as usize as *mut u8;
        let mut len = 0usize;
        let mut put = |c: &[u8]| {
            if len + c.len() <= cap {
                core::ptr::copy_nonoverlapping(c.as_ptr(), p.add(len), c.len());
                len += c.len();
            }
        };
        put(b"{\n  \"error\": \"panic: ");
        crate::json_escape(msg, &mut |c| put(c));
        put(b"\"\n}\n");
        cap = len;
        respond(req, 500, b"content-type: application/json; charset=utf-8\n", core::slice::from_raw_parts(p, cap));
    }
}

#[cfg(feature = "abiserve")]
#[no_mangle]
pub unsafe extern "C" fn tin_serve(req: i32) {
    crate::begin();
    REQ = req;
    // "METHOD /path?query\n" + "name: value\n" lines
    let n = host_serve_head(req);
    let head: &[u8] = if n > 0 { take(n) } else { b"GET /\n" };
    let nl = head.iter().position(|&b| b == b'\n').unwrap_or(head.len());
    let line = &head[..nl];
    let sp = line.iter().position(|&b| b == b' ').unwrap_or(line.len());
    let method = &line[..sp];
    let target = if sp < line.len() { &line[sp + 1..] } else { &b"/"[..] };
    let headers = &head[(nl + 1).min(head.len())..];
    // the body, at most MAX_BODY bytes
    let mut cap = 4096usize;
    let mut p = tin_alloc(cap as i32) as usize as *mut u8;
    let mut len = 0usize;
    loop {
        if len == cap {
            let q = tin_alloc((cap * 2) as i32) as usize as *mut u8;
            core::ptr::copy_nonoverlapping(p, q, len);
            p = q;
            cap *= 2;
        }
        match body_read(req, core::slice::from_raw_parts_mut(p.add(len), cap - len)) {
            Ok(0) => break,
            // a chunk size that is not hex, or the client left mid-body: not a body to hand the program as whole
            Err(_) => {
                let msg = b"{\n  \"error\": \"the request body is broken: a bad chunk size, or it ended early\"\n}\n";
                return respond(req, 400, b"content-type: application/json; charset=utf-8\n", msg);
            }
            Ok(k) => len += k,
        }
        if len > MAX_BODY {
            // read the rest (up to 64 MiB) before answering, so the client is not cut off mid-upload (EPIPE)
            let mut scratch = [0u8; 16384];
            let mut more = 0usize;
            while more < (64 << 20) {
                match body_read(req, &mut scratch) {
                    Ok(0) | Err(_) => break,
                    Ok(k) => more += k,
                }
            }
            let msg = b"{\n  \"error\": \"request body over 1048576 bytes\"\n}\n";
            return respond(req, 413, b"content-type: application/json; charset=utf-8\n", msg);
        }
    }
    let body = core::slice::from_raw_parts(p, len);
    ANSWER_TO = req;
    ANSWER_HEAD = method == b"HEAD";
    crate::serve_request(method, target, headers, body)
}

/// Where serve_answer writes: the request, and whether it was HEAD
#[cfg(feature = "abiserve")]
static mut ANSWER_TO: i32 = -1;
#[cfg(feature = "abiserve")]
static mut ANSWER_HEAD: bool = false;

/// The router's answer, "status\nname: value\n...\n\nbody", as the HTTP response (once); after an event stream, its end
#[cfg(feature = "abiserve")]
pub unsafe fn serve_answer(answer: &[u8]) {
    if crate::sse::is_open() {
        return crate::sse::end();
    }
    let req = ANSWER_TO;
    if req < 0 || REQ < 0 {
        return;
    }
    ANSWER_TO = -1;
    let nl = answer.iter().position(|&b| b == b'\n').unwrap_or(answer.len());
    let status = answer[..nl].iter().fold(0i32, |a, &d| a * 10 + (d as i32 - 48));
    let rest = &answer[(nl + 1).min(answer.len())..];
    if status == 101 {
        // the router accepted a WebSocket upgrade: "101\nsec-websocket-key: <key>\n\n"
        REQ = -1;
        // a ws route with handlers: the connection goes to the hub process (wasi-shim/src/hub.rs); a full hub is a 503
        // before switching protocols (src/serve-node.ts maxSockets)
        if rest.windows(11).any(|w| w == b"x-tin-wsh: ") && !crate::hub::room() {
            respond(req, 503, b"content-type: text/plain\nretry-after: 5\n", b"too many connections\n");
            return;
        }
        if crate::hub::handoff(req, rest) {
            return;
        }
        let key = rest.split(|&c| c == b'\n').find_map(|l| l.strip_prefix(b"sec-websocket-key: ")).unwrap_or(b"");
        crate::ws::accept(req, key);
        return;
    }
    let split = rest.windows(2).position(|w| w == b"\n\n");
    let (h, b) = match split {
        Some(i) => (&rest[..i + 1], &rest[i + 2..]),
        None if rest.first() == Some(&b'\n') => (&b""[..], &rest[1..]),
        None => (rest, &b""[..]),
    };
    respond(req, status, h, if ANSWER_HEAD { b"" } else { b });
}

// robot_cmd (ABI v1, additive): a body's own verbs and state ("status", "estop [by]", "resume <operator>", "hold"); the
// answer is the pending result, "" when done. Local worlds answer "" (src/native/robot.c). Appended, so no line moves.
#[link(wasm_import_module = "tinhost")]
extern "C" {
    #[link_name = "robot_cmd"]
    fn host_robot_cmd(h: i32, c: *const u8, n: usize);
}
pub fn robot_cmd(h: i32, c: &[u8]) -> i32 {
    unsafe { host_robot_cmd(h, c.as_ptr(), c.len()) };
    result_str(b"")
}

// bytes_encode / bytes_decode (ABI v1, additive): a leading part of a base64 (kind 0) or hex (kind 1) encoding, done by
// the host (src/native/tinhost.c th_bytes_encode: NEON, SSSE3); the answer is how much of the input it did, which may
// be none. The addresses are Tin's, in this same memory. Appended, so no line moves.
#[link(wasm_import_module = "tinhost")]
extern "C" {
    #[link_name = "bytes_encode"]
    fn host_bytes_encode(kind: i32, src: i32, n: i32, dst: i32) -> i32;
    #[link_name = "bytes_decode"]
    fn host_bytes_decode(kind: i32, src: i32, n: i32, dst: i32) -> i32;
}
pub fn bytes_encode(kind: i32, src: i32, n: i32, dst: i32) -> i32 { unsafe { host_bytes_encode(kind, src, n, dst) } }
pub fn bytes_decode(kind: i32, src: i32, n: i32, dst: i32) -> i32 { unsafe { host_bytes_decode(kind, src, n, dst) } }
