//! The span_* host imports (std span / spanAttr, and the agent loop's invoke_agent / chat / execute_tool
//! spans) for hosts without JavaScript. The tracer and the exporter are Tin code compiled into the module
//! (src/wasi-otel.ts: __tin_otel); this keeps its state (JSON text) between calls, the way agents.rs keeps
//! agent states. The first call configures it from OTEL_*; when telemetry is off the Tin side answers "-"
//! and every later call returns at once (no parse, no allocation).

use crate::{bytes_of, new_str};

#[link(wasm_import_module = "tin")]
extern "C" {
    /// op 0 start (a = name) → state, 1 attribute (a = key, b = value), 2 end; state "-" = off
    #[link_name = "__tin_otel"]
    fn otel(op: i32, state: i32, a: i32, b: i32) -> i32;
}

static mut STATE: i32 = 0;
static mut OFF: bool = false;
static mut DEPTH: i32 = 0;

fn call(op: i32, a: i32, b: i32) {
    unsafe {
        if OFF {
            return;
        }
        let st = if STATE == 0 { new_str(b"") } else { STATE };
        let next = otel(op, st, a, b);
        let bytes = bytes_of(next);
        if bytes.first() == Some(&b'-') {
            OFF = true;
        }
        STATE = next;
    }
}

#[no_mangle]
pub extern "C" fn tin_span_start(name: i32) -> i32 {
    call(0, name, 0);
    unsafe {
        if OFF {
            return 0;
        }
        DEPTH += 1;
        DEPTH
    }
}

#[no_mangle]
pub extern "C" fn tin_span_end(id: i32) {
    unsafe {
        if id <= 0 || OFF {
            return;
        }
        DEPTH -= 1;
    }
    call(2, 0, 0);
}

#[no_mangle]
pub extern "C" fn tin_span_attr(k: i32, v: i32) {
    unsafe {
        if OFF || DEPTH == 0 {
            return;
        }
    }
    call(1, k, v);
}
