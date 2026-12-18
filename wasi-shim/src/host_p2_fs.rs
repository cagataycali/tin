//! Files on WASI 0.2: wasi:filesystem/preopens + types@0.2.6, lowered by hand like the rest of
//! host_p2.rs. Paths resolve against the preopened directories (wasmtime --dir).

use crate::fs::{self, Code};

#[link(wasm_import_module = "wasi:filesystem/preopens@0.2.6")]
extern "C" {
    #[link_name = "get-directories"]
    fn get_directories(ret: *mut u32);
}
#[link(wasm_import_module = "wasi:filesystem/types@0.2.6")]
extern "C" {
    #[link_name = "[method]descriptor.open-at"]
    fn open_at(d: i32, path_flags: i32, p: *const u8, n: usize, open_flags: i32, flags: i32, ret: *mut u32);
    #[link_name = "[method]descriptor.read"]
    fn d_read(d: i32, len: i64, offset: i64, ret: *mut u32);
    #[link_name = "[method]descriptor.write"]
    fn d_write(d: i32, p: *const u8, n: usize, offset: i64, ret: *mut u64);
    #[link_name = "[method]descriptor.stat-at"]
    fn stat_at(d: i32, path_flags: i32, p: *const u8, n: usize, ret: *mut u64);
    #[link_name = "[method]descriptor.read-directory"]
    fn read_directory(d: i32, ret: *mut u32);
    #[link_name = "[method]directory-entry-stream.read-directory-entry"]
    fn read_entry(s: i32, ret: *mut u32);
    #[link_name = "[method]descriptor.create-directory-at"]
    fn create_directory_at(d: i32, p: *const u8, n: usize, ret: *mut u8);
    #[link_name = "[method]descriptor.remove-directory-at"]
    fn remove_directory_at(d: i32, p: *const u8, n: usize, ret: *mut u8);
    #[link_name = "[method]descriptor.unlink-file-at"]
    fn unlink_file_at(d: i32, p: *const u8, n: usize, ret: *mut u8);
    #[link_name = "[method]descriptor.rename-at"]
    fn rename_at(d: i32, p: *const u8, n: usize, d2: i32, q: *const u8, qn: usize, ret: *mut u8);
    #[link_name = "[resource-drop]descriptor"]
    fn drop_descriptor(d: i32);
    #[link_name = "[resource-drop]directory-entry-stream"]
    fn drop_stream(s: i32);
}

const FOLLOW: i32 = 1;
const READ: i32 = 1;
const WRITE: i32 = 2;

/// wasi:filesystem error-code (enum order in types.wit)
fn code(e: u32) -> Code {
    match e {
        0 | 31 => Code::Access,
        7 => Code::Exist,
        12 => Code::Inval,
        14 => Code::IsDir,
        15 => Code::Loop,
        18 => Code::NameTooLong,
        20 => Code::NoEnt,
        23 => Code::NoSpc,
        24 => Code::NotDir,
        25 => Code::NotEmpty,
        36 => Code::XDev,
        33 => Code::Rofs,
        _ => Code::Io,
    }
}

static mut PRE: *const u32 = core::ptr::null();
static mut PRE_COUNT: usize = 0;

/// The preopened directory that holds path, and the path relative to it.
fn resolve(path: &[u8]) -> Option<(i32, &[u8])> {
    unsafe {
        if PRE.is_null() {
            let mut ret = [0u32; 2];
            get_directories(ret.as_mut_ptr());
            PRE = ret[0] as usize as *const u32;
            PRE_COUNT = ret[1] as usize;
        }
        let mut best: Option<(i32, &[u8], usize)> = None;
        for i in 0..PRE_COUNT {
            let e = PRE.add(i * 3);
            let name = core::slice::from_raw_parts(*e.add(1) as usize as *const u8, *e.add(2) as usize);
            if let Some((rel, score)) = fs::under(name, path) {
                if best.map_or(true, |b| score > b.2) {
                    best = Some((*e as i32, rel, score));
                }
            }
        }
        best.map(|(d, rel, _)| (d, rel))
    }
}

/// (descriptor-type, size): 3 = directory.
fn stat(dir: i32, rel: &[u8]) -> Result<(u8, u64), u32> {
    let mut ret = [0u64; 16];
    unsafe { stat_at(dir, FOLLOW, rel.as_ptr(), rel.len(), ret.as_mut_ptr()) };
    if ret[0] & 0xff != 0 {
        return Err((ret[1] & 0xff) as u32);
    }
    Ok(((ret[1] & 0xff) as u8, ret[3]))
}

fn open(dir: i32, rel: &[u8], open_flags: i32, flags: i32) -> Result<i32, u32> {
    let mut ret = [0u32; 2];
    unsafe { open_at(dir, FOLLOW, rel.as_ptr(), rel.len(), open_flags, flags, ret.as_mut_ptr()) };
    if ret[0] & 0xff != 0 {
        return Err(ret[1] & 0xff);
    }
    Ok(ret[1] as i32)
}

