# 8. Capabilities

A *capability* is something a program can do to the world outside its own memory. The compiler
computes, for `main`, every test, every tool and every agent, the exact set of capabilities it can
reach, and enforces three rules on that set. The analysis is in `src/caps.ts`.

## 8.1 Why the analysis is exact

Tool parameters are plain data ([7.1](07-agents.md#71-tool-functions)), and Tin has no global
mutable state and no reflection. So the only code a function can run is code its body names:
direct calls, function values and lambdas it creates, agents it creates or names (and through
them, their tools). Reachability over the compiled program is therefore an upper bound that the
program cannot escape, not a heuristic. A function value counts as reaching every function of its
type that the program uses as a value.

## 8.2 The capabilities

Each host operation the runtime offers has one capability; everything else is pure.

| Capability | Reached by |
|---|---|
| `output` | `print`, `write`, `eprint` |
| `input` | `input` |
| `net.fetch` | `fetch`, `http`, `wsConnect` |
| `net.connect` | `tcpConnect`, `UdpSocket.sendTo`, `resolve` |
| `net.listen` | `tcpListen`, `udpBind`, a `server` |
| `fs.read` | `readFile`, `readBytes`, `listDir`, `exists`, `isDir`, `stat` |
| `fs.write` | `writeFile`, `writeBytes`, `appendBytes`, `mkdir`, `remove`, `rename`, `tempDir`, opening a database |
| `proc` | `exec`, `execInherit`, `ExecCommand` |
| `env` | `env`, `args` |
| `exit` | `exit` |
| `clock` | `now`, `sleep` |
| `random` | `random`, `randomBytes` |
| `db` | SQL statements (`std/sqlite`) |
| `model` | asking an agent or a voice agent |
| `mesh`, `mesh.serve` | `std/mesh`: asking peers, publishing, serving |
| `robot.move` | moving a robot (the simulated world's step, or a mesh actuator) |
| `js` | calling an `extern fn` answered by JavaScript, Python or an MCP server |
| `tools` | an `extern fn` of action code ([7.7](07-agents.md#77-code-as-action)) |
| `spawn` | starting a task |
| `mic`, `speaker` | audio input and output |

An agent with provider-run tools also has the capabilities those give the model, in its
declaration or in `A.with { ... }` (which counts for the function that says it): `webSearch`,
`webFetch`, `fileSearch` and `mcpServers` are `net.fetch`; `codeExecution` and `container` are
`code`; `advisor` and `imageGeneration` are `model`. A raw `body:` that carries a tool list (or is
computed at run time), and a `toolFields` entry that changes a tool's `type`, count as both
`net.fetch` and `code`. `tin caps` additionally lists, for `main`, the literal environment
variable names it may read and the literal hosts and ports it may connect to or listen on (`*` for a
part computed at run time); files compiled in with `embed(...)` are listed with their hash and need
no capability.

## 8.3 `tin caps`

`tin caps file.tin` prints the analysis; `tin caps file.tin --reach name` lists every agent and
function that can reach `name`. For this program:

```tin
/// Move money. Cannot be undone.
guarded tool fn wire(to: string, cents: int): string => "sent {cents} to {to}"
/// Read the balance.
tool fn balance(): int => 4200
/// Read a Wikipedia article.
tool fn page(title: string): string => fetch("https://en.wikipedia.org/wiki/{encodeUri(title)}").or("unreachable")
agent Teller { model: "mock", tools: [balance, wire] }
agent Browser { model: "mock", tools: [page] }
agent Manager { model: "mock", tools: [Teller, Browser] }
fn main() {
  print(Manager("hello"))
  print(env("HOME"))
}
```

the report is:

```text
agent Teller
  tools:           balance, wire (guarded)
  can call freely: balance
  needs approval:  wire  (pre-approve: TIN_APPROVE=wire)
  capabilities:    model

agent Browser
  tools:           page
  can call freely: page
  needs approval:  nothing
  capabilities:    model, net.fetch

agent Manager
  tools:           Teller (agent), Browser (agent)
  can call freely: balance, page
  needs approval:  wire  (pre-approve: TIN_APPROVE=wire)
  capabilities:    model, net.fetch

tools
  wire     guarded  pure
  balance  free     pure
  page     free     net.fetch

main
  capabilities:    env, model, net.fetch, output
  env:             HOME
```

A sub-agent's tools and capabilities count toward every agent that can reach it (`Manager` above).
The report is a property of the source: the same file gives the same report on every host.

## 8.4 Rule 1: guarded code needs approval

No path from `main`, a test, an unguarded tool or an `on` handler may reach a `guarded` function
except through an agent offering it or an `approve` ([7.6](07-agents.md#76-guarded-functions-and-approval)).
Code reachable only from inside an approved guarded tool is not a root, so it may call guarded
functions freely.

Approval at run time comes from the person: a `y` at the terminal, `--yes`, or `TIN_APPROVE` in the user's own
environment. A `.env` or `.env.local` file in the current folder belongs to the project and cannot give it:
`TIN_APPROVE` there is ignored, with a line on stderr that says so.

## 8.5 Rule 2: outside code from a model needs approval

JavaScript, Python and MCP servers can do anything on the machine. So no tool a model can call
freely, and no `on` handler of an agent (which runs with model-controlled input), may reach an
`extern fn`. The fix the compiler offers is to mark the tool `guarded`.

```tin-error
// error: (an extern fn), which can do anything on this machine, without anyone approving it
import js "node:child_process" {
  extern fn execSync(command: string): string
}
/// List the files.
tool fn files(): string => execSync("ls")
agent Helper { model: "mock", tools: [files] }
fn main() { print(Helper("what is here?")) }
```

```tin
import js "node:child_process" {
  extern fn execSync(command: string): string
}
/// List the files (a person approves each call).
guarded tool fn files(): string => execSync("ls")
agent Helper { model: "mock", tools: [files] }
fn main() { print(Helper("what is here?")) }
```

## 8.6 Rule 3: a server's grants are a ceiling

A `server` declares `grants [...]`: the most its handlers, its exposed agents and its MCP-served
tools may reach, including what the API does for their models ([chapter 12](12-servers-robots.md)). Reaching a capability that is not granted is
an error with a fix that adds the grant. The grant names:

| Grant | Allows |
|---|---|
| `net.listen` or `net.listen(port)` | answering requests; required for every server |
| `net.connect` | TCP connections |
| `net.fetch` | outside HTTP calls (`fetch`) |
| `model` | calling a model; required when an agent has an endpoint |
| `env` | reading environment variables |
| `fs.read`, `fs.write` | files |
| `proc` | running programs |
| `db` | SQL |
| `code` | a model running code at the API (`serverTools: codeExecution`, `container`) |
| `js`, `py`, `mcp` | outside code |
| `mesh` | the LAN mesh |

`output`, `clock`, `random` and `spawn` need no grant. `input`, `mic`, `speaker` and `exit` may not
be reached from a server at all: they have no meaning per request.

```tin-error
// error: needs 'net.fetch', which server 'Api' does not grant
server Api grants [net.listen(8080)] {
  get "/proxy" (req) => fetch("https://example.com").or("down")
}
fn main() {}
```

## 8.7 Rule 4: a fn's or an agent's grants

`grants [...]` after a fn's signature, or after an agent's name, is the most that fn (with everything it calls) or
that agent's tools may reach. The names are the server's, plus `input`, `exit`, `mic`, `speaker` and `robot`;
`output`, `clock`, `random` and `spawn` need none. Reaching a capability that is not listed is an error with a fix that
adds it. An agent among a granted agent's tools needs `model`; the agent's own model calls are its.

A grant may name what it allows, with plain strings: paths for `fs.read` and `fs.write` (a file, or a folder and all
under it, relative to where the program runs or absolute), hosts for `net.fetch` (`*.example.com` is its subdomains;
`host:port` that port only) and `net.connect` (`host` or `host:port`), ports for `net.listen`, programs for `proc` (as
`exec` is given them) and variable names for `env`. These are checked at run time, before the host is asked: a call
outside them is an `Err` (`env` reads `""`), never a reach. Paths are compared absolute with links and `..` resolved
where the host can say; where it cannot (WASI), a path through a link is refused. Code inside two grants is held to
both: grants nest and narrow. A task spawned inside a grant starts inside it, and a tool a granted agent calls runs
inside the agent's grants. A program holds at most 31 grants that name things. A server's grants name whole
capabilities (and `net.listen`'s port) only.

On macOS, `fn main()`'s grants are also held by the OS (Seatbelt). A native build locks its whole process to them as
it starts; `tin run` starts each program under them. Files are then read only in the system's folders, the install of
each program `proc` names and the paths granted, and written only in those granted; no program starts without `proc`
(or `js`, `py`, `mcp`); nothing on the network is reached without a grant that reaches it, and nothing listens without
`net.listen`. With outside code, the mesh, robots or audio granted, the file rules are left to Tin's own check.

```tin
fn load(name: string): string grants [fs.read("notes/")] {
  match readFile("notes/{name}.txt") {
    Ok(text) => text
    Err(why) => why
  }
}
fn main() { print(load("../secret")) }
```

```tin-error
// error: fn tidy reaches 'fs.write', which its grants do not list
fn tidy(): string grants [fs.read("notes/")] {
  let _ = remove("notes/old.txt")
  "done"
}
fn main() { print(tidy()) }
```

## 8.8 Test-only capabilities

`fakeClock` and `advanceClock` replace the clock, so a program that reaches them from `main` or a
tool would make every timestamp and timeout wrong. They may be reached only from `test` blocks.

```tin-error
// error: fakeClock is for tests
fn main() { fakeClock(0.0) }
```
