# 10. Concurrency

Tin has structured, cooperative concurrency: tasks take turns on one thread and switch only where
one pauses, and a task never outlives the task that started it. There is no `async` keyword and no
function colouring: any function may pause (as `sleep` does) and its callers need not say so.

## 10.1 `spawn` and `await`

`spawn f(args)` evaluates the arguments, starts the call as a new task, and gives a `Task<T>`
where `T` is the call's result type. The operand must be a call (of a named function or of a
function value). `await t` waits for `t` and gives its result. A task may be awaited more than once;
each `await` gives the same result.

`spawn` takes everything written after it as its operand: `spawn f().stop()` spawns the call
`f().stop()`. Write `spawn f() |> within(1s)`, or bind the task first.

```tin
fn fetchScore(player: string, wait: Duration): int {
  sleep(wait)
  player.len * 10
}
fn main() {
  let started = now()
  let a = spawn fetchScore("ada", 200ms)
  let b = spawn fetchScore("grace", 200ms)
  print(await a + await b)
  print(now() - started < 350ms)
}
```

```tin-error
// error: `spawn` takes a call
fn main() { let t = spawn 3 }
```

```tin-error
// error: `await` needs a Task (from `spawn`), found int
fn main() { let x = await 3 }
```

## 10.2 Scheduling

A task runs until it pauses: in `sleep`, `await`, a network or file wait, an agent call, or another
host operation that waits. Between pauses it runs alone, so a data race cannot be written (and
values are never shared anyway: [chapter 6](06-values.md)). The order in which ready tasks resume is
not specified beyond this: a program must not depend on it.

The tool calls a model asks for in one reply run as concurrent tasks ([7.3](07-agents.md#73-asking-an-agent)).

## 10.3 Structure

A task's children belong to it. `await t` returns only when `t` *and every task `t` started* have
finished, so a function that spawns helpers and returns early leaves nothing running behind its
caller's back. A program ends when `main` and every task have finished. A panic in any task stops
the program.

```tin
fn save(what: string) {
  sleep(20ms)
  print("saved {what}")
}
fn checkout(): string {
  spawn save("order")
  spawn save("receipt")
  "checkout returned"
}
fn main() {
  let t = spawn checkout()
  print(await t)
}
```

prints `saved order`, `saved receipt`, then `checkout returned`.

## 10.4 Stopping and deadlines

| On a `Task<T>` | Meaning |
|---|---|
| `await t` | its result, once it and its tasks have finished; a panic if it was stopped |
| `within(t, limit)` | `Some(result)` if it finishes within the `Duration`; otherwise stops it and gives `None` |
| `t.stop()` | stops it and every task beneath it |
| `t.done()` | whether it has finished or been stopped |
| `t.stopped()` | whether it was stopped |

A stopped task ends at its next pause: the `sleep`, `await`, fetch or agent call it is waiting in is
abandoned, and nothing after it in that task runs. `A.try` does not catch a stop.

```tin
fn crunch(name: string, time: Duration): string {
  sleep(time)
  "{name} finished"
}
fn main() {
  print(spawn crunch("quick", 5ms) |> within(1s))
  print(spawn crunch("endless", 1h) |> within(20ms))
  let t = spawn crunch("background", 1h)
  t.stop()
  print("done: {t.done()}, stopped: {t.stopped()}")
}
```

## 10.5 Capabilities

Starting a task is the capability `spawn`. Action code ([7.7](07-agents.md#77-code-as-action))
may not spawn. A server needs no grant for it.
