#![allow(static_mut_refs)]
//! Tasks without JavaScript: spawn / await / within (task_wait) / stop / sleep, scheduled here, on top of
//! the resumable lowering (src/resumable.ts). A waiting task unwinds its stack into its own save area
//! and returns to whoever started it; the scheduler loop in `run_main` rewinds the next ready one.
//! Same semantics as the JS host (src/runtime.ts): a spawned task starts at once and runs up to its
//! first wait; a task is done only when its children are; stop() stops a task and its children at once
//! (the record says 2 immediately); the program ends when main and every task have ended.


#[link(wasm_import_module = "tin")]
extern "C" {
    #[link_name = "__as_cell"]
    fn as_cell() -> i32;
    #[link_name = "__invoke0"]
    fn invoke0(env: i32);
    // a program's first task is main; a server's is its request (src/wasi-serve.ts __tin_serve_main)
    #[cfg_attr(not(any(feature = "serve", feature = "abiserve")), link_name = "main")]
    #[cfg_attr(any(feature = "serve", feature = "abiserve"), link_name = "__tin_serve_main")]
    fn tin_main();
    #[link_name = "alloc"]
    fn tin_alloc(n: i32) -> i32;
    /// a native server's hub process: its first task (src/ws-handlers.ts hub source, always there in a native server)
    #[cfg(feature = "abiserve")]
    #[link_name = "__tin_ws_hub"]
    fn tin_ws_hub_main();
    /// where the module counts the tool calls catching panics on this stack (0: it catches none)
    #[link_name = "__tin_catch_cell"]
    fn catch_cell() -> i32;
}

const NORMAL: i32 = 0;
const UNWIND: i32 = 1;
const REWIND: i32 = 2;
/// Bytes of saved frames per task.
const STACK: i32 = 256 * 1024;
const MAX: usize = 4096;

#[derive(Clone, Copy, PartialEq)]
enum Wait {
    Ready,
    Until(u64),
    Task(i32),
    TaskUntil(i32, u64),
    /// the host's hub (abiserve): 1 = a connection's next message (h), 2 = the next connection
    #[allow(dead_code)]
    Io(u8, i32),
    /// a busy agent (handle, the question's token budget): src/agents.rs lets the oldest waiter in
    Agent(i32, i32),
}

#[derive(Clone, Copy)]
struct Task {
    used: bool,
    /// the task record in Tin's memory ([state][result…]); 0 for main
    rec: i32,
    env: i32,
    parent: usize,
    children: u32,
    body_done: bool,
    stopped: bool,
    saved: bool,
    base: i32,
    top: i32,
    wait: Wait,
    /// when it became ready (FIFO wake order)
    ready_at: u64,
    seq: u64,
    /// what the call it waits in answers when it is rewound
    answer: i32,
    /// the agent question this task works for (src/agents.rs frames; a spawned task starts with its parent's), 0 = none
    frame: i32,
    /// one more at every wait: an entry the queues keep for an earlier wait is told apart and dropped
    gen: u32,
}
const EMPTY: Task = Task { used: false, rec: 0, env: 0, parent: 0, children: 0, body_done: false, stopped: false, saved: false, base: 0, top: 0, wait: Wait::Ready, ready_at: 0, seq: 0, answer: 0, frame: 0, gen: 0 };

// ── the task table and the scheduler's queues ──
// In the module's heap, from the first task, grown by doubling up to MAX slots (a program or a request that never
// spawns keeps a small table; src/native/abi.c zeroes a request's memory up to the heap's top). Every pass over the
// slots stops at HI, one past the highest in use. The scheduler does not look at every task to pick the next one:
//   READY   the tasks ready to run, a heap by (ready_at, seq): the oldest first, as before
//   TIMERS  sleeps and within limits, a heap by deadline
//   TW, IOW the tasks waiting for another task, and for the host
// An entry is checked when it is used and dropped when it no longer says what its task waits for (it ended, was
// stopped, or waits for something else now: `gen`).
static mut TASKS: *mut Task = core::ptr::null_mut();
static mut CAP: usize = 0;
static mut HI: usize = 0;
/// every slot below it is in use
static mut FREE_LO: usize = 0;
static mut CUR: usize = 0;
static mut LIVE: usize = 0;
static mut SEQ: u64 = 0;

