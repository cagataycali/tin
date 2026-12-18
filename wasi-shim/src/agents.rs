//! The agent_* host imports for hosts without JavaScript. The agent loop and the mock model are Tin code
//! compiled into the module (src/wasi-agents.ts); this keeps each agent's state (JSON text the Tin side
//! returns), its counters and its conversation per handle, and runs the `on` handlers when the loop reports events.
//!
//! One question at a time per agent (as src/runtime.ts ask): agent_begin takes the agent or waits for it (first
//! come, first served), agent_ctl(END) gives it up. Each question is a frame; a task works for the chain of frames it
//! started in (spawned tasks inherit it), which is how a question that would wait for itself is refused, how deep
//! agents may nest, and how a helper's tokens count against the budgets above it. A question whose task never runs
//! again (stopped, or its panic caught further out) is abandoned: the Tin side puts its history right.

use crate::tasks;
use crate::{bytes_of, new_str};

#[link(wasm_import_module = "tin")]
extern "C" {
    #[link_name = "__tin_agent_init"]
    fn agent_init(site: i32, model: i32, system: i32, max_turns: i32, max_tokens: i32) -> i32;
    #[link_name = "__tin_agent_opts"]
    fn agent_opts(state: i32, json: i32) -> i32;
    #[link_name = "__raw_conv_drop"]
    fn conv_drop(p: i32) -> i32;
    /// the history of a question that will never finish, put right: (conversation, its start, packed) → conversation
    #[link_name = "__raw_conv_abandon"]
    fn conv_abandon(p: i32, n0: i32, packed: i32) -> i32;
    /// a `system:` that is an expression is a closure the agent holds
    #[link_name = "__raw_sys_copy"]
    fn sys_copy(f: i32) -> i32;
    #[link_name = "__raw_sys_drop"]
    fn sys_drop(f: i32) -> i32;
    #[link_name = "__free"]
    fn tin_free(p: i32);
    #[link_name = "__invoke3"]
    fn invoke3(f: i32, a: i32, b: i32, c: i32);
}

#[derive(Clone, Copy)]
struct Agent {
    site: i32,
    model: i32,
    system: i32,
    max_turns: i32,
    max_tokens: i32,
    on_text: i32,
    on_call: i32,
    on_result: i32,
    /// the request options JSON (agent_opts), 0 = none
    opts: i32,
    state: i32,
    /// the conversation: a Tin Json[] kept by pointer between questions (the loop changes it in place), 0 = none
    conv: i32,
    /// how many values hold this agent (agent_retain / agent_drop, counted like closures); -1 = a declaration's own
    /// agent, never freed; 0 = a free slot
    refs: i32,
    /// model calls and tokens so far (A.turns(), A.tokens())
    turns: i32,
    tokens: i32,
    /// the JSON length of the first `known` messages (the mock's token count)
    known: i32,
    sum: i32,
    /// a value A.with { ... } made is another handle on the same agent: the options (a JSON string, 0 = none) it gives
    /// the first question asked through it, and the agent's own handle (0 = this slot is an agent)
    next: i32,
    of: i32,
    /// A.lastReply(): what the last model call reported (a JSON string), 0 = none
    reply: i32,
    /// `system:` as a closure, run before every model call; 0 = it is the string `system`
    system_fn: i32,
    /// the frame of the question being answered, 0 = idle
    holder: i32,
    /// reset() was called while a question ran: it takes effect when that question ends
    reset_pending: i32,
}
const NONE: Agent = Agent { site: 0, model: 0, system: 0, max_turns: 0, max_tokens: 0, on_text: 0, on_call: 0, on_result: 0, opts: 0, state: 0, conv: 0, refs: 0, turns: 0, tokens: 0, known: 0, sum: 0, next: 0, of: 0, reply: 0, system_fn: 0, holder: 0, reset_pending: 0 };

