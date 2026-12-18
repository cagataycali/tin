//! L2 on WASI 0.2: the component imports `wasi:*@0.2.6` (canonical ABI, lowered by hand —
//! a dozen calls do not justify wit-bindgen and an allocator). `src/wasi.ts` links this into the
//! Tin module and wraps the result into a component with the template in src/wasi-p2-template.wasm.

use super::tin_alloc;

#[path = "host_p2_fs.rs"]
mod fs;
pub use fs::{fs_change, fs_info, fs_list, fs_read, fs_real, fs_stat, fs_write};
#[cfg(feature = "http")]
#[path = "host_p2_http.rs"]
mod http;
#[cfg(feature = "serve")]
#[path = "host_p2_serve.rs"]
mod serve;
#[cfg(feature = "serve")]
pub use serve::{serve_answer, serve_panic, stream_end, stream_start, stream_write};
#[cfg(feature = "http")]
pub use http::{body_read, close, http_head, http_request};

#[link(wasm_import_module = "wasi:cli/stdout@0.2.6")]
extern "C" {
    #[link_name = "get-stdout"]
    fn get_stdout() -> i32;
}
#[link(wasm_import_module = "wasi:cli/stderr@0.2.6")]
extern "C" {
    #[link_name = "get-stderr"]
    fn get_stderr() -> i32;
}
#[link(wasm_import_module = "wasi:cli/stdin@0.2.6")]
extern "C" {
    #[link_name = "get-stdin"]
    fn get_stdin() -> i32;
}
#[link(wasm_import_module = "wasi:cli/terminal-stdin@0.2.6")]
extern "C" {
    #[link_name = "get-terminal-stdin"]
    fn get_terminal_stdin(ret: *mut u32);
}
#[link(wasm_import_module = "wasi:cli/terminal-input@0.2.6")]
extern "C" {
    #[link_name = "[resource-drop]terminal-input"]
    fn drop_terminal_input(t: i32);
}

/// Is stdin a terminal? Only then may a person be asked (approve).
pub fn stdin_is_tty() -> bool {
    let mut ret = [0u32; 2];
    unsafe {
        get_terminal_stdin(ret.as_mut_ptr());
        if ret[0] & 0xff == 1 {
            drop_terminal_input(ret[1] as i32);
            return true;
        }
    }
    false
}

#[link(wasm_import_module = "wasi:cli/exit@0.2.6")]
extern "C" {
    #[link_name = "exit"]
    fn cli_exit(status_is_err: i32) -> !;
    #[link_name = "exit-with-code"]
    fn cli_exit_with_code(code: i32) -> !;
}
#[link(wasm_import_module = "wasi:cli/environment@0.2.6")]
extern "C" {
    #[link_name = "get-environment"]
    fn get_environment(ret: *mut u32);
    #[link_name = "get-arguments"]
    fn get_arguments(ret: *mut u32);
}
#[link(wasm_import_module = "wasi:io/streams@0.2.6")]
extern "C" {
    #[link_name = "[method]input-stream.subscribe"]
    fn input_subscribe(s: i32) -> i32;
    #[link_name = "[method]output-stream.blocking-write-and-flush"]
    fn blocking_write_and_flush(s: i32, p: *const u8, n: usize, ret: *mut u32);
    #[link_name = "[method]input-stream.blocking-read"]
    fn blocking_read(s: i32, n: i64, ret: *mut u32);
}
#[link(wasm_import_module = "wasi:io/error@0.2.6")]
extern "C" {
    #[link_name = "[resource-drop]error"]
    fn drop_error(e: i32);
}
#[link(wasm_import_module = "wasi:io/poll@0.2.6")]
extern "C" {
    #[link_name = "[method]pollable.block"]
    fn pollable_block(p: i32);
    #[link_name = "[method]pollable.ready"]
    fn pollable_ready(p: i32) -> i32;
    #[link_name = "[resource-drop]pollable"]
    fn drop_pollable(p: i32);
}
#[link(wasm_import_module = "wasi:clocks/monotonic-clock@0.2.6")]
extern "C" {
    #[link_name = "now"]
    fn mono_now() -> i64;
    #[link_name = "subscribe-duration"]
    fn subscribe_duration(ns: i64) -> i32;
}
#[link(wasm_import_module = "wasi:clocks/wall-clock@0.2.6")]
extern "C" {
    // writes a datetime record { seconds: u64, nanoseconds: u32 } at the pointer
    #[link_name = "now"]
    fn wall_now(out: *mut u64);
}
#[link(wasm_import_module = "wasi:random/random@0.2.6")]
extern "C" {
    #[link_name = "get-random-u64"]
    fn get_random_u64() -> i64;
}

