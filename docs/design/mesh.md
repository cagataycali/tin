# Mesh networking

`import "std/mesh"` lets a Tin program find other agents and robots on a network, ask them, publish and subscribe, and
stop robots. This page records the decisions and the measurements. The API is in `std/mesh.tin` and at
https://tin.ad/docs/ref/mesh.

## 0. Goals

1. A Tin agent is a mesh peer that tiny-tech and devduck agents can find and ask over Zenoh.
   On macOS and Linux it can also receive questions and one-way notifications over Bluetooth Messaging.
2. Tin can drive strands-robots devices (observe, act, e-stop) with their v1 envelope, signed or not, as typed robots
   (`world: mesh`), and a Tin robot is a strands-robots device (`mesh: "tenant/id"`) their own client drives.
3. Mesh input is untrusted by construction.
4. Tests and replays need no network.

## 1. Surface

`peers`, `ask` / `askWithin`, `publish` / `subscribe`, `serve` / `serveOpen` with `Served.next` / `reply` / `refuse`,
`discover(tenant, selector)`, and for robots `devices`, `observe`, `describe`, `act`, `events`, `estop`. Serving is a
loop in the program; `Pilot.serve("pilot")` (the prelude, compiled only when used: `std/mesh` is compiled whole into a
native program, which may have no agent runtime) is that loop with an agent answering. An `agent X { mesh: … }` field
is not built: serving blocks, like `arm.serve()`, and a field would need a hidden task that keeps the program alive.

Robots are part of the language, not only of `std/mesh` (spec 12.5):

- `robot Far = so101 { world: mesh, device: "lab-b/arm2" }` (or `Arm(world: mesh("lab-b/arm2"))`) is a typed robot
  whose body is a device: the prelude (`ROBOT_MESHWORLD_PRELUDE` in `src/robot-prelude.ts`, the same on every host, native
  included) sends `act` with a heartbeat every 100 ms while a step lasts, reads the
  device's refusals and e-stop as the robot's own, and subscribes to its state and events for `arm.events()`.
- `robot Arm = so101 { mesh: "lab/arm1", skills: [wave] }` serves the robot (`src/mesh-device.ts`; natively the same in
  `src/native/mesh_strands.c`, mesh_mount and mesh_emit as operations 12 and 13): presence and holder
  liveliness, the record on its manifest key, a queryable per rpc (`describe`, `observe`, `act`, `hold`, `stop`,
  `estop`, `resume`, `lockout`, `skill`, `skill_status`), state and events on their keys, and the tenant e-stop with
  strands' selectors. The host answers reads and stops; the program answers moves, through its gate, while it serves.
  Each query is finalized after its reply: strands' client gathers every reply until the query ends.
- One peer on both fabrics: without a mesh identity a program's strands peer id is its id on the agents' fabric
  (`tin-<host>-<6 hex>`); with one it is `<cert>.<16 hex>`, which strands requires its signer to own. The program holds
  strands-robots' `@peer` liveliness token in each tenant it talks to, so a device's watchdog sees it leave as it sees
  a strands Mesh close. `tin run` and native executables do the same.

## 2. Capabilities

Mesh calls need `mesh`; serving needs `mesh.serve`; `mesh.act` needs `robot.move`. `tin caps` shows them, and a
`server` gets them only when granted. `tin caps` does not yet show the served name or whether it is open or signed.

## 3. Taint

Peer lists, answers, samples, private texts, agent messages and device observations come from other machines. Without `approve` they
cannot choose an extern call, a program to run, a fetch URL, a file path, a publish key or a robot pose. A model's reply
or a tool parameter cannot choose a `mesh.act` pose either. The TypeScript compiler and `tinc` give the same
diagnostics (`examples/mesh/*.fails.tin`).

## 4. Trust

- **`radio.serve()` checks device IDs.** The [Bluetooth inbox](mesh-bluetooth.md) takes questions
  and one-way notifications from IDs in `TIN_MESH_BLUETOOTH_ALLOW`. The caller's address is
  `from`. The certificate field `by` stays empty. A device receipt alone says nothing about admission.
- **`serve(name)` answers signed asks only.** Identities are in strands-robots' format: an X.509 certificate from a mesh
  CA (CN = name), ECDSA P-256 over canonical JSON, in `~/.tin/mesh/identity`. `tin mesh ca`, `tin mesh cert NAME` and
  `tin mesh whoami` manage them. A signer owns only the ids `tin-<cert name>.…`. Replies are signed, and a caller drops
  forged ones.
- **Freshness.** An envelope more than 30 s off the receiver's clock is refused, and so is a repeat. A restart forgets
  what it has seen, so a captured request can be replayed within 30 s of being sent.
