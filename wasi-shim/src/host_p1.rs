//! L2 on WASI preview 1 (`wasi_snapshot_preview1`): `--target wasi --preview1`.

use super::tin_alloc;

#[repr(C)]
struct Iov {
    ptr: *const u8,
    len: usize,
}

#[link(wasm_import_module = "wasi_snapshot_preview1")]
extern "C" {
    fn fd_write(fd: i32, iovs: *const Iov, n: i32, written: *mut usize) -> i32;
    fn fd_read(fd: i32, iovs: *const Iov, n: i32, read: *mut usize) -> i32;
    fn proc_exit(code: i32) -> !;
    fn random_get(buf: *mut u8, len: usize) -> i32;
    fn clock_time_get(id: i32, precision: u64, out: *mut u64) -> i32;
    fn poll_oneoff(subs: *const u8, events: *mut u8, n: i32, nevents: *mut i32) -> i32;
    fn environ_sizes_get(count: *mut usize, size: *mut usize) -> i32;
    fn environ_get(environ: *mut *mut u8, buf: *mut u8) -> i32;
    fn args_sizes_get(count: *mut usize, size: *mut usize) -> i32;
    fn args_get(argv: *mut *mut u8, buf: *mut u8) -> i32;
    fn fd_fdstat_get(fd: i32, stat: *mut u8) -> i32;
}

/// Is stdin a terminal (a character device)? Only then may a person be asked (approve).
pub fn stdin_is_tty() -> bool {
    let mut st = [0u8; 24];
    unsafe { fd_fdstat_get(0, st.as_mut_ptr()) == 0 && st[0] == 2 }
}

pub fn write_all(fd: i32, mut b: &[u8]) {
    while !b.is_empty() {
        let iov = Iov { ptr: b.as_ptr(), len: b.len() };
        let mut n = 0usize;
        if unsafe { fd_write(fd, &iov, 1, &mut n) } != 0 || n == 0 {
            return;
        }
        b = &b[n..];
    }
}

/// Read stdin into buf; 0 at end of input (or on an error).
pub fn read(buf: &mut [u8]) -> usize {
    let iov = Iov { ptr: buf.as_ptr(), len: buf.len() };
    let mut n = 0usize;
    if unsafe { fd_read(0, &iov, 1, &mut n) } != 0 {
        return 0;
    }
    n
}

/// Read and drop what is waiting on stdin (typed ahead of a question): the complete lines, a terminal keeps an
/// unfinished one to itself.
pub fn discard_input() {
    let mut buf = [0u8; 256];
    for _ in 0..256 {
        // two subscriptions: stdin readable (fd_read on fd 0, userdata 1) and a 30 ms monotonic clock (userdata 2)
        let mut subs = [0u8; 96];
        subs[0] = 1;
        subs[8] = 1;
        subs[48] = 2;
        subs[48 + 16..48 + 20].copy_from_slice(&1u32.to_le_bytes());
        subs[48 + 24..48 + 32].copy_from_slice(&30_000_000u64.to_le_bytes());
        let mut events = [0u8; 64];
        let mut n = 0;
        if unsafe { poll_oneoff(subs.as_ptr(), events.as_mut_ptr(), 2, &mut n) } != 0 {
            return;
        }
        let readable = (0..n.clamp(0, 2) as usize).any(|i| events[i * 32] == 1);
        if !readable || read(&mut buf) == 0 {
            return;
        }
    }
}

pub fn exit(code: i32) -> ! {
    unsafe { proc_exit(code) }
}

pub fn random_u64() -> u64 {
    let mut b = [0u8; 8];
    // no secure random source: stop rather than hand out zeros (randomBytes makes keys and salts)
    if unsafe { random_get(b.as_mut_ptr(), 8) } != 0 { crate::fatal(b"randomBytes: the system gave no random bytes") }
    u64::from_le_bytes(b)
}

pub fn wall_ms() -> f64 {
    let mut t = 0u64;
    unsafe { clock_time_get(0, 1000, &mut t) };
    t as f64 / 1e6
}

pub fn mono_ns() -> u64 {
    let mut t = 0u64;
    unsafe { clock_time_get(1, 1000, &mut t) };
    t
}

pub fn sleep_ns(ns: u64) {
    // one relative monotonic-clock subscription (wasi subscription_t, 48 bytes)
    let mut sub = [0u8; 48];
    sub[8] = 0; // eventtype clock
    sub[16..20].copy_from_slice(&1u32.to_le_bytes()); // monotonic
    sub[24..32].copy_from_slice(&ns.to_le_bytes());
    let mut event = [0u8; 32];
    let mut n = 0;
    unsafe { poll_oneoff(sub.as_ptr(), event.as_mut_ptr(), 1, &mut n) };
}

