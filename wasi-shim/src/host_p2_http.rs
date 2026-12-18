//! Outgoing HTTP on WASI 0.2: wasi:http/outgoing-handler@0.2.6 (canonical ABI lowered by hand, like host_p2.rs).
//! Only in components of programs that use fetch() or http() (cargo feature "http", world `tin-http`), so a
//! pure program never needs `wasmtime run -S http`. Same functions as host_abi.rs, so lib.rs's `net` drives both;
//! URL checks and error words match src/native/tinhost.c and src/net-errors.ts.

use super::{drop_error, drop_pollable, pollable_block, TARGET, TARGET_CAP};
use crate::{tin_alloc, Buf};
use core::fmt::Write;

#[link(wasm_import_module = "wasi:http/types@0.2.6")]
extern "C" {
    #[link_name = "[static]fields.from-list"]
    fn fields_from_list(p: *const u32, n: usize, ret: *mut u8);
    #[link_name = "[method]fields.entries"]
    fn fields_entries(f: i32, ret: *mut u32);
    #[link_name = "[resource-drop]fields"]
    fn drop_fields(f: i32);
    #[link_name = "[constructor]outgoing-request"]
    fn outgoing_request_new(headers: i32) -> i32;
    #[link_name = "[method]outgoing-request.set-method"]
    fn set_method(r: i32, disc: i32, p: *const u8, n: usize) -> i32;
    #[link_name = "[method]outgoing-request.set-scheme"]
    fn set_scheme(r: i32, some: i32, disc: i32, p: *const u8, n: usize) -> i32;
    #[link_name = "[method]outgoing-request.set-authority"]
    fn set_authority(r: i32, some: i32, p: *const u8, n: usize) -> i32;
    #[link_name = "[method]outgoing-request.set-path-with-query"]
    fn set_path_with_query(r: i32, some: i32, p: *const u8, n: usize) -> i32;
    #[link_name = "[method]outgoing-request.body"]
    fn outgoing_request_body(r: i32, ret: *mut u8);
    #[link_name = "[resource-drop]outgoing-request"]
    fn drop_outgoing_request(r: i32);
    #[link_name = "[method]outgoing-body.write"]
    fn outgoing_body_write(b: i32, ret: *mut u8);
    #[link_name = "[static]outgoing-body.finish"]
    fn outgoing_body_finish(b: i32, some: i32, trailers: i32, ret: *mut u8);
    #[link_name = "[method]future-incoming-response.subscribe"]
    fn future_subscribe(f: i32) -> i32;
    #[link_name = "[method]future-incoming-response.get"]
    fn future_get(f: i32, ret: *mut u8);
    #[link_name = "[resource-drop]future-incoming-response"]
    fn drop_future(f: i32);
    #[link_name = "[method]incoming-response.status"]
    fn response_status(r: i32) -> i32;
    #[link_name = "[method]incoming-response.headers"]
    fn response_headers(r: i32) -> i32;
    #[link_name = "[method]incoming-response.consume"]
    fn response_consume(r: i32, ret: *mut u8);
    #[link_name = "[resource-drop]incoming-response"]
    fn drop_response(r: i32);
    #[link_name = "[method]incoming-body.stream"]
    fn incoming_body_stream(b: i32, ret: *mut u8);
    #[link_name = "[resource-drop]incoming-body"]
    fn drop_incoming_body(b: i32);
}
#[link(wasm_import_module = "wasi:http/outgoing-handler@0.2.6")]
extern "C" {
    #[link_name = "handle"]
    fn outgoing_handle(req: i32, some: i32, opts: i32, ret: *mut u8);
}
#[link(wasm_import_module = "wasi:io/streams@0.2.6")]
extern "C" {
    #[link_name = "[method]output-stream.blocking-write-and-flush"]
    fn blocking_write_and_flush(s: i32, p: *const u8, n: usize, ret: *mut u32);
    #[link_name = "[method]input-stream.blocking-read"]
    fn blocking_read(s: i32, n: i64, ret: *mut u32);
    #[link_name = "[resource-drop]input-stream"]
    fn drop_input_stream(s: i32);
    #[link_name = "[resource-drop]output-stream"]
    fn drop_output_stream(s: i32);
}