/// One question being answered. `parent` is the question it is part of.
#[derive(Clone, Copy)]
struct Frame {
    /// 0 = the question has ended (tasks spawned in it may still point here), or a free slot
    agent: i32,
    parent: i32,
    /// the task whose stack runs the question's loop
    owner: usize,
    /// its token budget, 0 = none, and what it and the questions under it have used
    max: i32,
    used: i32,
    /// where it began in the conversation (agent_ctl MARK), -1 = not yet
    n0: i32,
    packed: i32,
    /// the task or frame links pointing here
    refs: i32,
}
const MAX_DEPTH: i32 = 16;
static mut FRAMES: *mut Frame = core::ptr::null_mut();
static mut FRAME_CAP: usize = 0;
static mut FRAME_COUNT: usize = 0;
static mut FRAME_FREE: i32 = 0;

#[allow(static_mut_refs)]
fn frame(f: i32) -> &'static mut Frame {
    unsafe {
        if f < 1 || f as usize > FRAME_COUNT {
            crate::fatal(b"internal: no such question")
        }
        &mut *FRAMES.add(f as usize - 1)
    }
}

fn new_frame(x: Frame) -> i32 {
    unsafe {
        if FRAME_FREE != 0 {
            let f = FRAME_FREE;
            let slot = frame(f);
            FRAME_FREE = slot.parent;
            *slot = x;
            return f;
        }
        if FRAME_COUNT == FRAME_CAP {
            let cap = if FRAME_CAP == 0 { 16 } else { FRAME_CAP * 2 };
            let t = crate::tin_alloc((cap * core::mem::size_of::<Frame>()) as i32) as usize as *mut Frame;
            if FRAME_CAP != 0 {
                core::ptr::copy_nonoverlapping(FRAMES, t, FRAME_COUNT);
                tin_free(FRAMES as usize as i32);
            }
            FRAMES = t;
            FRAME_CAP = cap;
        }
        *FRAMES.add(FRAME_COUNT) = x;
        FRAME_COUNT += 1;
        FRAME_COUNT as i32
    }
}

pub(crate) fn retain_frame(f: i32) {
    if f != 0 {
        frame(f).refs += 1;
    }
}
pub(crate) fn drop_frame(mut f: i32) {
    while f != 0 {
        let x = frame(f);
        x.refs -= 1;
        if x.refs > 0 {
            return;
        }
        let parent = x.parent;
        unsafe {
            *x = Frame { agent: 0, parent: FRAME_FREE, owner: 0, max: 0, used: 0, n0: -1, packed: 0, refs: 0 };
            FRAME_FREE = f;
        }
        f = parent;
    }
}

/// Is a question of agent `h` in the chain that starts at frame `f`? Its frame, or 0.
fn in_chain(mut f: i32, h: i32) -> i32 {
    while f != 0 {
        let x = frame(f);
        if x.agent == h {
            return f;
        }
        f = x.parent;
    }
    0
}

/// Would waiting for agent `h` from the chain `mine` never end? Follow who waits for whom: a question of agent a
/// waits for agent b when a task working for a is queued on b.
fn deadlocks(h: i32, mine: i32) -> bool {
    let mut seen = [0i32; 64];
    let mut n = 1;
    seen[0] = h;
    let mut at = 0;
    while at < n {
        let a = seen[at];
        at += 1;
        let mut i = 0;
        while let Some((j, f, want)) = tasks::agent_waiter(i) {
            i = j + 1;
            if in_chain(f, a) != 0 && !seen[..n].contains(&want) {
                if in_chain(mine, want) != 0 {
                    return true;
                }
                if n < seen.len() {
                    seen[n] = want;
                    n += 1;
                }
            }
        }
    }
    false
}

/// Task `i` now answers a question of agent `h`.
fn grant(h: i32, i: usize, max: i32) {
    // (the task's reference to its chain moves to the new frame's parent link; the task holds the new frame)
    let f = new_frame(Frame { agent: h, parent: tasks::frame_of(i), owner: i, max, used: 0, n0: -1, packed: 0, refs: 1 });
    tasks::set_frame(i, f);
    agent(h).holder = f;
}

