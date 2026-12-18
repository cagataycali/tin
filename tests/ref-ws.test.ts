// The reference's WebSocket examples (pages/ref/server.astro): each client in examples/net/ against its server prints
// tests/expected/net-<client>.out. Loopback only, mock model.
import { test } from 'node:test'
import { runWs } from '../docs/src/lib/ws-run.ts'

for (const [server, client] of [['echo-ws', 'ws-client'], ['ws-agent', 'ws-agent-client'], ['ws-voice', 'ws-voice-client'], ['ws-approve', 'ws-approve-client']]) {
  test(`${client}.tin against ${server}.tin prints what the reference shows`, async () => {
    await runWs(server, client)
  })
}
