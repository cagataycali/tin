//! The Tin host functions for `tin build --target wasi`.
//!
//! A Tin module imports `tin.<host>` functions (see src/host.ts). Under `tin run`
//! JavaScript answers them; here they are answered by WASI calls, so the program
//! runs under wasmtime (or any WASI runtime) with no JavaScript at all.
//! `src/wasi.ts` links this module and the Tin module into one .wasm file:
//! every export `tin_<host>` answers the import `tin.<host>`, and the imports
//! `tin.alloc` / `tin.main` below are answered by the Tin module.
//!
//! Output must match `tin run` byte for byte, so number formatting follows the
//! JavaScript rules the JS host uses (Number#toString, Number#toFixed, Number()).

#![no_std]

use core::fmt::Write;

#[panic_handler]
fn on_panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// The OS side (L2 of the Host ABI, see src/native/tinhost.h): one backend per build.
#[cfg(feature = "p1")]
#[path = "host_p1.rs"]
mod host;
#[cfg(feature = "p2")]
#[path = "host_p2.rs"]
mod host;
#[cfg(feature = "abi")]
#[path = "host_abi.rs"]
mod host;

mod fs;

#[link(wasm_import_module = "tin")]
extern "C" {
    #[link_name = "alloc"]
    pub(crate) fn tin_alloc(n: i32) -> i32;
}

// ── Tin strings: [len: i32][utf-8 bytes] in the shared memory ─────────────

pub(crate) unsafe fn bytes_of<'a>(p: i32) -> &'a [u8] {
    let len = *(p as usize as *const i32) as usize;
    core::slice::from_raw_parts((p as usize + 4) as *const u8, len)
}

pub(crate) fn new_str(b: &[u8]) -> i32 {
    unsafe {
        let p = tin_alloc(4 + b.len() as i32);
        *(p as usize as *mut i32) = b.len() as i32;
        core::ptr::copy_nonoverlapping(b.as_ptr(), (p as usize + 4) as *mut u8, b.len());
        p
    }
}

fn write_all(fd: i32, b: &[u8]) {
    host::write_all(fd, b)
}

/// A fixed buffer that core::fmt can write into (no allocator in this module).
struct Buf<const N: usize> {
    b: [u8; N],
    n: usize,
}
impl<const N: usize> Buf<N> {
    const fn new() -> Self {
        Buf { b: [0; N], n: 0 }
    }
    fn push(&mut self, c: u8) {
        if self.n < N {
            self.b[self.n] = c;
            self.n += 1;
        }
    }
    fn extend(&mut self, s: &[u8]) {
        for &c in s {
            self.push(c)
        }
    }
    fn as_bytes(&self) -> &[u8] {
        &self.b[..self.n]
    }
}
impl<const N: usize> Write for Buf<N> {
    fn write_str(&mut self, s: &str) -> core::fmt::Result {
        self.extend(s.as_bytes());
        Ok(())
    }
}

// ── output ────────────────────────────────────────────────────────────────

#[no_mangle]
pub extern "C" fn tin_print(p: i32) {
    write_all(1, unsafe { bytes_of(p) });
    write_all(1, b"\n");
}

#[no_mangle]
pub extern "C" fn tin_write(p: i32) {
    write_all(1, unsafe { bytes_of(p) });
}

/// eprint(s): a line on stderr.
#[no_mangle]
pub extern "C" fn tin_eprint(p: i32) {
    write_all(2, unsafe { bytes_of(p) });
    write_all(2, b"\n");
}

/// Same text and exit code as `tin run`: "\npanic: <message>" on stderr, exit 1.
#[no_mangle]
pub extern "C" fn tin_panic(p: i32) {
    panic_text(p);
    host::exit(1)
}

#[link(wasm_import_module = "tin")]
extern "C" {
    /// the shadow stack of the module's frames (0 when it was built without): [depth][names][names len][ids…]
    #[link_name = "__tin_bt"]
    fn tin_bt() -> i32;
}

/// "  in f" lines, innermost first, as runtime.ts tinBacktrace writes them (repeats folded into "(N calls)"). The shadow
/// stack keeps the outermost 1024 frames: past them, "  ..." says there were more inside, and the innermost count kept
/// is a lower bound ("(N+ calls)"), as tin run marks the frames its engine did not keep.
fn backtrace() {
    unsafe {
        let st = tin_bt() as usize;
        if st == 0 {
            return;
        }
        let w = |i: usize| *((st + 4 * i) as *const i32);
        let cut = w(0) > 1024;
        let depth = (w(0).max(0) as usize).min(1024);
        if cut && depth > 0 {
            write_all(2, b"\n  ...");
        }
        let mut first = true;
        let names = core::slice::from_raw_parts(w(1) as usize as *const u8, w(2) as usize);
        // entry k of the names table: 'C' or 'L' (a loop body, part of its function's call) + the name
        let entry = |k: i32| -> &[u8] { names.split(|&c| c == 0).nth(k as usize).unwrap_or(b"C?") };
        let mut i = depth;
        while i > 0 {
            let e = entry(w(3 + i - 1));
            let name = &e[1..];
            let mut calls = 0;
            let mut j = i;
            while j > 0 && &entry(w(3 + j - 1))[1..] == name {
                if entry(w(3 + j - 1))[0] == b'C' {
                    calls += 1;
                }
                j -= 1;
            }
            write_all(2, b"\n  in ");
            write_all(2, name);
            if calls > 1 || (cut && first) {
                let mut b: Buf<24> = Buf::new();
                let _ = write!(b, " ({}{} calls)", calls, if cut && first { "+" } else { "" });
                write_all(2, b.as_bytes());
            }
            first = false;
            i = j;
        }
    }
}

/// After a trap natively (src/native/abi.c, past "runtime error: ..."): where it happened, from the shadow stack, in a
/// panic's lines. Only functions that can panic keep a frame (src/codegen.ts), so a trap names those it was inside.
#[cfg(feature = "abi")]
#[no_mangle]
pub extern "C" fn trap_backtrace() {
    backtrace();
    write_all(2, b"\n");
}

fn panic_text(p: i32) {
    // a server's request: answer 500 {"error": "panic: …"} first, as tin serve does
    #[cfg(any(feature = "serve", feature = "abiserve"))]
    host::serve_panic(unsafe { bytes_of(p) });
    write_all(2, b"\npanic: ");
    write_all(2, unsafe { bytes_of(p) });
    backtrace();
    write_all(2, b"\n");
}

// ── numbers, formatted the way JavaScript formats them ───────────────────

/// Number#toString: shortest digits that round-trip, laid out by the ECMAScript rules.
fn js_to_string<const N: usize>(v: f64, out: &mut Buf<N>) {
    js_layout(v, 21, out)
}

