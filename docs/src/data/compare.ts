// /compare/: what comes with each language, and what comes from a library. A cell says where the feature lives:
// 'language' (syntax or a compiler check), 'stdlib', 'toolchain' (the compiler or its runtime), one well-known library
// or analyzer by name, or '—' (none we know of; never a claim that it cannot be done). `limit` says where the Tin cell
// holds, in a few words and never as a list of what is missing; tests/compare-page.test.ts compiles or looks up what
// each one rests on.

export const languages = ['Tin', 'Python', 'TypeScript', 'Rust', 'Go'] as const

export interface Feature { id: string; name: string; tin: string; limit?: string; others: [python: string, typescript: string, rust: string, go: string]; note?: string; see?: [text: string, path: string] }

export const features: Feature[] = [
  { id: 'agents', name: 'Agents', tin: 'language', others: ['library: Pydantic AI', 'library: AI SDK', 'library: Rig', 'library: LangChainGo'] },
  { id: 'schemas', name: 'Tool schemas from types', tin: 'language', others: ['library: Pydantic', 'library: typia', 'library: schemars', 'library: invopop/jsonschema'] },
  { id: 'replies', name: 'Typed model replies', tin: 'language', others: ['library: Instructor', 'library: AI SDK', 'library: Rig', 'library: instructor-go'] },
  { id: 'approval', name: 'Approval proved at compile time', tin: 'language', limit: 'guarded tools', others: ['—', '—', '—', '—'],
    note: 'At run time, libraries such as Pydantic AI and the AI SDK can ask for approval.' },
  { id: 'taint', name: 'Model output checked (taint)', tin: 'language', limit: 'in memory', others: ['analyzer: CodeQL', 'analyzer: CodeQL', 'analyzer: CodeQL', 'analyzer: CodeQL'],
    note: 'An analyzer follows untrusted data along the rules it is given. CodeQL ships none for model SDK replies: you write them.',
    see: ['What Tin checks', 'ref/agents/#taint'] },
  { id: 'voice', name: 'Voice agents', tin: 'language', limit: 'Node, browser, native', others: ['library: Pipecat', 'library: LiveKit Agents', 'library: async-openai', 'library: Google Gen AI SDK'] },
  { id: 'robots', name: 'Robots', tin: 'language', limit: 'in simulation', others: ['library: rclpy (ROS 2)', 'library: rclnodejs (ROS 2)', 'library: rclrs (ROS 2)', 'library: Gobot'] },
  { id: 'mesh', name: 'Mesh between machines', tin: 'stdlib', limit: 'after setup', others: ['library: eclipse-zenoh', 'library: js-libp2p', 'library: zenoh', 'library: go-libp2p'] },
  { id: 'server', name: 'HTTP server', tin: 'language', others: ['stdlib: http.server', 'stdlib (Node): node:http', 'library: axum', 'stdlib: net/http'] },
  { id: 'replay', name: 'Record and replay', tin: 'toolchain', others: ['library: VCR.py', 'library: Polly.js', 'library: reqwest-vcr', 'library: go-vcr'],
    note: 'The libraries record HTTP traffic.' },
  { id: 'wasm', name: 'WebAssembly', tin: 'toolchain', limit: 'WASI 0.2', others: ['toolchain: CPython WASI build', 'library: Javy', 'toolchain', 'toolchain'] },
  { id: 'native', name: 'Native executable', tin: 'toolchain', limit: 'with a C compiler', others: ['library: Nuitka', 'toolchain: Deno, Bun', 'toolchain', 'toolchain'] },
  { id: 'browser', name: 'In the browser', tin: 'toolchain', limit: 'agents: Chrome, Edge', others: ['library: Pyodide', 'toolchain: to JavaScript', 'library: wasm-bindgen', 'toolchain: to WebAssembly'] },
]
