//! ws "/p" { open / message / close } routes of a native server: the hub process. The sockets,
//! frames, queues and topics are the host's (src/native/hub.c through the `tinhost.hub_*` imports); this is the Tin
//! side of the wsp_* imports and the hub's waiting: next and accept suspend the calling task (tasks.rs Wait::Io), and
//! the scheduler asks the host (hub_wait) when every task waits.

#[link(wasm_import_module = "tinhost")]
extern "C" {
    fn hub_accept() -> i32;
    fn hub_route(h: i32) -> i32;
    fn hub_head(h: i32) -> i32;
    fn hub_next(h: i32) -> i32;
    fn hub_data(h: i32) -> i32;
    fn hub_code(h: i32) -> i32;
    fn hub_reason(h: i32) -> i32;
    fn hub_send(h: i32, op: i32, p: *const u8, n: usize) -> i32;
    fn hub_close(h: i32, code: i32, r: *const u8, n: usize);
    fn hub_sub(h: i32, t: *const u8, n: usize, on: i32) -> i32;
    fn hub_pub(t: *const u8, tn: usize, op: i32, p: *const u8, n: usize, except: i32) -> i32;
    fn hub_buffered(h: i32) -> i32;
    fn hub_done(h: i32);
    fn hub_panic(h: i32);
    fn hub_room() -> i32;
    fn hub_handoff(req: i32, route: i32, mm: i32, mb: i32, slow: i32, idle: i32, head: *const u8, n: usize) -> i32;
}

fn num(b: &[u8]) -> i32 {
    b.iter().fold(0i32, |a, &d| if d.is_ascii_digit() { a * 10 + (d - b'0') as i32 } else { a })
}

/// A request child: the router answered "101\nsec-websocket-key: K\nx-tin-wsh: i mm mb slow idle\nx-tin-head: J\n\n";
/// the upgrade is written (ws::accept) and the connection goes to the hub process. false: not such an answer.
pub(crate) unsafe fn handoff(req: i32, rest: &[u8]) -> bool {
    let line = |name: &[u8]| rest.split(|&c| c == b'\n').find_map(|l| l.strip_prefix(name));
    let Some(w) = line(b"x-tin-wsh: ") else { return false };
    let key = line(b"sec-websocket-key: ").unwrap_or(b"");
    let head = line(b"x-tin-head: ").unwrap_or(b"{}");
    let f: [i32; 5] = {
        let mut out = [0i32; 5];
        for (k, part) in w.split(|&c| c == b' ').enumerate().take(5) { out[k] = num(part) }
        out
    };
    if crate::ws::accept(req, key) {
        hub_handoff(req, f[0], f[1], f[2], f[3], f[4], head.as_ptr(), head.len());
    }
    true
}

/// What a task waiting on (kind, h) gets now, if anything: kind 1 = next(h) (1 text, 2 binary, 0 ended), kind 2 =
/// accept (a new connection's handle).
pub(crate) fn poll(kind: u8, h: i32) -> Option<i32> {
    unsafe {
        match kind {
            1 => match hub_next(h) { r if r >= 0 => Some(r), _ => None },
            _ => match hub_accept() { r if r > 0 => Some(r), _ => None },
        }
    }
}


fn result_str() -> i32 {
    crate::host::result_string()
}

#[no_mangle]
pub extern "C" fn tin_wsp_accept() -> i32 {
    crate::tasks::io(2, 0)
}
#[no_mangle]
pub extern "C" fn tin_wsp_route(h: i32) -> i32 {
    unsafe { hub_route(h) }
}
#[no_mangle]
pub extern "C" fn tin_wsp_head(h: i32) -> i32 {
    unsafe { hub_head(h) };
    result_str()
}
#[no_mangle]
pub extern "C" fn tin_wsp_next(h: i32) -> i32 {
    crate::tasks::io(1, h)
}
#[no_mangle]
pub extern "C" fn tin_wsp_data(h: i32) -> i32 {
    unsafe { hub_data(h) };
    result_str()
}
#[no_mangle]
pub extern "C" fn tin_wsp_code(h: i32) -> i32 {
    unsafe { hub_code(h) }
}
#[no_mangle]
pub extern "C" fn tin_wsp_reason(h: i32) -> i32 {
    unsafe { hub_reason(h) };
    result_str()
}
#[no_mangle]
pub extern "C" fn tin_wsp_send(h: i32, op: i32, data: i32) -> i32 {
    let d = unsafe { crate::bytes_of(data) };
    if unsafe { hub_send(h, op, d.as_ptr(), d.len()) } >= 0 {
        return crate::new_str(b"");
    }
    result_str()
}
#[no_mangle]
pub extern "C" fn tin_wsp_close(h: i32, code: i32, reason: i32) {
    let r = unsafe { crate::bytes_of(reason) };
    unsafe { hub_close(h, code, r.as_ptr(), r.len()) }
}
#[no_mangle]
pub extern "C" fn tin_wsp_sub(h: i32, topic: i32, on: i32) -> i32 {
    let t = unsafe { crate::bytes_of(topic) };
    unsafe { hub_sub(h, t.as_ptr(), t.len(), on) }
}
#[no_mangle]
pub extern "C" fn tin_wsp_pub(topic: i32, op: i32, data: i32, except: i32) -> i32 {
    let (t, d) = unsafe { (crate::bytes_of(topic), crate::bytes_of(data)) };
    unsafe { hub_pub(t.as_ptr(), t.len(), op, d.as_ptr(), d.len(), except) }
}
#[no_mangle]
pub extern "C" fn tin_wsp_buffered(h: i32) -> i32 {
    unsafe { hub_buffered(h) }
}
#[no_mangle]
pub extern "C" fn tin_wsp_panic(h: i32) {
    unsafe { hub_panic(h) }
}
/// A request child: may the hub take one more connection (maxSockets)?
pub(crate) fn room() -> bool {
    unsafe { hub_room() != 0 }
}
#[no_mangle]
pub extern "C" fn tin_wsp_done(h: i32) {
    unsafe { hub_done(h) }
}

/// The hub process: the module's __tin_ws_hub (accept, spawn __ws<i>) as the first task, then the scheduler until
/// every task has ended (it does not: accept waits for the next connection).
#[no_mangle]
pub extern "C" fn tin_ws_hub() {
    crate::begin();
    crate::tasks::run_hub()
}