fn forget(a: &mut Agent) {
    if a.conv != 0 {
        unsafe { conv_drop(a.conv) };
        a.conv = 0;
    }
    a.known = 0;
    a.sum = 0;
}

/// Task `i`'s innermost question (frame `f`) is over: pop it, apply a reset that waited, let the next one in.
fn leave(i: usize, f: i32) {
    let x = frame(f);
    let (h, parent) = (x.agent, x.parent);
    retain_frame(parent);
    tasks::set_frame(i, parent);
    frame(f).agent = 0;
    drop_frame(f);
    let a = agent(h);
    a.holder = 0;
    if a.reset_pending != 0 {
        a.reset_pending = 0;
        forget(a);
    }
    if let Some((j, max)) = tasks::next_waiter(h) {
        grant(h, j, max);
        tasks::wake_agent(j);
    }
}

/// Task `i`'s innermost question will never finish: its history is put right (src/wasi-agents.ts __raw_conv_abandon).
fn abandon(i: usize, f: i32) {
    let x = *frame(f);
    let a = agent(x.agent);
    if x.n0 >= 0 && a.conv != 0 {
        let p = unsafe { conv_abandon(a.conv, x.n0, x.packed) };
        agent(x.agent).conv = p;
    }
    leave(i, f);
}

/// Every question task `i` itself is answering (it was stopped, or ends): abandoned, innermost first.
pub(crate) fn abandon_task(i: usize) {
    loop {
        let f = tasks::frame_of(i);
        if f == 0 || frame(f).agent == 0 || frame(f).owner != i {
            return;
        }
        abandon(i, f);
    }
}

/// agent_begin(h, budget): 0 = the agent is this task's (it may have waited), 1 = this call is part of a question it
/// is answering, 2 = agents nested too deep, 3 = waiting for it would never end.
#[no_mangle]
pub extern "C" fn tin_agent_begin(h: i32, max: i32) -> i32 {
    if let Some(a) = tasks::resumed() {
        return a;
    }
    let h = root(h);
    let me = tasks::cur();
    let mine = tasks::frame_of(me);
    let (mut f, mut depth) = (mine, 0);
    while f != 0 {
        let x = frame(f);
        if x.agent == h {
            return 1;
        }
        if x.agent != 0 {
            depth += 1;
        }
        f = x.parent;
    }
    if depth >= MAX_DEPTH {
        return 2;
    }
    if agent(h).holder == 0 {
        grant(h, me, max);
        return 0;
    }
    if depth > 0 && deadlocks(h, mine) {
        return 3;
    }
    tasks::wait_agent(h, max);
    0
}

