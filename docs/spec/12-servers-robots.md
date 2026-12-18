# 12. Servers and robots

## 12.1 Servers

A program may declare one `server`: HTTP and WebSocket routes, and endpoints for its agents and
tools. `tin serve file.tin` runs it (on 127.0.0.1 unless `--host` is given); `tin deploy` builds it
for a hosting target. A program with a server needs no `main`. The grammar is in
[2.5](02-grammar.md#25-servers-and-robots); the checks are in `src/server-check.ts`.

```tin
type Point = { x: int, y: int }
server Api grants [net.listen(8080), fs.read] {
  get "/" => "hello"
  get "/hello/:name" (req) => "hi {req.params["name"]}"
  get "/point" => Point { x: 1, y: 2 }
  post "/echo" (req) { respond(201, req.body) }
  get "/assets/*file" (req) => staticFile("public", req.params["file"])
}
```

**Routes.** `get`, `post`, `put`, `patch` and `delete` take a path and a handler. The path is a plain
string starting with `/`; a segment `:name` is a parameter, and a final `*name` takes the rest of the
path (one or more segments). A name appears once per path. The handler's one optional parameter is
the request, of the prelude type `Request` (`method`, `path`, `params`, `query`, `headers`, `body`,
`bodyBytes`), written without a type. A handler that returns a `string` answers `200 text/plain`; a
`Response` (built with `respond`, `respondBytes`, `staticFile`, `Response.setCookie`) chooses status,
headers and body; any other data value answers JSON. Paths the platform answers itself (`/agents/...`,
`/mcp`, `/healthz`, `/.well-known/...`) are reserved.

**Fields.** `agents: [A, B]` chooses which top-level agents get an endpoint (`/agents/<Name>`; all of
them by default); `tools: [t]` the tool fns served over MCP at `/mcp`; `telemetry: {...}` the
OpenTelemetry settings. Entries are separated by line breaks or `;`.

**Grants.** `grants [...]` is the ceiling of what handlers, endpoint agents and served tools may
reach ([8.6](08-capabilities.md#86-rule-3-a-servers-grants-are-a-ceiling)). `net.listen` is required;
`net.listen(port)` fixes the port (1 to 65535). An agent with an endpoint needs `model`.

**Request taint.** Everything in a `Request` came from the client: the request rules of
[chapter 9](09-taint.md) apply to every handler.

```tin-error
// error: server 'Api' listens, so it must grant net.listen
server Api { get "/" => "hi" }
```

```tin-error
// error: is answered by the server itself
server Api grants [net.listen] { get "/agents/x" => "no" }
```

```tin-error
// error: a program has one server
server A grants [net.listen] { get "/" => "a" }
server B grants [net.listen] { get "/" => "b" }
```

```tin-error
// error: would read from stdin (there is no terminal behind a request)
server Api grants [net.listen] { get "/" (req) => input("? ") }
```

```tin-error
// error: needs 'model', which server 'Api' does not grant
agent Support { model: "mock" }
server Api grants [net.listen] { get "/" => "x" }
```

## 12.2 WebSockets

`ws "/path" = Agent` answers a WebSocket with a (voice) agent; that path takes no parameters.
`ws "/path" { ... }` declares handlers and options for a WebSocket route:

| Entry | Meaning |
|---|---|
| `open(c): T => ...` | a client connected; returns the connection's data of type `T` (optional) |
| `message(c, m, s: inout T) { ... }` | a message `m: WsMessage` (`WsText(string)` or `WsBinary(Bytes)`); `s` changes the connection's data in place |
| `close(c, code, reason, s: T) => ...` | the connection closed; `s` is the data, read-only |
| `maxMessage: n`, `maxBuffered: n` | byte limits (1 to 2^30) |
| `onSlow: drop` or `onSlow: close` | for a client whose send queue is full: skip the message, or close with 1013 |
| `idle: 120s` | close a connection silent this long (at least `1s`) |

`message` is required. `c` is a `WsPeer` (`id`, `path`, `params`, `query`, `headers`; `send`,
`sendBytes`, `close`, `subscribe`, `publish`, `buffered`, `param`); positional parameters are written
without types, and only the data parameter has one. The data type of `message` and `close` must be
the type `open` returns. Every message and everything about the peer is client input.

```tin
type Room = { n: int }
server Chat grants [net.listen] {
  ws "/room/:id" {
    maxMessage: 65536
    onSlow: drop
    idle: 120s
    open(c): Room => Room { n: 0 }
    message(c, m, s: inout Room) {
      s.n += 1
      c.publish(c.param("id"), m)
    }
    close(c, code, reason, s: Room) => print("bye after {s.n} messages")
  }
}
```

## 12.3 Robots

`robot Name = model { settings }` declares a robot type from the registry (`src/robots.ts`): `so101`,
`so100`, `panda`, `ur5e`, `unitree_go2`, `unitree_g1`, `stretch3` (and their aliases). The settings:

| Setting | Meaning |
|---|---|
| `world: kin` | the built-in kinematic simulation (the default; no hardware) |
| `world: mujoco` (with `scene: "..."`) | MuJoCo physics, optionally in a named scene |
| `world: py` | strands_robots in a Python process |
| `world: feetech` with `port: "/dev/..."` (or `"emulator"`) and `calibration: "..."` | a real SO-101 arm on a serial bus |
| `world: mesh` with `device: "tenant/id"` | a strands-robots device on another machine (12.5) |
| `mesh: "tenant/id"` | this robot, served on the mesh as a strands-robots device (12.5) |
| `skills: [f, g]` | policies the robot runs by name, each a `fn f(): Policy` |

`Name()` makes a robot value; `Name(world: mesh("tenant/id"))` (or `kin`, `mujoco`, `py`) chooses its world
where it is made. Its joints are named by the model (`arm.jointNames()`); a `Pose` gives targets by joint name,
and units are checked (`20deg`, `1s`, `50Hz`). Rates and limits go on the robot and the run, not on the
declaration: `arm.safe(...)`, `arm.run(policy, 2s, 50Hz)`, `arm.reach(...)`, `arm.act(...)`, `arm.observe()`,
`arm.fk(...)`, `arm.ik(...)`, `arm.estop()`. Moving a robot is the capability `robot.move`.

A robot is a resource ([6.6](06-values.md)): a copy is the same robot, so a robot given to a task, a closure or
an agent's verbs is the one the program holds. It never crosses the agent boundary as data.

```tin
robot Arm = so101
fn main() {
  var arm = Arm()
  let reach = sequence([
    step(Pose { shoulder_lift: 20deg, elbow_flex: 40deg }, 1s),
    step(Pose { gripper: 0rad }, 300ms),
  ])
  let r = arm.run(reach, 2s, 50Hz)
  print("{arm.jointNames()} {r.steps} steps")
}
```

```tin-error
// error: unknown robot 'r2d2'
robot Arm = r2d2
fn main() {}
```

```tin-error
// error: 'hz' is not a robot field
robot Arm = so101 { hz: 50Hz }
fn main() {}
```

**Events.** `arm.events()` is a `Stream<RobotEvent>`: `RobotState(Observation)` each time it moved on,
`RobotEStop { engaged, by }`, `RobotFault { reason }` and `RobotRun { started, what }`. A robot on the mesh reports
its device's own; `for ev in arm.events()` waits for each, `events.within(100ms)` for one.

## 12.4 Robots and agents

A model moves a robot through its verbs, never as data. The verbs are tools: `robot_observe` (each joint, its
range and speed, what the robot runs by name), `robot_reach` (joint targets in radians over some seconds),
`robot_hold`, `robot_run` (a skill or a lent policy, by name) and `robot_estop`. Nothing resumes or calibrates a
robot but a person.

- `arm.ask(Agent, goal, policies: [...])` lends them to the agent for one question, with `policies` it may run as
  `p0`, `p1`, ... besides the robot's skills. The person approves moving the robot once, before the agent starts.
- `agent Pilot { tools: [Arm.verbs] }` lists them for good: they act on the robot lent to the agent (`arm.ask`),
  else on the one the program opened last.
- `arm.drive(Agent, goal, turns)` asks for one command a turn instead (a typed `RobotCommand`).

Every move passes the safety gate as an agent's: outside a joint's range or safe bounds, faster than it may go, a
joint it lacks or a validator's no is refused, never clipped, and the agent is told why. `robot_run` asks the
person for each run; a run is the program's own policy, chosen by name. A model's reply reaching a pose any
other way is a taint error ([chapter 9](09-taint.md)).

```tin
fn wave(): Policy => sequence([step(Pose { shoulder_pan: 20deg }, 300ms), step(Pose { shoulder_pan: 0deg }, 300ms)])
robot Arm = so101 { skills: [wave] }
agent Pilot { model: "mock" }
fn main() {
  var arm = Arm()
  print(arm.ask(Pilot, "wave, then hold"))
}
```

```tin-error
// error: unknown tool 'Bot.verbs'
robot Arm = so101
agent Pilot { model: "mock", tools: [Bot.verbs] }
fn main() { print(Pilot("go")) }
```

## 12.5 Robots on the mesh

The mesh speaks strands-robots' device protocol ([the mesh](../design/mesh.md)), both ways.

**A device on another machine.** `robot Far = so101 { world: mesh, device: "lab-b/arm2" }`, or
`Arm(world: mesh("lab-b/arm2"))`, is a typed robot whose body is that device: every move passes this program's gate,
then the device's own gate, watchdog and e-stop latch. Opening it checks its joints against the model and asks the
operator, as real hardware does. An e-stop the device reports latches this robot; `arm.estop()` reaches the device
at once (its rpc and the tenant e-stop), and `arm.resume()` needs a person's yes.

**A robot served from here.** `robot Arm = so101 { mesh: "lab/arm1", skills: [wave] }` makes the robot a
device peers discover, observe and stop, with the record, state, events and rpcs strands-robots' own client reads.
An e-stop from the mesh latches the robot at its next step, before the program hears of it. Peers' moves (`act`,
`hold`, `skill`, `resume`) are answered while the program serves, `arm.serve()` or `arm.serveFor(d)`, each through
the robot's gate, which refuses what it would clip; while the program moves the robot itself they are refused as
busy, and a peer's `stop` ends the program's run. A resume names who approves it, and a person here says yes. A
served robot runs on the wall clock; real hardware asks the operator before it is served, and is served
observe-only on a mesh that cannot prove who asks (no mesh identity and not `TIN_MESH_TRUSTED=1`).

```tin
robot Arm = so101 { mesh: "lab/arm1" }
fn main() {
  var arm = Arm()
  arm.serveFor(10ms)
}
```

**Remote policies.** `lerobot("zenoh://host:7447/<deployment>")` is a LeRobot policy server's deployment, run
through strands_robots and LeRobot's own client, for a robot in `world: py`; `?cameras=wrist:640x480` adds the scene
cameras the checkpoint looks through. Its actions are refused by the gate like an agent's, a move faster than a joint
may go included.

`std/mesh` has the rest: `mesh.events(tenant, device)` (a device's state and events as a `Stream`),
`mesh.discover(tenant, selector)`, `mesh.devices` and `mesh.estop`; `Pilot.serve("pilot")` answers asks from the mesh
with an agent ([7.3](07-agents.md)).
