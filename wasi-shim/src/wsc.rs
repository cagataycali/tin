//! std wsConnect on the Tin Host ABI (abi / abiserve, src/native/wsc.c): the handshake, a send and a recv are tried at
//! once (tcp_try kinds 9, 10, 11); one that has to wait suspends the task (tasks.rs Wait::Io) and the scheduler tries it
//! again after the host's poll, or, in a program without tasks, the call itself waits there. The texts are
//! src/runtime.ts wsc_*'s.

#[link(wasm_import_module = "tinhost")]
extern "C" {
    fn wsc_open(u: *const u8, un: usize, h: *const u8, hn: usize, ms: i32) -> i32;
    fn wsc_send(h: i32, op: i32, p: *const u8, n: usize) -> i32;
    fn wsc_data(h: i32) -> i32;
    fn wsc_error(h: i32) -> i32;
    fn wsc_close(h: i32);
}

const OPEN: u8 = 9;
const SEND: u8 = 10;
const RECV: u8 = 11;

/// Why a send did not go: the connection's error, else that it is closed (src/runtime.ts wsc_send).
fn closed_why(h: i32) -> i32 {
    unsafe { wsc_error(h) };
    let why = crate::host::result_string();
    if unsafe { crate::bytes_of(why) }.is_empty() {
        return crate::new_str(b"the WebSocket is closed");
    }
    why
}

#[no_mangle]
pub extern "C" fn tin_wsc_open(url: i32, head: i32, ms: i32) -> i32 {
    // rewound after the wait: the answer is the scheduler's (opening again would make a second connection)
    if crate::tasks::rewinding() {
        return crate::tasks::io(OPEN, 0);
    }
    let (u, hd) = unsafe { (crate::bytes_of(url), crate::bytes_of(head)) };
    let h = unsafe { wsc_open(u.as_ptr(), u.len(), hd.as_ptr(), hd.len(), ms) };
    if h < 0 {
        return h;
    }
    crate::tasks::io(OPEN, h)
}
#[no_mangle]
pub extern "C" fn tin_wsc_send(h: i32, kind: i32, data: i32) -> i32 {
    // queued once (not again when the waiting task is rewound)
    if !crate::tasks::rewinding() {
        let d = unsafe { crate::bytes_of(data) };
        if unsafe { wsc_send(h, kind, d.as_ptr(), d.len()) } < 0 {
            return closed_why(h);
        }
    }
    if crate::tasks::io(SEND, h) == 0 {
        return crate::new_str(b"");
    }
    closed_why(h)
}
#[no_mangle]
pub extern "C" fn tin_wsc_recv(h: i32) -> i32 {
    crate::tasks::io(RECV, h)
}
#[no_mangle]
pub extern "C" fn tin_wsc_data(h: i32) -> i32 {
    unsafe { wsc_data(h) };
    crate::host::result_string()
}
#[no_mangle]
pub extern "C" fn tin_wsc_error(h: i32) -> i32 {
    unsafe { wsc_error(h) };
    crate::host::result_string()
}
#[no_mangle]
pub extern "C" fn tin_wsc_close(h: i32) {
    unsafe { wsc_close(h) }
}