/// agent_ctl(op, agent, a, b): the small questions the loop written in Tin asks (src/wasi-agents.ts).
#[no_mangle]
pub extern "C" fn tin_agent_ctl(op: i32, h: i32, a: i32, b: i32) -> i32 {
    let me = tasks::cur();
    let mine = tasks::frame_of(me);
    match op {
        // END: the question of agent h is over
        1 => {
            if mine == 0 || frame(mine).agent != root(h) {
                crate::fatal(b"internal: a question ended out of order")
            }
            leave(me, mine);
            0
        }
        // FRAME, ABANDON_TO(a): around a call that catches panics: questions begun inside it and unwound by one
        2 => mine,
        3 => {
            loop {
                let f = tasks::frame_of(me);
                if f == a || f == 0 || frame(f).agent == 0 || frame(f).owner != me {
                    break;
                }
                abandon(me, f);
            }
            0
        }
        // MARK(h, n0, packed): where the question began
        4 => {
            let x = frame(agent(h).holder);
            x.n0 = a;
            x.packed = b;
            0
        }
        // BEGAN / PACKED(h): of the question being answered, -1 = none
        5 | 6 => {
            let f = agent(h).holder;
            if f == 0 {
                -1
            } else if op == 5 {
                frame(f).n0
            } else {
                frame(f).packed
            }
        }
        // SPEND(h, a): tokens a model call of h used count for it and for every question above
        7 => {
            let x = agent(h);
            x.tokens = x.tokens.wrapping_add(a);
            let mut f = mine;
            while f != 0 {
                let x = frame(f);
                x.used = x.used.saturating_add(a);
                f = x.parent;
            }
            0
        }
        // TURN(h)
        8 => {
            agent(h).turns += 1;
            0
        }
        // ROOM (kind 0): the output tokens the tightest budget in the chain leaves; OVER (1): the agent whose budget is
        // spent, 0 = none; BINDS (2): the agent whose budget leaves the least room, 0 = no budget
        9 => {
            let (mut f, mut room, mut who, mut over) = (mine, i32::MAX, 0, 0);
            while f != 0 {
                let x = frame(f);
                if x.agent != 0 && x.max > 0 {
                    let left = x.max.saturating_sub(x.used).max(0);
                    if left < room {
                        room = left;
                        who = x.agent;
                    }
                    if left == 0 && over == 0 {
                        over = x.agent;
                    }
                }
                f = x.parent;
            }
            match a {
                0 => room,
                1 => over,
                _ => who,
            }
        }
        // USED (a = 0) / MAX (a = 1) of agent h's question in the chain
        10 => {
            let f = in_chain(mine, h);
            if f == 0 {
                0
            } else if a == 0 {
                frame(f).used
            } else {
                frame(f).max
            }
        }
        // STOPPED: was this task stopped while it ran (it ends at its next wait; the loop ends here)
        11 => tasks::stopped_now() as i32,
        // TAKE_NEXT(h): the options the value h holds, for the question being asked through it now (the caller owns the
        // string): the first one only
        12 => core::mem::replace(&mut slot(h).next, 0),
        // SET_REPLY(h, string)
        13 => {
            let s = keep(a);
            let x = agent(h);
            free_str(x.reply);
            x.reply = s;
            0
        }
        // the conversation-length cache: KNOWN, SUM, SET(a, b)
        14 => agent(h).known,
        15 => agent(h).sum,
        16 => {
            let x = agent(h);
            x.known = a;
            x.sum = b;
            0
        }
        // SET_COUNTS(h, turns, tokens): restore()
        17 => {
            let x = agent(h);
            x.turns = a;
            x.tokens = b;
            0
        }
        // SYSTEM(h): the closure, 0 = none. SET_SYSTEM(h, f): the agent takes it (a declaration reached again keeps
        // the one it has)
        18 => agent(h).system_fn,
        19 => {
            let x = agent(h);
            if x.system_fn == 0 {
                x.system_fn = a;
            } else if x.system_fn != a {
                unsafe { sys_drop(a) };
            }
            h
        }
        // SITE(h): which declaration the agent is of
        20 => agent(h).site,
        // ROOT(h): the agent's own handle
        22 => root(h),
        // CATCHING: does a call that catches panics run this (a tool fn)? Then a voice session's failure is that
        // tool's error; else it ends the program as tin run's runtime error (src/wasi-voice.ts __tin_v_error)
        23 => tasks::catching() as i32,
        _ => crate::fatal(b"internal: unknown agent_ctl"),
    }
}
/// The agents, in Tin memory (grown by doubling); slot h - 1 is handle h. Freed slots are reused (a free list through
/// `site`), so a program that makes and drops agents forever stays flat, and live agents are limited only by memory.
static mut TABLE: *mut Agent = core::ptr::null_mut();
static mut CAP: usize = 0;
static mut COUNT: usize = 0;
/// the first free slot's handle, 0 = none (each free slot keeps the next one in `site`)
static mut FREE: i32 = 0;
/// handle of the singleton of each agent declaration (site), 0 = not made yet
/// handle of the agent of each declaration (by site), 0 = not made yet: in Tin memory, grown to fit any number of declarations
static mut SINGLETON: *mut i32 = core::ptr::null_mut();
static mut SINGLETON_CAP: usize = 0;