static mut ENV: *const *const u8 = core::ptr::null();
static mut ENV_COUNT: usize = 0;

unsafe fn cstr<'a>(p: *const u8) -> &'a [u8] {
    let mut n = 0;
    while *p.add(n) != 0 {
        n += 1;
    }
    core::slice::from_raw_parts(p, n)
}

pub fn env(want: &[u8]) -> Option<&'static [u8]> {
    unsafe {
        if ENV.is_null() {
            let (mut count, mut size) = (0usize, 0usize);
            environ_sizes_get(&mut count, &mut size);
            let ptrs = tin_alloc((count * 4 + 4) as i32) as usize as *mut *mut u8;
            let buf = tin_alloc(size as i32 + 1) as usize as *mut u8;
            environ_get(ptrs, buf);
            ENV = ptrs as *const *const u8;
            ENV_COUNT = count;
        }
        for i in 0..ENV_COUNT {
            let e = cstr(*ENV.add(i));
            if e.len() > want.len() && e[want.len()] == b'=' && &e[..want.len()] == want {
                return Some(&e[want.len() + 1..]);
            }
        }
        None
    }
}

/// Every argument after argv[0] (the .wasm or the executable: `tin run` does not pass it either).
pub fn for_each_arg(f: &mut dyn FnMut(&[u8])) {
    unsafe {
        let (mut count, mut size) = (0usize, 0usize);
        args_sizes_get(&mut count, &mut size);
        let ptrs = tin_alloc((count * 4 + 4) as i32) as usize as *mut *mut u8;
        let buf = tin_alloc(size as i32 + 1) as usize as *mut u8;
        args_get(ptrs, buf);
        for i in 1..count {
            f(cstr(*ptrs.add(i)));
        }
    }
}

// ── files: paths resolve against the preopened directories (wasmtime --dir) ──

use crate::fs::{self, Code};

#[link(wasm_import_module = "wasi_snapshot_preview1")]
extern "C" {
    fn fd_prestat_get(fd: i32, out: *mut u32) -> i32;
    fn fd_prestat_dir_name(fd: i32, buf: *mut u8, len: usize) -> i32;
    fn path_open(fd: i32, dirflags: u32, path: *const u8, len: usize, oflags: u32, base: u64, inheriting: u64, fdflags: u32, out: *mut i32) -> i32;
    fn path_filestat_get(fd: i32, flags: u32, path: *const u8, len: usize, out: *mut u64) -> i32;
    fn fd_readdir(fd: i32, buf: *mut u8, len: usize, cookie: u64, used: *mut usize) -> i32;
    fn fd_close(fd: i32) -> i32;
    fn path_create_directory(fd: i32, path: *const u8, len: usize) -> i32;
    fn path_remove_directory(fd: i32, path: *const u8, len: usize) -> i32;
    fn path_unlink_file(fd: i32, path: *const u8, len: usize) -> i32;
    fn path_rename(fd: i32, old: *const u8, old_len: usize, new_fd: i32, new: *const u8, new_len: usize) -> i32;
}

const FOLLOW: u32 = 1;
const R_READ: u64 = (1 << 1) | (1 << 2) | (1 << 5) | (1 << 14) | (1 << 21);
const R_WRITE: u64 = (1 << 2) | (1 << 5) | (1 << 6) | (1 << 21);

fn code(errno: i32) -> Code {
    match errno {
        44 => Code::NoEnt,
        31 => Code::IsDir,
        54 => Code::NotDir,
        2 | 63 => Code::Access,
        76 => Code::NotCapable,
        20 => Code::Exist,
        51 => Code::NoSpc,
        69 => Code::Rofs,
        37 => Code::NameTooLong,
        32 => Code::Loop,
        28 => Code::Inval,
        55 => Code::NotEmpty,
        75 => Code::XDev,
        _ => Code::Io,
    }
}

/// The preopened directory that holds path, and the path relative to it.
fn resolve(path: &[u8]) -> Option<(i32, &[u8])> {
    let mut best: Option<(i32, &[u8], usize)> = None;
    let mut fd = 3;
    loop {
        let mut pre = [0u32; 2];
        if unsafe { fd_prestat_get(fd, pre.as_mut_ptr()) } != 0 {
            break;
        }
        let n = pre[1] as usize;
        let mut name = [0u8; 1024];
        if pre[0] & 0xff == 0 && n <= name.len() && unsafe { fd_prestat_dir_name(fd, name.as_mut_ptr(), n) } == 0 {
            // some runtimes count a trailing NUL
            let name = &name[..n];
            let name = if name.last() == Some(&0) { &name[..n - 1] } else { name };
            if let Some((rel, score)) = fs::under(name, path) {
                if best.map_or(true, |b| score > b.2) {
                    best = Some((fd, rel, score));
                }
            }
        }
        fd += 1;
    }
    best.map(|(fd, rel, _)| (fd, rel))
}

