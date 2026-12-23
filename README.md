<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.svg"><img src="assets/readme/hero-light.svg" alt="Tin" width="560"></picture></p>

Tin is a programming language for agents and the robots they move.

An agent is part of the code. The compiler checks what it can touch before the program runs.
Tin is at 0.1.0. The language can still change. See the [roadmap](ROADMAP.md) and [known limits](SECURITY.md#known-gaps).

## Install

For macOS or Linux, with a C compiler. `tin` is one native binary.

```sh
curl -fsSL https://tin.ad/install.sh | bash
```

To build from a checkout, you need a C compiler, `gzip` and either `sha256sum` or `shasum`.
The build checks that the compiler can reproduce itself byte for byte.

```sh
sh bootstrap.sh
export PATH="$PWD/build:$PATH"
tin run examples/01-hello.tin
```

For HTTPS in the source build, run `sh scripts/install-native.sh tls` before bootstrapping.
See [how to verify the compiler seed](CONTRIBUTING.md#the-seed).

## Start a project

The default project uses a mock model. You can run it offline without an API key.

```sh
tin new welcome
cd welcome
tin check main.tin
tin test main.tin
tin caps main.tin
tin run main.tin
```

The project lists tasks and asks to close one. Press Enter to decline. To start with a plain
program, use `tin new hello --template plain`.

## One program

<!-- gen:hero -->
```tin
/// Add two integers.
tool fn add(a: int, b: int): int => a + b

/// Delete a file for good. A person approves every call.
guarded tool fn deleteFile(path: string): string => "deleted {path}"

agent Helper { model: "mock", tools: [add, deleteFile] }   // or "openai:gpt-6.2-sol"

fn main() {
  let sum: int = Helper("please add 19 and 23")   // a typed reply: a real int
  print(sum + 1)
  print(Helper("deleteFile 'notes.txt'"))         // nobody approved it, so it's denied
}
```

```
$ tin run hello-agent.tin
43
mock: not approved, nothing was done
```
<!-- /gen:hero -->

Save this example as `hello-agent.tin` and run it with `tin run hello-agent.tin`. Decline the prompt to get
the output above. The example only returns a message, so even an approved call leaves your files alone.

## Robots

A robot is a typed value with a safety gate. An agent moves it only through its verbs, and every move a model makes
is refused, never clipped, outside the joint ranges and speeds:

<!-- gen:robot -->
```tin
/// A skill the arm runs by name.
fn wave(): Policy => sequence([step(Pose { shoulder_pan: 20deg }, 300ms), step(Pose { shoulder_pan: 0deg }, 300ms)])

robot Arm = so101 { skills: [wave] }   // or { world: mesh, device: "lab/arm2" }: a strands-robots device elsewhere
agent Pilot { model: "mock" }

fn main() {
  var arm = Arm()
  // lent for one question: robot_observe, robot_reach, robot_hold, robot_run, robot_estop
  print(arm.ask(Pilot, "wave"))
}
```

```
$ tin run robot.tin
mock: Arm (so101) at time 0ms. Joints:
- shoulder_pan: at 0.0 rad, may go -1.91986..1.91986 rad, at most 4.0 rad/s
- shoulder_lift: at 0.0 rad, may go -1.7453293..1.7453293 rad, at most 4.0 rad/s
- elbow_flex: at 0.0 rad, may go -1.69..1.69 rad, at most 4.0 rad/s
- wrist_flex: at 0.0 rad, may go -1.658063..1.658063 rad, at most 4.0 rad/s
- wrist_roll: at 0.0 rad, may go -2.7438473..2.8412063 rad, at most 4.0 rad/s
- gripper: at 0.0 rad, may go -0.174533..1.7453292 rad, at most 4.0 rad/s
It runs by name: wave
```
<!-- /gen:robot -->

The same robot runs in a physics world, on a real SO-101, or on another machine over the mesh (strands-robots'
device protocol, both ways: `world: mesh` drives a device there, `mesh: "lab/arm1"` serves this one).

## Bluetooth and Zenoh

On macOS and Linux, a native Tin program can use [Bluetooth Messaging](docs/design/mesh-bluetooth.md)
alongside Zenoh. After `mesh.bluetooth("Workshop")`, `mesh.peers()` lists peers on both
transports. Send a private message to a `btm:` address, ask an agent, or publish JSON to a
Bluetooth topic. Robot commands stay on Zenoh.

Follow the [setup](docs/design/mesh-bluetooth.md#using-the-transport) to try
[private text with a delivery receipt](examples/mesh/bluetooth.tin) or the
[Bluetooth agent inbox](docs/design/mesh-bluetooth.md#try-the-agent-inbox). The inbox accepts questions and
one-way notifications from devices you allow. It checks `isTell()` to decide when to
print a note and when to send an answer.

To [talk to a Tin agent from Mesh](docs/design/mesh-bluetooth.md#answer-from-a-phone-or-watch),
open **Programs** on a phone or paired Apple Watch and select the agent by ID. The
[example](site/snippets/mesh-program.tin) sends each text fragment with `replyPart`
and finishes with the full answer. A local model can answer without internet.

## Risky things need a yes

Code that skips the person does not compile:

<picture><source media="(prefers-color-scheme: dark)" srcset="assets/readme/refusal-dark.svg"><img src="assets/readme/refusal-light.svg" alt="A compile error: a tool can run a guarded tool without anyone approving it" width="760"></picture>

## Links

[Start](https://tin.ad/docs/start/) · [Learn](https://tin.ad/docs/learn/) · [Reference](https://tin.ad/docs/ref/) · [Playground](https://tin.ad/docs/play/) · [Specification](docs/spec/00-index.md) · [Design](DESIGN.md) · [Contributing](CONTRIBUTING.md) · [Report a vulnerability](SECURITY.md)

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