fn singleton_of(site: usize) -> i32 {
    unsafe { if site < SINGLETON_CAP { *SINGLETON.add(site) } else { 0 } }
}
fn set_singleton(site: usize, h: i32) {
    unsafe {
        if site >= SINGLETON_CAP {
            let cap = (site + 1).max(SINGLETON_CAP * 2).max(16);
            let t = crate::tin_alloc((cap * 4) as i32) as usize as *mut i32;
            for i in 0..cap {
                *t.add(i) = if i < SINGLETON_CAP { *SINGLETON.add(i) } else { 0 };
            }
            if SINGLETON_CAP != 0 {
                tin_free(SINGLETON as usize as i32);
            }
            SINGLETON = t;
            SINGLETON_CAP = cap;
        }
        *SINGLETON.add(site) = h;
    }
}
static mut MOCK_IDS: i32 = 0;

/// A string the host keeps: copied, so Tin may free its own.
fn keep(p: i32) -> i32 {
    new_str(unsafe { bytes_of(p) })
}
fn free_str(p: i32) {
    if p != 0 {
        unsafe { tin_free(p) }
    }
}

/// Handle `h`'s own slot: an agent, or a value A.with made.
#[allow(static_mut_refs)]
fn slot(h: i32) -> &'static mut Agent {
    unsafe {
        if h < 1 || h as usize > COUNT || (*TABLE.add(h as usize - 1)).refs == 0 {
            crate::fatal(b"internal: no such agent")
        }
        &mut *TABLE.add(h as usize - 1)
    }
}
/// The handle of the agent `h` is a value of.
fn root(h: i32) -> i32 {
    let of = slot(h).of;
    if of != 0 { of } else { h }
}
/// The agent behind handle `h`.
fn agent(h: i32) -> &'static mut Agent {
    slot(root(h))
}

/// A new handle for `a` (refs set by the caller).
fn add(a: Agent) -> i32 {
    unsafe {
        if FREE != 0 {
            let h = FREE;
            let slot = &mut *TABLE.add(h as usize - 1);
            FREE = slot.site;
            *slot = a;
            return h;
        }
        if COUNT == CAP {
            let cap = if CAP == 0 { 16 } else { CAP * 2 };
            let size = core::mem::size_of::<Agent>();
            let t = crate::tin_alloc((cap * size) as i32) as usize as *mut Agent;
            if CAP != 0 {
                core::ptr::copy_nonoverlapping(TABLE, t, COUNT);
                tin_free(TABLE as usize as i32);
            }
            TABLE = t;
            CAP = cap;
        }
        *TABLE.add(COUNT) = a;
        COUNT += 1;
        COUNT as i32
    }
}

#[no_mangle]
pub extern "C" fn tin_agent_new(site: i32, model: i32, system: i32, max_turns: i32, max_tokens: i32, on_text: i32, on_call: i32, on_result: i32, singleton: i32) -> i32 {
    unsafe {
        if singleton != 0 && site >= 0 && singleton_of(site as usize) != 0 {
            return singleton_of(site as usize);
        }
        let (model, system) = (keep(model), keep(system));
        let pinned = singleton != 0 && site >= 0;
        let state = agent_init(site, model, system, max_turns, max_tokens);
        let h = add(Agent { site, model, system, max_turns, max_tokens, on_text, on_call, on_result, state, refs: if pinned { -1 } else { 1 }, ..NONE });
        if pinned {
            set_singleton(site as usize, h);
        }
        h
    }
}

/// One more value holds the agent (a copy, as of a closure).
#[no_mangle]
pub extern "C" fn tin_agent_retain(h: i32) -> i32 {
    let a = slot(h);
    if a.refs > 0 {
        a.refs += 1;
    }
    h
}

