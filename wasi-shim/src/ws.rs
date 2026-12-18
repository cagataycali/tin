//! WebSocket (RFC 6455) for a native server (feature "abiserve"): the handshake answer and the frames, over the raw
//! bytes the Host ABI gives after `upgrade` (src/native/tinhost.c th_upgrade). The session itself (what a message
//! means, what is sent back) is Tin code (src/wasi-serve.ts __tin_ws_session), through ws_recv / ws_send.
//!
//! Strict where the RFC says MUST: client frames masked, RSV bits 0, known opcodes, control frames whole and at most
//! 125 bytes, continuation frames only inside a fragmented message, text messages valid UTF-8 (also across
//! fragments), close codes and reasons valid; a violation closes with 1002 (protocol), 1007 (bad UTF-8) or 1009 (a
//! message over 1 MiB, src/serve.ts maxBodyBytes). Pings are answered, pongs ignored, a close is echoed.

use crate::host;

#[link(wasm_import_module = "tinhost")]
extern "C" {
    #[link_name = "upgrade"]
    fn host_upgrade(req: i32, h: *const u8, hl: usize) -> i32;
    #[link_name = "body_write"]
    fn host_body_write(req: i32, p: *const u8, n: usize) -> i32;
    fn park(handles: *const i32, n: usize, deadline_ns: i64) -> i32;
}

/// src/serve.ts DEFAULT_LIMITS.maxBodyBytes: the largest message of a socket, unless it said otherwise (ws_max)
const MAX: usize = 1 << 20;
/// a voice agent's socket takes a picture of up to 4 MiB as base64 JSON (src/serve.ts messageLimit: 4 MiB × 8 / 3 +
/// 64 KiB); the buffer is that large, and only a socket that asked for it (src/wasi-voice.ts) may fill it
const BUF: usize = 11250347;
static mut LIMIT: usize = MAX;
/// The message being read, in the module's heap from the first one a socket reads (a server's memory stays small until
/// a socket uses it: src/native/abi.c recycles a request's memory, its every byte up to the heap's top), grown to
/// LIMIT at most.
static mut MSG: *mut u8 = core::ptr::null_mut();
static mut MSG_CAP: usize = 0;

/// Room for a message of `need` bytes, its first `keep` bytes kept.
unsafe fn msg_room(need: usize, keep: usize) -> &'static mut [u8] {
    if need > MSG_CAP {
        let cap = need.max(MAX.min(BUF));
        let p = crate::tin_alloc(cap as i32) as usize as *mut u8;
        if keep > 0 {
            core::ptr::copy_nonoverlapping(MSG, p, keep);
        }
        MSG = p;
        MSG_CAP = cap;
    }
    core::slice::from_raw_parts_mut(MSG, MSG_CAP)
}

/// The largest message this socket takes from now on (at most BUF).
pub fn set_max(n: usize) {
    unsafe { LIMIT = n.min(BUF) }
}
static mut REQ: i32 = -1;
static mut OPEN: bool = false;

// ── the handshake ────────────────────────────────────────────────────────