pub fn fs_stat(path: &[u8]) -> i32 {
    match resolve(path).map(|(d, r)| stat(d, r)) {
        Some(Ok((3, _))) => 2,
        Some(Ok(_)) => 1,
        _ => 0,
    }
}

/// fs_real: "" (the preopens bound every path; the grants check normalizes the path as written)
pub fn fs_real(_path: &[u8]) -> i32 {
    crate::fs::concat(&[])
}

/// fs_info: kind, size and mtime of what path names (links followed)
pub fn fs_info(path: &[u8]) -> i32 {
    let Some((dir, rel)) = resolve(path) else { return fs::fail(b"-", path, Code::NotCapable) };
    // result<descriptor-stat, error-code>: type at 8, link-count 16, size 24, then three option<datetime>
    // (tag, seconds, nanoseconds: 24 bytes each) at 32 (access), 56 (modification), 80 (status change)
    let mut ret = [0u64; 16];
    unsafe { stat_at(dir, FOLLOW, rel.as_ptr(), rel.len(), ret.as_mut_ptr()) };
    if ret[0] & 0xff != 0 {
        return fs::fail(b"-", path, code((ret[1] & 0xff) as u32));
    }
    // descriptor-type: 3 directory, 6 regular-file
    let kind = match ret[1] & 0xff {
        3 => b'd',
        6 => b'f',
        _ => b'o',
    };
    let mtime = if ret[7] & 0xff == 1 { ret[8] * 1000 + (ret[9] & 0xffff_ffff) / 1_000_000 } else { 0 };
    let mut l = [0u64; 16];
    unsafe { stat_at(dir, 0, rel.as_ptr(), rel.len(), l.as_mut_ptr()) };
    let link = l[0] & 0xff == 0 && l[1] & 0xff == 5;
    fs::info(kind, ret[3], mtime, link)
}

/// result<_, error-code> of a call that only fails: Err(code)
fn done(ret: [u8; 2]) -> Result<(), u32> {
    if ret[0] != 0 { Err(ret[1] as u32) } else { Ok(()) }
}

/// fs_change: 1 mkdir, 2 remove, 3 rename, 4 append
pub fn fs_change(op: i32, a: &[u8], b: &[u8]) -> i32 {
    let Some((dir, rel)) = resolve(a) else { return fs::fail(b"", a, Code::NotCapable) };
    let mut ret = [0u8; 2];
    let r: Result<(), u32> = unsafe {
        match op {
            1 => {
                create_directory_at(dir, rel.as_ptr(), rel.len(), ret.as_mut_ptr());
                done(ret)
            }
            2 => {
                // the link itself, not what it names (path-flags 0)
                let mut st = [0u64; 16];
                stat_at(dir, 0, rel.as_ptr(), rel.len(), st.as_mut_ptr());
                if st[0] & 0xff != 0 {
                    Err((st[1] & 0xff) as u32)
                } else {
                    if st[1] & 0xff == 3 {
                        remove_directory_at(dir, rel.as_ptr(), rel.len(), ret.as_mut_ptr())
                    } else {
                        unlink_file_at(dir, rel.as_ptr(), rel.len(), ret.as_mut_ptr())
                    }
                    done(ret)
                }
            }
            3 => {
                let Some((dir2, rel2)) = resolve(b) else { return fs::fail(b"", b, Code::NotCapable) };
                rename_at(dir, rel.as_ptr(), rel.len(), dir2, rel2.as_ptr(), rel2.len(), ret.as_mut_ptr());
                done(ret)
            }
            4 => {
                let size = match stat(dir, rel) {
                    Ok((3, _)) => return fs::fail(b"", a, Code::IsDir),
                    Ok((_, size)) => size as usize,
                    Err(_) => 0,
                };
                // open-flags: create
                match open(dir, rel, 1, WRITE) {
                    Err(e) => Err(e),
                    Ok(d) => {
                        let mut at = 0usize;
                        let mut r = Ok(());
                        while at < b.len() {
                            let mut w = [0u64; 2];
                            d_write(d, b.as_ptr().add(at), b.len() - at, (size + at) as i64, w.as_mut_ptr());
                            if w[0] & 0xff != 0 || w[1] == 0 {
                                r = Err(if w[0] & 0xff != 0 { (w[1] & 0xff) as u32 } else { 13 });
                                break;
                            }
                            at += w[1] as usize;
                        }
                        drop_descriptor(d);
                        r
                    }
                }
            }
            _ => Err(12),
        }
    };
    match r {
        Err(e) => fs::fail(b"", a, code(e)),
        Ok(()) => fs::concat(&[]),
    }
}