#[derive(Clone, Copy)]
struct Ready {
    at: u64,
    seq: u64,
    slot: u32,
}
#[derive(Clone, Copy)]
struct Timer {
    d: u64,
    gen: u32,
    slot: u32,
}
#[derive(Clone, Copy)]
struct Waiter {
    gen: u32,
    slot: u32,
}
static mut READY: *mut Ready = core::ptr::null_mut();
static mut NREADY: usize = 0;
static mut TIMERS: *mut Timer = core::ptr::null_mut();
static mut NTIMERS: usize = 0;
static mut TW: *mut Waiter = core::ptr::null_mut();
static mut NTW: usize = 0;
static mut IOW: *mut Waiter = core::ptr::null_mut();
static mut NIOW: usize = 0;
/// the slots one pass makes ready, to be put in order
static mut WOKEN: *mut (u32, u64) = core::ptr::null_mut();

unsafe fn table<T: Copy>(n: usize, old: *mut T, keep: usize) -> *mut T {
    let p = tin_alloc((n * core::mem::size_of::<T>()) as i32) as usize as *mut T;
    if keep > 0 {
        core::ptr::copy_nonoverlapping(old, p, keep);
    }
    p
}

/// Twice the slots (the first 16), with room in every queue for twice as many entries as slots.
unsafe fn grow() {
    let cap = if CAP == 0 { 16 } else { (CAP * 2).min(MAX) };
    TASKS = table(cap, TASKS, CAP);
    for i in CAP..cap {
        *TASKS.add(i) = EMPTY;
    }
    READY = table(2 * cap, READY, NREADY);
    TIMERS = table(2 * cap, TIMERS, NTIMERS);
    TW = table(2 * cap, TW, NTW);
    IOW = table(2 * cap, IOW, NIOW);
    WOKEN = table(cap, WOKEN, 0);
    CAP = cap;
}

fn ready_ok(e: &Ready) -> bool {
    let x = t(e.slot as usize);
    x.used && x.saved && x.wait == Wait::Ready && x.seq == e.seq
}
fn timer_ok(e: &Timer) -> bool {
    let x = t(e.slot as usize);
    x.used && x.gen == e.gen && matches!(x.wait, Wait::Until(d) | Wait::TaskUntil(_, d) if d == e.d)
}
fn ready_before(a: &Ready, b: &Ready) -> bool {
    (a.at, a.seq) < (b.at, b.seq)
}
fn timer_before(a: &Timer, b: &Timer) -> bool {
    (a.d, a.slot) < (b.d, b.slot)
}

unsafe fn heap_push<T: Copy>(h: *mut T, n: &mut usize, e: T, before: fn(&T, &T) -> bool) {
    let mut i = *n;
    *n += 1;
    *h.add(i) = e;
    while i > 0 {
        let p = (i - 1) / 2;
        if !before(&*h.add(i), &*h.add(p)) {
            break;
        }
        core::ptr::swap(h.add(i), h.add(p));
        i = p;
    }
}
unsafe fn heap_pop<T: Copy>(h: *mut T, n: &mut usize, before: fn(&T, &T) -> bool) {
    *n -= 1;
    *h = *h.add(*n);
    let mut i = 0;
    loop {
        let (l, r) = (2 * i + 1, 2 * i + 2);
        let mut m = i;
        if l < *n && before(&*h.add(l), &*h.add(m)) {
            m = l;
        }
        if r < *n && before(&*h.add(r), &*h.add(m)) {
            m = r;
        }
        if m == i {
            break;
        }
        core::ptr::swap(h.add(i), h.add(m));
        i = m;
    }
}
/// A full heap keeps only the entries that still hold (at most one a slot), in heap order again.
unsafe fn heap_compact<T: Copy>(h: *mut T, n: &mut usize, ok: fn(&T) -> bool, before: fn(&T, &T) -> bool) {
    let all = *n;
    *n = 0;
    for i in 0..all {
        let e = *h.add(i);
        if ok(&e) {
            heap_push(h, n, e, before);
        }
    }
}

/// Task i is ready (its seq and ready_at set): it joins the queue.
fn queue_ready(i: usize) {
    unsafe {
        let x = t(i);
        if NREADY == 2 * CAP {
            heap_compact(READY, &mut NREADY, ready_ok, ready_before);
        }
        heap_push(READY, &mut NREADY, Ready { at: x.ready_at, seq: x.seq, slot: i as u32 }, ready_before);
    }
}

