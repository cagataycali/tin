# Feature benchmarks: every block, Tin against the usual stack

The other benchmarks here measure the language (`bench/run.mjs`) and a hello server (`bench/http.mjs`). These measure
the blocks an autonomous system is built from, each against what you would install for it otherwise: an HTTP server,
WebSockets, an agent with a tool and its loop, MCP, x402 payments, the mesh, tasks, grants, and what a build costs to
make, ship and start.

```sh
# the usual stack, pinned, with install scripts off (as a cautious install would)
(cd bench/features/node && npm install --ignore-scripts)
sh bench/features/stack/measure.sh app @ai-sdk/openai@4.0.134 @modelcontextprotocol/sdk@1.32.2 ai@7.1.5 express@5.3.0 ws@8.23.2 zod@4.6.7
while read name pkgs; do sh bench/features/stack/measure.sh $name $pkgs; done < bench/features/stack/blocks.txt
# Strands Agents (Python), wheels only:  uv venv --python 3.13 bench/features/stack/py
#   uv pip install --python bench/features/stack/py/bin/python --only-binary :all: "strands-agents[openai]>=1"
sh bench/features/run-all.sh            # each step waits for a quiet machine; results/<date>/<step>.json
node bench/features/to-datasets.mjs     # flat rows for a report: datasets/<name>.json
```

| step | what it measures | against |
|---|---|---|
| `doors.mjs` | the same app, door by door: routes, the agent as JSON, MCP `tools/call`, a WebSocket echo, the agent over a WebSocket; startup and memory of the whole process tree | `node/app.mjs` on Express + ws + the AI SDK + zod + the MCP SDK, on Node and compiled with Bun |
| `loop.mjs` | the agent loop by itself: a model call, a tool call and a second model call, over HTTP | the AI SDK, the OpenAI Agents SDK, Strands Agents (Python), and the loop written by hand on fetch |
| `x402.mjs` | a purchase end to end, paid requests per second at the shop (the local facilitator settles each on SQLite), and one EIP-712 signature | viem, which the x402 npm packages sign with (Tin's signatures are byte-identical to viem's) |
| `tasks.mjs` | 4,000 tasks at once that return, 4,000 that sleep, 100 GETs at once | Node's `Promise.all` |
| `footprint.mjs` | what each block installs (packages, MiB, install scripts), build times, what ships, process start, what grants cost at start | npm per block, Python's pip for Strands |
| `mesh` | `bench/mesh/server.mjs`: ask, publish and e-stop through a native server's mesh process | a program's own session (the floor) |

`app.tin` is the app, built natively as it is served by `tin serve` (the `build` step makes `app-tin`, `loop/loop-tin`
and `tasks/tasks-tin` with the tin under test); `app-wasi.tin` is it without the `ws` routes, which wasi:http 0.2 has no
way to serve. (On 2026-12-13 the native lane ran a copy without the plain tool on `/mcp` and without `post "/ask"`,
which native builds could not serve then.) A mock model (`mock-model.mjs`) answers every agent at once, so the agent doors and
the loop measure the runtime around the model; every reply is checked, so a lane that skips a step fails instead of
looking fast. Client and servers share one machine: the numbers compare stacks, they are not capacity figures.

`results/2026-12-13/` holds the run behind the report of that day (Apple M5 Pro, Tin be5f86b4; x402 with the SQLite
lock fix of the next release).
`results/2026-12-13-evening/` holds the same steps run again that evening on f5261a9f, after the fixes the first run led
to (plain tools on native /mcp, native tasks waiting for HTTP together, kept connections, faster signing, builds in
parts), and `x402-ledger.json`, x402 once more after the next release's facilitator ledger (WAL, the signature checked
outside the transaction, only the rows a payment touches).
`results/2026-12-14/` holds tasks, loop and doors run again on 6674783d, after the round on the standard library's speed
(native servers answer in one write and reuse a worker's memory, native tasks are scheduled from heaps, `tin serve`
keeps instances for plain routes). Its loop ran without the Strands lane (no Python environment in that checkout).
`results/2026-12-15/` holds tasks, loop and doors run again on 24021928, after the next round (each native worker keeps
many connections in a kqueue and gives its idle ones away before a request waits; regex matched by DFAs; tasks spawned
without a clock read too many). Its loop ran without the Strands lane too.