const IO: i32 = -2;
const DNS: i32 = -3;
const TLS: i32 = -4;
const REFUSED: i32 = -5;
const TIMEOUT: i32 = -6;
const DENIED: i32 = -7;
const INVALID: i32 = -8;
const TOO_BIG: i32 = -9;

/// The ports browsers and Node's fetch refuse (fetch spec "bad port"): the same list as tinhost.c.
const BAD_PORTS: &[u16] = &[1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109,
    110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554,
    556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
    6668, 6669, 6679, 6697, 10080];

/// Headers wasi:http refuses to take from a guest (the host sets them): not sent, as browsers drop them.
const FORBIDDEN: [&[u8]; 7] = [b"connection", b"keep-alive", b"proxy-connection", b"transfer-encoding", b"upgrade", b"host", b"http2-settings"];

#[derive(Clone, Copy)]
struct Conn {
    used: bool,
    future: i32,
    response: i32,
    body: i32,
    stream: i32,
    host: [u8; 256],
    host_len: usize,
    port: u16,
}
const NONE: Conn = Conn { used: false, future: -1, response: -1, body: -1, stream: -1, host: [0; 256], host_len: 0, port: 0 };
const MAX: usize = 64;
static mut CONNS: [Conn; MAX] = [NONE; MAX];

#[allow(static_mut_refs)]
fn conn(h: i32) -> Option<&'static mut Conn> {
    let i = (h - 2) as usize;
    unsafe { if h >= 2 && i < MAX && CONNS[i].used { Some(&mut CONNS[i]) } else { None } }
}

/// A message, kept in Tin's memory (lib.rs keeps it per handle for http_error).
fn msg(code: i32, f: core::fmt::Arguments) -> (i32, &'static [u8]) {
    let mut b: Buf<1024> = Buf::new();
    let _ = b.write_fmt(f);
    let s = b.as_bytes();
    unsafe {
        let p = tin_alloc(s.len().max(1) as i32) as usize as *mut u8;
        core::ptr::copy_nonoverlapping(s.as_ptr(), p, s.len());
        (code, core::slice::from_raw_parts(p, s.len()))
    }
}

struct Url<'a> {
    https: bool,
    authority: &'a [u8],
    host: &'a [u8],
    port: u16,
    path: &'a [u8],
}

fn starts_with_ci(s: &[u8], p: &[u8]) -> bool {
    s.len() >= p.len() && s[..p.len()].eq_ignore_ascii_case(p)
}