/// A list of waiters (TW, IOW) with room for one more: entries that no longer hold are dropped first when it is full.
unsafe fn list_push(l: *mut Waiter, n: &mut usize, w: Waiter, ok: fn(&Waiter) -> bool) {
    if *n == 2 * CAP {
        let all = *n;
        *n = 0;
        for k in 0..all {
            let e = *l.add(k);
            if ok(&e) {
                *l.add(*n) = e;
                *n += 1;
            }
        }
    }
    *l.add(*n) = w;
    *n += 1;
}
fn tw_ok(w: &Waiter) -> bool {
    let x = t(w.slot as usize);
    x.used && x.gen == w.gen && matches!(x.wait, Wait::Task(_) | Wait::TaskUntil(_, _))
}
#[allow(dead_code)]
fn iow_ok(w: &Waiter) -> bool {
    let x = t(w.slot as usize);
    x.used && x.gen == w.gen && matches!(x.wait, Wait::Io(_, _))
}

/// The slots in WOKEN[..n], each with the ready_at it gets, made ready in slot order (as one pass over the slots made
/// them): their seq follows the slot.
unsafe fn ready_in_order(n: usize) {
    for a in 1..n {
        let mut b = a;
        while b > 0 && (*WOKEN.add(b - 1)).0 > (*WOKEN.add(b)).0 {
            core::ptr::swap(WOKEN.add(b - 1), WOKEN.add(b));
            b -= 1;
        }
    }
    for k in 0..n {
        let (slot, at) = *WOKEN.add(k);
        let x = t(slot as usize);
        x.wait = Wait::Ready;
        x.ready_at = at;
        SEQ += 1;
        x.seq = SEQ;
        queue_ready(slot as usize);
    }
}

/// How long a task ran before spawn returned (all of it, for a task that never pauses), by task record: kept when it
/// was 5 ms or more (a loaded machine can take a millisecond or two to reach a task's first pause), since within
/// counts it against its limit. A ring: the oldest of more than 256 such
/// tasks is forgotten.
const RUNS: usize = 256;
static mut FIRST_RUNS: [(i32, u64); RUNS] = [(0, 0); RUNS];
static mut NEXT_RUN: usize = 0;
static mut ANY_RUNS: bool = false;

#[allow(static_mut_refs)]
fn note_first_run(rec: i32, ns: u64) {
    unsafe {
        // the record's address may have been another task's (nothing to look at while none was ever kept: a scan of
        // the ring was a third of what spawning a task costs)
        if ANY_RUNS {
            for x in FIRST_RUNS.iter_mut().filter(|x| x.0 == rec) {
                *x = (0, 0);
            }
        }
        if ns >= 5_000_000 {
            FIRST_RUNS[NEXT_RUN] = (rec, ns);
            NEXT_RUN = (NEXT_RUN + 1) % RUNS;
            ANY_RUNS = true;
        }
    }
}

#[allow(static_mut_refs)]
fn first_run(rec: i32) -> u64 {
    unsafe {
        if !ANY_RUNS {
            return 0;
        }
        FIRST_RUNS.iter().find(|x| x.0 == rec && rec != 0).map_or(0, |x| x.1)
    }
}

fn cell() -> *mut i32 {
    unsafe { as_cell() as usize as *mut i32 }
}
fn state() -> i32 {
    unsafe { *cell() }
}
fn set_state(s: i32) {
    unsafe { *cell() = s }
}
fn t(i: usize) -> &'static mut Task {
    unsafe {
        if i >= CAP {
            // (before the first task: slot 0, as it will be)
            grow();
        }
        &mut *TASKS.add(i)
    }
}
fn rec_state(rec: i32) -> i32 {
    if rec == 0 { 0 } else { unsafe { *(rec as usize as *const i32) } }
}

/// Was this host call re-entered by a rewind? Then the wait is over: back to normal, and its answer.
pub(crate) fn resumed() -> Option<i32> {
    if unsafe { as_cell() } != 0 && state() == REWIND {
        set_state(NORMAL);
        return Some(t(unsafe { CUR }).answer);
    }
    None
}

/// Other tasks exist: waiting must unwind (else the caller may just block).
fn others() -> bool {
    unsafe { as_cell() != 0 && LIVE > 1 }
}