- **`serveOpen(name)` answers unsigned asks,** which is the only way tiny-tech and devduck can ask today. It needs
  `TIN_MESH_TRUSTED=1` at run time. While serving open, the program's own `ask` and `publish` are refused.
- **What this does not stop.** An unguarded tool with side effects, on an agent the program hands an ask to, can be
  triggered by that ask. Put side effects in `guarded tool fn`.
- **Signed is not private.** The wire is cleartext.
- **E-stop** is never refused or rate limited. A stop only halts. Resuming needs a person.

## 5. Limits

Per served agent: a shared bucket for unsigned asks (30 a minute), one per sender or certificate (20 a minute), 4 asks
in flight, and a 120 s answer deadline that frees the slot. Repeats of a (sender, turn) are dropped, and a turn id
that is already open is refused. Asks past
`TIN_MESH_MAX_HOPS` (default 1) are refused. `TIN_MESH_UNSIGNED_PER_MIN`, `TIN_MESH_PER_PEER_PER_MIN` and
`TIN_MESH_ANSWER_MS` change the limits; raising them on an open agent raises exposure. `publish` and `subscribe` refuse
the reserved key roots (`tiny`, `devduck`, `strands`, `tin`).

## 6. Wire

No new protocol.

| fabric | scouting group | keys |
|---|---|---|
| tiny / devduck | 224.0.0.224:7446 | `{ns}/presence`, `{ns}/cmd`, `{ns}/broadcast`, `{ns}/response` |
| strands-robots | 224.0.0.224:7447 | `strands/{tenant}/…`: manifest and rpc queryables, liveliness, `@estop` |

A Zenoh session scouts one group, so each fabric gets its own session, opened on first use. E-stop is published at
real-time priority, unbatched, and blocks rather than drops under congestion.

## 7. Hosts

[Bluetooth Messaging](mesh-bluetooth.md) can run alongside Zenoh in a native macOS or Linux program.
A Bluetooth address and a Bluetooth topic select only that transport. Robot operations stay on Zenoh.

