# Multi-core parallelism for Tin: a design note (nothing here is implemented)

## Today

`spawn` starts a task; `await`, `within` and `stop` manage it. Tasks take turns on one core: they switch only where
a call waits (a model, the network, a timer). On the JavaScript hosts this is stack switching (JSPI); on WASI and
native it is a compile-time lowering (`src/resumable.ts`). Waiting work overlaps; computing work does not. A native
`server` already uses several cores, one request per worker process, each request in a fresh instance.

## What any design has to keep

- **Value semantics.** Assignment and passing copy; nothing mutable is shared. A program cannot tell whether an
  argument was copied to another core, so parallel calls can be invisible to its meaning.
- **Capabilities and approval.** What each function reaches is proved at compile time. A parallel call must reach no
  more than the same call made in place, and `approve` must still be asked by one approver, one question at a time.
- **Taint.** Static, per function; a boundary between instances changes nothing as long as the same values cross it.
- **Determinism.** Replay tapes hand recorded values back in order (model calls by their request). Two cores must
  not make that order depend on scheduling.
- **Hosts.** Node, the browser (workers; shared memory needs cross-origin isolation), WASI (no threads in preview 1 or
  2 as Tin targets them), native (threads are free).

## Options

**A. Separate instances, copied values (shared nothing).** A parallel call runs on another thread in a new instance of
the same module with its own linear memory; arguments are copied in, the result copied out, a panic comes back as the
task's panic. This is what the native server already does per request.
- Fits: value semantics makes the copy unobservable; no change to the allocator, to codegen's ownership rules or to
  the capability proof; a bug cannot corrupt another instance's memory.
- Costs: serialising arguments and results (a deep copy twice), instance start (tens of µs natively), memory per
  worker. Only worth it for work much larger than its data.
- Needs: a rule for what may cross. Closures (their captures are copied) and plain data: yes. Agents (their
  conversation lives in the host), open files, sockets, mesh and robot handles: no, refused at compile time.
- Effects: start with functions the checker proves free of host effects (no model, network, files, `approve`, clock or
  random). Then nothing needs ordering, tapes are unaffected and approval cannot arise. Effects can be allowed later
  by sending host calls back to the main thread, which keeps one approver and one tape.

**B. Threads sharing one memory (WebAssembly threads).** Parallel tasks run in one linear memory.
- Needs a thread-safe allocator, atomic reference counts for shared closures and tasks, atomics in `codegen` (and
  `tinc`), shared memory on every host, cross-origin isolation in the browser, and wasm2c's threads support.
- Value semantics still prevents races in Tin code, but every runtime shortcut that assumes one thread (the free
  lists first) becomes a place where a race corrupts memory. High risk, slower single-threaded allocation, and WASI
  has nothing to run it on.

**C. Compiler-chosen data parallelism** (`map` over a pure function split across cores). The narrowest form of A, with
no new syntax, but the programmer cannot say what to run in parallel, and the speed of a line depends on an analysis.

## Recommendation

**A, in its narrowest useful form**, as an explicit combinator rather than a change to `spawn`:

```
let sizes = parallel(chunks, (c) => count(c))   // a T[] in, a U[] out, in order
```

- The function must be effect-free by the checker's existing reachability analysis; otherwise it is a compile error
  naming the call that has the effect.
- Results come back in input order; a panic in any item panics the caller with the first panic in input order, so
  the outcome does not depend on scheduling.
- Where there are no threads (WASI, a browser without isolation, one core) it runs in a loop: same output.
- Native first (a pool of threads, one wasm2c instance each, reused with a memory reset), then Node workers.

## Cost and risks

- Estimated work: the effect check and the combinator in both compilers (small), a value codec between instances
  (the typed JSON the host already uses is correct but slow; a binary copy of Tin values is the real work), the native
  pool, then Node. Weeks, not days.
- Risks: copying can cost more than the work saves (document it, measure it, do not parallelise silently); peak
  memory grows with workers; recursion depth and memory limits differ per worker thread and must match the main one.
- Not covered, deliberately: shared mutable state, channels, parallel agents. Concurrent agents already overlap while
  they wait, which is where their time goes.

## Before building it

Measure a hand-written native prototype (threads, one instance each) on two bench programs split into chunks, to see
the copy and start-up cost against the speed-up. No gain is claimed here.
