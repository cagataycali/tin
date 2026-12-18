//! An agent endpoint's event stream (POST /agents/<Name> with `Accept: text/event-stream`) for a server without
//! JavaScript: a native one (feature "abiserve", src/native/tinhost.c) or `wasmtime serve` (feature "serve").
//! The router (src/wasi-endpoints.ts) starts the response with its head (sse_start); from then on every event the
//! agent loop reports (src/agents.rs tin_agent_event, the same hook a WebSocket session uses) is written as it
//! happens, as src/serve.ts askEndpoint writes it: `event: <text|tool|tool_result>` and `data: <JSON>`; the router
//! then sends done or error (sse_send), and the request's answer (serve_done) ends the stream. A panic after the start
//! ends it with an error event (serve_panic), never with a cut body.
//!
//! An event is collected here and written in one piece (one chunk of the chunked body natively, one flushed write on
//! wasi:http), so a client sees whole events; one larger than the buffer goes out in several writes. Where the
//! response goes and what happens when its client leaves is the host's (host_abi.rs / host_p2_serve.rs stream_*).

use crate::host;

static mut OPEN: bool = false;
const CAP: usize = 16384;
static mut BUF: [u8; CAP] = [0; CAP];
static mut LEN: usize = 0;

/// Whether this request answers with an event stream that is still open.
pub fn is_open() -> bool {
    unsafe { OPEN }
}

/// Start the response: "status\nname: value\n..." (an answer of the router without its body), once.
pub unsafe fn start(head: &[u8]) {
    if OPEN {
        return;
    }
    let nl = head.iter().position(|&b| b == b'\n').unwrap_or(head.len());
    let status = head[..nl].iter().fold(0i32, |a, &d| a * 10 + (d as i32 - 48));
    OPEN = host::stream_start(status, &head[(nl + 1).min(head.len())..]);
}

unsafe fn flush() {
    let buf = &*core::ptr::addr_of!(BUF);
    if LEN > 0 && OPEN && !host::stream_write(&buf[..LEN]) {
        // the client went away (a host that does not end the request then: nothing more is written)
        OPEN = false;
    }
    LEN = 0;
}

fn put(c: &[u8]) {
    unsafe {
        let buf = &mut *core::ptr::addr_of_mut!(BUF);
        let mut rest = c;
        while !rest.is_empty() {
            if LEN == CAP {
                flush();
            }
            let k = rest.len().min(CAP - LEN);
            buf[LEN..LEN + k].copy_from_slice(&rest[..k]);
            LEN += k;
            rest = &rest[k..];
        }
    }
}

/// One event: `event: <name>`, `data: <data>` (one line: JSON text has no raw line breaks), a blank line.
pub unsafe fn send(name: &[u8], data: &[u8]) {
    if !OPEN {
        return;
    }
    put(b"event: ");
    put(name);
    put(b"\ndata: ");
    put(data);
    put(b"\n\n");
    flush();
}

/// An agent event (src/agents.rs tin_agent_event): text, tool or tool_result.
pub unsafe fn event(kind: i32, a: &[u8], b: &[u8], ok: bool) {
    if !OPEN {
        return;
    }
    put(b"event: ");
    put(crate::agents::event_name(kind));
    put(b"\ndata: ");
    crate::agents::event_json(kind, a, b, ok, false, &mut |c| put(c));
    put(b"\n\n");
    flush();
}

/// The end of the stream (the request's answer, serve_done).
pub unsafe fn end() {
    if OPEN {
        OPEN = false;
        host::stream_end();
    }
}

/// A panic after the stream started: the error event tin serve sends for it ({"message": "panic: ..."}), then the end.
pub unsafe fn panic(msg: &[u8]) {
    if !OPEN {
        return;
    }
    put(b"event: error\ndata: {\"message\":\"panic: ");
    crate::json_escape(msg, &mut |c| put(c));
    put(b"\"}\n\n");
    flush();
    end();
}
