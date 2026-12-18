// Takes the texts that live inside TypeScript out into plain files, the sources scripts/gen.tin reads.
//
//   node scripts/extract-sources.mjs <dir>
//
// Transitional: scripts/gen-check.sh runs it into a temporary folder. When src/ goes, run it once into a committed
// folder, and those files are what people edit.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PRELUDE } from '../src/prelude.ts'
import { SERVE_PRELUDE } from '../src/serve-prelude.ts'
import { ROBOT_PRELUDE, ROBOT_WORLD_PRELUDE, ROBOT_KIN_ONLY_PRELUDE, POLICY_HOST_PRELUDE, POLICY_NONE_PRELUDE, ROBOT_MOUNT_PRELUDE, ROBOT_MOUNT_NONE_PRELUDE, ROBOT_MESHWORLD_PRELUDE, ROBOT_MESHWORLD_NONE_PRELUDE, policyTinPrelude } from '../src/robot-prelude.ts'
import { agentsTail, FIELDS_HELPER, I64_HELPER, JSOBJ_HELPERS, NUMTEXT_HELPER } from '../src/wasi-agents.ts'
import { otelSource } from '../src/wasi-otel.ts'
import { SERVE_TEXT, WS_FNS } from '../src/wasi-serve.ts'
import { ASK_FNS, ASK_STUB, ENDPOINT_FNS, MCP_FNS, PROTOCOL_VERSIONS } from '../src/wasi-endpoints.ts'
import { MCP_CLIENT_CORE, MCP_CLIENT_HTTP, MCP_CLIENT_NO_HTTP, MCP_CLIENT_NO_STDIO, MCP_CLIENT_STDIO } from '../src/wasi-mcp.ts'
import { INTEROP_CLIENT, JS_BRIDGE, PY_BRIDGE } from '../src/wasi-interop.ts'
import { VOICE_CORE, VOICE_DEVICES, VOICE_NO_OPENAI, VOICE_OPENAI, VOICE_SOCKET } from '../src/wasi-voice.ts'
import { scaffoldFiles, TEMPLATES } from '../src/scaffold.ts'

const out = process.argv[2]
if (!out) { console.error('usage: node scripts/extract-sources.mjs <dir>'); process.exit(2) }
const put = (path, text) => { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), text) }

const preludes = {
  core: PRELUDE, serve: SERVE_PRELUDE, robot: ROBOT_PRELUDE, 'robot-world': ROBOT_WORLD_PRELUDE, 'robot-kin-only': ROBOT_KIN_ONLY_PRELUDE,
  'policy-host': POLICY_HOST_PRELUDE, 'policy-none': POLICY_NONE_PRELUDE, 'robot-mount': ROBOT_MOUNT_PRELUDE, 'robot-mount-none': ROBOT_MOUNT_NONE_PRELUDE, 'robot-mesh-world': ROBOT_MESHWORLD_PRELUDE, 'robot-mesh-world-none': ROBOT_MESHWORLD_NONE_PRELUDE,
  // without std/nn, which gen.tin renames and appends itself
  'policy-tin': policyTinPrelude(false, ''), 'policy-tin-holosoma': policyTinPrelude(true, ''),
}
for (const [name, text] of Object.entries(preludes)) put(`prelude/${name}.tin`, text)

const nojs = {
  'agents-providers': agentsTail(true), agents: agentsTail(false), 'otel-http': otelSource(true), otel: otelSource(false),
  'otel-server': otelSource(true, 'tin-server'), jsobj: JSOBJ_HELPERS, i64: I64_HELPER, fields: FIELDS_HELPER, numtext: NUMTEXT_HELPER,
  endpoint: ENDPOINT_FNS, ask: ASK_FNS, 'ask-stub': ASK_STUB, ws: WS_FNS, mcp: MCP_FNS,
  ...Object.fromEntries(SERVE_TEXT.map((t, i) => [`serve-${i}`, t])),
  'mcp-core': MCP_CLIENT_CORE, 'mcp-stdio': MCP_CLIENT_STDIO, 'mcp-no-stdio': MCP_CLIENT_NO_STDIO,
  'mcp-http': MCP_CLIENT_HTTP, 'mcp-no-http': MCP_CLIENT_NO_HTTP,
  interop: INTEROP_CLIENT, 'py-bridge': PY_BRIDGE, 'js-bridge': JS_BRIDGE,
  'voice-core': VOICE_CORE, 'voice-devices': VOICE_DEVICES, 'voice-socket': VOICE_SOCKET,
  'voice-openai': VOICE_OPENAI, 'voice-no-openai': VOICE_NO_OPENAI,
}
for (const [name, text] of Object.entries(nojs)) put(`nojs/${name}.tin`, text)
put('nojs/mcp-versions.txt', PROTOCOL_VERSIONS.join('\n') + '\n')

const index = []
for (const t of TEMPLATES) for (const [file, text] of scaffoldFiles(t)) { index.push(`${t}\t${file}`); put(`templates/${t}/${file}`, text) }
put('templates/index.txt', index.join('\n') + '\n')