/// The same reading of a URL as tinhost.c th_http_request.
fn parse(url: &[u8]) -> Result<Url<'_>, (i32, &'static [u8])> {
    let shown = core::str::from_utf8(url).unwrap_or("?");
    let invalid = || msg(INVALID, format_args!("invalid URL '{}'", shown));
    if url.len() >= 4096 {
        return Err(msg(INVALID, format_args!("invalid URL: longer than 4 KB")));
    }
    let (https, rest) = if starts_with_ci(url, b"https://") {
        (true, &url[8..])
    } else if starts_with_ci(url, b"http://") {
        (false, &url[7..])
    } else if url.windows(3).any(|w| w == b"://") {
        return Err(msg(INVALID, format_args!("unsupported URL scheme in '{}' (only http and https)", shown)));
    } else {
        return Err(invalid());
    };
    let end = rest.iter().position(|&c| c == b'/' || c == b'?' || c == b'#').unwrap_or(rest.len());
    let mut path: &[u8] = if end < rest.len() && rest[end] == b'/' { &rest[end..] } else { b"/" };
    if let Some(i) = path.iter().position(|&c| c == b'#') {
        path = &path[..i];
    }
    if end < rest.len() && rest[end] == b'?' {
        path = &rest[end..]; // "?q" with no path: wasi:http wants "/?q"; handled by the caller
        if let Some(i) = path.iter().position(|&c| c == b'#') {
            path = &path[..i];
        }
    }
    let mut hostport = &rest[..end];
    if let Some(at) = hostport.iter().rposition(|&c| c == b'@') {
        hostport = &hostport[at + 1..]; // user:pass@ is not sent
    }
    let (host, port): (&[u8], &[u8]) = if hostport.first() == Some(&b'[') {
        let close = hostport.iter().position(|&c| c == b']').ok_or_else(invalid)?;
        let after = &hostport[close + 1..];
        (&hostport[1..close], if after.first() == Some(&b':') { &after[1..] } else { b"" })
    } else {
        match hostport.iter().position(|&c| c == b':') {
            Some(i) => (&hostport[..i], &hostport[i + 1..]),
            None => (hostport, b""),
        }
    };
    if host.is_empty() || host.len() >= 256 {
        return Err(invalid());
    }
    let port = if port.is_empty() {
        if https { 443 } else { 80 }
    } else {
        if port.len() > 5 || !port.iter().all(|c| c.is_ascii_digit()) {
            return Err(invalid());
        }
        let n = port.iter().fold(0u32, |a, &c| a * 10 + (c - b'0') as u32);
        if n > 65535 {
            return Err(invalid());
        }
        n as u16
    };
    if BAD_PORTS.contains(&port) {
        return Err(msg(DENIED, format_args!("port {} is blocked for fetch ({})", port, shown)));
    }
    Ok(Url { https, authority: hostport, host, port, path })
}

fn method_disc(m: &[u8]) -> i32 {
    const M: [&[u8]; 9] = [b"GET", b"HEAD", b"POST", b"PUT", b"DELETE", b"CONNECT", b"OPTIONS", b"TRACE", b"PATCH"];
    M.iter().position(|x| x.eq_ignore_ascii_case(m)).map(|i| i as i32).unwrap_or(9)
}

/// The words for a wasi:http error-code (its discriminant), as tinhost.c / net-errors.ts say them.
fn error_text(disc: u8, c: &Conn) -> (i32, &'static [u8]) {
    let host = core::str::from_utf8(&c.host[..c.host_len]).unwrap_or("?");
    match disc {
        0..=2 => msg(DNS, format_args!("cannot resolve host '{}'", host)),
        3 | 6 => msg(REFUSED, format_args!("connection refused by {}:{}", host, c.port)),
        8..=10 | 34 => msg(TIMEOUT, format_args!("{}:{} did not answer in time", host, c.port)),
        7 | 25 => msg(IO, format_args!("{} closed the connection before answering", host)),
        12 | 14 => msg(TLS, format_args!("TLS handshake with {} failed", host)),
        13 => msg(TLS, format_args!("TLS certificate for {} is not trusted", host)),
        15 => msg(DENIED, format_args!("outgoing HTTP is not granted by this runner (wasmtime run -S http)")),
        11 => msg(TOO_BIG, format_args!("too many open connections")),
        _ => msg(IO, format_args!("request to {} failed (wasi:http error-code {})", host, disc)),
    }
}

#[repr(C, align(8))]
struct Ret([u8; 64]);
impl Ret {
    fn new() -> Self {
        Ret([0; 64])
    }
    fn u8(&self, at: usize) -> u8 {
        self.0[at]
    }
    fn i32(&self, at: usize) -> i32 {
        i32::from_le_bytes([self.0[at], self.0[at + 1], self.0[at + 2], self.0[at + 3]])
    }
}