/// Suspend the current task until `w`: unwind (the caller returns at once).
fn suspend(w: Wait) {
    let i = unsafe { CUR };
    let c = t(i);
    c.wait = w;
    c.ready_at = 0;
    c.gen = c.gen.wrapping_add(1);
    let me = Waiter { gen: c.gen, slot: i as u32 };
    unsafe {
        if let Wait::Until(d) | Wait::TaskUntil(_, d) = w {
            if NTIMERS == 2 * CAP {
                heap_compact(TIMERS, &mut NTIMERS, timer_ok, timer_before);
            }
            heap_push(TIMERS, &mut NTIMERS, Timer { d, gen: me.gen, slot: me.slot }, timer_before);
        }
        if let Wait::Task(_) | Wait::TaskUntil(_, _) = w {
            list_push(TW, &mut NTW, me, tw_ok);
        }
        #[cfg(feature = "abi")]
        if let Wait::Io(_, _) = w {
            list_push(IOW, &mut NIOW, me, iow_ok);
        }
    }
    set_state(UNWIND);
}

fn alloc_task() -> usize {
    unsafe {
        let mut i = FREE_LO;
        while i < HI && t(i).used {
            i += 1;
        }
        if i >= MAX {
            crate::fatal(b"too many tasks at once (4096)")
        }
        let x = t(i);
        let base = if x.base != 0 { x.base } else { tin_alloc(STACK) };
        *x = Task { used: true, base, top: base, gen: x.gen, ..EMPTY };
        FREE_LO = i + 1;
        HI = HI.max(i + 1);
        LIVE += 1;
        i
    }
}

/// Run task i (start it, or rewind it) until it waits or its body ends.
fn step(i: usize) {
    unsafe {
        let (prev, prev_ptr) = (CUR, *cell().add(1));
        CUR = i;
        let x = t(i);
        *cell().add(1) = x.top;
        if x.saved {
            set_state(REWIND);
        }
        // a task that starts or resumes inside a tool call (spawn runs the new task at once) is not inside that call:
        // its panic must not be thrown to the tool's catch, through these Rust frames
        let cc = catch_cell() as usize as *mut i32;
        let catching = if cc.is_null() { 0 } else { *cc };
        if !cc.is_null() {
            *cc = 0;
        }
        if x.rec == 0 { first() } else { invoke0(x.env) }
        if !cc.is_null() {
            *cc = catching;
        }
        let x = t(i);
        if state() == UNWIND {
            set_state(NORMAL);
            x.top = *cell().add(1);
            x.saved = true;
        } else {
            x.saved = false;
            x.body_done = true;
            settle(i);
        }
        CUR = prev;
        *cell().add(1) = prev_ptr;
    }
}

/// A task ends when its body and its children have: write the record, wake who waits, tell the parent.
fn settle(i: usize) {
    let x = t(i);
    if !x.used || !x.body_done || x.children > 0 {
        return;
    }
    // a question the task was still answering (a panic caught above it) is over, and so is its link to the chain
    crate::agents::abandon_task(i);
    crate::agents::drop_frame(t(i).frame);
    let x = t(i);
    x.frame = 0;
    if x.rec != 0 && rec_state(x.rec) == 0 {
        unsafe { *(x.rec as usize as *mut i32) = if x.stopped { 2 } else { 1 } }
    }
    let (rec, parent, root) = (x.rec, x.parent, i == 0);
    x.used = false;
    unsafe {
        LIVE -= 1;
        FREE_LO = FREE_LO.min(i);
        while HI > 0 && !t(HI - 1).used {
            HI -= 1;
        }
    }
    wake(rec);
    if !root {
        let p = t(parent);
        p.children -= 1;
        settle(parent);
    }
}

fn wake(rec: i32) {
    if rec == 0 {
        return;
    }
    let now = crate::clock_mono_ns();
    unsafe {
        // the tasks waiting for it, ready in slot order; the waiters that still wait stay on the list
        let (all, mut kept, mut n) = (NTW, 0, 0);
        NTW = 0;
        for k in 0..all {
            let w = *TW.add(k);
            if !tw_ok(&w) {
                continue;
            }
            let x = t(w.slot as usize);
            match x.wait {
                Wait::Task(r) | Wait::TaskUntil(r, _) if r == rec && x.saved => {
                    // in time means finished by then: a task that computes past the limit and then ends is late
                    x.answer = match x.wait {
                        Wait::TaskUntil(_, d) => (now <= d) as i32,
                        _ => 1,
                    };
                    *WOKEN.add(n) = (w.slot, now);
                    n += 1;
                }
                _ => {
                    *TW.add(kept) = w;
                    kept += 1;
                }
            }
        }
        NTW = kept;
        ready_in_order(n);
    }
}