pub fn fs_read(path: &[u8]) -> i32 {
    let Some((dir, rel)) = resolve(path) else { return fs::fail(b"-", path, Code::NotCapable) };
    let size = match stat(dir, rel) {
        Err(e) => return fs::fail(b"-", path, code(e)),
        Ok((3, _)) => return fs::fail(b"-", path, Code::IsDir),
        Ok((_, size)) => size as usize,
    };
    let d = match open(dir, rel, 0, READ) {
        Ok(d) => d,
        Err(e) => return fs::fail(b"-", path, code(e)),
    };
    unsafe {
        let (s, data) = fs::str_with(size + 1);
        *data = b'+';
        let mut got = 0usize;
        while got < size {
            // the bytes land straight in the string (cabi_realloc hands out TARGET)
            super::TARGET = data.add(1 + got);
            super::TARGET_CAP = size - got;
            let mut ret = [0u32; 4];
            d_read(d, (size - got) as i64, got as i64, ret.as_mut_ptr());
            super::TARGET = core::ptr::null_mut();
            if ret[0] & 0xff != 0 {
                drop_descriptor(d);
                return fs::fail(b"-", path, code(ret[1] & 0xff));
            }
            let (p, n) = (ret[1] as usize as *const u8, (ret[2] as usize).min(size - got));
            if n == 0 {
                break;
            }
            if p != data.add(1 + got) as *const u8 {
                core::ptr::copy_nonoverlapping(p, data.add(1 + got), n);
            }
            got += n;
        }
        drop_descriptor(d);
        *(s as usize as *mut i32) = (got + 1) as i32;
        s
    }
}

pub fn fs_write(path: &[u8], data: &[u8]) -> i32 {
    let Some((dir, rel)) = resolve(path) else { return fs::fail(b"", path, Code::NotCapable) };
    if let Ok((3, _)) = stat(dir, rel) {
        return fs::fail(b"", path, Code::IsDir);
    }
    // open-flags: create | truncate
    let d = match open(dir, rel, 1 | 8, WRITE) {
        Ok(d) => d,
        Err(e) => return fs::fail(b"", path, code(e)),
    };
    let mut at = 0usize;
    while at < data.len() {
        let mut ret = [0u64; 2];
        unsafe { d_write(d, data.as_ptr().add(at), data.len() - at, at as i64, ret.as_mut_ptr()) };
        if ret[0] & 0xff != 0 || ret[1] == 0 {
            unsafe { drop_descriptor(d) };
            return fs::fail(b"", path, if ret[0] & 0xff != 0 { code((ret[1] & 0xff) as u32) } else { Code::Io });
        }
        at += ret[1] as usize;
    }
    unsafe { drop_descriptor(d) };
    fs::concat(&[])
}

/// Every name in the directory, to f. Err = an error-code.
fn each_entry(d: i32, f: &mut dyn FnMut(&[u8])) -> Result<(), u32> {
    let mut ret = [0u32; 2];
    unsafe { read_directory(d, ret.as_mut_ptr()) };
    if ret[0] & 0xff != 0 {
        return Err(ret[1] & 0xff);
    }
    let s = ret[1] as i32;
    loop {
        let mut e = [0u32; 5];
        unsafe { read_entry(s, e.as_mut_ptr()) };
        if e[0] & 0xff != 0 {
            unsafe { drop_stream(s) };
            return Err(e[1] & 0xff);
        }
        if e[1] & 0xff == 0 {
            break;
        }
        let name = unsafe { core::slice::from_raw_parts(e[3] as usize as *const u8, e[4] as usize) };
        if name != b"." && name != b".." {
            f(name);
        }
    }
    unsafe { drop_stream(s) };
    Ok(())
}

pub fn fs_list(path: &[u8]) -> i32 {
    let Some((dir, rel)) = resolve(path) else { return fs::fail(b"-", path, Code::NotCapable) };
    match stat(dir, rel) {
        Err(e) => return fs::fail(b"-", path, code(e)),
        Ok((3, _)) => {}
        Ok(_) => return fs::fail(b"-", path, Code::NotDir),
    }
    // open-flags: directory
    let d = match open(dir, rel, 2, READ) {
        Ok(d) => d,
        Err(e) => return fs::fail(b"-", path, code(e)),
    };
    let mut total = 1usize;
    let mut count = 0usize;
    if let Err(e) = each_entry(d, &mut |n| {
        total += n.len() + (count > 0) as usize;
        count += 1;
    }) {
        unsafe { drop_descriptor(d) };
        return fs::fail(b"-", path, code(e));
    }
    unsafe {
        let (s, data) = fs::str_with(total);
        *data = b'+';
        let mut at = 1usize;
        let mut first = true;
        let _ = each_entry(d, &mut |n| {
            if at + n.len() + (!first) as usize > total {
                return;
            }
            if !first {
                *data.add(at) = b'\n';
                at += 1;
            }
            first = false;
            core::ptr::copy_nonoverlapping(n.as_ptr(), data.add(at), n.len());
            at += n.len();
        });
        drop_descriptor(d);
        *(s as usize as *mut i32) = at as i32;
        s
    }
}
