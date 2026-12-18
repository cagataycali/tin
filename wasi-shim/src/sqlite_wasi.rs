//! std/sqlite on WASI (feature `sqlite`; build.rs compiles SQLite and src/native/tinsql.c into the shim). What the C side
//! needs from here: malloc/free/realloc over Tin's allocator, the few string functions SQLite calls, and the tin VFS's
//! file calls (a whole file read at open, written at each commit) through the backend's fs_read / fs_write, so the
//! runner's --dir decides what a program may open. The answers are tinsql.c's, the same text as node:sqlite's
//! (src/sqlite-host.ts) and --native's.

use super::{bytes_of, host, new_str, tin_alloc};
use core::ffi::c_char;

#[link(wasm_import_module = "tin")]
extern "C" {
    #[link_name = "__free"]
    fn tin_free(p: i32);
}
#[allow(improper_ctypes)]
extern "C" {
    fn tsq_open(path: *const u8, n: i32) -> i32;
    fn tsq_run(h: i32, sql: *const u8, sqln: i32, params: *const u8, pn: i32, mode: i32);
    fn tsq_answer(len: *mut i32) -> *const u8;
    fn tsq_close(h: i32);
    fn sqlite3_malloc64(n: u64) -> *mut u8;
}

// ── memory: an 8-byte header holds the size, so realloc knows what to copy ──
#[no_mangle]
pub extern "C" fn malloc(n: usize) -> *mut u8 {
    unsafe {
        let p = tin_alloc((n + 8) as i32);
        if p == 0 {
            return core::ptr::null_mut();
        }
        *(p as usize as *mut u32) = n as u32;
        (p as usize + 8) as *mut u8
    }
}
#[no_mangle]
pub extern "C" fn free(p: *mut u8) {
    if !p.is_null() {
        unsafe { tin_free(p as i32 - 8) }
    }
}
#[no_mangle]
pub extern "C" fn realloc(p: *mut u8, n: usize) -> *mut u8 {
    if p.is_null() {
        return malloc(n);
    }
    let old = unsafe { *((p as usize - 8) as *const u32) } as usize;
    let q = malloc(n);
    if !q.is_null() {
        unsafe { core::ptr::copy_nonoverlapping(p, q, if old < n { old } else { n }) };
        free(p);
    }
    q
}

// ── the string functions SQLite calls (no libc in the shim) ──
#[no_mangle]
pub unsafe extern "C" fn strlen(s: *const c_char) -> usize {
    let mut n = 0;
    while *s.add(n) != 0 {
        n += 1;
    }
    n
}
#[no_mangle]
pub unsafe extern "C" fn strcmp(a: *const c_char, b: *const c_char) -> i32 {
    let mut i = 0;
    loop {
        let (x, y) = (*a.add(i) as u8, *b.add(i) as u8);
        if x != y || x == 0 {
            return x as i32 - y as i32;
        }
        i += 1;
    }
}
#[no_mangle]
pub unsafe extern "C" fn strncmp(a: *const c_char, b: *const c_char, n: usize) -> i32 {
    for i in 0..n {
        let (x, y) = (*a.add(i) as u8, *b.add(i) as u8);
        if x != y || x == 0 {
            return x as i32 - y as i32;
        }
    }
    0
}
#[no_mangle]
pub unsafe extern "C" fn strchr(s: *const c_char, c: i32) -> *mut c_char {
    let mut i = 0;
    loop {
        let x = *s.add(i) as u8;
        if x == c as u8 {
            return s.add(i) as *mut c_char;
        }
        if x == 0 {
            return core::ptr::null_mut();
        }
        i += 1;
    }
}
#[no_mangle]
pub unsafe extern "C" fn strrchr(s: *const c_char, c: i32) -> *mut c_char {
    let mut last = core::ptr::null_mut();
    let mut i = 0;
    loop {
        let x = *s.add(i) as u8;
        if x == c as u8 {
            last = s.add(i) as *mut c_char;
        }
        if x == 0 {
            return last;
        }
        i += 1;
    }
}
unsafe fn in_set(set: *const c_char, x: u8) -> bool {
    let mut j = 0;
    while *set.add(j) != 0 {
        if *set.add(j) as u8 == x {
            return true;
        }
        j += 1;
    }
    false
}
#[no_mangle]
pub unsafe extern "C" fn strspn(s: *const c_char, set: *const c_char) -> usize {
    let mut i = 0;
    while *s.add(i) != 0 && in_set(set, *s.add(i) as u8) {
        i += 1;
    }
    i
}
#[no_mangle]
pub unsafe extern "C" fn strcspn(s: *const c_char, set: *const c_char) -> usize {
    let mut i = 0;
    while *s.add(i) != 0 && !in_set(set, *s.add(i) as u8) {
        i += 1;
    }
    i
}
#[no_mangle]
pub unsafe extern "C" fn memchr(s: *const u8, c: i32, n: usize) -> *mut u8 {
    for i in 0..n {
        if *s.add(i) == c as u8 {
            return s.add(i) as *mut u8;
        }
    }
    core::ptr::null_mut()
}