/// (file type, size): 3 = a directory.
fn stat(dir: i32, rel: &[u8]) -> Result<(u8, u64), i32> {
    let mut st = [0u64; 8];
    let e = unsafe { path_filestat_get(dir, FOLLOW, rel.as_ptr(), rel.len(), st.as_mut_ptr()) };
    if e != 0 {
        return Err(e);
    }
    Ok(((st[2] & 0xff) as u8, st[4]))
}

pub fn fs_stat(path: &[u8]) -> i32 {
    match resolve(path).map(|(d, r)| stat(d, r)) {
        Some(Ok((3, _))) => 2,
        Some(Ok(_)) => 1,
        _ => 0,
    }
}

pub fn fs_read(path: &[u8]) -> i32 {
    let Some((dir, rel)) = resolve(path) else { return fs::fail(b"-", path, Code::NotCapable) };
    let size = match stat(dir, rel) {
        Err(e) => return fs::fail(b"-", path, code(e)),
        Ok((3, _)) => return fs::fail(b"-", path, Code::IsDir),
        Ok((_, size)) => size as usize,
    };
    let mut fd = -1;
    let e = unsafe { path_open(dir, FOLLOW, rel.as_ptr(), rel.len(), 0, R_READ, 0, 0, &mut fd) };
    if e != 0 {
        return fs::fail(b"-", path, code(e));
    }
    unsafe {
        let (s, data) = fs::str_with(size + 1);
        *data = b'+';
        let mut got = 0usize;
        while got < size {
            let iov = Iov { ptr: data.add(1 + got), len: size - got };
            let mut n = 0usize;
            if fd_read(fd, &iov, 1, &mut n) != 0 || n == 0 {
                break;
            }
            got += n;
        }
        fd_close(fd);
        *(s as usize as *mut i32) = (got + 1) as i32;
        s
    }
}

/// fs_info: kind, size and mtime of what path names (links followed)
/// fs_real: "" (the preopens bound every path; the grants check normalizes the path as written)
pub fn fs_real(_path: &[u8]) -> i32 {
    crate::fs::concat(&[])
}

pub fn fs_info(path: &[u8]) -> i32 {
    let Some((dir, rel)) = resolve(path) else { return fs::fail(b"-", path, Code::NotCapable) };
    let mut st = [0u64; 8];
    let e = unsafe { path_filestat_get(dir, FOLLOW, rel.as_ptr(), rel.len(), st.as_mut_ptr()) };
    if e != 0 {
        return fs::fail(b"-", path, code(e));
    }
    // filestat: dev, ino, filetype (3 directory, 4 regular file), nlink, size, atim, mtim (ns), ctim
    let kind = match st[2] & 0xff {
        3 => b'd',
        4 => b'f',
        _ => b'o',
    };
    let mut lst = [0u64; 8];
    let link = unsafe { path_filestat_get(dir, 0, rel.as_ptr(), rel.len(), lst.as_mut_ptr()) } == 0 && lst[2] & 0xff == 7;
    fs::info(kind, st[4], st[6] / 1_000_000, link)
}

/// fs_change: 1 mkdir, 2 remove, 3 rename, 4 append
pub fn fs_change(op: i32, a: &[u8], b: &[u8]) -> i32 {
    let Some((dir, rel)) = resolve(a) else { return fs::fail(b"", a, Code::NotCapable) };
    let e = unsafe {
        match op {
            1 => path_create_directory(dir, rel.as_ptr(), rel.len()),
            2 => {
                // the link itself, not what it names (no FOLLOW): filetype 3 = a directory
                let mut st = [0u64; 8];
                let e = path_filestat_get(dir, 0, rel.as_ptr(), rel.len(), st.as_mut_ptr());
                if e != 0 {
                    e
                } else if st[2] & 0xff == 3 {
                    path_remove_directory(dir, rel.as_ptr(), rel.len())
                } else {
                    path_unlink_file(dir, rel.as_ptr(), rel.len())
                }
            }
            3 => {
                let Some((dir2, rel2)) = resolve(b) else { return fs::fail(b"", b, Code::NotCapable) };
                path_rename(dir, rel.as_ptr(), rel.len(), dir2, rel2.as_ptr(), rel2.len())
            }
            4 => {
                if let Ok((3, _)) = stat(dir, rel) {
                    return fs::fail(b"", a, Code::IsDir);
                }
                let mut fd = -1;
                // oflags: creat; fdflags: append
                let e = path_open(dir, FOLLOW, rel.as_ptr(), rel.len(), 1, R_WRITE, 0, 1, &mut fd);
                if e != 0 {
                    e
                } else {
                    let mut left = b;
                    let mut e = 0;
                    while !left.is_empty() {
                        let iov = Iov { ptr: left.as_ptr(), len: left.len() };
                        let mut n = 0usize;
                        e = fd_write(fd, &iov, 1, &mut n);
                        if e != 0 || n == 0 {
                            if e == 0 {
                                e = 29;
                            }
                            break;
                        }
                        left = &left[n..];
                    }
                    fd_close(fd);
                    e
                }
            }
            _ => 28,
        }
    };
    if e != 0 {
        return fs::fail(b"", a, code(e));
    }
    fs::concat(&[])
}

