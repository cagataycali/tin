//! Files (std readFile/writeFile/listDir/exists; src/fs-host.ts on Node). The backends (host_*.rs)
//! answer `fs_read` / `fs_write` / `fs_list` / `fs_stat`; this file has what they share: the error
//! words (the same as src/fs-host.ts fsErrorText and src/native/tinhost.c, so a program prints the
//! same thing on every host), Tin strings of a known size, and preopened-directory lookup.

#![allow(dead_code)]

use super::tin_alloc;

#[derive(Clone, Copy)]
pub enum Code {
    NoEnt,
    IsDir,
    NotDir,
    Access,
    /// WASI only: the path is under no directory the runner gave (wasmtime --dir)
    NotCapable,
    Exist,
    NoSpc,
    Rofs,
    NameTooLong,
    Loop,
    Inval,
    NotEmpty,
    XDev,
    Io,
}

fn suffix(c: Code) -> &'static [u8] {
    match c {
        Code::NoEnt => b"no such file or directory",
        Code::IsDir => b"is a directory",
        Code::NotDir => b"not a directory",
        Code::Access => b"permission denied",
        Code::NotCapable => b"permission denied (not under a directory given with --dir)",
        Code::Exist => b"already exists",
        Code::NoSpc => b"no space left on the device",
        Code::Rofs => b"read-only file system",
        Code::NameTooLong => b"name too long",
        Code::Loop => b"too many symbolic links",
        Code::Inval => b"invalid path",
        Code::NotEmpty => b"directory not empty",
        Code::XDev => b"on another file system",
        Code::Io => b"I/O error",
    }
}

/// A Tin string of n bytes (contents not set): (the string, where its bytes start).
pub unsafe fn str_with(n: usize) -> (i32, *mut u8) {
    let p = tin_alloc(4 + n as i32);
    *(p as usize as *mut i32) = n as i32;
    (p, (p as usize + 4) as *mut u8)
}

/// One Tin string from parts.
pub fn concat(parts: &[&[u8]]) -> i32 {
    let n: usize = parts.iter().map(|p| p.len()).sum();
    unsafe {
        let (s, mut at) = str_with(n);
        for p in parts {
            core::ptr::copy_nonoverlapping(p.as_ptr(), at, p.len());
            at = at.add(p.len());
        }
        s
    }
}

/// "<path>: <why>", after `prefix` ("-" for read/list, "" for write).
pub fn fail(prefix: &[u8], path: &[u8], c: Code) -> i32 {
    concat(&[prefix, path, b": ", suffix(c)])
}

/// A path Tin refuses before asking the OS (src/fs-host.ts badPath): empty, or with a NUL byte.
pub fn bad_path(prefix: &[u8], path: &[u8]) -> Option<i32> {
    if path.is_empty() {
        return Some(concat(&[prefix, b"empty path"]));
    }
    if path.contains(&0) {
        return Some(concat(&[prefix, b"\"", path, b"\": invalid path"]));
    }
    None
}

fn trim_slash(n: &[u8]) -> &[u8] {
    let mut n = n;
    while n.len() > 1 && n[n.len() - 1] == b'/' {
        n = &n[..n.len() - 1];
    }
    n
}

/// If the preopened directory `name` holds `path`: the path relative to it ("." for itself),
/// and how specific the match is (longest wins).
pub fn under<'a>(name: &[u8], path: &'a [u8]) -> Option<(&'a [u8], usize)> {
    let name = trim_slash(name);
    let mut path = path;
    if name == b"." || name == b"./" {
        if path.first() == Some(&b'/') {
            return None;
        }
        while path.len() >= 2 && &path[..2] == b"./" {
            path = &path[2..];
        }
        return Some((if path.is_empty() || path == b"." { b"." } else { path }, 0));
    }
    if name == b"/" {
        return if path.first() == Some(&b'/') { Some((if path.len() == 1 { b"." } else { &path[1..] }, 1)) } else { None };
    }
    if name.first() != Some(&b'/') {
        while path.len() >= 2 && &path[..2] == b"./" {
            path = &path[2..];
        }
    }
    if path == name {
        return Some((b".", name.len()));
    }
    if path.len() > name.len() && &path[..name.len()] == name && path[name.len()] == b'/' {
        let rest = &path[name.len() + 1..];
        return Some((if rest.is_empty() { b"." } else { rest }, name.len()));
    }
    None
}

/// fs_info's answer: "+", kind (b'f' file, b'd' directory, b'o' other), size and mtime in unix ms (little-endian u64),
/// then 1 when the path itself is a symbolic link.
pub fn info(kind: u8, size: u64, mtime_ms: u64, link: bool) -> i32 {
    concat(&[b"+", &[kind], &size.to_le_bytes(), &mtime_ms.to_le_bytes(), &[link as u8]])
}