| host | transport |
|---|---|
| Node CLI, including `tin run`, `tin test` and the REPL | `@diskette/dialtone` 0.9.0 (Zenoh 1.10.1) |
| Node CLI, `tin serve` | the same, one host for every request of the server (`src/serve.ts`) |
| tests, tapes, embedding | `memMesh` in process, replay or a [custom host](../HOST-API.md#mesh-transports) |
| `--native` and the native CLI | zenoh-c 1.10.1 and Mbed TLS, plus Bluetooth Messaging on macOS and Linux when built with `TIN_MESH_BLUETOOTH=1` |
| `--native`, a `server`; `tinc serve` | the same, in one mesh process per server (§8) |
| `--target wasi` | not built; a build error says why |
| browser | not built |

dialtone is not a dependency of Tin. It has one maintainer, no licence field and no linux-arm64 build, and it is native
code outside Tin's capabilities. Tin loads it only from `TIN_MESH_DIALTONE` or `~/.tin/mesh`, never from a project
folder. The language depends only on the `MeshHost` interface (`src/mesh-host.ts`).

A native executable links zenoh-c, the release build of the Zenoh the Node binding wraps: it scouts, gossips and
listens as the other peers do, so two executables find each other with no router. zenoh-pico is far smaller (403 KB;
the zenoh-c programs here are 11.8 MB), but its peer mode takes one listen endpoint, answers no scout and does not
gossip, so two executables would not find each other. zenoh-c is downloaded at a pinned SHA-256
(`sh scripts/install-native.sh zenoh`) and linked only into programs that import std/mesh. Tested by running on macOS
arm64. `--cross linux-x64` and `linux-arm64` link; those executables, a build on Linux and macOS x64 are untested.

Signatures are `src/mesh-identity.ts` written in C (`mesh_identity.c`). Native refuses a little more: a signing key
that is not P-256, a signed envelope with a lone surrogate or a `__proto__` member, bytes after a certificate. Its
limits: a message over 4 MiB is dropped, a streamed answer ends at 16 MiB, a subscription keeps its newest 1024 samples
or 16 MiB, a program has 256 subscriptions at once (a server's ended requests give theirs back), `devices` lists 256,
and JSON nested past 64 levels is refused.

`TIN_MESH_SCOUTING=off` turns multicast and gossip off, and `TIN_MESH_LISTEN` names the endpoints to listen on
(both hosts), `TIN_MESH_STRANDS_CONNECT` and `TIN_MESH_STRANDS_LISTEN` the strands fabric's. With scouting off nothing
else is listened on.

## 8. A server is one peer

Under `tin serve` every request of a server runs on a fresh instance, and all of them share the server's one `MeshHost`:
one Zenoh session, one id and heartbeat, one served name and its gate. A request may serve (`Helper.serve("helper")`
holds its request open while it answers), ask, read peers, publish, subscribe, read devices and stop them. `serveOpen`
holds for the whole server: once a request serves open, no request may ask or publish.

A native server answers requests on fresh instances in a pool of long-lived worker processes (a process per connection
when it has `ws` handler routes). It keeps the same model with one mesh process (`src/native/mesh_ipc.c`): the
supervisor forks it before its workers, it alone opens Zenoh sessions, and every other process of the server (workers,
request children, the WebSocket hub) reaches it over a unix socket in a private directory. What goes over the socket is
the operations of `mesh.c` with their arguments; the mesh process runs them as a program's own calls and sends each
answer back when it has one. So signed-only admission, the gate, the no-relay rule, the key rules and the e-stop's QoS
are where they are in a program, and a request has no session of its own to go around them. When a request ends, its
subscriptions go and its waits that would take something (an answer, a sample, a served ask) are dropped. A request's
reader thread applies an e-stop to a robot that request serves in a MuJoCo world at once, as Zenoh's threads do in a
program. If the mesh process dies, the supervisor starts another within a second; what it served is gone. A robot served
from a request stays on the mesh after that request ends, as under `tin serve`, so a later request cannot serve it again
until the server restarts.

Considered and not chosen:

- **A session per request or per worker.** A server would be several peers with as many ids: a served name collides
  with itself (`tin-<cert>.<name>` from each worker), presence comes and goes with the workers, and each new session
  must hear a peer's heartbeat (every 5 s) before its first ask reaches it (4.2 s at p50 below).
- **A server that does not fork when it uses the mesh.** One process answering one request at a time loses the pool
  (requests side by side, a crash in C ends one request; 40 instead of 175 requests a second below) to save a hop of
  about 20 µs; threads would need the host's per-request state made per thread.
- **The supervisor holding the session.** It forks workers all the time, and a fork of a process with Zenoh's threads
  copies their locks and sockets into every worker.

Measured on one machine over loopback (`bench/mesh/server.mjs`, `bench/mesh/results/server-loopback-2026-12-12.json`;
a native helper serves `helper`, a native server asks it once per HTTP request; percentiles nearest-rank):

| what | n | p50 | p90 | p99 |
|---|---|---|---|---|
| a request that does not use the mesh | 1,000 | 0.11 ms | 0.18 ms | 0.35 ms |
| a request that publishes (a round trip to the mesh process, nothing on the network) | 1,000 | 0.13 ms | 0.20 ms | 0.41 ms |
| a request that asks the helper | 1,000 | 0.27 ms | 0.39 ms | 1.4 ms |
| the same ask from a program's own session, no HTTP | 1,000 | 0.13 ms | 0.21 ms | 1.5 ms |
| asks 4 at a time (6,540 requests a second) | 4,000 | 0.44 ms | 1.4 ms | 3.0 ms |
| a new session's first ask (a session per request), started anywhere in the helper's heartbeat | 10 | 4.2 s | 4.8 s | 4.9 s |
| a route's e-stop until a subscriber on the device's side has it, 8 requests waiting on the mesh | 200 | 0.20 ms | 0.26 ms | 0.50 ms (none lost) |
| requests that take 20 ms of their own, 4 at a time: the pool / one process, one at a time | 400 | 22.6 / 89.0 ms (175 / 40 a second) | | |

The mesh process held 6–8 MiB resident across runs, the supervisor 5–7 MiB and each idle worker 0.4–2.2 MiB (ps rss on
macOS, which varies with what the system keeps resident). In `tests/mesh-native-server.test.ts` a server is one id
across 240 asks on four workers under all three hosts.

## Measurements (2026-11-18)

Percentiles are nearest-rank. One machine unless stated.

| what | n | result |
|---|---|---|
| strands observe, unsigned / signed over mTLS | 100 | p50 0.24 / 0.55 ms, p99 0.40 / 1.5 ms |
| Tin to Tin ask, loopback | 200 | all answered, p50 0.36 ms, p90 0.53 ms, p99 2.0 ms |
| e-stop under load (`bench/mesh/estop.mjs`) | 1,000 per arm | 3,000 of 3,000 landed; p50 0.55 ms; p99 30.6 ms with real-time QoS, 35.0 ms with default QoS, 33.3 ms for a second identical real-time arm |
| Tin to Tin ask across a LAN (mock model, one side on Wi-Fi) | 200–400 per run | p50 12.3–13.6 ms, p90 17–24 ms, p99 27–50 ms on quiet runs and 102–115 ms when Wi-Fi power saving held frames |

The e-stop QoS made no measurable difference on one host: the gap between arms is within the noise between two identical
arms. The raw numbers are in `bench/mesh/results/`. E-stop latency across a LAN is not measured. To measure ask round
trips between two machines, run `bench/mesh/two-machine/serve.tin` on one and `rtt.tin` on the other.
