# Starter issues

Small, open pieces of work. Each has a file to start from and a way to check your work. Maintainers file them as
GitHub issues with `node scripts/file-starter-issues.mjs`; labels come from `.github/labels.yml`.

---

## Make the mesh presence test wait for the sample instead of sleeping
labels: good first issue, area:mesh, bug
`tests/mesh-zenoh.test.ts` (the "only the asked peer answers its turn" test) waits `setTimeout(r, 10)` for the fake binding's
subscriber loop to take a presence sample before calling `m.peers()`. Under load the sample can arrive later, and the
test failed once in a full `npm test` run. Replace the sleep with a poll: call `m.peers()` until peer `p` appears,
giving up after 2 s. Another way is to give `fakeZenoh()` a `flush()` to await. The same pattern (`setTimeout(r, 5)`
before reading `f.puts`) appears a few lines above it.
Check: `node --test tests/mesh-zenoh.test.ts` passes, including while `npm test` runs in another shell.

## `tin caps` should show the name a program serves on the mesh
labels: good first issue, area:mesh, area:compiler
`tin caps` shows the `mesh.serve` capability but not *which* name is served (`serveOpen("helper")`), nor whether it is
open (unsigned, cleartext) or signed. It should print e.g.
`mesh.serve tin-helper (open, cleartext)`. When the name is a string literal, the capability report can read it from the
`serve`/`serveOpen` call. Start in `src/caps.ts`.
Check: a caps test on a small `serveOpen("echo")` program, and a note in /ref/mesh.

## Native WebSocket tests flake under machine load
labels: help wanted, area:native, bug
Three tests fail now and then when the machine is busy, and pass when run alone:
- `tests/ws-fanout.test.ts` "1000 clients RSS flat"
- `tests/ws-native-serve.test.ts` "native chat (examples/net/chat.tin)"
- `tests/ws-pingflood.test.ts` (the RSS check)

The RSS ones compare memory against a fixed bound while other processes compete for the CPU. Find out whether
they measure a real leak or just timing, and make them deterministic (e.g. measure after a settle point, or compare
to a baseline taken in the same run). Gotcha: killing a run mid-test can leave native prefork workers (ppid 1) holding
ports like :7812, so kill leftover `/T/tin-*` processes before re-running.

## Docs check-ui: two playground pages depend on timing
labels: good first issue, docs, area:wasm
`npm run docs:build` runs check-ui over every playground example. Two fail now and then when the box is busy: a
parallel-agents example whose output order isn't fixed, and the watchdog example on /ref/robot. Make the expected output
order-independent (sort it, or have the example print in a fixed order) without changing what the example teaches.
Check: `npm run docs:build` is green while `npm run parity:tinc` runs at the same time.

## Turning a mesh `Json` into a number shouldn't need a workaround
labels: help wanted, area:mesh, area:compiler
A std helper that turns a mesh `Json` into a number stays tainted. The taint summary over-approximates, which is the
safe direction, so programs write `parseFloat(j.stringify())` inline instead. Make the summary precise enough that a
numeric conversion helper in std can return an untainted number, and keep refusing a tainted *string*. This must hold
in both the TS checker (`src/taint.ts`) and tinc (`compiler/check.tin`), and `npm run parity:tinc` must stay green.
This touches the security boundary, so open a draft PR early.

## `tin run` startup got slower
labels: help wanted, perf
Compared with the 2026-11-15 runs, `tin run hello.tin` takes about 41% longer to start: the runtime loads 23 modules eagerly, and the
providers pull in the compiler through `tin-models`. Lazy-load the providers so that a program which never calls a
model doesn't load them. Measure `tin run bench/programs/hello/main.tin` wall time (or `node bench/run.mjs --only=hello`)
before and after, on an idle machine. Measured numbers only, with a before/after table in the PR.

## regex and words benchmarks are 3–5× slower than C
labels: help wanted, perf, area:native
In the cross-language bench (bench/results/2026-11-19-darwin-m5-pro.json, tin.ad/docs/bench), native Tin is 4.5× C on
`regex` and 3.2× on `words`. Other programs are within about 1.35× of C. Profile `bench/programs/regex` and
`bench/programs/words`. Hash maps and string handling are the likely costs. Record at load ≤ 8 with an A/A
control under 3%, as bench/README.md describes.

## Mesh: e-stop latency across the LAN isn't measured yet
labels: help wanted, area:mesh
docs/design/mesh.md has e-stop latency on one host (p99 ~31 ms) and Tin↔Tin ask RTT across two machines, but not
e-stop across the LAN. Adapt `bench/mesh/estop.mjs` so the device runs on one machine and the caller on another,
and add the numbers to `bench/mesh/results/` and `docs/design/mesh.md`.