// ── the tin VFS's calls (src/native/tinsql.c TSQ_MEMVFS) ──
/// 1 with the bytes (sqlite3_malloc'd) when the file is there, 0 when it is not, -1 when it cannot be read.
#[no_mangle]
pub unsafe extern "C" fn tin_sqlfs_load(path: *const u8, n: i32, data: *mut *mut u8, len: *mut i32) -> i32 {
    let p = core::slice::from_raw_parts(path, n as usize);
    if host::fs_stat(p) == 0 {
        return 0;
    }
    let r = host::fs_read(p);
    let b = bytes_of(r);
    if b.is_empty() || b[0] != b'+' {
        tin_free(r);
        return -1;
    }
    let size = b.len() - 1;
    let d = sqlite3_malloc64(if size == 0 { 1 } else { size as u64 });
    if d.is_null() {
        tin_free(r);
        return -1;
    }
    core::ptr::copy_nonoverlapping(b.as_ptr().add(1), d, size);
    tin_free(r);
    *data = d;
    *len = size as i32;
    1
}
/// 0 when the whole file was written.
#[no_mangle]
pub unsafe extern "C" fn tin_sqlfs_save(path: *const u8, n: i32, data: *const u8, len: i32) -> i32 {
    let r = host::fs_write(core::slice::from_raw_parts(path, n as usize), core::slice::from_raw_parts(data, len as usize));
    let ok = bytes_of(r).is_empty();
    tin_free(r);
    if ok { 0 } else { -1 }
}
#[no_mangle]
pub unsafe extern "C" fn tin_sqlfs_random(out: *mut u8, n: i32) {
    let mut i = 0usize;
    while i < n as usize {
        let r = host::random_u64().to_le_bytes();
        let k = if n as usize - i < 8 { n as usize - i } else { 8 };
        core::ptr::copy_nonoverlapping(r.as_ptr(), out.add(i), k);
        i += k;
    }
}
#[no_mangle]
pub extern "C" fn tin_sqlfs_now_ms() -> f64 {
    host::wall_ms()
}

// ── the host imports a Tin module calls (src/host.ts sqlite_*) ──
fn answer() -> i32 {
    let mut n = 0;
    let p = unsafe { tsq_answer(&mut n) };
    new_str(unsafe { core::slice::from_raw_parts(p, n as usize) })
}
#[no_mangle]
pub extern "C" fn tin_sqlite_open(path: i32) -> i32 {
    let p = unsafe { bytes_of(path) };
    unsafe { tsq_open(p.as_ptr(), p.len() as i32) }
}
#[no_mangle]
pub extern "C" fn tin_sqlite_answer() -> i32 {
    answer()
}
#[no_mangle]
pub extern "C" fn tin_sqlite_run(h: i32, sql: i32, vals: i32, mode: i32) -> i32 {
    let (s, v) = unsafe { (bytes_of(sql), bytes_of(vals)) };
    unsafe { tsq_run(h, s.as_ptr(), s.len() as i32, v.as_ptr(), v.len() as i32, mode) };
    answer()
}
#[no_mangle]
pub extern "C" fn tin_sqlite_close(h: i32) {
    unsafe { tsq_close(h) }
}