/// The shortest round-trip digits, laid out as Number#toString does, except that a number of more than
/// `whole` integer digits goes in exponent form (JavaScript's `whole` is 21; Tin's float printing uses 16).
fn js_layout<const N: usize>(v: f64, whole: i32, out: &mut Buf<N>) {
    if v.is_nan() {
        return out.extend(b"NaN");
    }
    if v == 0.0 {
        return out.push(b'0');
    }
    if v.is_infinite() {
        return out.extend(if v > 0.0 { b"Infinity" as &[u8] } else { b"-Infinity" });
    }
    // Rust's {:e} gives the shortest round-trip digits: "-1.2345e-7"
    let mut e: Buf<40> = Buf::new();
    let _ = write!(e, "{:e}", v);
    let s = e.as_bytes();
    let mut i = 0;
    if s[0] == b'-' {
        out.push(b'-');
        i = 1;
    }
    let mut digits: Buf<24> = Buf::new();
    while s[i] != b'e' {
        if s[i] != b'.' {
            digits.push(s[i]);
        }
        i += 1;
    }
    let (neg_exp, mut j) = if s[i + 1] == b'-' { (true, i + 2) } else { (false, i + 1) };
    let mut exp: i32 = 0;
    while j < s.len() {
        exp = exp * 10 + (s[j] - b'0') as i32;
        j += 1;
    }
    if neg_exp {
        exp = -exp;
    }
    even_on_ties(v.abs(), exp, &mut digits);
    let d = digits.as_bytes();
    let k = d.len() as i32;
    let n = exp + 1;
    if k <= n && n <= whole {
        out.extend(d);
        for _ in 0..(n - k) {
            out.push(b'0');
        }
    } else if 0 < n && n <= whole {
        out.extend(&d[..n as usize]);
        out.push(b'.');
        out.extend(&d[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.extend(b"0.");
        for _ in 0..(-n) {
            out.push(b'0');
        }
        out.extend(d);
    } else {
        out.push(d[0]);
        if k > 1 {
            out.push(b'.');
            out.extend(&d[1..]);
        }
        out.push(b'e');
        out.push(if n - 1 < 0 { b'-' } else { b'+' });
        let mut t: Buf<8> = Buf::new();
        let _ = write!(t, "{}", (n - 1).abs());
        out.extend(t.as_bytes());
    }
}

/// When v lies exactly halfway between two shortest candidates, Rust picks the upper one and
/// V8 the one with an even last digit (1307848647184.65625 prints as ...6562). Pick like V8.
/// x (positive, finite) exactly, when its decimal expansion has `want` significant digits and its first digit is at
/// 10^exp: those digits as an integer. x = m·2^e2 with m odd: for e2 < 0 its digits are those of m·5^-e2 (odd, so
/// with no trailing zeros), ending at 10^e2; a whole number ending in a digit 5 then j zeros has exactly j factors of 2,
/// so for e2 >= 0 they are those of m/5^e2, ending at 10^e2 (when 5^e2 divides m; else its last digit is not 5).
fn exact_decimal(x: f64, want: usize, exp: i32) -> Option<u64> {
    let bits = x.to_bits();
    let be = ((bits >> 52) & 0x7ff) as i32;
    let mut m = bits & ((1u64 << 52) - 1);
    let mut e2 = if be == 0 { -1074 } else { m |= 1 << 52; be - 1075 };
    if m == 0 {
        return None;
    }
    let tz = m.trailing_zeros();
    m >>= tz;
    e2 += tz as i32;
    // (want is at most 18: 10^18 and five times what is below it fit in a u64)
    let limit = 10u64.pow(want as u32);
    let mut n = m;
    if e2 < 0 {
        for _ in 0..(-e2) {
            n *= 5;
            if n >= limit {
                return None;
            }
        }
    } else {
        for _ in 0..e2 {
            if n % 5 != 0 {
                return None;
            }
            n /= 5;
        }
    }
    if n >= limit || n < limit / 10 || e2 + want as i32 - 1 != exp {
        return None;
    }
    Some(n)
}

fn even_on_ties(x: f64, exp: i32, digits: &mut Buf<24>) {
    let k = digits.n;
    // a tie: x is exactly the (k+1)-digit decimal t5 (its first digit at 10^exp), as close to t as to t+1. Found with
    // integers (exact_decimal); a check that parsed two candidates back and then printed x to 1080 digits cost ~5 µs
    // a float, and most 17-digit values passed that check
    let Some(n) = exact_decimal(x, k + 1, exp) else { return };
    if n % 10 != 5 {
        return;
    }
    let mut sig: Buf<40> = Buf::new();
    let _ = write!(sig, "{}", n);
    let s = sig.as_bytes();
    // candidates: the first k exact digits, or that plus one in the last place
    let mut cand: Buf<24> = Buf::new();
    cand.extend(&s[..k]);
    if (cand.b[k - 1] - b'0') % 2 == 1 {
        let mut i = k;
        loop {
            if i == 0 {
                return; // 99..9 + 1 changes the exponent: leave Rust's choice
            }
            i -= 1;
            if cand.b[i] == b'9' {
                cand.b[i] = b'0';
            } else {
                cand.b[i] += 1;
                break;
            }
        }
    }
    if cand.as_bytes() == digits.as_bytes() {
        return;
    }
    // only take it if it reads back as the same double
    let mut text: Buf<48> = Buf::new();
    text.push(cand.b[0]);
    text.push(b'.');
    text.extend(&cand.as_bytes()[1..]);
    let _ = write!(text, "e{}", exp);
    let back = core::str::from_utf8(text.as_bytes()).ok().and_then(|t| t.parse::<f64>().ok());
    if back.map(|b| b.to_bits()) == Some(x.to_bits()) {
        while cand.n > 1 && cand.b[cand.n - 1] == b'0' {
            cand.n -= 1;
        }
        *digits = cand;
    }
}

/// Number#toFixed(f): round the exact binary value, ties away from zero.
fn js_to_fixed<const N: usize>(v: f64, f: usize, out: &mut Buf<N>) {
    if v.is_nan() {
        return out.extend(b"NaN");
    }
    if v.abs() >= 1e21 {
        return js_to_string(v, out);
    }
    if v < 0.0 {
        out.push(b'-');
    }
    let x = v.abs(); // -0 prints without a sign, as in JavaScript
    // a whole number below 2^53 is exact as an integer: its digits, then f zeros (no 1080-digit expansion;
    // 3.0 and JSON's whole numbers took ~2 µs each that way)
    if x == libm::trunc(x) && x < 9007199254740992.0 {
        let _ = write!(out, "{}", x as u64);
        if f > 0 {
            out.push(b'.');
            for _ in 0..f {
                out.push(b'0');
            }
        }
        return;
    }
    // every double below 1e21 has a terminating expansion of at most 1074 fraction
    // digits, so 1080 digits are exact: no rounding has happened yet
    let mut exact: Buf<1200> = Buf::new();
    let _ = write!(exact, "{:.1080}", x);
    let s = exact.as_bytes();
    let dot = s.iter().position(|&c| c == b'.').unwrap_or(s.len());
    // integer digits then f fraction digits, plus the next digit to round on
    let mut keep: Buf<64> = Buf::new();
    keep.extend(&s[..dot]);
    keep.extend(&s[dot + 1..dot + 1 + f]);
    let up = s[dot + 1 + f] >= b'5';
    let mut digits = keep;
    if up {
        let mut i = digits.n;
        loop {
            if i == 0 {
                // carried past the first digit: 9.99 -> 10.00
                let mut grown: Buf<64> = Buf::new();
                grown.push(b'1');
                grown.extend(digits.as_bytes());
                digits = grown;
                break;
            }
            i -= 1;
            if digits.b[i] == b'9' {
                digits.b[i] = b'0';
            } else {
                digits.b[i] += 1;
                break;
            }
        }
    }
    let d = digits.as_bytes();
    let int_len = d.len() - f;
    out.extend(&d[..int_len]);
    if f > 0 {
        out.push(b'.');
        out.extend(&d[int_len..]);
    }
}

/// Tin's float formatting (runtime.ts formatFloat): 3.0, 0.1, 1e+16, NaN, inf.
#[no_mangle]
pub extern "C" fn tin_float_to_str(v: f64) -> i32 {
    let mut out: Buf<64> = Buf::new();
    if v.is_nan() {
        out.extend(b"NaN");
    } else if v.is_infinite() {
        out.extend(if v > 0.0 { b"inf" as &[u8] } else { b"-inf" });
    } else if v.abs() >= 1e16 {
        js_layout(v, 16, &mut out);
    } else if v == libm::trunc(v) {
        js_to_fixed(v, 1, &mut out);
    } else {
        js_to_string(v, &mut out);
    }
    new_str(out.as_bytes())
}

#[no_mangle]
pub extern "C" fn tin_float_fixed(v: f64, digits: i32) -> i32 {
    let mut out: Buf<128> = Buf::new();
    js_to_fixed(v, digits.clamp(0, 20) as usize, &mut out);
    new_str(out.as_bytes())
}

/// String(Number(n.toFixed(3)))
fn trim3<const N: usize>(n: f64, out: &mut Buf<N>) {
    let mut fixed: Buf<64> = Buf::new();
    js_to_fixed(n, 3, &mut fixed);
    js_to_string(js_number(fixed.as_bytes()), out)
}

/// The same choice as formatDuration in runtime.ts: the largest unit that shows the value
/// exactly with at most 3 decimals (61s stays 61s; 90s is 1.5min).
#[no_mangle]
pub extern "C" fn tin_duration_to_str(ms: f64) -> i32 {
    let mut out: Buf<80> = Buf::new();
    let abs = ms.abs();
    if abs == 0.0 {
        out.extend(b"0ms");
        return new_str(out.as_bytes());
    }
    let units: [(f64, &[u8]); 4] = [(3600000.0, b"h"), (60000.0, b"min"), (1000.0, b"s"), (1.0, b"ms")];
    for (u, name) in units {
        if abs < u {
            continue;
        }
        let mut fixed: Buf<64> = Buf::new();
        js_to_fixed(ms / u, 3, &mut fixed);
        let shown = js_number(fixed.as_bytes()) * u;
        if (shown - ms).abs() <= 1e-9 * abs {
            trim3(ms / u, &mut out);
            out.extend(name);
            return new_str(out.as_bytes());
        }
    }
    // no unit shows it exactly (1s / 3): the largest unit, rounded
    if abs < 1.0 {
        trim3(ms * 1000.0, &mut out);
        out.extend(b"us");
    } else {
        // NaN compares false with every unit: it stays in hours, as in runtime.ts
        let (u, name) = units.iter().copied().find(|(u, _)| abs >= *u).unwrap_or(units[0]);
        trim3(ms / u, &mut out);
        out.extend(name);
    }
    new_str(out.as_bytes())
}

/// Length of a JavaScript white-space / line-terminator character at the start of `s`.
fn ws_len(s: &[u8]) -> usize {
    match s {
        [b'\t' | b'\n' | 0x0b | 0x0c | b'\r' | b' ', ..] => 1,
        [0xc2, 0xa0, ..] => 2,
        [0xef, 0xbb, 0xbf, ..] | [0xe1, 0x9a, 0x80, ..] | [0xe3, 0x80, 0x80, ..] => 3,
        [0xe2, 0x80, 0x80..=0x8a | 0xa8 | 0xa9 | 0xaf, ..] | [0xe2, 0x81, 0x9f, ..] => 3,
        _ => 0,
    }
}
fn ws_len_end(s: &[u8]) -> usize {
    for n in [1usize, 2, 3] {
        if s.len() >= n && ws_len(&s[s.len() - n..]) == n {
            return n;
        }
    }
    0
}

/// Number(s) for an already trimmed, non-empty string. NaN when it is not a number.
fn js_number(s: &[u8]) -> f64 {
    if s.len() > 2 && s[0] == b'0' {
        let radix = match s[1] {
            b'x' | b'X' => 16,
            b'o' | b'O' => 8,
            b'b' | b'B' => 2,
            _ => 0,
        };
        if radix != 0 {
            let mut v: f64 = 0.0;
            let mut exact: u128 = 0;
            let mut big = false;
            for &c in &s[2..] {
                let d = match c {
                    b'0'..=b'9' => (c - b'0') as u32,
                    b'a'..=b'f' => (c - b'a' + 10) as u32,
                    b'A'..=b'F' => (c - b'A' + 10) as u32,
                    _ => return f64::NAN,
                };
                if d >= radix {
                    return f64::NAN;
                }
                if !big {
                    match exact.checked_mul(radix as u128).and_then(|x| x.checked_add(d as u128)) {
                        Some(x) => exact = x,
                        None => {
                            big = true;
                            v = exact as f64;
                        }
                    }
                }
                if big {
                    v = v * radix as f64 + d as f64;
                }
            }
            return if big { v } else { exact as f64 };
        }
    }
    // StrDecimalLiteral: [+-] (Infinity | digits [. digits] [e[+-]digits] | . digits [e...])
    let body = match s[0] {
        b'+' | b'-' => &s[1..],
        _ => s,
    };
    if body == b"Infinity" {
        return if s[0] == b'-' { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    let mut i = 0;
    let mut mantissa_digits = 0;
    while i < body.len() && body[i].is_ascii_digit() {
        i += 1;
        mantissa_digits += 1;
    }
    if i < body.len() && body[i] == b'.' {
        i += 1;
        while i < body.len() && body[i].is_ascii_digit() {
            i += 1;
            mantissa_digits += 1;
        }
    }
    if mantissa_digits == 0 {
        return f64::NAN;
    }
    if i < body.len() && (body[i] == b'e' || body[i] == b'E') {
        i += 1;
        if i < body.len() && (body[i] == b'+' || body[i] == b'-') {
            i += 1;
        }
        let start = i;
        while i < body.len() && body[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return f64::NAN;
        }
    }
    if i != body.len() {
        return f64::NAN;
    }
    // the syntax is JavaScript's; Rust's parser rounds correctly, as JavaScript does
    match core::str::from_utf8(s).ok().and_then(|t| t.parse::<f64>().ok()) {
        Some(v) => v,
        None => f64::NAN,
    }
}

static mut PARSE_OK: bool = false;

#[no_mangle]
pub extern "C" fn tin_parse_float(p: i32) -> f64 {
    let mut s = unsafe { bytes_of(p) };
    loop {
        let n = ws_len(s);
        if n == 0 {
            break;
        }
        s = &s[n..];
    }
    loop {
        let n = ws_len_end(s);
        if n == 0 {
            break;
        }
        s = &s[..s.len() - n];
    }
    let v = if s.is_empty() { f64::NAN } else { js_number(s) };
    let ok = !v.is_nan();
    unsafe { PARSE_OK = ok };
    if ok {
        v
    } else {
        0.0
    }
}

#[no_mangle]
pub extern "C" fn tin_parse_ok() -> i32 {
    unsafe { PARSE_OK as i32 }
}

// ── math: libm is the musl/fdlibm family of algorithms ───────────────────

#[no_mangle]
pub extern "C" fn tin_sin(x: f64) -> f64 {
    libm::sin(x)
}
#[no_mangle]
pub extern "C" fn tin_cos(x: f64) -> f64 {
    libm::cos(x)
}
#[no_mangle]
pub extern "C" fn tin_tan(x: f64) -> f64 {
    libm::tan(x)
}
#[no_mangle]
pub extern "C" fn tin_exp(x: f64) -> f64 {
    libm::exp(x)
}
#[no_mangle]
pub extern "C" fn tin_ln(x: f64) -> f64 {
    libm::log(x)
}
/// Math.pow differs from C pow in two places: pow(±1, ±inf) and pow(1, NaN) are NaN.
#[no_mangle]
pub extern "C" fn tin_pow(x: f64, y: f64) -> f64 {
    if y.is_nan() || (x.abs() == 1.0 && y.is_infinite()) {
        return f64::NAN;
    }
    libm::pow(x, y)
}

#[no_mangle]
pub extern "C" fn tin_random() -> f64 {
    (host::random_u64() >> 11) as f64 / 9007199254740992.0
}

/// randomBytes(n): n bytes from the OS's secure source (p1 random_get, p2 wasi:random get-random-u64, tinhost
/// random_fill = getentropy), 8 at a time; the prelude checked 0 <= n <= 65536.
#[no_mangle]
pub extern "C" fn tin_random_bytes(n: i32) -> i32 {
    let n = n.max(0) as usize;
    unsafe {
        // the Tin string first, filled in place
        let p = tin_alloc(4 + n as i32);
        *(p as usize as *mut i32) = n as i32;
        let out = core::slice::from_raw_parts_mut((p as usize + 4) as *mut u8, n);
        let mut i = 0;
        while i < n {
            let r = host::random_u64().to_le_bytes();
            let k = if n - i < 8 { n - i } else { 8 };
            out[i..i + k].copy_from_slice(&r[..k]);
            i += k;
        }
        p
    }
}

/// digest(kind, key, data, out): the digest of data (kinds: src/prelude.ts hashing) written at out → 1, or 0 and the
/// prelude's Tin code does the work. The Host ABI answers it natively (src/native/digest.c: the CPU's SHA instructions);
/// on WASI this module would only be wasm again, no faster than the Tin code, so it answers 0.
#[no_mangle]
pub extern "C" fn tin_digest(kind: i32, key: i32, data: i32, out: i32) -> i32 {
    #[cfg(feature = "abi")]
    return host::digest(kind, key, data, out);
    #[cfg(not(feature = "abi"))]
    {
        let _ = (kind, key, data, out);
        0
    }
}

// ── time ─────────────────────────────────────────────────────────────────

static mut STARTED: u64 = 0;

/// fakeClock(start): from then on the clock moves only by sleep, within and advanceClock (src/runtime.ts does the
/// same): a sleep with nothing else to run jumps to its end, and the scheduler wakes tasks in deadline order as it
/// would in real time. FAKE_NS is the monotonic clock then, FAKE_WALL the Unix ms at FAKE_NS == FAKE_AT.
static mut FAKE: bool = false;
static mut FAKE_NS: u64 = 0;
static mut FAKE_AT: u64 = 0;
static mut FAKE_WALL: f64 = 0.0;

pub fn clock_mono_ns() -> u64 {
    unsafe {
        if FAKE {
            FAKE_NS
        } else {
            host::mono_ns()
        }
    }
}

pub fn clock_sleep_ns(ns: u64) {
    unsafe {
        if FAKE {
            FAKE_NS += ns
        } else {
            host::sleep_ns(ns)
        }
    }
}

fn monotonic_ns() -> u64 {
    clock_mono_ns()
}

#[no_mangle]
pub extern "C" fn tin_clock_fake(start_ms: f64) {
    unsafe {
        if !FAKE {
            // from a whole millisecond after the start, so now() differences are exact sums of sleeps (src/runtime.ts too)
            let ms = (host::mono_ns() - STARTED + 999_999) / 1_000_000;
            FAKE_NS = STARTED + ms * 1_000_000;
            FAKE = true;
        }
        FAKE_AT = FAKE_NS;
        FAKE_WALL = start_ms;
    }
}

#[no_mangle]
pub extern "C" fn tin_clock_advance(ms: f64) {
    unsafe {
        if !FAKE {
            fatal(b"advanceClock: call fakeClock(start) first: the real clock cannot be moved")
        }
        if ms > 0.0 {
            FAKE_NS += (ms * 1e6) as u64
        }
    }
}

/// The wall clock: Unix time in milliseconds, like Date.now() in `tin run`.
#[no_mangle]
pub extern "C" fn tin_wall_ms() -> f64 {
    unsafe {
        if FAKE {
            return FAKE_WALL + (FAKE_NS - FAKE_AT) as f64 / 1e6;
        }
    }
    host::wall_ms()
}

/// Milliseconds since the program started, like performance.now() in `tin run`.
#[no_mangle]
pub extern "C" fn tin_now() -> f64 {
    (monotonic_ns() - unsafe { STARTED }) as f64 / 1e6
}

// spawn / await / within / stop / sleep: src/tasks.rs (a server's request runs as the first task)
mod tasks;

// A server's request: the host's handler stores it here and runs the scheduler, whose first task is the module's
// __tin_serve_main; that reads the request (serve_arg) and hands the answer back (serve_done) as soon as it has it,
// and the tasks it spawned run to the end after that, before the instance goes (as on tin serve's instance).
#[cfg(any(feature = "serve", feature = "abiserve"))]
static mut SERVE_ARGS: [i32; 4] = [0; 4];
#[cfg(any(feature = "serve", feature = "abiserve"))]
pub(crate) unsafe fn serve_request(method: &[u8], target: &[u8], headers: &[u8], body: &[u8]) {
    SERVE_ARGS = [new_str(method), new_str(target), new_str(headers), new_str(body)];
    tasks::run_main()
}
#[cfg(any(feature = "serve", feature = "abiserve"))]
#[no_mangle]
pub extern "C" fn tin_serve_arg(i: i32) -> i32 {
    unsafe { if (0..4).contains(&i) { SERVE_ARGS[i as usize] } else { new_str(b"") } }
}
#[cfg(any(feature = "serve", feature = "abiserve"))]
#[no_mangle]
pub extern "C" fn tin_serve_done(answer: i32) {
    unsafe { host::serve_answer(bytes_of(answer)) }
}
// WebSocket routes of a native server (wasi-shim/src/ws.rs): the session is Tin code, a message at a time
#[cfg(feature = "abiserve")]
mod ws;
// ws "/p" { ... } handler routes of a native server: the hub process (wasi-shim/src/hub.rs, src/native/hub.c)
#[cfg(feature = "abiserve")]
pub(crate) mod hub;
// std TCP on the Host ABI (wasi-shim/src/tcp.rs, src/native/tcp.c)
#[cfg(feature = "abi")]
pub(crate) mod tcp;
/// The next message: "T" + text, "B" (binary), or "" once the socket is closed
#[no_mangle]
pub extern "C" fn tin_ws_recv() -> i32 {
    #[cfg(feature = "abiserve")]
    unsafe {
        return match ws::recv() {
            ws::Message::Text(t) => {
                let p = tin_alloc(5 + t.len() as i32);
                *(p as usize as *mut i32) = 1 + t.len() as i32;
                *((p as usize + 4) as *mut u8) = b'T';
                core::ptr::copy_nonoverlapping(t.as_ptr(), (p as usize + 5) as *mut u8, t.len());
                p
            }
            ws::Message::Binary(b) => ws::tagged(b'B', b),
            ws::Message::Closed | ws::Message::Late => new_str(b""),
        };
    }
    #[allow(unreachable_code)]
    new_str(b"")
}
/// Send a text message on the open WebSocket
#[no_mangle]
pub extern "C" fn tin_ws_send(text: i32) {
    #[cfg(feature = "abiserve")]
    unsafe { ws::send(1, bytes_of(text)) }
    let _ = text;
}
// an agent endpoint's event stream (wasi-shim/src/sse.rs): the head now, the agent's events as they happen, the end
// with serve_done
#[cfg(any(feature = "serve", feature = "abiserve"))]
mod sse;
/// Start the response as an event stream: "status\nname: value\n..."
#[no_mangle]
pub extern "C" fn tin_sse_start(head: i32) {
    #[cfg(any(feature = "serve", feature = "abiserve"))]
    unsafe { sse::start(bytes_of(head)) }
    let _ = head;
}
/// One more event on the open stream: its name and its data (JSON)
#[no_mangle]
pub extern "C" fn tin_sse_send(event: i32, data: i32) {
    #[cfg(any(feature = "serve", feature = "abiserve"))]
    unsafe { sse::send(bytes_of(event), bytes_of(data)) }
    let _ = (event, data);
}

// a program is not a server: no request (only generated server code calls these)
#[cfg(not(any(feature = "serve", feature = "abiserve")))]
#[no_mangle]
pub extern "C" fn tin_serve_arg(_i: i32) -> i32 {
    new_str(b"")
}
#[cfg(not(any(feature = "serve", feature = "abiserve")))]
#[no_mangle]
pub extern "C" fn tin_serve_done(_answer: i32) {}
// agent_*: src/agents.rs (the loop itself is Tin code, src/wasi-agents.ts)
mod agents;
mod otel;

/// A runtime error with no Tin panic behind it (also a question to an agent that failed): the message, exit 1.
pub(crate) fn fatal(msg: &[u8]) -> ! {
    // a server's request: answer 500 first, as a panic does. Without it the caller gets an empty 204
    #[cfg(any(feature = "serve", feature = "abiserve"))]
    host::serve_panic(msg);
    write_all(2, b"\npanic: ");
    write_all(2, msg);
    write_all(2, b"\n");
    host::exit(1)
}

// ── input and environment ────────────────────────────────────────────────

static mut INBUF: [u8; 4096] = [0; 4096];
static mut IN_AT: usize = 0;
static mut IN_END: usize = 0;
static mut IN_EOF: bool = false;
/// the last tin_input found the end of input before any byte of a line (input_ended)
static mut IN_ENDED: bool = false;

unsafe fn next_byte() -> Option<u8> {
    if IN_AT == IN_END {
        if IN_EOF {
            return None;
        }
        let n = host::read(&mut *core::ptr::addr_of_mut!(INBUF));
        if n == 0 {
            IN_EOF = true;
            return None;
        }
        IN_AT = 0;
        IN_END = n;
    }
    let c = (*core::ptr::addr_of!(INBUF))[IN_AT];
    IN_AT += 1;
    Some(c)
}

/// input(prompt): print the prompt, read one line (without its newline); "" at end of input.
#[no_mangle]
pub extern "C" fn tin_input(prompt: i32) -> i32 {
    write_all(1, unsafe { bytes_of(prompt) });
    unsafe {
        let mut cap = 256usize;
        let mut line = tin_alloc(cap as i32) as usize as *mut u8;
        let mut len = 0usize;
        let mut ended = true;
        while let Some(c) = next_byte() {
            ended = false;
            if c == b'\n' {
                break;
            }
            if len == cap {
                let bigger = tin_alloc((cap * 2) as i32) as usize as *mut u8;
                core::ptr::copy_nonoverlapping(line, bigger, len);
                line = bigger;
                cap *= 2;
            }
            *line.add(len) = c;
            len += 1;
        }
        IN_ENDED = ended;
        if len > 0 && *line.add(len - 1) == b'\r' {
            len -= 1;
        }
        new_str(core::slice::from_raw_parts(line, len))
    }
}

/// input_ended(): did the last input() find the end of input (and so give "")?
#[no_mangle]
pub extern "C" fn tin_input_ended() -> i32 {
    unsafe { IN_ENDED as i32 }
}

/// JSON string contents as JSON.stringify writes them, handed out in chunks.
pub(crate) fn json_escape(s: &[u8], out: &mut dyn FnMut(&[u8])) {
    let mut b: Buf<64> = Buf::new();
    for &c in s {
        match c {
            b'"' => b.extend(b"\\\""),
            b'\\' => b.extend(b"\\\\"),
            b'\n' => b.extend(b"\\n"),
            b'\r' => b.extend(b"\\r"),
            b'\t' => b.extend(b"\\t"),
            0x08 => b.extend(b"\\b"),
            0x0c => b.extend(b"\\f"),
            c if c < 0x20 => {
                let _ = write!(b, "\\u{:04x}", c);
            }
            c => b.push(c),
        }
        if b.n > 48 {
            out(b.as_bytes());
            b.n = 0;
        }
    }
    out(b.as_bytes());
}

/// Writes JSON text (UTF-8) to stderr for a person to read: the characters its escaping leaves raw that can move or
/// hide text on a terminal (DEL and the C1 controls, bidirectional controls, line and paragraph separators) as \uXXXX,
/// so what is read is what runs (src/approve-policy.ts shownText). `plain` writes the runs between them.
fn write_shown(text: &[u8], plain: &dyn Fn(&[u8])) {
    let (mut from, mut at) = (0, 0);
    while at < text.len() {
        let (code, len) = match text[at..] {
            [0x7f, ..] => (0x7f, 1),
            [0xc2, b @ 0x80..=0x9f, ..] => (b as u16, 2),
            [0xd8, 0x9c, ..] => (0x061c, 2),
            [0xe2, 0x80, b @ (0x8e | 0x8f | 0xa8..=0xae), ..] => (0x2000 + (b - 0x80) as u16, 3),
            [0xe2, 0x81, b @ 0xa6..=0xa9, ..] => (0x2040 + (b - 0x80) as u16, 3),
            _ => {
                at += 1;
                continue;
            }
        };
        plain(&text[from..at]);
        let mut escaped: Buf<8> = Buf::new();
        let _ = write!(escaped, "\\u{:04x}", code);
        write_all(2, escaped.as_bytes());
        at += len;
        from = at;
    }
    plain(&text[from..]);
}

/// approve(tool, call): may this guarded tool call run? Nobody is behind a JS host here, so the policy is
/// TIN_APPROVE=all | none | name,name… (the tools that may run), else, when stdin is a terminal, the question tin run asks
/// (`allow <tool>({"call":…})? [y/N]`, on stderr so stdout stays the program's); no answer (end of input) is no.
#[no_mangle]
pub extern "C" fn tin_approve_call(tool: i32, call: i32) -> i32 {
    let tool = unsafe { bytes_of(tool) };
    if let Some(policy) = host::env(b"TIN_APPROVE") {
        if policy == b"all" {
            return 1;
        }
        return policy.split(|&c| c == b',').any(|n| n.trim_ascii() == tool) as i32;
    }
    // only a person approves: with no terminal on stdin (a pipe, a file) the answer is no, as in tin run
    if cfg!(feature = "abiserve") { return server_approve::nobody(tool) } else if !host::stdin_is_tty() {
        // never silently: say why, and how to approve without asking (src/approve-policy.ts noTerminal)
        write_all(2, b"\ndenied ");
        write_all(2, tool);
        write_all(2, b": nobody to ask (stdin is not a terminal); to approve it without asking, set TIN_APPROVE=");
        write_all(2, tool);
        write_all(2, b" (or TIN_APPROVE=all; tin run also takes --yes)\n");
        return 0;
    }
    // what was typed before this question was on screen answers nothing: lines already read here, and what waits on stdin
    unsafe {
        IN_AT = 0;
        IN_END = 0;
    }
    host::discard_input();
    write_all(2, b"\nallow ");
    write_all(2, tool);
    let call = unsafe { bytes_of(call) };
    if call.first() == Some(&b'{') {
        // a guarded tool an agent calls: its JSON input, as tin run shows it
        write_all(2, b"(");
        write_shown(call, &|run| write_all(2, run));
        write_all(2, b")? [y/N] ");
    } else {
        write_all(2, b"({\"call\":\"");
        write_shown(call, &|run| json_escape(run, &mut |chunk| write_all(2, chunk)));
        write_all(2, b"\"})? [y/N] ");
    }
    let mut answer: Buf<16> = Buf::new();
    while let Some(c) = unsafe { next_byte() } {
        if c == b'\n' {
            break;
        }
        answer.push(c);
    }
    let a = answer.as_bytes().trim_ascii();
    (a.eq_ignore_ascii_case(b"y") || a.eq_ignore_ascii_case(b"yes")) as i32
}

/// env(name): the variable's value, or "" when it is not set.
#[no_mangle]
pub extern "C" fn tin_env(name: i32) -> i32 {
    new_str(host::env(unsafe { bytes_of(name) }).unwrap_or(b""))
}

/// args(): the command-line arguments after the program itself, joined with NUL (as prelude.ts expects).
#[no_mangle]
pub extern "C" fn tin_args() -> i32 {
    // two passes: measure, then copy into one Tin string
    let mut len = 0usize;
    let mut count = 0usize;
    host::for_each_arg(&mut |a| {
        len += a.len() + (count > 0) as usize;
        count += 1;
    });
    unsafe {
        let out = tin_alloc(len as i32 + 4) as usize as *mut u8;
        *(out as *mut i32) = len as i32;
        let mut at = 4usize;
        let mut first = true;
        host::for_each_arg(&mut |a| {
            if !first {
                *out.add(at) = 0;
                at += 1;
            }
            first = false;
            core::ptr::copy_nonoverlapping(a.as_ptr(), out.add(at), a.len());
            at += a.len();
        });
        out as i32
    }
}

// ── files (std readFile/writeFile/listDir/exists; the host answers, fs.rs has the words) ──

/// proc_run(cmd, args, inherit): "+status\nN\n" + stdout + stderr, or "-" and why (std exec / execInherit).
#[no_mangle]
pub extern "C" fn tin_proc_run(cmd: i32, args: i32, inherit: i32) -> i32 {
    host::proc_run(unsafe { bytes_of(cmd) }, unsafe { bytes_of(args) }, inherit != 0)
}

/// assertEq is about to fail: under tin test --target wasi / --native (TIN_TEST_ASSERT set), one line on stderr that the
/// runner reads: \x1etin-assert <n>:<call><n>:<expected><n>:<actual> (lengths in bytes, so any text fits)
#[no_mangle]
pub extern "C" fn tin_test_fail(call: i32, expected: i32, actual: i32) {
    if host::env(b"TIN_TEST_ASSERT").is_none() {
        return;
    }
    write_all(2, b"\x1etin-assert ");
    for s in [call, expected, actual] {
        let b = unsafe { bytes_of(s) };
        let mut digits = [0u8; 12];
        let mut n = b.len();
        let mut k = digits.len();
        loop {
            k -= 1;
            digits[k] = b'0' + (n % 10) as u8;
            n /= 10;
            if n == 0 {
                break;
            }
        }
        write_all(2, &digits[k..]);
        write_all(2, b":");
        write_all(2, b);
    }
    write_all(2, b"\n");
}

/// assertSnapshot: only tin test (the JS host) keeps snapshots (the same words as src/runtime.ts SNAPSHOT_UNAVAILABLE)
#[no_mangle]
pub extern "C" fn tin_snapshot(_text: i32) -> i32 {
    fs::concat(&[b"assertSnapshot works under tin test on the JS host, not in a --target wasi or --native build (its snapshots are files next to the test file)"])
}

/// Running programs (std Command.start): see host_abi.rs; on WASI, spawn answers 0 and proc_error says why.
#[no_mangle]
pub extern "C" fn tin_proc_spawn(cmd: i32, args: i32, opts: i32) -> i32 {
    host::proc_spawn(unsafe { bytes_of(cmd) }, unsafe { bytes_of(args) }, unsafe { bytes_of(opts) })
}
#[no_mangle]
pub extern "C" fn tin_proc_error() -> i32 {
    host::proc_error()
}
#[no_mangle]
pub extern "C" fn tin_proc_read(h: i32, what: i32) -> i32 {
    host::proc_read(h, what)
}
#[no_mangle]
pub extern "C" fn tin_proc_write(h: i32, data: i32) -> i32 {
    host::proc_write(h, unsafe { bytes_of(data) })
}
#[no_mangle]
pub extern "C" fn tin_proc_close(h: i32) {
    host::proc_close(h)
}
#[no_mangle]
pub extern "C" fn tin_proc_kill(h: i32) {
    host::proc_kill(h)
}
#[no_mangle]
pub extern "C" fn tin_proc_wait(h: i32) -> i32 {
    host::proc_wait(h)
}

/// proc_run2(cmd, args, opts, stdin, inherit): proc_run with options (std command); the same answer.
#[no_mangle]
pub extern "C" fn tin_proc_run2(cmd: i32, args: i32, opts: i32, stdin: i32, inherit: i32) -> i32 {
    host::proc_run2(unsafe { bytes_of(cmd) }, unsafe { bytes_of(args) }, unsafe { bytes_of(opts) }, unsafe { bytes_of(stdin) }, inherit != 0)
}

/// fs_read(path): "+" and the bytes, or "-" and why.
#[no_mangle]
pub extern "C" fn tin_fs_read(path: i32) -> i32 {
    let p = unsafe { bytes_of(path) };
    fs::bad_path(b"-", p).unwrap_or_else(|| host::fs_read(p))
}

/// fs_write(path, data): "" or why.
#[no_mangle]
pub extern "C" fn tin_fs_write(path: i32, data: i32) -> i32 {
    let p = unsafe { bytes_of(path) };
    fs::bad_path(b"", p).unwrap_or_else(|| host::fs_write(p, unsafe { bytes_of(data) }))
}

/// fs_list(path): "+" and the names joined with \n (any order), or "-" and why.
#[no_mangle]
pub extern "C" fn tin_fs_list(path: i32) -> i32 {
    let p = unsafe { bytes_of(path) };
    fs::bad_path(b"-", p).unwrap_or_else(|| host::fs_list(p))
}

/// fs_real(path): the path made absolute with its links resolved, for a grants check (src/grants.ts); "" where the
/// host cannot say (WASI: the preopens bound every path, and the check compares the path as written, normalized).
#[no_mangle]
pub extern "C" fn tin_fs_real(path: i32) -> i32 {
    let p = unsafe { bytes_of(path) };
    host::fs_real(p)
}

/// fs_info(path): "+" kind size mtime (fs::info, follows links), or "-" and why.
#[no_mangle]
pub extern "C" fn tin_fs_info(path: i32) -> i32 {
    let p = unsafe { bytes_of(path) };
    fs::bad_path(b"-", p).unwrap_or_else(|| host::fs_info(p))
}

/// fs_mkdir / fs_remove / fs_rename / fs_append: "" or why. One import each, so the taint rules see which
/// argument is a path (fs_append's second is the data); the hosts share host::fs_change(op, ...).
fn fs_change(op: i32, a: i32, b: i32, b_is_path: bool) -> i32 {
    let p = unsafe { bytes_of(a) };
    let q = if b == 0 { &b""[..] } else { unsafe { bytes_of(b) } };
    if let Some(e) = fs::bad_path(b"", p) {
        return e;
    }
    if b_is_path {
        if let Some(e) = fs::bad_path(b"", q) {
            return e;
        }
    }
    host::fs_change(op, p, q)
}

#[no_mangle]
pub extern "C" fn tin_fs_mkdir(path: i32) -> i32 {
    fs_change(1, path, 0, false)
}

/// a file, a link (itself) or an empty directory
#[no_mangle]
pub extern "C" fn tin_fs_remove(path: i32) -> i32 {
    fs_change(2, path, 0, false)
}

#[no_mangle]
pub extern "C" fn tin_fs_rename(from: i32, to: i32) -> i32 {
    fs_change(3, from, to, true)
}

#[no_mangle]
pub extern "C" fn tin_fs_append(path: i32, data: i32) -> i32 {
    fs_change(4, path, data, false)
}

/// fs_stat(path): 0 nothing there, 1 a file, 2 a directory.
#[no_mangle]
pub extern "C" fn tin_fs_stat(path: i32) -> i32 {
    let p = unsafe { bytes_of(path) };
    if fs::bad_path(b"", p).is_some() {
        return 0;
    }
    host::fs_stat(p)
}

/// exit(code): stop the whole program with this status.
#[no_mangle]
pub extern "C" fn tin_exit(code: i32) {
    host::exit(code)
}

// ── outgoing HTTP over the Host ABI (std http() and fetch()) ──
//
// Without tasks a suspending host call simply blocks here (the host parks); handles are the host's.
// Per handle we keep the response headers (from http_head) and the last error text, for
// http_headers / http_error. A failed http_start returns the host's negative code as the handle.

#[cfg(any(feature = "abi", feature = "http"))]
mod net {
    use super::{bytes_of, new_str};
    use crate::host;

    #[derive(Clone, Copy)]
    struct Slot {
        h: i32,
        headers: &'static [u8],
        error: &'static [u8],
    }
    const N: usize = 64;
    static mut SLOTS: [Slot; N] = [Slot { h: 0, headers: b"", error: b"" }; N];
    static mut NEXT: usize = 0;

    #[allow(static_mut_refs)]
    fn slot(h: i32) -> &'static mut Slot {
        unsafe {
            if let Some(i) = SLOTS.iter().position(|s| s.h == h) {
                return &mut SLOTS[i];
            }
            // a free slot, else the oldest one
            let i = SLOTS.iter().position(|s| s.h == 0).unwrap_or_else(|| {
                NEXT = (NEXT + 1) % N;
                NEXT
            });
            SLOTS[i] = Slot { h, headers: b"", error: b"" };
            &mut SLOTS[i]
        }
    }
    #[allow(static_mut_refs)]
    fn forget(h: i32) {
        unsafe {
            for s in SLOTS.iter_mut() {
                if s.h == h {
                    s.h = 0
                }
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn tin_http_start(method: i32, url: i32, headers: i32, body: i32) -> i32 {
        let r = unsafe { host::http_request(bytes_of(method), bytes_of(url), bytes_of(headers), bytes_of(body)) };
        match r {
            Ok(h) => {
                slot(h);
                h
            }
            Err((code, msg)) => {
                slot(code).error = msg;
                code
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn tin_http_head(h: i32) -> i32 {
        if h <= 0 {
            return if h == 0 { -8 } else { h };
        }
        match crate::task_http::head(h) {
            Ok((status, headers)) => {
                slot(h).headers = headers;
                status
            }
            Err((code, msg)) => {
                slot(h).error = msg;
                code
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn tin_http_headers(h: i32) -> i32 {
        new_str(slot(h).headers)
    }

    #[no_mangle]
    pub extern "C" fn tin_http_read(h: i32) -> i32 {
        if h <= 0 {
            return new_str(b"");
        }
        let mut buf = [0u8; 16384];
        match crate::task_http::read(h, &mut buf) {
            Ok(n) => new_str(&buf[..n]),
            Err((_, msg)) => {
                slot(h).error = msg;
                new_str(b"")
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn tin_http_error(h: i32) -> i32 {
        new_str(slot(h).error)
    }

    #[no_mangle]
    pub extern "C" fn tin_http_close(h: i32) {
        if h > 0 {
            host::close(h);
        }
        forget(h);
    }

    /// fetch(url): "+" and the body for a 2xx answer, else "-" and why (the same texts as src/net-errors.ts).
    #[cfg_attr(not(feature = "abi"), no_mangle)] #[cfg_attr(feature = "abi", allow(dead_code))] // natively: task_http's
    pub extern "C" fn tin_fetch(url: i32) -> i32 {
        let fail = |msg: &[u8]| {
            let mut b: super::Buf<1024> = super::Buf::new();
            b.push(b'-');
            b.extend(msg);
            new_str(b.as_bytes())
        };
        let h = match host::http_request(b"GET", unsafe { bytes_of(url) }, b"", b"") {
            Ok(h) => h,
            Err((_, msg)) => return fail(msg),
        };
        let status = match host::http_head(h) {
            Ok((s, _)) => s,
            Err((_, msg)) => {
                host::close(h);
                return fail(msg);
            }
        };
        if !(200..300).contains(&status) {
            host::close(h);
            // no reason phrase, like the JS host (HTTP/2 has none)
            let mut b: super::Buf<32> = super::Buf::new();
            let _ = core::fmt::Write::write_fmt(&mut b, format_args!("-HTTP {}", status));
            return new_str(b.as_bytes());
        }
        // the body straight into a Tin string: [len: i32] '+' body
        unsafe {
            let mut cap = 4096usize;
            let mut s = super::tin_alloc((4 + cap) as i32) as usize as *mut u8;
            *s.add(4) = b'+';
            let mut len = 1usize;
            loop {
                if len == cap {
                    let bigger = super::tin_alloc((4 + cap * 2) as i32) as usize as *mut u8;
                    core::ptr::copy_nonoverlapping(s.add(4), bigger.add(4), len);
                    s = bigger;
                    cap *= 2;
                }
                let buf = core::slice::from_raw_parts_mut(s.add(4 + len), cap - len);
                match host::body_read(h, buf) {
                    Ok(0) => break,
                    Ok(n) => len += n,
                    Err((_, msg)) => {
                        host::close(h);
                        return fail(msg);
                    }
                }
            }
            host::close(h);
            *(s as *mut i32) = len as i32;
            s as i32
        }
    }

    #[no_mangle]
    pub extern "C" fn tin_fetch_ok() -> i32 {
        1
    }
}

// ── entry point ──────────────────────────────────────────────────────────

/// The clock now() counts from (each request of a server starts it again).
pub(crate) fn begin() {
    unsafe { STARTED = monotonic_ns() }
}

#[cfg(not(any(feature = "serve", feature = "abiserve")))]
fn start() {
    begin();
    tasks::run_main()
}

#[cfg(not(any(feature = "p2", feature = "abiserve")))]
#[no_mangle]
pub extern "C" fn _start() {
    start()
}

/// The component's `wasi:cli/run.run`: result<_, _> lowers to 0 = ok.
#[cfg(all(feature = "p2", not(feature = "serve")))]
#[export_name = "wasi:cli/run@0.2.6#run"]
pub extern "C" fn wasi_run() -> i32 {
    start();
    0
}

// ── SQLite compiled in (std/sqlite on WASI: feature sqlite) ──
#[cfg(feature = "sqlite")]
mod sqlite_wasi;

// ── SQLite (std/sqlite) on the Host ABI: --native answers it (src/native/sqlite.c + tinsql.c) ──
#[cfg(feature = "abi")]
mod sqlite {
    use super::{bytes_of, host};
    #[no_mangle]
    pub extern "C" fn tin_sqlite_open(path: i32) -> i32 { host::sqlite_open(unsafe { bytes_of(path) }) }
    #[no_mangle]
    pub extern "C" fn tin_sqlite_answer() -> i32 { host::sqlite_answer() }
    #[no_mangle]
    pub extern "C" fn tin_sqlite_run(h: i32, sql: i32, vals: i32, mode: i32) -> i32 { host::sqlite_run(h, unsafe { bytes_of(sql) }, unsafe { bytes_of(vals) }, mode) }
    #[no_mangle]
    pub extern "C" fn tin_sqlite_close(h: i32) { host::sqlite_close(h) }
}

// ── robot worlds (`robot R = id { world: mujoco }`) on the Host ABI: only --native answers them (src/native/robot.c) ──
#[cfg(feature = "abi")]
mod robots {
    use super::{bytes_of, host};
    #[no_mangle]
    pub extern "C" fn tin_robot_open(kind: i32, world: i32) -> i32 { host::robot_open(unsafe { bytes_of(kind) }, unsafe { bytes_of(world) }) }
    #[no_mangle]
    pub extern "C" fn tin_robot_error() -> i32 { host::robot_error() }
    #[no_mangle]
    pub extern "C" fn tin_robot_set(h: i32, i: i32, x: f64) { host::robot_set(h, i, x) }
    #[no_mangle]
    pub extern "C" fn tin_robot_step(h: i32, s: f64) { host::robot_step(h, s) }
    #[no_mangle]
    pub extern "C" fn tin_robot_q(h: i32, i: i32) -> f64 { host::robot_q(h, i) }
    #[no_mangle]
    pub extern "C" fn tin_robot_qd(h: i32, i: i32) -> f64 { host::robot_qd(h, i) }
    #[no_mangle]
    pub extern "C" fn tin_robot_time(h: i32) -> f64 { host::robot_time(h) }
    #[no_mangle]
    pub extern "C" fn tin_robot_base(h: i32, i: i32) -> f64 { host::robot_base(h, i) }
    #[no_mangle]
    pub extern "C" fn tin_robot_close(h: i32) { host::robot_close(h) }
}

// std/mesh on the Host ABI (wasi-shim/src/mesh.rs, src/native/mesh.c): a program, and a server's requests (mesh_ipc.c).
// At the end of this file so that no line of another flavor's code moves and their committed shims stay the same.
#[cfg(feature = "abi")]
mod mesh;

/// A task's wait on the host other than the hub's (tasks.rs io_poll): a mesh operation or a TCP socket.
#[cfg(feature = "abi")]
pub(crate) fn host_poll(kind: u8, h: i32) -> Option<i32> {
    // a server's request waits on its mesh process like a program on its own session
    if kind == mesh::IO {
        return mesh::poll(h);
    }
    tcp::poll(kind, h)
}

// robot_cmd on the Host ABI (wasi-shim/src/host_abi.rs robot_cmd, src/native/robot.c th_robot_cmd).
// At the end of this file so that no line of another flavor's code moves and their committed shims stay the same.
#[cfg(feature = "abi")]
mod robot_cmd {
    use super::{bytes_of, host};
    #[no_mangle]
    pub extern "C" fn tin_robot_cmd(h: i32, c: i32) -> i32 { host::robot_cmd(h, unsafe { bytes_of(c) }) }
}

// robot_lend (appended, so no line above moves): the robot verbs an agent's tools act on, a value the program asks this
// shim to keep, by slot (src/robot-prelude.ts __verbs_now, __runs_now): -1 reads one, anything else replaces it and
// answers the one before.
mod robot_lend {
    use core::sync::atomic::{AtomicI32, Ordering};
    static LENT: [AtomicI32; 2] = [AtomicI32::new(0), AtomicI32::new(0)];
    #[no_mangle]
    pub extern "C" fn tin_robot_lend(slot: i32, p: i32) -> i32 {
        let s = &LENT[(slot & 1) as usize];
        if p == -1 { s.load(Ordering::Relaxed) } else { s.swap(p, Ordering::Relaxed) }
    }
}

// std wsConnect on the Host ABI (wasi-shim/src/wsc.rs, src/native/wsc.c). Appended, so no line above moves.
#[cfg(feature = "abi")]
mod wsc;

// a native server (abiserve): its guarded calls are decided by the module (src/wasi-endpoints.ts APPROVE_FNS); one that
// still reaches the host (a standard-library approval) never asks the server's terminal: past TIN_APPROVE it is no,
// with tin serve's log line. Appended, so no line above moves.
mod server_approve {
    use super::write_all;
    pub(crate) fn nobody(tool: &[u8]) -> i32 {
        write_all(1, b"denied guarded tool ");
        write_all(1, tool);
        write_all(1, b": this request has no way to ask a person; set TIN_APPROVE=");
        write_all(1, tool);
        write_all(1, b" in the server's environment\n");
        0
    }
}

// an approval question on an agent's WebSocket (src/wasi-endpoints.ts ASK_FNS): the next message within ms, "W" when
// none began in time
#[cfg(feature = "abiserve")]
#[no_mangle]
pub extern "C" fn tin_ws_recv_within(ms: i32) -> i32 {
    unsafe { ws::message_str(ws::recv_until(clock_mono_ns() as i64 + ms.max(0) as i64 * 1_000_000)) }
}

// a voice agent without JavaScript (src/wasi-voice.ts): the model's WebSocket read without waiting (-3: no message yet),
// a speaker's WAV file kept whole as it grows (its sizes set after each write), and audio out on a voice agent's socket
// (a binary message). Appended, so no line above moves.
#[cfg(feature = "abi")]
#[no_mangle]
pub extern "C" fn tin_wsc_poll(h: i32) -> i32 {
    host_poll(11, h).unwrap_or(-3)
}
#[cfg(all(feature = "abi", not(feature = "abiserve")))]
#[no_mangle]
pub extern "C" fn tin_fs_wav_sizes(path: i32) -> i32 {
    fs_change(5, path, 0, false)
}
#[cfg(feature = "abiserve")]
#[no_mangle]
pub extern "C" fn tin_ws_send_bin(data: i32) {
    unsafe { ws::send(2, bytes_of(data)) }
}
#[cfg(feature = "abiserve")]
#[no_mangle]
pub extern "C" fn tin_ws_max(n: i32) {
    ws::set_max(n.max(0) as usize)
}
#[cfg(feature = "abiserve")]
#[no_mangle]
pub extern "C" fn tin_ws_close(code: i32, reason: i32) {
    unsafe { ws::close(code as u16, bytes_of(reason)) }
}

// An outgoing request's waits (tin_http_head, tin_http_read; tasks.rs http_wait). Natively a task with others to run
// pauses there instead of waiting in the call: the call answers nothing (Ok with no status, no bytes), the module unwinds,
// and the call comes again when the scheduler rewinds the task with the request ready. fetch() pauses the same way
// natively (tin_fetch here, in place of net's). Other hosts wait in the call. Appended, so no line above moves.
#[cfg(any(feature = "abi", feature = "http"))]
mod task_http {
    use crate::host;
    pub(crate) fn head(h: i32) -> Result<(i32, &'static [u8]), (i32, &'static [u8])> {
        #[cfg(feature = "abi")]
        if crate::tasks::resumed().is_none() && crate::tasks::http_wait(12, h) {
            return Ok((0, b""));
        }
        host::http_head(h)
    }
    pub(crate) fn read(h: i32, buf: &mut [u8]) -> Result<usize, (i32, &'static [u8])> {
        #[cfg(feature = "abi")]
        if crate::tasks::resumed().is_none() && crate::tasks::http_wait(13, h) {
            return Ok(0);
        }
        host::body_read(h, buf)
    }

    /// A fetch() waiting for its body while other tasks run: its handle and the Tin string being filled ([len] '+'
    /// body: where, how long, its room), by handle
    #[cfg(feature = "abi")]
    static mut BODIES: [(i32, usize, usize, usize); 64] = [(0, 0, 0, 0); 64];
    #[cfg(feature = "abi")]
    #[allow(static_mut_refs)]
    fn body_take(h: i32) -> Option<(usize, usize, usize)> {
        unsafe {
            let i = BODIES.iter().position(|b| b.0 == h && h > 0)?;
            let b = BODIES[i];
            BODIES[i].0 = 0;
            Some((b.1, b.2, b.3))
        }
    }
    #[cfg(feature = "abi")]
    #[allow(static_mut_refs)]
    fn body_keep(h: i32, s: usize, len: usize, cap: usize) -> bool {
        unsafe {
            match BODIES.iter().position(|b| b.0 == 0) {
                Some(i) => {
                    BODIES[i] = (h, s, len, cap);
                    true
                }
                None => false,
            }
        }
    }

    /// fetch(url): "+" and the body for a 2xx answer, else "-" and why (the same texts as src/net-errors.ts). Rewound
    /// after a wait, the answer is the request's handle: its head, then its body so far, go on from where they were.
    #[cfg(feature = "abi")]
    #[no_mangle]
    pub extern "C" fn tin_fetch(url: i32) -> i32 {
        let fail = |msg: &[u8]| {
            let mut b: crate::Buf<1024> = crate::Buf::new();
            b.push(b'-');
            b.extend(msg);
            crate::new_str(b.as_bytes())
        };
        let (h, kept) = match crate::tasks::resumed() {
            Some(h) => (h, body_take(h)),
            None => match host::http_request(b"GET", unsafe { crate::bytes_of(url) }, b"", b"") {
                // a handle a stopped task left behind is not this request's
                Ok(h) => {
                    let _ = body_take(h);
                    (h, None)
                }
                Err((_, msg)) => return fail(msg),
            },
        };
        let (mut s, mut len, mut cap) = match kept {
            Some(b) => b,
            None => {
                if crate::tasks::http_wait(12, h) {
                    return 0;
                }
                let status = match host::http_head(h) {
                    Ok((s, _)) => s,
                    Err((_, msg)) => {
                        host::close(h);
                        return fail(msg);
                    }
                };
                if !(200..300).contains(&status) {
                    host::close(h);
                    // no reason phrase, like the JS host (HTTP/2 has none)
                    let mut b: crate::Buf<32> = crate::Buf::new();
                    let _ = core::fmt::Write::write_fmt(&mut b, format_args!("-HTTP {}", status));
                    return crate::new_str(b.as_bytes());
                }
                let cap = 4096usize;
                let s = unsafe { crate::tin_alloc((4 + cap) as i32) } as usize;
                unsafe { *(s as *mut u8).add(4) = b'+' };
                (s, 1usize, cap)
            }
        };
        // the body straight into a Tin string: [len: i32] '+' body
        unsafe {
            loop {
                if len == cap {
                    let bigger = crate::tin_alloc((4 + cap * 2) as i32) as usize;
                    core::ptr::copy_nonoverlapping((s as *const u8).add(4), (bigger as *mut u8).add(4), len);
                    s = bigger;
                    cap *= 2;
                }
                if crate::tasks::http_wait(13, h) {
                    if body_keep(h, s, len, cap) {
                        return 0;
                    }
                    crate::tasks::unpause(); // no room to keep it: this read waits where it is
                }
                let buf = core::slice::from_raw_parts_mut((s as *mut u8).add(4 + len), cap - len);
                match host::body_read(h, buf) {
                    Ok(0) => break,
                    Ok(n) => len += n,
                    Err((_, msg)) => {
                        host::close(h);
                        return fail(msg);
                    }
                }
            }
            host::close(h);
            *(s as *mut i32) = len as i32;
            s as i32
        }
    }
}

// bytes_encode / bytes_decode (src/host.ts): a leading part of a base64 or hex encoding by the host. On the Host ABI the
// native host's (src/native/tinhost.c: NEON, SSSE3); on WASI none (0), and the prelude does it all. Appended, so no line moves.
#[cfg(feature = "abi")]
#[no_mangle]
pub extern "C" fn tin_bytes_encode(kind: i32, src: i32, n: i32, dst: i32) -> i32 { host::bytes_encode(kind, src, n, dst) }
#[cfg(feature = "abi")]
#[no_mangle]
pub extern "C" fn tin_bytes_decode(kind: i32, src: i32, n: i32, dst: i32) -> i32 { host::bytes_decode(kind, src, n, dst) }
#[cfg(not(feature = "abi"))]
#[no_mangle]
pub extern "C" fn tin_bytes_encode(_kind: i32, _src: i32, _n: i32, _dst: i32) -> i32 { 0 }
#[cfg(not(feature = "abi"))]
#[no_mangle]
pub extern "C" fn tin_bytes_decode(_kind: i32, _src: i32, _n: i32, _dst: i32) -> i32 { 0 }