/// One value fewer holds the agent; the last one frees it: its strings, its state and its conversation.
#[no_mangle]
pub extern "C" fn tin_agent_drop(h: i32) {
    let a = slot(h);
    if a.refs < 0 {
        return;
    }
    a.refs -= 1;
    if a.refs > 0 {
        return;
    }
    let dead = *a;
    unsafe {
        *a = Agent { site: FREE, ..NONE };
        FREE = h;
        if dead.conv != 0 {
            conv_drop(dead.conv);
        }
        if dead.system_fn != 0 {
            sys_drop(dead.system_fn);
        }
    }
    for p in [dead.model, dead.system, dead.opts, dead.state, dead.next, dead.reply] {
        free_str(p);
    }
    if dead.of != 0 {
        tin_agent_drop(dead.of);
    }
}

/// The state of an agent, for the loop written in Tin (src/wasi-agents.ts __tin_run).
#[no_mangle]
pub extern "C" fn tin_agent_state(h: i32) -> i32 {
    agent(h).state
}
#[no_mangle]
pub extern "C" fn tin_agent_set_state(h: i32, state: i32) {
    let a = agent(h);
    let old = a.state;
    a.state = keep(state);
    unsafe { tin_free(old) };
}

/// The state after `step` (a Tin export that returns a new string and leaves its argument alone): the old one is freed.
fn replace_state(a: &mut Agent, step: impl FnOnce(i32) -> i32) {
    let old = a.state;
    a.state = step(old);
    unsafe { tin_free(old) };
}

#[no_mangle]
pub extern "C" fn tin_agent_conv(h: i32) -> i32 {
    agent(h).conv
}
#[no_mangle]
pub extern "C" fn tin_agent_set_conv(h: i32, p: i32) {
    agent(h).conv = p;
}

/// The declaration's request options (thinking, headers, ...): kept for fresh() and put in the state.
#[no_mangle]
pub extern "C" fn tin_agent_opts(h: i32, json: i32) -> i32 {
    let a = agent(h);
    // a declaration reached again sets its options again (each fresh() copy has its own)
    free_str(a.opts);
    a.opts = keep(json);
    let o = a.opts;
    replace_state(a, |s| unsafe { agent_opts(s, o) });
    h
}

/// A.with { ... }: a value of its own for the same agent, holding the options for the first question asked through it
/// (the program drops it once used). It holds one reference to the agent.
#[no_mangle]
pub extern "C" fn tin_agent_with(h: i32, json: i32) -> i32 {
    let of = tin_agent_retain(root(h));
    let next = keep(json);
    add(Agent { of, next, refs: 1, ..NONE })
}

/// A.lastReply(): what the last model call reported, as JSON.
#[no_mangle]
pub extern "C" fn tin_agent_reply(h: i32) -> i32 {
    let a = agent(h);
    if a.reply == 0 { new_str(b"null") } else { keep(a.reply) }
}

/// A.reset(): a new conversation; the counters stay. While a question is being answered it waits for that one to end
/// (the loop holds the conversation).
#[no_mangle]
pub extern "C" fn tin_agent_reset(h: i32) {
    let a = agent(h);
    if a.holder != 0 {
        a.reset_pending = 1;
    } else {
        forget(a);
    }
}

/// A.fresh(): the same agent with a new conversation and its counters at 0 (its own copies of the declaration's
/// strings, so either can be freed first).
#[no_mangle]
pub extern "C" fn tin_agent_fresh(h: i32) -> i32 {
    let a = *agent(h);
    // A.with {...}.fresh(): the options stay with the value
    let held = slot(h).next;
    unsafe {
        let next = if held != 0 { keep(held) } else { 0 };
        let (model, system) = (keep(a.model), keep(a.system));
        let opts = if a.opts != 0 { keep(a.opts) } else { 0 };
        let system_fn = if a.system_fn != 0 { sys_copy(a.system_fn) } else { 0 };
        let fresh = agent_init(a.site, model, system, a.max_turns, a.max_tokens);
        let state = if opts != 0 {
            let s = agent_opts(fresh, opts);
            tin_free(fresh);
            s
        } else {
            fresh
        };
        add(Agent { model, system, opts, state, next, refs: 1, system_fn, site: a.site, max_turns: a.max_turns, max_tokens: a.max_tokens, on_text: a.on_text, on_call: a.on_call, on_result: a.on_result, ..NONE })
    }
}