/// Stop task i and its children: they never run again (their saved stacks are dropped).
fn stop_tree(i: usize) {
    unsafe {
        let x = t(i);
        if !x.used || x.stopped {
            return;
        }
        x.stopped = true;
        if x.rec != 0 && rec_state(x.rec) == 0 {
            *(x.rec as usize as *mut i32) = 2;
        }
        let me = i;
        let mut j = 0;
        while j < HI {
            if t(j).used && t(j).parent == me && j != me && j != 0 {
                stop_tree(j)
            }
            j += 1;
        }
        let x = t(i);
        if x.saved || CUR != i {
            // waiting (or not on the stack): it ends now
            if x.saved {
                x.saved = false;
                x.body_done = true;
                // an agent question on its dropped stack: the history is put right before anyone can see it
                crate::agents::abandon_task(i);
                settle(i);
            }
        }
    }
}

fn find(rec: i32) -> Option<usize> {
    unsafe { (0..HI).find(|&j| t(j).used && t(j).rec == rec && rec != 0) }
}

// ── what the agent questions (src/agents.rs) need of the tasks ──

pub(crate) fn cur() -> usize {
    unsafe { CUR }
}
pub(crate) fn frame_of(i: usize) -> i32 {
    t(i).frame
}
pub(crate) fn set_frame(i: usize, f: i32) {
    t(i).frame = f
}
/// Is a call that catches panics (a tool call) running on this stack?
pub(crate) fn catching() -> bool {
    let c = unsafe { catch_cell() } as usize as *const i32;
    !c.is_null() && unsafe { *c } != 0
}
/// Was the running task stopped (it ends at its next wait)?
pub(crate) fn stopped_now() -> bool {
    t(unsafe { CUR }).stopped
}
/// The first task at or after slot `from` that waits for an agent: (slot, its question chain, the agent).
pub(crate) fn agent_waiter(from: usize) -> Option<(usize, i32, i32)> {
    (from..unsafe { HI }).find_map(|j| {
        let x = t(j);
        match x.wait {
            Wait::Agent(h, _) if x.used && x.saved => Some((j, x.frame, h)),
            _ => None,
        }
    })
}
/// The task that has waited longest for agent `h`, and the budget its question asked for.
pub(crate) fn next_waiter(h: i32) -> Option<(usize, i32)> {
    let mut best: Option<(u64, usize, i32)> = None;
    for j in 0..unsafe { HI } {
        let x = t(j);
        if !x.used || !x.saved || x.stopped {
            continue;
        }
        if let Wait::Agent(a, max) = x.wait {
            if a == h && best.map_or(true, |b| x.seq < b.0) {
                best = Some((x.seq, j, max));
            }
        }
    }
    best.map(|b| (b.1, b.2))
}
/// Suspend the running task until agent `h` is its.
pub(crate) fn wait_agent(h: i32, max: i32) {
    if !others() {
        crate::fatal(b"internal: an agent is busy and no task can finish its question")
    }
    unsafe {
        SEQ += 1;
        t(CUR).seq = SEQ;
    }
    suspend(Wait::Agent(h, max))
}
pub(crate) fn wake_agent(i: usize) {
    let x = t(i);
    x.answer = 0;
    x.wait = Wait::Ready;
    x.ready_at = crate::clock_mono_ns();
    unsafe {
        SEQ += 1;
        x.seq = SEQ;
    }
    queue_ready(i);
}

/// spawn: the environment record is [table index][task record][arguments…]; the task starts at once.
#[no_mangle]
pub extern "C" fn tin_spawn(_f: i32, env: i32) {
    if unsafe { as_cell() } == 0 {
        crate::fatal(b"internal: this module spawns but was built without the resumable lowering (compile with resumable: true)")
    }
    let i = alloc_task();
    unsafe {
        let x = t(i);
        x.rec = *((env as usize + 4) as *const i32);
        x.env = env;
        x.parent = CUR;
        x.frame = t(CUR).frame;
        crate::agents::retain_frame(x.frame);
        t(CUR).children += 1;
    }
    let (rec, from) = (t(i).rec, crate::clock_mono_ns());
    step(i);
    note_first_run(rec, crate::clock_mono_ns() - from);
}