fn sha1(parts: &[&[u8]]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let total: usize = parts.iter().map(|p| p.len()).sum();
    let mut block = [0u8; 64];
    let mut n = 0usize;
    let run = |block: &[u8; 64], h: &mut [u32; 5]| {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([block[i * 4], block[i * 4 + 1], block[i * 4 + 2], block[i * 4 + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = t;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    };
    for p in parts {
        for &byte in p.iter() {
            block[n] = byte;
            n += 1;
            if n == 64 {
                run(&block, &mut h);
                n = 0;
            }
        }
    }
    block[n] = 0x80;
    n += 1;
    if n > 56 {
        for b in block[n..].iter_mut() { *b = 0 }
        run(&block, &mut h);
        n = 0;
    }
    for b in block[n..56].iter_mut() { *b = 0 }
    block[56..].copy_from_slice(&((total as u64) * 8).to_be_bytes());
    run(&block, &mut h);
    let mut out = [0u8; 20];
    for i in 0..5 { out[i * 4..i * 4 + 4].copy_from_slice(&h[i].to_be_bytes()) }
    out
}

fn base64(b: &[u8], out: &mut [u8]) -> usize {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut n = 0;
    for c in b.chunks(3) {
        let v = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out[n] = T[(v >> 18) as usize & 63];
        out[n + 1] = T[(v >> 12) as usize & 63];
        out[n + 2] = if c.len() > 1 { T[(v >> 6) as usize & 63] } else { b'=' };
        out[n + 3] = if c.len() > 2 { T[v as usize & 63] } else { b'=' };
        n += 4;
    }
    n
}

/// Answer the upgrade of request `req` whose Sec-WebSocket-Key is `key` (RFC 6455 4.2.2).
pub unsafe fn accept(req: i32, key: &[u8]) -> bool {
    let digest = sha1(&[key, b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"]);
    let mut acc = [0u8; 28];
    let n = base64(&digest, &mut acc);
    let mut head = [0u8; 128];
    let pre = b"upgrade: websocket\nconnection: Upgrade\nsec-websocket-accept: ";
    head[..pre.len()].copy_from_slice(pre);
    head[pre.len()..pre.len() + n].copy_from_slice(&acc[..n]);
    head[pre.len() + n] = b'\n';
    let ok = host_upgrade(req, head.as_ptr(), pre.len() + n + 1) == 0;
    REQ = req;
    OPEN = ok;
    ok
}

/// Whether a session is open (agent events go out as messages then: wasi-shim/src/agents.rs)
pub fn is_open() -> bool {
    unsafe { OPEN }
}

/// An agent event as src/serve.ts socket() sends it: {"type": ..., ...} without the agent's name
pub unsafe fn event(kind: i32, a: &[u8], b: &[u8], ok: bool) {
    if OUT.is_null() {
        OUT = crate::tin_alloc(OUT_CAP as i32) as usize as *mut u8;
    }
    let msg = core::slice::from_raw_parts_mut(OUT, OUT_CAP);
    let mut n = 0usize;
    let mut put = |c: &[u8]| {
        let k = c.len().min(OUT_CAP - n);
        msg[n..n + k].copy_from_slice(&c[..k]);
        n += k;
    };
    crate::agents::event_json(kind, a, b, ok, true, &mut put);
    send(1, &msg[..n]);
}
const OUT_CAP: usize = 1 << 20;
/// An event's JSON, in the module's heap from the first event (as MSG)
static mut OUT: *mut u8 = core::ptr::null_mut();

// ── frames ───────────────────────────────────────────────────────────────

unsafe fn write(p: &[u8]) -> bool {
    let mut rest = p;
    while !rest.is_empty() {
        let n = host_body_write(REQ, rest.as_ptr(), rest.len());
        if n <= 0 {
            OPEN = false;
            return false;
        }
        rest = &rest[n as usize..];
    }
    true
}

/// One unmasked frame (server to client), FIN set.
pub unsafe fn send(op: u8, payload: &[u8]) {
    if !OPEN {
        return;
    }
    let n = payload.len();
    let mut head = [0u8; 10];
    head[0] = 0x80 | op;
    let hl = if n < 126 {
        head[1] = n as u8;
        2
    } else if n < 65536 {
        head[1] = 126;
        head[2..4].copy_from_slice(&(n as u16).to_be_bytes());
        4
    } else {
        head[1] = 127;
        head[2..10].copy_from_slice(&(n as u64).to_be_bytes());
        10
    };
    if write(&head[..hl]) {
        write(payload);
    }
}

/// Close with this code (and no reason), and read no more.
unsafe fn fail(code: u16) {
    send(8, &code.to_be_bytes());
    OPEN = false;
}

/// Exactly buf.len() bytes from the client, or false when it went away.
unsafe fn read(buf: &mut [u8]) -> bool {
    let mut at = 0;
    while at < buf.len() {
        match host::body_read(REQ, &mut buf[at..]) {
            Ok(0) | Err(_) => {
                OPEN = false;
                return false;
            }
            Ok(k) => at += k,
        }
    }
    true
}

fn valid_close(code: u16) -> bool {
    matches!(code, 1000..=1003 | 1007..=1011 | 3000..=4999)
}

pub enum Message {
    Text(&'static [u8]),
    Binary(&'static [u8]),
    Closed,
    /// no message began before the deadline (recv_until)
    Late,
}

/// The next whole message; pings, pongs and violations are dealt with here.
pub unsafe fn recv() -> Message {
    recv_until(-1)
}

/// The same, waiting at most until deadline (monotonic ns, -1: no end) for a message to begin: an approval question
/// waiting for its answer (src/wasi-endpoints.ts ASK_FNS). A message that has begun is read to its end.
pub unsafe fn recv_until(deadline: i64) -> Message {
    let mut len = 0usize; // bytes of the message so far
    let mut first_op = 0u8; // 1 text, 2 binary, 0 = no fragmented message open
    let mut checked = 0usize; // a text message's bytes known to be valid UTF-8 (RFC 6455 8.1: fail fast, per frame)
    loop {
        if !OPEN {
            return Message::Closed;
        }
        // between messages (a control frame may come first): nothing in time is Late
        if deadline >= 0 && first_op == 0 && park(core::ptr::addr_of!(REQ), 1, deadline) < 0 {
            return Message::Late;
        }
        let mut h = [0u8; 2];
        if !read(&mut h) {
            return Message::Closed;
        }
        let fin = h[0] & 0x80 != 0;
        let op = h[0] & 0x0f;
        if h[0] & 0x70 != 0 || h[1] & 0x80 == 0 || !matches!(op, 0 | 1 | 2 | 8 | 9 | 10) {
            fail(1002);
            return Message::Closed;
        }
        let mut n = (h[1] & 0x7f) as u64;
        if n == 126 {
            let mut e = [0u8; 2];
            if !read(&mut e) { return Message::Closed }
            n = u16::from_be_bytes(e) as u64;
        } else if n == 127 {
            let mut e = [0u8; 8];
            if !read(&mut e) { return Message::Closed }
            n = u64::from_be_bytes(e);
            if n >> 63 != 0 {
                fail(1002);
                return Message::Closed;
            }
        }
        let control = op >= 8;
        if control && (!fin || n > 125) {
            fail(1002);
            return Message::Closed;
        }
        if !control && ((op == 0) != (first_op != 0)) {
            // a continuation with nothing to continue, or a new message inside a fragmented one
            fail(1002);
            return Message::Closed;
        }
        if !control && len as u64 + n > LIMIT as u64 {
            fail(1009);
            return Message::Closed;
        }
        let mut mask = [0u8; 4];
        if !read(&mut mask) {
            return Message::Closed;
        }
        let n = n as usize;
        if control {
            let mut p = [0u8; 125];
            if !read(&mut p[..n]) { return Message::Closed }
            for i in 0..n { p[i] ^= mask[i & 3] }
            match op {
                9 => send(10, &p[..n]),
                10 => {}
                _ => {
                    // close: echo the code (or none), then no more frames
                    if n == 1 {
                        fail(1002);
                    } else if n >= 2 {
                        let code = u16::from_be_bytes([p[0], p[1]]);
                        if !valid_close(code) { fail(1002) }
                        else if core::str::from_utf8(&p[2..n]).is_err() { fail(1007) }
                        else { send(8, &p[..2]); OPEN = false }
                    } else {
                        send(8, &[]);
                        OPEN = false;
                    }
                    return Message::Closed;
                }
            }
            continue;
        }
        let msg = msg_room(len + n, len);
        if !read(&mut msg[len..len + n]) {
            return Message::Closed;
        }
        for i in 0..n { msg[len + i] ^= mask[i & 3] }
        len += n;
        if op != 0 {
            first_op = op;
        }
        if first_op == 1 {
            // only what arrived since the last frame is checked; a character cut at the frame's end may go on in the next
            match core::str::from_utf8(&msg[checked..len]) {
                Ok(_) => checked = len,
                Err(e) if e.error_len().is_none() && !fin => checked += e.valid_up_to(),
                Err(_) => {
                    fail(1007);
                    return Message::Closed;
                }
            }
        }
        if !fin {
            continue;
        }
        let whole: &'static [u8] = &msg[..len];
        if first_op == 1 {
            return Message::Text(whole);
        }
        return Message::Binary(whole);
    }
}

/// A message as the module reads it (ws_recv, ws_recv_within): "T" + text, "B" + bytes, "" (closed), "W" (none in time)
pub unsafe fn message_str(m: Message) -> i32 {
    match m {
        Message::Text(t) => tagged(b'T', t),
        // a voice agent's socket takes PCM16 audio as binary messages (src/wasi-voice.ts); a text agent's refuses them
        Message::Binary(b) => tagged(b'B', b),
        Message::Closed => crate::new_str(b""),
        Message::Late => crate::new_str(b"W"),
    }
}

/// A Tin string: the tag, then the message's bytes ("B" + a binary message's: a voice agent's PCM16, src/wasi-voice.ts)
pub unsafe fn tagged(tag: u8, t: &[u8]) -> i32 {
    let p = crate::tin_alloc(5 + t.len() as i32);
    *(p as usize as *mut i32) = 1 + t.len() as i32;
    *((p as usize + 4) as *mut u8) = tag;
    core::ptr::copy_nonoverlapping(t.as_ptr(), (p as usize + 5) as *mut u8, t.len());
    p
}

/// Close the socket with this code and reason (a voice agent's call has ended: src/wasi-voice.ts), and read no more.
pub unsafe fn close(code: u16, reason: &[u8]) {
    let mut p = [0u8; 125];
    p[..2].copy_from_slice(&code.to_be_bytes());
    let n = reason.len().min(123);
    p[2..2 + n].copy_from_slice(&reason[..n]);
    send(8, &p[..2 + n]);
    OPEN = false;
}