pub fn fs_write(path: &[u8], data: &[u8]) -> i32 {
    let Some((dir, rel)) = resolve(path) else { return fs::fail(b"", path, Code::NotCapable) };
    if let Ok((3, _)) = stat(dir, rel) {
        return fs::fail(b"", path, Code::IsDir);
    }
    let mut fd = -1;
    // oflags: creat | trunc
    let e = unsafe { path_open(dir, FOLLOW, rel.as_ptr(), rel.len(), 1 | 8, R_WRITE, 0, 0, &mut fd) };
    if e != 0 {
        return fs::fail(b"", path, code(e));
    }
    let mut b = data;
    while !b.is_empty() {
        let iov = Iov { ptr: b.as_ptr(), len: b.len() };
        let mut n = 0usize;
        let e = unsafe { fd_write(fd, &iov, 1, &mut n) };
        if e != 0 || n == 0 {
            unsafe { fd_close(fd) };
            return fs::fail(b"", path, code(e));
        }
        b = &b[n..];
    }
    unsafe { fd_close(fd) };
    fs::concat(&[])
}

/// Every name in the directory (not . or ..), to f; two passes are made by the caller.
fn each_entry(fd: i32, f: &mut dyn FnMut(&[u8])) -> i32 {
    let mut buf = [0u8; 4096];
    let mut cookie = 0u64;
    loop {
        let mut used = 0usize;
        let e = unsafe { fd_readdir(fd, buf.as_mut_ptr(), buf.len(), cookie, &mut used) };
        if e != 0 {
            return e;
        }
        let mut at = 0usize;
        let mut progressed = false;
        while at + 24 <= used {
            let next = u64::from_le_bytes(buf[at..at + 8].try_into().unwrap());
            let namlen = u32::from_le_bytes(buf[at + 16..at + 20].try_into().unwrap()) as usize;
            if at + 24 + namlen > used {
                break; // cut off: read again from this entry
            }
            let name = &buf[at + 24..at + 24 + namlen];
            if name != b"." && name != b".." {
                f(name);
            }
            cookie = next;
            progressed = true;
            at += 24 + namlen;
        }
        if used < buf.len() {
            return 0;
        }
        if !progressed {
            return 37; // a name longer than the buffer
        }
    }
}

pub fn fs_list(path: &[u8]) -> i32 {
    let Some((dir, rel)) = resolve(path) else { return fs::fail(b"-", path, Code::NotCapable) };
    match stat(dir, rel) {
        Err(e) => return fs::fail(b"-", path, code(e)),
        Ok((3, _)) => {}
        Ok(_) => return fs::fail(b"-", path, Code::NotDir),
    }
    let mut fd = -1;
    // oflags: directory
    let e = unsafe { path_open(dir, FOLLOW, rel.as_ptr(), rel.len(), 2, R_READ, 0, 0, &mut fd) };
    if e != 0 {
        return fs::fail(b"-", path, code(e));
    }
    let mut total = 1usize;
    let mut count = 0usize;
    let e = each_entry(fd, &mut |n| {
        total += n.len() + (count > 0) as usize;
        count += 1;
    });
    if e != 0 {
        unsafe { fd_close(fd) };
        return fs::fail(b"-", path, code(e));
    }
    unsafe {
        let (s, data) = fs::str_with(total);
        *data = b'+';
        let mut at = 1usize;
        let mut first = true;
        each_entry(fd, &mut |n| {
            if at + n.len() + (!first) as usize > total {
                return; // the directory grew between the passes
            }
            if !first {
                *data.add(at) = b'\n';
                at += 1;
            }
            first = false;
            core::ptr::copy_nonoverlapping(n.as_ptr(), data.add(at), n.len());
            at += n.len();
        });
        fd_close(fd);
        *(s as usize as *mut i32) = at as i32;
        s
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
