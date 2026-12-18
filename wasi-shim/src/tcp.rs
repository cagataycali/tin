//! std TCP on the Tin Host ABI (abi / abiserve, src/native/tcp.c): every operation is tried at once; one that has to
//! wait suspends the task (tasks.rs Wait::Io) and the scheduler tries it again after the host's poll (hub_wait), or, in a
//! program without tasks, the call itself waits there.

#[link(wasm_import_module = "tinhost")]
extern "C" {
    fn tcp_connect(p: *const u8, n: usize, port: i32, ms: i32) -> i32;
    fn tcp_listen(p: *const u8, n: usize, port: i32) -> i32;
    fn tcp_try(kind: i32, h: i32, arg: i32) -> i32;
    fn tcp_write(h: i32, p: *const u8, n: usize) -> i32;
    fn tcp_port(h: i32) -> i32;
    fn tcp_remote(h: i32) -> i32;
    fn tcp_error(h: i32) -> i32;
    fn tcp_data(h: i32) -> i32;
    fn tcp_want(h: i32, max: i32);
    fn tcp_timeout(h: i32, ms: i32);
    fn tcp_close(h: i32);
    fn udp_bind(p: *const u8, n: usize, port: i32) -> i32;
    fn udp_port(h: i32) -> i32;
    fn udp_send(h: i32, hp: *const u8, hn: usize, port: i32, p: *const u8, n: usize) -> i32;
    fn udp_data(h: i32) -> i32;
    fn udp_from(h: i32) -> i32;
    fn udp_from_port(h: i32) -> i32;
    fn udp_error(h: i32) -> i32;
    fn udp_timeout(h: i32, ms: i32);
    fn udp_close(h: i32);
    fn dns_resolve(p: *const u8, n: usize) -> i32;
    #[link_name = "hub_wait"]
    fn host_wait(deadline_ns: i64) -> i32;
}

const LATER: i32 = -2;

/// A TCP operation (kinds 3..7, src/native/tcp.c) now, if it can finish.
pub(crate) fn poll(kind: u8, h: i32) -> Option<i32> {
    match unsafe { tcp_try(kind as i32, h, 0) } {
        LATER => None,
        r => Some(r),
    }
}

/// Every task waits: the host polls its sockets (TCP, and the hub's in a server) until one may make progress.
pub(crate) fn wait(deadline: u64) {
    unsafe { host_wait(if deadline == u64::MAX { -1 } else { deadline as i64 }) };
}

fn result() -> i32 {
    crate::host::result_string()
}

#[no_mangle]
pub extern "C" fn tin_tcp_connect(host: i32, port: i32, ms: i32) -> i32 {
    // rewound after the wait: the answer is the scheduler's (connecting again would open a second socket)
    if crate::tasks::rewinding() {
        return crate::tasks::io(3, 0);
    }
    let hb = unsafe { crate::bytes_of(host) };
    let h = unsafe { tcp_connect(hb.as_ptr(), hb.len(), port, ms) };
    if h < 0 {
        return h;
    }
    crate::tasks::io(3, h)
}
#[no_mangle]
pub extern "C" fn tin_tcp_listen(addr: i32, port: i32) -> i32 {
    let a = unsafe { crate::bytes_of(addr) };
    unsafe { tcp_listen(a.as_ptr(), a.len(), port) }
}
#[no_mangle]
pub extern "C" fn tin_tcp_accept(h: i32) -> i32 {
    crate::tasks::io(4, h)
}
#[no_mangle]
pub extern "C" fn tin_tcp_port(h: i32) -> i32 {
    unsafe { tcp_port(h) }
}
#[no_mangle]
pub extern "C" fn tin_tcp_remote(h: i32) -> i32 {
    unsafe { tcp_remote(h) };
    result()
}
#[no_mangle]
pub extern "C" fn tin_tcp_write(h: i32, data: i32) -> i32 {
    // queued once (not again when the waiting task is rewound: the answer then comes from the scheduler)
    if !crate::tasks::rewinding() {
        let d = unsafe { crate::bytes_of(data) };
        if unsafe { tcp_write(h, d.as_ptr(), d.len()) } < 0 {
            unsafe { tcp_error(h) };
            return result();
        }
    }
    if crate::tasks::io(7, h) == 0 {
        return crate::new_str(b"");
    }
    unsafe { tcp_error(h) };
    result()
}
#[no_mangle]
pub extern "C" fn tin_tcp_read(h: i32, max: i32) -> i32 {
    if !crate::tasks::rewinding() {
        unsafe { tcp_want(h, max) }
    }
    crate::tasks::io(5, h)
}
#[no_mangle]
pub extern "C" fn tin_tcp_line(h: i32) -> i32 {
    crate::tasks::io(6, h)
}
#[no_mangle]
pub extern "C" fn tin_tcp_data(h: i32) -> i32 {
    unsafe { tcp_data(h) };
    result()
}
#[no_mangle]
pub extern "C" fn tin_tcp_error(h: i32) -> i32 {
    unsafe { tcp_error(h) };
    result()
}
#[no_mangle]
pub extern "C" fn tin_tcp_timeout(h: i32, ms: i32) {
    unsafe { tcp_timeout(h, ms) }
}
#[no_mangle]
pub extern "C" fn tin_tcp_close(h: i32) {
    unsafe { tcp_close(h) }
}

// UDP and DNS (src/native/tcp.c): a send goes out at once, a recv waits like a TCP read (kind 8), DNS waits in place
#[no_mangle]
pub extern "C" fn tin_udp_bind(addr: i32, port: i32) -> i32 {
    let a = unsafe { crate::bytes_of(addr) };
    unsafe { udp_bind(a.as_ptr(), a.len(), port) }
}
#[no_mangle]
pub extern "C" fn tin_udp_port(h: i32) -> i32 {
    unsafe { udp_port(h) }
}
#[no_mangle]
pub extern "C" fn tin_udp_send(h: i32, host: i32, port: i32, data: i32) -> i32 {
    let (hb, d) = unsafe { (crate::bytes_of(host), crate::bytes_of(data)) };
    if unsafe { udp_send(h, hb.as_ptr(), hb.len(), port, d.as_ptr(), d.len()) } == 0 {
        return crate::new_str(b"");
    }
    unsafe { udp_error(h) };
    result()
}
#[no_mangle]
pub extern "C" fn tin_udp_recv(h: i32) -> i32 {
    crate::tasks::io(8, h)
}
#[no_mangle]
pub extern "C" fn tin_udp_data(h: i32) -> i32 {
    unsafe { udp_data(h) };
    result()
}
#[no_mangle]
pub extern "C" fn tin_udp_from(h: i32) -> i32 {
    unsafe { udp_from(h) };
    result()
}
#[no_mangle]
pub extern "C" fn tin_udp_from_port(h: i32) -> i32 {
    unsafe { udp_from_port(h) }
}
#[no_mangle]
pub extern "C" fn tin_udp_error(h: i32) -> i32 {
    unsafe { udp_error(h) };
    result()
}
#[no_mangle]
pub extern "C" fn tin_udp_timeout(h: i32, ms: i32) {
    unsafe { udp_timeout(h, ms) }
}
#[no_mangle]
pub extern "C" fn tin_udp_close(h: i32) {
    unsafe { udp_close(h) }
}
#[no_mangle]
pub extern "C" fn tin_dns_resolve(host: i32) -> i32 {
    let hb = unsafe { crate::bytes_of(host) };
    unsafe { dns_resolve(hb.as_ptr(), hb.len()) };
    result()
}