// ── cabi_realloc: where the host puts lists it returns ─────────────────────
// A call that returns bytes into a buffer we own sets TARGET first; anything else
// (environment, arguments: read once) goes to Tin's allocator.
static mut TARGET: *mut u8 = core::ptr::null_mut();
static mut TARGET_CAP: usize = 0;

#[no_mangle]
pub unsafe extern "C" fn cabi_realloc(old: *mut u8, old_size: usize, align: usize, size: usize) -> *mut u8 {
    if !TARGET.is_null() && old.is_null() && size <= TARGET_CAP {
        let p = TARGET;
        TARGET = core::ptr::null_mut();
        return p;
    }
    let p = ((tin_alloc((size + align) as i32) as usize + align - 1) & !(align - 1)) as *mut u8;
    if !old.is_null() {
        core::ptr::copy_nonoverlapping(old, p, old_size.min(size));
    }
    p
}

static mut STDOUT: i32 = -1;
static mut STDERR: i32 = -1;
static mut STDIN: i32 = -1;

pub fn write_all(fd: i32, mut b: &[u8]) {
    unsafe {
        let s = if fd == 2 {
            if STDERR < 0 { STDERR = get_stderr() }
            STDERR
        } else {
            if STDOUT < 0 { STDOUT = get_stdout() }
            STDOUT
        };
        while !b.is_empty() {
            // blocking-write-and-flush takes at most 4096 bytes per call
            let n = b.len().min(4096);
            let mut ret = [0u32; 3];
            blocking_write_and_flush(s, b.as_ptr(), n, ret.as_mut_ptr());
            if ret[0] & 0xff != 0 {
                if ret[1] & 0xff == 0 { drop_error(ret[2] as i32) }
                return;
            }
            b = &b[n..];
        }
    }
}

/// Read stdin into buf; 0 at end of input (or on an error).
pub fn read(buf: &mut [u8]) -> usize {
    unsafe {
        if STDIN < 0 { STDIN = get_stdin() }
        TARGET = buf.as_mut_ptr();
        TARGET_CAP = buf.len();
        let mut ret = [0u32; 3];
        blocking_read(STDIN, buf.len() as i64, ret.as_mut_ptr());
        TARGET = core::ptr::null_mut();
        if ret[0] & 0xff != 0 {
            if ret[1] & 0xff == 0 { drop_error(ret[2] as i32) }
            return 0;
        }
        let (p, n) = (ret[1] as usize as *const u8, ret[2] as usize);
        if p != buf.as_ptr() && n > 0 {
            core::ptr::copy_nonoverlapping(p, buf.as_mut_ptr(), n.min(buf.len()));
        }
        n
    }
}

/// Read and drop what is waiting on stdin (typed ahead of a question): the complete lines, a terminal keeps an
/// unfinished one to itself.
pub fn discard_input() {
    let mut buf = [0u8; 256];
    for _ in 0..256 {
        let ready = unsafe {
            if STDIN < 0 { STDIN = get_stdin() }
            let p = input_subscribe(STDIN);
            // the host reads stdin on the side, from the first time it is asked: ask, give it a moment, ask again
            let mut ready = pollable_ready(p) & 0xff != 0;
            if !ready {
                sleep_ns(30_000_000);
                ready = pollable_ready(p) & 0xff != 0;
            }
            drop_pollable(p);
            ready
        };
        if !ready || read(&mut buf) == 0 {
            return;
        }
    }
}