#[no_mangle]
pub extern "C" fn tin_await_task(rec: i32) {
    if resumed().is_some() || rec_state(rec) != 0 {
        return;
    }
    if !others() {
        crate::fatal(b"await on a task that can never finish")
    }
    suspend(Wait::Task(rec))
}

fn task_limit(ms: f64) -> u64 {
    if ms > 0.0 { (ms * 1e6) as u64 } else { 0 }
}

/// A completed task needs no wait. Its initial work inside spawn still counts.
#[no_mangle]
pub extern "C" fn tin_task_in_time(rec: i32, ms: f64) -> i32 {
    (first_run(rec) <= task_limit(ms)) as i32
}

/// t.within(ms): true when the task is done in time.
#[no_mangle]
pub extern "C" fn tin_task_wait(rec: i32, ms: f64) -> i32 {
    if let Some(a) = resumed() {
        return a;
    }
    let limit = task_limit(ms);
    let ran = first_run(rec);
    if ran > limit {
        return 0;
    }
    if rec_state(rec) != 0 {
        return 1;
    }
    let until = crate::clock_mono_ns().saturating_add(limit - ran);
    if !others() {
        // nothing else can finish it
        crate::clock_sleep_ns(until.saturating_sub(crate::clock_mono_ns()));
        return 0;
    }
    suspend(Wait::TaskUntil(rec, until));
    0
}

#[no_mangle]
// JSPI uses this to signal a synchronous completion. Here step() already sees the return.
pub extern "C" fn tin_task_done(_rec: i32) {}

#[no_mangle]
pub extern "C" fn tin_task_stop(rec: i32) {
    if let Some(i) = find(rec) {
        stop_tree(i)
    } else if rec != 0 && rec_state(rec) == 0 {
        unsafe { *(rec as usize as *mut i32) = 2 }
    }
}

#[no_mangle]
pub extern "C" fn tin_sleep(ms: f64) {
    if resumed().is_some() {
        return;
    }
    if !others() {
        if ms > 0.0 {
            crate::clock_sleep_ns((ms * 1e6) as u64);
        }
        return;
    }
    // sleep(0) still lets the other tasks run first, as setTimeout(0) does
    suspend(Wait::Until(crate::clock_mono_ns() + if ms > 0.0 { (ms * 1e6) as u64 } else { 0 }))
}

static mut HUB: bool = false;
unsafe fn first() {
    #[cfg(feature = "abiserve")]
    if HUB {
        return tin_ws_hub_main();
    }
    tin_main()
}

/// A wait on the hub (wsp_next: kind 1, wsp_accept: kind 2): the answer now if there is one, else the task waits.
#[allow(dead_code)]
pub(crate) fn io(kind: u8, h: i32) -> i32 {
    if let Some(a) = resumed() {
        return a;
    }
    #[cfg(feature = "abi")]
    {
        if let Some(r) = io_poll(kind, h) {
            return r;
        }
        // no tasks to run meanwhile (a program without spawn): wait right here
        if unsafe { as_cell() } == 0 {
            loop {
                crate::tcp::wait(u64::MAX);
                if let Some(r) = io_poll(kind, h) {
                    return r;
                }
            }
        }
    }
    suspend(Wait::Io(kind, h));
    0
}

/// A task's wait on the host (1, 2: the hub; 3..7: TCP; 20: the mesh): its answer if it is there now.
#[cfg(feature = "abi")]
fn io_poll(kind: u8, h: i32) -> Option<i32> {
    #[cfg(feature = "abiserve")]
    if kind <= 2 {
        return crate::hub::poll(kind, h);
    }
    crate::host_poll(kind, h)
}

/// The task is being rewound (a host call it waited in is answering): it must not repeat what it did the first time.
#[allow(dead_code)]
pub(crate) fn rewinding() -> bool {
    unsafe { as_cell() != 0 && state() == REWIND }
}