#[no_mangle]
pub extern "C" fn tin_agent_turns(h: i32) -> i32 {
    agent(h).turns
}
#[no_mangle]
pub extern "C" fn tin_agent_tokens(h: i32) -> i32 {
    agent(h).tokens
}

/// An agent event as src/serve.ts sends it, without the agent's name: 1 text {text}, 2 tool {name, input}, 3 tool_result
/// {name, output, ok}. With `typed`, "type" comes first (a WebSocket message); without, it is an SSE event's data.
#[allow(dead_code)]
pub(crate) fn event_json(kind: i32, a: &[u8], b: &[u8], ok: bool, typed: bool, put: &mut dyn FnMut(&[u8])) {
    match kind {
        1 => {
            put(if typed { b"{\"type\":\"text\",\"text\":\"" } else { b"{\"text\":\"" });
            crate::json_escape(a, put);
            put(b"\"}");
        }
        2 => {
            put(if typed { b"{\"type\":\"tool\",\"name\":\"" } else { b"{\"name\":\"" });
            crate::json_escape(a, put);
            put(b"\",\"input\":");
            put(if b.is_empty() { b"{}" } else { b });
            put(b"}");
        }
        _ => {
            put(if typed { b"{\"type\":\"tool_result\",\"name\":\"" } else { b"{\"name\":\"" });
            crate::json_escape(a, put);
            put(b"\",\"output\":\"");
            crate::json_escape(b, put);
            put(if ok { b"\",\"ok\":true}" } else { b"\",\"ok\":false}" });
        }
    }
}

/// The event name an agent event has in an event stream (src/runtime.ts AgentEvent type).
#[allow(dead_code)]
pub(crate) fn event_name(kind: i32) -> &'static [u8] {
    match kind {
        1 => b"text",
        2 => b"tool",
        _ => b"tool_result",
    }
}

#[no_mangle]
pub extern "C" fn tin_agent_event(kind: i32, a: i32, b: i32, ok: i32) -> i32 {
    unsafe {
        if kind == 0 {
            MOCK_IDS += 1;
            return MOCK_IDS;
        }
        if kind == 4 {
            // an agent's failure: inside a tool it is that tool's error (the panic that follows is caught); else it
            // ends the program as tin run prints it (an error from the host, no Tin frames)
            if !tasks::catching() {
                crate::fatal(bytes_of(a))
            }
            return 0;
        }
        let (kind, h) = (kind & 15, kind >> 4);
        if h < 1 || h as usize > COUNT || (*TABLE.add(h as usize - 1)).refs == 0 {
            return 0;
        }
        let ag = *TABLE.add(h as usize - 1);
        // a handler that waits (sleep, another agent) unwinds through this call; the rewind calls it again, and the
        // handler goes on where it was
        // a WebSocket session of a native server, or an agent endpoint's event stream: every event goes to the client
        // too (src/serve.ts socket() and askEndpoint), before the handlers run
        #[cfg(any(feature = "serve", feature = "abiserve"))]
        if (1..=3).contains(&kind) && !tasks::rewinding() {
            #[cfg(feature = "abiserve")]
            if crate::ws::is_open() {
                crate::ws::event(kind, bytes_of(a), bytes_of(b), ok != 0);
            }
            if crate::sse::is_open() {
                crate::sse::event(kind, bytes_of(a), bytes_of(b), ok != 0);
            }
        }
        match kind {
            1 if ag.on_text != 0 => invoke3(ag.on_text, a, 0, 0),
            2 if ag.on_call != 0 => invoke3(ag.on_call, a, b, 0),
            3 if ag.on_result != 0 => invoke3(ag.on_result, a, b, ok),
            _ => {}
        }
        0
    }
}