pub fn exit(code: i32) -> ! {
    // exit takes result<_, _> (0 or 1 only); any other status needs exit-with-code, @unstable in
    // 0.2.6 but answered by wasmtime without a flag. Status is a u8, as on every OS.
    unsafe {
        if code == 0 {
            cli_exit(0)
        }
        cli_exit_with_code(code & 0xff)
    }
}

pub fn random_u64() -> u64 {
    unsafe { get_random_u64() as u64 }
}

pub fn wall_ms() -> f64 {
    let mut d = [0u64; 2];
    unsafe { wall_now(d.as_mut_ptr()) };
    d[0] as f64 * 1e3 + (d[1] as u32) as f64 / 1e6
}

pub fn mono_ns() -> u64 {
    unsafe { mono_now() as u64 }
}

pub fn sleep_ns(ns: u64) {
    unsafe {
        let p = subscribe_duration(ns as i64);
        pollable_block(p);
        drop_pollable(p);
    }
}

// list<tuple<string, string>>: 16 bytes per entry; list<string>: 8
static mut ENV: *const u32 = core::ptr::null();
static mut ENV_COUNT: usize = 0;

unsafe fn slice<'a>(p: u32, n: u32) -> &'a [u8] {
    core::slice::from_raw_parts(p as usize as *const u8, n as usize)
}

pub fn env(want: &[u8]) -> Option<&'static [u8]> {
    unsafe {
        if ENV.is_null() {
            let mut ret = [0u32; 2];
            get_environment(ret.as_mut_ptr());
            ENV = ret[0] as usize as *const u32;
            ENV_COUNT = ret[1] as usize;
        }
        for i in 0..ENV_COUNT {
            let e = ENV.add(i * 4);
            if slice(*e, *e.add(1)) == want {
                return Some(slice(*e.add(2), *e.add(3)));
            }
        }
        None
    }
}

/// Every argument after the first (wasmtime passes the component's name there, like argv[0]).
pub fn for_each_arg(f: &mut dyn FnMut(&[u8])) {
    unsafe {
        let mut ret = [0u32; 2];
        get_arguments(ret.as_mut_ptr());
        let list = ret[0] as usize as *const u32;
        for i in 1..ret[1] as usize {
            f(slice(*list.add(i * 2), *list.add(i * 2 + 1)));
        }
    }
}

/// std exec: WASI has no way to start a program (the same words as src/fs-host.ts EXEC_UNAVAILABLE).
const NO_PROC: &[u8] = b"running programs is not available here: run it with tin run or build it --native";
pub fn proc_spawn(_cmd: &[u8], _args: &[u8], _opts: &[u8]) -> i32 {
    0
}
pub fn proc_error() -> i32 {
    crate::fs::concat(&[NO_PROC])
}
pub fn proc_read(_h: i32, _what: i32) -> i32 {
    crate::fs::concat(&[b"-", NO_PROC])
}
pub fn proc_write(_h: i32, _data: &[u8]) -> i32 {
    crate::fs::concat(&[NO_PROC])
}
pub fn proc_close(_h: i32) {}
pub fn proc_kill(_h: i32) {}
pub fn proc_wait(_h: i32) -> i32 {
    -1
}

pub fn proc_run2(cmd: &[u8], args: &[u8], _opts: &[u8], _stdin: &[u8], inherit: bool) -> i32 {
    proc_run(cmd, args, inherit)
}

pub fn proc_run(_cmd: &[u8], _args: &[u8], _inherit: bool) -> i32 {
    crate::fs::concat(&[b"-running programs is not available here: run it with tin run or build it --native"])
}