/// Start a request → handle ≥ 2, or Err((code, message)). Sends the body before returning (it is in memory already).
#[allow(static_mut_refs)]
pub fn http_request(method: &[u8], url: &[u8], headers: &[u8], body: &[u8]) -> Result<i32, (i32, &'static [u8])> {
    let u = parse(url)?;
    let slot = unsafe { CONNS.iter().position(|c| !c.used) }.ok_or_else(|| msg(TOO_BIG, format_args!("too many open connections ({})", MAX)))?;
    let mut c = NONE;
    c.used = true;
    c.host[..u.host.len()].copy_from_slice(u.host);
    c.host_len = u.host.len();
    c.port = u.port;
    unsafe {
        // headers: list<tuple<string, list<u8>>>, 16 bytes per entry
        let lines = headers.split(|&b| b == b'\n').filter(|l| !l.is_empty());
        let n = lines.clone().count();
        let list = tin_alloc((n * 16).max(4) as i32) as usize as *mut u32;
        let mut k = 0usize;
        for line in lines {
            let colon = match line.iter().position(|&b| b == b':') {
                Some(i) if i > 0 => i,
                _ => return Err(msg(INVALID, format_args!("bad header line '{}': write it as 'name: value'", core::str::from_utf8(line).unwrap_or("?")))),
            };
            let name = line[..colon].trim_ascii();
            let value = line[colon + 1..].trim_ascii();
            if FORBIDDEN.iter().any(|f| f.eq_ignore_ascii_case(name)) {
                continue;
            }
            let e = list.add(k * 4);
            *e = name.as_ptr() as u32;
            *e.add(1) = name.len() as u32;
            *e.add(2) = value.as_ptr() as u32;
            *e.add(3) = value.len() as u32;
            k += 1;
        }
        let mut r = Ret::new();
        fields_from_list(list, k, r.0.as_mut_ptr());
        if r.u8(0) != 0 {
            return Err(msg(INVALID, format_args!("a request header is not allowed by wasi:http")));
        }
        let req = outgoing_request_new(r.i32(4));
        let m = method_disc(method);
        let ok = set_method(req, m, method.as_ptr(), if m == 9 { method.len() } else { 0 }) == 0
            && set_scheme(req, 1, u.https as i32, core::ptr::null(), 0) == 0
            && set_authority(req, 1, u.authority.as_ptr(), u.authority.len()) == 0
            && {
                let mut pq: Buf<4100> = Buf::new();
                if u.path.first() == Some(&b'?') {
                    pq.push(b'/');
                }
                pq.extend(u.path);
                set_path_with_query(req, 1, pq.as_bytes().as_ptr(), pq.as_bytes().len()) == 0
            };
        if !ok {
            drop_outgoing_request(req);
            return Err(msg(INVALID, format_args!("invalid URL '{}'", core::str::from_utf8(url).unwrap_or("?"))));
        }
        let mut ob = -1;
        if !body.is_empty() {
            let mut r = Ret::new();
            outgoing_request_body(req, r.0.as_mut_ptr());
            ob = r.i32(4);
        }
        let mut r = Ret::new();
        outgoing_handle(req, 0, 0, r.0.as_mut_ptr());
        if r.u8(0) != 0 {
            return Err(error_text(r.u8(8), &c));
        }
        c.future = r.i32(8);
        if ob >= 0 {
            let mut w = Ret::new();
            outgoing_body_write(ob, w.0.as_mut_ptr());
            let s = w.i32(4);
            let mut rest = body;
            let mut failed = false;
            while !rest.is_empty() {
                let n = rest.len().min(4096);
                let mut ret = [0u32; 3];
                blocking_write_and_flush(s, rest.as_ptr(), n, ret.as_mut_ptr());
                if ret[0] & 0xff != 0 {
                    if ret[1] & 0xff == 0 { drop_error(ret[2] as i32) }
                    failed = true;
                    break;
                }
                rest = &rest[n..];
            }
            drop_output_stream(s);
            let mut f = Ret::new();
            outgoing_body_finish(ob, 0, 0, f.0.as_mut_ptr());
            let _ = failed; // a failed upload shows up as the response's error
        }
        CONNS[slot] = c;
    }
    Ok(slot as i32 + 2)
}

