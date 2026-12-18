# Roadmap

What Tin does not do yet, said plainly. Each item says what is true today.

## Taint
- **Today:** the compiler refuses a value from a model's reply, a tool's input, a request, the mesh or a socket when it
  would choose a program to run, an `extern fn` argument, a URL, a file path or a robot pose without a person approving
  it. Text the program fetches is refused only as a program or code to run: through `exec`, `ExecCommand`, or an extern
  of `node:child_process`, `node:vm` or Python's process and eval modules.
- **Not yet:** the rest of that for fetched text, following a value through a file or other storage, and a copy made
  by comparisons (control flow is allowed). `writeFile(path, reply)` then
  `exec(readFile(path)...)` compiles. Treating every file's contents as outside input would reject build tools that run a
  compiler on paths derived from what they read, so this needs finer tracking. Known gaps are listed in `SECURITY.md`.

## The mesh
- **Today:** `std/mesh` runs under `tin run` and in native executables (tested on macOS arm64). A native `server`
  shares one mesh session across its workers. Robots meet the mesh both ways under `tin run`: a strands-robots device as a typed robot
  (`world: mesh`), and a Tin robot served as a device (`mesh: "tenant/id"`), both tested against strands-robots itself.
  Native executables do both too, with no MuJoCo linked for robots that are all on the mesh.
- **Not yet:** WASI, the browser and `lerobot("zenoh://…")` policies outside `world: py`.

## Native tin and the Node tin
- **Today:** the native `tin` (the installer's, or `sh bootstrap.sh`) builds, runs, tests, serves, formats, deploys to
  tin.ad and manages packages without Node. Its programs call MCP servers and Python, and JavaScript through `node`
  on the PATH. Voice agents run natively with `mock` and `openai-realtime:`.
- **Not yet:** voice agents on `gemini-live:` and `bedrock-sonic:`, `code: true` agents, robot camera images, deploys to other clouds and
  `tin requests`, `traces`, `metrics`, `robots`, `register` need the Node tin. `tin help` and `src/nojs-info.ts` have the
  full lists.

## The default model
- **Today:** an agent with no `model:` runs on `tin` (tin:2b) on an Apple-silicon Mac. Elsewhere it answers with the offline mock
  and says so once on stderr.
- **Planned:** running the Tin model on Linux (llama.cpp / GGUF).

## Language proposals (breaking, so not before 1.0 is planned)
- One `Stream<T>` for every source. Today `Stream<T>` carries robot events and a device's mesh events; WebSocket
  messages, mesh samples and voice events keep their own `next` (`for msg in ws` works through the iterator protocol).
- `place` as a value: build targets, clouds, mesh peers and devices as one checked vocabulary.
- Optional capability annotations in signatures (`fn f() uses net.fetch`), checked against what the compiler infers.
