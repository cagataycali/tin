<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.svg"><img src="assets/readme/hero-light.svg" alt="Tin" width="560"></picture></p>

Tin is a programming language for agents and the robots they move.

An agent is part of the code. The compiler checks what it can touch before the program runs. Tin is early (0.1.0).

## Install

For macOS or Linux, with a C compiler. `tin` is one native binary.

```sh
curl -fsSL https://tin.ad/install.sh | bash
```

Or from this repository, with `cc` and `gzip` only:

```sh
sh bootstrap.sh
build/tin run examples/01-hello.tin
```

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

`"mock"` is a pretend model that works offline. Nobody said yes to `deleteFile`, so it did not run.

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

## Risky things need a yes

Code that skips the person does not compile:

<picture><source media="(prefers-color-scheme: dark)" srcset="assets/readme/refusal-dark.svg"><img src="assets/readme/refusal-light.svg" alt="A compile error: a tool can run a guarded tool without anyone approving it" width="760"></picture>

## Links

[Start](https://tin.ad/docs/start/) · [Learn](https://tin.ad/docs/learn/) · [Reference](https://tin.ad/docs/ref/) · [Playground](https://tin.ad/docs/play/) · [Design](DESIGN.md) · [Contributing](CONTRIBUTING.md)

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