/// The hub process (abiserve): __tin_ws_hub as the first task, then the scheduler.
#[allow(dead_code)]
pub fn run_hub() {
    unsafe { HUB = true }
    run_main()
}

/// The program: main, then the scheduler until every task has ended.
pub fn run_main() {
    unsafe {
        if as_cell() == 0 {
            // no tasks in this program: main as is
            first();
            return;
        }
        let i = alloc_task();
        let _ = i;
        *cell().add(1) = t(0).base;
        step(0);
        loop {
            if LIVE == 0 {
                return;
            }
            let now = crate::clock_mono_ns();
            // which waits are over: the timers due by now, and the waits on the host that have their answer; made
            // ready in slot order (each due timer as of its deadline, each answer as of now)
            let mut n = 0;
            while NTIMERS > 0 {
                let e = *TIMERS;
                if timer_ok(&e) && e.d > now {
                    break;
                }
                heap_pop(TIMERS, &mut NTIMERS, timer_before);
                if timer_ok(&e) {
                    // a within whose task has not ended by now answers no
                    t(e.slot as usize).answer = 0;
                    *WOKEN.add(n) = (e.slot, e.d);
                    n += 1;
                }
            }
            #[allow(unused_mut)]
            let mut io_waits = false;
            #[cfg(feature = "abi")]
            {
                // in slot order, as the pass over the slots asked them
                for a in 1..NIOW {
                    let mut b = a;
                    while b > 0 && (*IOW.add(b - 1)).slot > (*IOW.add(b)).slot {
                        core::ptr::swap(IOW.add(b - 1), IOW.add(b));
                        b -= 1;
                    }
                }
                let (all, mut kept) = (NIOW, 0);
                for k in 0..all {
                    let w = *IOW.add(k);
                    if !iow_ok(&w) {
                        continue;
                    }
                    let x = t(w.slot as usize);
                    if !x.saved {
                        *IOW.add(kept) = w;
                        kept += 1;
                        continue;
                    }
                    if let Wait::Io(kd, h) = x.wait {
                        if let Some(r) = io_poll(kd, h) {
                            x.answer = r;
                            *WOKEN.add(n) = (w.slot, now);
                            n += 1;
                            continue;
                        }
                    }
                    io_waits = true;
                    *IOW.add(kept) = w;
                    kept += 1;
                }
                NIOW = kept;
            }
            ready_in_order(n);
            // the oldest ready task, and when the next timer is due
            let mut best: Option<usize> = None;
            while NREADY > 0 {
                let e = *READY;
                if ready_ok(&e) {
                    best = Some(e.slot as usize);
                    break;
                }
                heap_pop(READY, &mut NREADY, ready_before);
            }
            let mut next_deadline = u64::MAX;
            while NTIMERS > 0 {
                let e = *TIMERS;
                if timer_ok(&e) {
                    next_deadline = e.d;
                    break;
                }
                heap_pop(TIMERS, &mut NTIMERS, timer_before);
            }
            #[cfg(feature = "abi")]
            if best.is_none() && io_waits {
                crate::tcp::wait(next_deadline);
                continue;
            }
            let _ = io_waits;
            match best {
                Some(j) => {
                    heap_pop(READY, &mut NREADY, ready_before);
                    step(j)
                }
                None if next_deadline != u64::MAX => crate::clock_sleep_ns(next_deadline - now),
                None => crate::fatal(b"every task is waiting for another one: nothing can run (a deadlock)"),
            }
        }
    }
}

/// A task's wait on an outgoing HTTP request (lib.rs task_http; kinds 12: its head, 13: body bytes to read, answered by
/// src/native/tinhost.c http_try): with other tasks to run and nothing there yet, the task pauses until the host has
/// something (true: the caller returns at once, and is called again when the task is rewound, the handle its answer);
/// alone, the call waits right where it is (false), as it always did.
#[cfg(feature = "abi")]
pub(crate) fn http_wait(kind: u8, h: i32) -> bool {
    if !others() || io_poll(kind, h).is_some() {
        return false;
    }
    suspend(Wait::Io(kind, h));
    true
}

/// Take back a pause http_wait just began (the caller found it cannot keep what it would need when rewound).
#[cfg(feature = "abi")]
pub(crate) fn unpause() {
    t(unsafe { CUR }).wait = Wait::Ready;
    set_state(NORMAL);
}