/// Wait for the status line → (status, "name: value\n" headers), or Err.
pub fn http_head(h: i32) -> Result<(i32, &'static [u8]), (i32, &'static [u8])> {
    let c = conn(h).ok_or_else(|| msg(INVALID, format_args!("no such handle {}", h)))?;
    if c.response >= 0 {
        return Err(msg(INVALID, format_args!("the head of {} was already read", h)));
    }
    unsafe {
        let p = future_subscribe(c.future);
        pollable_block(p);
        drop_pollable(p);
        let mut r = Ret::new();
        future_get(c.future, r.0.as_mut_ptr());
        drop_future(c.future);
        c.future = -1;
        if r.u8(0) == 0 || r.u8(8) != 0 {
            return Err(msg(IO, format_args!("no response")));
        }
        if r.u8(16) != 0 {
            return Err(error_text(r.u8(24), c));
        }
        c.response = r.i32(24);
        let status = response_status(c.response) & 0xffff;
        // headers → "name: value\n", names lower-case
        let f = response_headers(c.response);
        let mut ret = [0u32; 2];
        fields_entries(f, ret.as_mut_ptr());
        let (list, n) = (ret[0] as usize as *const u32, ret[1] as usize);
        let mut len = 0usize;
        for i in 0..n {
            let e = list.add(i * 4);
            len += *e.add(1) as usize + 2 + *e.add(3) as usize + 1;
        }
        let out = tin_alloc(len.max(1) as i32) as usize as *mut u8;
        let mut at = 0usize;
        for i in 0..n {
            let e = list.add(i * 4);
            let name = core::slice::from_raw_parts(*e as usize as *const u8, *e.add(1) as usize);
            for &b in name {
                *out.add(at) = b.to_ascii_lowercase();
                at += 1;
            }
            *out.add(at) = b':';
            *out.add(at + 1) = b' ';
            at += 2;
            core::ptr::copy_nonoverlapping(*e.add(2) as usize as *const u8, out.add(at), *e.add(3) as usize);
            at += *e.add(3) as usize;
            *out.add(at) = b'\n';
            at += 1;
        }
        drop_fields(f);
        let mut b = Ret::new();
        response_consume(c.response, b.0.as_mut_ptr());
        if b.u8(0) == 0 {
            c.body = b.i32(4);
            let mut s = Ret::new();
            incoming_body_stream(c.body, s.0.as_mut_ptr());
            if s.u8(0) == 0 {
                c.stream = s.i32(4);
            }
        }
        Ok((status, core::slice::from_raw_parts(out, at)))
    }
}

/// The next body bytes into buf: Ok(n > 0), Ok(0) at the end, Err.
pub fn body_read(h: i32, buf: &mut [u8]) -> Result<usize, (i32, &'static [u8])> {
    let c = conn(h).ok_or_else(|| msg(INVALID, format_args!("no such handle {}", h)))?;
    if c.stream < 0 {
        return if c.response >= 0 { Ok(0) } else { Err(msg(INVALID, format_args!("read the head of {} first", h))) };
    }
    unsafe {
        loop {
            TARGET = buf.as_mut_ptr();
            TARGET_CAP = buf.len();
            let mut ret = [0u32; 3];
            blocking_read(c.stream, buf.len() as i64, ret.as_mut_ptr());
            TARGET = core::ptr::null_mut();
            if ret[0] & 0xff != 0 {
                if ret[1] & 0xff == 1 {
                    return Ok(0); // closed: the end of the body
                }
                drop_error(ret[2] as i32);
                let host = core::str::from_utf8(&c.host[..c.host_len]).unwrap_or("?");
                return Err(msg(IO, format_args!("the connection to {} closed before the body was complete", host)));
            }
            let (p, n) = (ret[1] as usize as *const u8, ret[2] as usize);
            if n == 0 {
                continue;
            }
            if p != buf.as_ptr() {
                core::ptr::copy_nonoverlapping(p, buf.as_mut_ptr(), n.min(buf.len()));
            }
            return Ok(n.min(buf.len()));
        }
    }
}

pub fn close(h: i32) {
    if let Some(c) = conn(h) {
        unsafe {
            if c.stream >= 0 { drop_input_stream(c.stream) }
            if c.body >= 0 { drop_incoming_body(c.body) }
            if c.response >= 0 { drop_response(c.response) }
            if c.future >= 0 { drop_future(c.future) }
        }
        *c = NONE;
    }
}
