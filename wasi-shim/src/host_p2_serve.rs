//! A Tin `server` as a wasi:http/incoming-handler@0.2.6 component (`wasmtime serve app.wasm`). Each request
//! is one call on a fresh instance (wasmtime serve's default), the PHP model the SERVE contract promises.
//! The routing and the response encoding are Tin code (src/wasi-serve.ts, the module's `__tin_serve`);
//! this file only moves bytes between wasi:http and that function.

use super::{drop_error, TARGET, TARGET_CAP};
use crate::tin_alloc;

#[link(wasm_import_module = "wasi:http/types@0.2.6")]
extern "C" {
    #[link_name = "[method]incoming-request.method"]
    fn request_method(r: i32, ret: *mut u8);
    #[link_name = "[method]incoming-request.path-with-query"]
    fn request_path_with_query(r: i32, ret: *mut u8);
    #[link_name = "[method]incoming-request.authority"]
    fn request_authority(r: i32, ret: *mut u8);
    #[link_name = "[method]incoming-request.headers"]
    fn request_headers(r: i32) -> i32;
    #[link_name = "[method]incoming-request.consume"]
    fn request_consume(r: i32, ret: *mut u8);
    #[link_name = "[resource-drop]incoming-request"]
    fn drop_request(r: i32);
    #[link_name = "[method]fields.entries"]
    fn fields_entries(f: i32, ret: *mut u32);
    #[link_name = "[resource-drop]fields"]
    fn drop_fields(f: i32);
    #[link_name = "[static]fields.from-list"]
    fn fields_from_list(p: *const u32, n: usize, ret: *mut u8);
    #[link_name = "[method]incoming-body.stream"]
    fn incoming_body_stream(b: i32, ret: *mut u8);
    #[link_name = "[resource-drop]incoming-body"]
    fn drop_incoming_body(b: i32);
    #[link_name = "[constructor]outgoing-response"]
    fn outgoing_response_new(headers: i32) -> i32;
    #[link_name = "[method]outgoing-response.set-status-code"]
    fn set_status_code(r: i32, status: i32) -> i32;
    #[link_name = "[method]outgoing-response.body"]
    fn outgoing_response_body(r: i32, ret: *mut u8);
    #[link_name = "[static]response-outparam.set"]
    fn outparam_set(out: i32, disc: i32, a: i32, b: i32, c: i64, d: i32, e: i32, f: i32, g: i32);
    #[link_name = "[method]outgoing-body.write"]
    fn outgoing_body_write(b: i32, ret: *mut u8);
    #[link_name = "[static]outgoing-body.finish"]
    fn outgoing_body_finish(b: i32, some: i32, trailers: i32, ret: *mut u8);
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

/// serve.ts DEFAULT_LIMITS.maxBodyBytes
const MAX_BODY: usize = 1 << 20;

#[repr(C, align(8))]
struct Ret([u8; 32]);
impl Ret {
    fn new() -> Self {
        Ret([0; 32])
    }
    fn i32(&self, at: usize) -> i32 {
        i32::from_le_bytes([self.0[at], self.0[at + 1], self.0[at + 2], self.0[at + 3]])
    }
}

unsafe fn slice<'a>(p: i32, n: i32) -> &'a [u8] {
    core::slice::from_raw_parts(p as usize as *const u8, n as usize)
}

/// A growable byte buffer in Tin's memory (the shim has no allocator of its own).
struct Bytes {
    p: *mut u8,
    len: usize,
    cap: usize,
}
impl Bytes {
    fn new(cap: usize) -> Self {
        Bytes { p: unsafe { tin_alloc(cap as i32) as usize as *mut u8 }, len: 0, cap }
    }
    fn reserve(&mut self, more: usize) {
        if self.len + more > self.cap {
            let cap = (self.cap * 2).max(self.len + more);
            let p = unsafe { tin_alloc(cap as i32) as usize as *mut u8 };
            unsafe { core::ptr::copy_nonoverlapping(self.p, p, self.len) };
            self.p = p;
            self.cap = cap;
        }
    }
    fn extend(&mut self, b: &[u8]) {
        self.reserve(b.len());
        unsafe { core::ptr::copy_nonoverlapping(b.as_ptr(), self.p.add(self.len), b.len()) };
        self.len += b.len();
    }
    fn as_slice(&self) -> &[u8] {
        unsafe { core::slice::from_raw_parts(self.p, self.len) }
    }
}

const METHODS: [&[u8]; 9] = [b"GET", b"HEAD", b"POST", b"PUT", b"DELETE", b"CONNECT", b"OPTIONS", b"TRACE", b"PATCH"];

/// Set the response (status, "name: value\n" lines) on the outparam: → (its body, the body's output stream).
unsafe fn begin(out: i32, status: i32, head: &[u8]) -> (i32, i32) {
    // "name: value\n" lines → list<tuple<string, list<u8>>>
    let n = head.split(|&b| b == b'\n').filter(|l| !l.is_empty()).count();
    let list = tin_alloc((n * 16).max(4) as i32) as usize as *mut u32;
    let mut k = 0usize;
    for line in head.split(|&b| b == b'\n').filter(|l| !l.is_empty()) {
        if let Some(c) = line.iter().position(|&b| b == b':') {
            let name = line[..c].trim_ascii();
            let value = line[c + 1..].trim_ascii();
            let e = list.add(k * 4);
            *e = name.as_ptr() as u32;
            *e.add(1) = name.len() as u32;
            *e.add(2) = value.as_ptr() as u32;
            *e.add(3) = value.len() as u32;
            k += 1;
        }
    }
    let mut r = Ret::new();
    fields_from_list(list, k, r.0.as_mut_ptr());
    let fields = if r.0[0] == 0 { r.i32(4) } else {
        let mut e = Ret::new();
        fields_from_list(list, 0, e.0.as_mut_ptr());
        e.i32(4)
    };
    let resp = outgoing_response_new(fields);
    set_status_code(resp, status);
    let mut b = Ret::new();
    outgoing_response_body(resp, b.0.as_mut_ptr());
    let ob = b.i32(4);
    outparam_set(out, 0, resp, 0, 0, 0, 0, 0, 0);
    let mut w = Ret::new();
    outgoing_body_write(ob, w.0.as_mut_ptr());
    (ob, w.i32(4))
}

/// Body bytes, written and flushed (4 KiB at a time, what blocking-write-and-flush takes); false: the client went away.
unsafe fn write(s: i32, body: &[u8]) -> bool {
    let mut rest = body;
    while !rest.is_empty() {
        let n = rest.len().min(4096);
        let mut ret = [0u32; 3];
        blocking_write_and_flush(s, rest.as_ptr(), n, ret.as_mut_ptr());
        if ret[0] & 0xff != 0 {
            if ret[1] & 0xff == 0 { drop_error(ret[2] as i32) }
            return false;
        }
        rest = &rest[n..];
    }
    true
}

unsafe fn finish(ob: i32, s: i32) {
    drop_output_stream(s);
    let mut f = Ret::new();
    outgoing_body_finish(ob, 0, 0, f.0.as_mut_ptr());
}

unsafe fn respond(out: i32, status: i32, head: &[u8], body: &[u8]) {
    let (ob, s) = begin(out, status, head);
    write(s, body);
    finish(ob, s);
}

/// The response being streamed (sse.rs): its body and the body's output stream, (-1, -1) when none.
static mut STREAM: (i32, i32) = (-1, -1);

/// Answer the request being answered with a stream: the status and headers now (wasmtime serve sends them at once),
/// the body as stream_write writes it, flushed each time; stream_end finishes it. false: it was answered already.
pub unsafe fn stream_start(status: i32, head: &[u8]) -> bool {
    let out = OUT;
    if out < 0 {
        return false;
    }
    OUT = -1;
    STREAM = begin(out, status, head);
    true
}

/// Bytes of the stream's body. A client that went away ends the request here, as tin serve stops its instance:
/// the trap drops this instance (wasmtime serve makes one per request), so no further model call or tool runs for it
/// (wasmtime serve logs it as a failed worker). wasi:http gives no way to wait for the client to leave, so it is
/// noticed at the first write after it left: a model call already waited for runs to its end.
pub unsafe fn stream_write(p: &[u8]) -> bool {
    if STREAM.1 < 0 {
        return false;
    }
    if !write(STREAM.1, p) {
        core::arch::wasm32::unreachable()
    }
    true
}

pub unsafe fn stream_end() {
    if STREAM.1 >= 0 {
        finish(STREAM.0, STREAM.1);
        STREAM = (-1, -1);
    }
}

/// The response-outparam of the request being answered (-1 once it is used).
static mut OUT: i32 = -1;

/// A Tin panic during a request: 500 with serve.ts's JSON problem, {"error": "panic: <message>"}; after an event stream
/// started, its error event (sse.rs).
pub fn serve_panic(msg: &[u8]) {
    unsafe {
        if crate::sse::is_open() {
            return crate::sse::panic(msg);
        }
        if OUT < 0 {
            return;
        }
        let out = OUT;
        OUT = -1;
        let mut body = Bytes::new(64 + msg.len() * 2);
        body.extend(b"{\n  \"error\": \"panic: ");
        crate::json_escape(msg, &mut |c| body.extend(c));
        body.extend(b"\"\n}\n");
        respond(out, 500, b"content-type: application/json; charset=utf-8\n", body.as_slice());
    }
}

/// Whether "name: value\n" lines have a host line (any case)
fn has_host(head: &[u8]) -> bool {
    head.split(|&c| c == b'\n').any(|l| l.len() > 5 && l[..5].eq_ignore_ascii_case(b"host:"))
}

#[export_name = "wasi:http/incoming-handler@0.2.6#handle"]
pub unsafe extern "C" fn handle(req: i32, out: i32) {
    crate::begin();
    OUT = out;
    // method
    let mut m = Ret::new();
    request_method(req, m.0.as_mut_ptr());
    let method: &[u8] = if m.0[0] < 9 { METHODS[m.0[0] as usize] } else { slice(m.i32(4), m.i32(8)) };
    // path?query
    let mut p = Ret::new();
    request_path_with_query(req, p.0.as_mut_ptr());
    let target: &[u8] = if p.0[0] == 1 { slice(p.i32(4), p.i32(8)) } else { b"/" };
    // headers as "name: value\n"
    let f = request_headers(req);
    let mut ret = [0u32; 2];
    fields_entries(f, ret.as_mut_ptr());
    let mut head = Bytes::new(256);
    for i in 0..ret[1] as usize {
        let e = (ret[0] as usize as *const u32).add(i * 4);
        head.extend(slice(*e as i32, *e.add(1) as i32));
        head.extend(b": ");
        head.extend(slice(*e.add(2) as i32, *e.add(3) as i32));
        head.extend(b"\n");
    }
    drop_fields(f);
    // wasi:http carries the Host header as the authority: put it back, so the router sees what tin serve sees
    let mut a = Ret::new();
    request_authority(req, a.0.as_mut_ptr());
    if a.0[0] == 1 && !has_host(head.as_slice()) {
        head.extend(b"host: ");
        head.extend(slice(a.i32(4), a.i32(8)));
        head.extend(b"\n");
    }
    // the body, at most MAX_BODY bytes
    let mut body = Bytes::new(4096);
    let mut c = Ret::new();
    request_consume(req, c.0.as_mut_ptr());
    if c.0[0] == 0 {
        let ib = c.i32(4);
        let mut s = Ret::new();
        incoming_body_stream(ib, s.0.as_mut_ptr());
        if s.0[0] == 0 {
            let st = s.i32(4);
            loop {
                body.reserve(16384);
                TARGET = body.p.add(body.len);
                TARGET_CAP = 16384;
                let mut r = [0u32; 3];
                blocking_read(st, 16384, r.as_mut_ptr());
                TARGET = core::ptr::null_mut();
                if r[0] & 0xff != 0 {
                    if r[1] & 0xff == 0 { drop_error(r[2] as i32) }
                    break;
                }
                let (bp, n) = (r[1] as usize as *const u8, r[2] as usize);
                if bp != body.p.add(body.len) as *const u8 {
                    core::ptr::copy_nonoverlapping(bp, body.p.add(body.len), n);
                }
                body.len += n;
                if body.len > MAX_BODY {
                    drop_input_stream(st);
                    drop_incoming_body(ib);
                    drop_request(req);
                    let msg = b"{\n  \"error\": \"request body over 1048576 bytes\"\n}\n";
                    OUT = -1;
                    return respond(out, 413, b"content-type: application/json; charset=utf-8\n", msg);
                }
            }
            drop_input_stream(st);
        }
        drop_incoming_body(ib);
    }
    drop_request(req);

    ANSWER_HEAD = method == b"HEAD";
    crate::serve_request(method, target, head.as_slice(), body.as_slice())
}

static mut ANSWER_HEAD: bool = false;

/// The router's answer, "status\nname: value\n...\n\nbody", as the outgoing response (once); after an event stream, its end
pub unsafe fn serve_answer(answer: &[u8]) {
    if crate::sse::is_open() {
        return crate::sse::end();
    }
    let out = OUT;
    if out < 0 {
        return;
    }
    OUT = -1;
    let nl = answer.iter().position(|&b| b == b'\n').unwrap_or(answer.len());
    let status = answer[..nl].iter().fold(0i32, |a, &d| a * 10 + (d as i32 - 48));
    let rest = &answer[(nl + 1).min(answer.len())..];
    let split = rest.windows(2).position(|w| w == b"\n\n");
    let (h, b) = match split {
        Some(i) => (&rest[..i + 1], &rest[i + 2..]),
        None if rest.first() == Some(&b'\n') => (&b""[..], &rest[1..]),
        None => (rest, &b""[..]),
    };
    respond(out, status, h, if ANSWER_HEAD { b"" } else { b });
}
