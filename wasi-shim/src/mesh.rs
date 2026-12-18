//! std/mesh on the Tin Host ABI (feature abi, a program: src/native/mesh.c over zenoh-c). Every call but subscribe is
//! started, then waited for like a TCP operation: the task is suspended (tasks.rs Wait::Io) and the scheduler asks
//! mesh_try again after the host's poll, or, in a program without tasks, the call itself waits there. The answer is
//! the host's: '+' and the value or '-' and why (src/prelude.ts __mesh_reply). The host checks every argument.

use crate::{bytes_of, tasks};

#[link(wasm_import_module = "tinhost")]
extern "C" {
    fn mesh_start(op: i32, handle: i32, a: *const u8, an: usize, b: *const u8, bn: usize, c: *const u8, cn: usize, d: *const u8, dn: usize, ms: f64) -> i32;
    fn mesh_try(ticket: i32) -> i32;
    fn mesh_sub(key: *const u8, n: usize) -> i32;
}

/// tasks.rs Wait::Io kind of a mesh wait; its handle is the ticket.
pub(crate) const IO: u8 = 20;

/// The answer of an operation, as a Tin string, once there is one.
pub(crate) fn poll(ticket: i32) -> Option<i32> {
    if unsafe { mesh_try(ticket) } == 0 { None } else { Some(crate::host::result_string()) }
}

/// Start operation `op` (mesh.c OP_*) with up to four strings, and wait for its answer.
fn call(op: i32, handle: i32, s: [&[u8]; 4], ms: f64) -> i32 {
    // rewound after the wait: the answer is the scheduler's (starting again would send an ask twice)
    if tasks::rewinding() {
        return tasks::io(IO, 0);
    }
    let [a, b, c, d] = s;
    let ticket = unsafe { mesh_start(op, handle, a.as_ptr(), a.len(), b.as_ptr(), b.len(), c.as_ptr(), c.len(), d.as_ptr(), d.len(), ms) };
    tasks::io(IO, ticket)
}

unsafe fn text<'a>(p: i32) -> &'a [u8] {
    bytes_of(p)
}

#[no_mangle]
pub extern "C" fn tin_mesh_peers() -> i32 {
    call(1, 0, [b"", b"", b"", b""], 0.0)
}
#[no_mangle]
pub extern "C" fn tin_mesh_ask(peer: i32, message: i32, ms: f64) -> i32 {
    let (p, t) = unsafe { (text(peer), text(message)) };
    call(2, 0, [p, t, b"", b""], ms)
}
#[no_mangle]
pub extern "C" fn tin_mesh_put(key: i32, json: i32) -> i32 {
    let (k, j) = unsafe { (text(key), text(json)) };
    call(3, 0, [k, j, b"", b""], 0.0)
}
#[no_mangle]
pub extern "C" fn tin_mesh_next(handle: i32, ms: f64) -> i32 {
    call(4, handle, [b"", b"", b"", b""], ms)
}
#[no_mangle]
pub extern "C" fn tin_mesh_sub(key: i32) -> i32 {
    let k = unsafe { text(key) };
    unsafe { mesh_sub(k.as_ptr(), k.len()) }
}
#[no_mangle]
pub extern "C" fn tin_mesh_serve(name: i32, open: i32) -> i32 {
    call(5, open, [unsafe { text(name) }, b"", b"", b""], 0.0)
}
#[no_mangle]
pub extern "C" fn tin_mesh_take(handle: i32, ms: f64) -> i32 {
    call(6, handle, [b"", b"", b"", b""], ms)
}
#[no_mangle]
pub extern "C" fn tin_mesh_answer(handle: i32, turn: i32, message: i32, ok: i32) -> i32 {
    let (t, x) = unsafe { (text(turn), text(message)) };
    call(7, handle, [t, x, b"", b""], ok as f64)
}
#[no_mangle]
pub extern "C" fn tin_mesh_estop(tenant: i32, selector: i32) -> i32 {
    let (t, s) = unsafe { (text(tenant), text(selector)) };
    call(8, 0, [t, s, b"", b""], 0.0)
}
#[no_mangle]
pub extern "C" fn tin_mesh_devices(tenant: i32, ms: f64) -> i32 {
    call(9, 0, [unsafe { text(tenant) }, b"", b"", b""], ms)
}
#[no_mangle]
pub extern "C" fn tin_mesh_rpc(tenant: i32, device: i32, name: i32, args: i32, ms: f64) -> i32 {
    let s = unsafe { [text(tenant), text(device), text(name), text(args)] };
    call(10, 0, s, ms)
}
#[no_mangle]
pub extern "C" fn tin_mesh_act(tenant: i32, device: i32, args: i32, ms: f64) -> i32 {
    let (t, d, a) = unsafe { (text(tenant), text(device), text(args)) };
    call(11, 0, [t, d, b"act", a], ms)
}

// mesh_events (appended, so no line of the code above moves): a device's state and events as a subscription,
// read with mesh_next like any other (src/native/mesh_strands.c th_mesh_events)
#[link(wasm_import_module = "tinhost")]
extern "C" {
    fn mesh_events(tenant: *const u8, tn: usize, device: *const u8, dn: usize) -> i32;
}
#[no_mangle]
pub extern "C" fn tin_mesh_events(tenant: i32, device: i32) -> i32 {
    let (t, d) = unsafe { (text(tenant), text(device)) };
    unsafe { mesh_events(t.as_ptr(), t.len(), d.as_ptr(), d.len()) }
}

// mesh_mount and mesh_emit (appended): a robot of the program served as a strands-robots device (src/mesh-device.ts),
// operations 12 and 13 of mesh_start: the tenant, device and record with the world handle (and whether the body is
// real as `ms`); then its state and events out. Its rpcs come through mesh_take/mesh_answer like a served agent's.
#[no_mangle]
pub extern "C" fn tin_mesh_mount(tenant: i32, device: i32, record: i32, w: i32, real: i32) -> i32 {
    let (t, d, r) = unsafe { (text(tenant), text(device), text(record)) };
    call(12, w, [t, d, r, b""], real as f64)
}
#[no_mangle]
pub extern "C" fn tin_mesh_emit(handle: i32, name: i32, json: i32) -> i32 {
    let (n, j) = unsafe { (text(name), text(json)) };
    call(13, handle, [n, j, b"", b""], 0.0)
}

// Bluetooth Messaging shares the native ticket table. Topics and directed asks use the normal operations.
#[no_mangle]
pub extern "C" fn tin_mesh_bt_open(name: i32) -> i32 {
    call(14, 0, [unsafe { text(name) }, b"", b"", b""], 0.0)
}
#[no_mangle]
pub extern "C" fn tin_mesh_bt_peers() -> i32 {
    call(15, 0, [b"", b"", b"", b""], 0.0)
}
#[no_mangle]
pub extern "C" fn tin_mesh_bt_send(peer: i32, message: i32, ms: f64) -> i32 {
    let (p, t) = unsafe { (text(peer), text(message)) };
    call(16, 0, [p, t, b"", b""], ms)
}
#[no_mangle]
pub extern "C" fn tin_mesh_bt_receive(ms: f64) -> i32 {
    call(17, 0, [b"", b"", b"", b""], ms)
}
#[no_mangle]
pub extern "C" fn tin_mesh_bt_serve() -> i32 {
    call(18, 0, [b"", b"", b"", b""], 0.0)
}
