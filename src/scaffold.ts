// `tin new <name>`: a new project, small enough to read in one sitting.

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

export type Template = 'agent' | 'plain' | 'hello-agent' | 'harness' | 'coder'

const AGENT = `// {{name}}: a Tin program with one agent.
//
//   tin run main.tin            run it (offline: the model is "mock")
//   tin test main.tin           run the test blocks at the bottom
//   tin tools main.tin          the JSON Schemas the model sees
//   tin caps main.tin           what the agent can reach, and what needs approval
//
// To talk to Claude, change \`model: "mock"\` to \`model: "claude-opus-5-5"\` and set
// ANTHROPIC_API_KEY.

type Mood = | Calm | Busy | Stuck

type Status = {
  /// How the project feels right now
  mood: Mood
  /// One sentence on what to do next
  next: string
}

/// List the open tasks.
tool fn tasks(): string[] => ["write the README", "add a second agent"]

/// Close a task for good. A person approves every call.
guarded tool fn close(task: string): string => "closed '{task}'"

agent Helper {
  model: "mock"
  system: "You help a developer keep track of a small project."
  tools: [tasks, close]
  on toolCall(name, input) => print("  -> {name} {input}")
}

// Listed here, Helper can be asked by anyone who can reach the app once it is served or deployed.
server App grants [net.listen, model] {
  agents: [Helper]
}

fn main() {
  print(Helper("what is in tasks?"))

  // ask for a type and you get a real value back
  let s: Status = Helper("one line of status, please: 'start with the README'")
  print("mood: {s.mood}, next: {s.next}")

  // run with --yes to approve, or answer the prompt
  print(Helper("close 'write the README'"))
}

test "a tool fn is still a function" {
  assertEq(tasks().len, 2)
}

test "the agent uses its tools" {
  // the mock model calls the tool a prompt names, so this runs offline
  assert(Helper("what is in tasks?").contains("README"), "Helper should list the tasks")
}
`

const PLAIN = `// {{name}}: run it with  tin run main.tin

fn greet(who: string): string => "Hello, {who}!"

fn main() {
  print(greet("{{name}}"))
  for n in 1..4 { print("{n} squared is {n * n}") }
}

test "greet says hello" {
  assertEq(greet("Tin"), "Hello, Tin!")
}
`

// Deploys as it is: the model is "mock", so a Deploy button works before anyone has a key.
const HELLO_AGENT = `// {{name}}: one agent, served over HTTP.
//
//   tin serve main.tin                            on http://localhost:8080, reloads on save
//   tin test main.tin                             run the test at the bottom
//   tin deploy main.tin --target cloudflare       a live URL (also: vercel, cloudrun, azure, lambda)
//
// The agents the server lists get endpoints: POST /agents/Greeter (JSON, or streamed with Accept:
// text/event-stream), GET /agents/Greeter (what it is), and POST /mcp (each listed agent is a tool).
// Anyone who can reach the server can ask a listed agent: a deployed build exposes no other.
//
// It deploys with model "mock", which needs no key. For a real model, change the line below, e.g.
//   model: "bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0"   (reads AWS_BEARER_TOKEN_BEDROCK)
//   model: "openai:gpt-5.1"                                         (reads OPENAI_API_KEY)
// tin deploy asks for that key and stores it in the platform's secret store, never in the build.

/// Greets whoever asks, in one short line.
agent Greeter {
  model: "mock"
  system: "Greet the person in one short, friendly line."
}

// Listed here, Greeter can be asked by anyone who can reach the app once it is served or deployed.
server Hello grants [net.listen(8080), model] {
  agents: [Greeter]
  get "/hello" => "{{name}} is up"
}

test "the greeter answers" {
  assert(Greeter("hello").len > 0, "Greeter should answer")
}
`

const HELLO_README = `# {{name}}

A [Tin](https://github.com/cagataycali/tin) agent, ready to deploy.

\`\`\`sh
tin serve main.tin                        # here, on http://localhost:8080
tin test main.tin                         # its test
tin deploy main.tin --target cloudflare   # live on Cloudflare Workers
tin deploy main.tin --target vercel       # live on Vercel
\`\`\`

Then:

\`\`\`sh
curl -X POST <url>/agents/Greeter -d 'hi'                               # {"text": ...}
curl -N -X POST <url>/agents/Greeter -H 'accept: text/event-stream' -d 'hi'   # streamed
\`\`\`

Each request runs in a fresh instance; a crash fails only that request. \`/healthz\` answers \`{"ok":true}\`.

## Deploy buttons

Push this folder to GitHub, then build each platform into the repo with a button:

\`\`\`sh
tin build main.tin --target cloudflare -o deploy/cloudflare --repo https://github.com/<you>/{{name}}
tin build main.tin --target vercel     -o deploy/vercel     --repo https://github.com/<you>/{{name}}
tin build main.tin --target cloudrun   -o deploy/cloudrun   --repo https://github.com/<you>/{{name}}
\`\`\`

Commit \`deploy/\` and push. Each \`deploy/<platform>/DEPLOY.md\` starts with its button (repos must be public
for the buttons to clone them). Azure and Lambda have no button yet; their DEPLOY.md says what to run.

## Secrets

\`tin deploy\` reads each key the program needs from your environment or asks for it, shows which names go
to which platform and asks before uploading (\`--yes\` in CI). Keys go to the platform's secret store,
never into a file. Long-lived AWS access keys are not used unless you pass \`--allow-access-keys\`.
`

/** `--template harness`: your own agent CLI on the local Tin model. The same text as examples/harness/main.tin (tests/harness.test.ts). */
export const HARNESS = `// Your own agent CLI: the Tin model on this machine, with a shell.   tin run main.tin
// Each command the model picks waits for your y/N (TIN_APPROVE=shell runs them without asking).
// Ctrl-C stops a turn; Ctrl-D ends the session.

/// Run a shell command on this computer and return what it printed.
guarded tool fn shell(command: string): string => match exec("/bin/sh", ["-c", command]) {
  Ok(r) => r.stdout + r.stderr,
  Err(e) => e,
}

agent Tin { tools: [shell] }

fn main() {
  while true {
    match prompt("\\n# ") {
      Some(q) => if q != "" { print(Tin(q)) },
      None => break,
    }
  }
}
`

/** `--template coder`: the coding agent. coder.tin is packages/coder/lib.tin, word for word (tests/coder.test.ts). */
export const CODER = `// A coding agent for the folder you run it in, on the local Tin model (TIN_MODEL picks another).
// Looking is free. Every command, file change and memory change waits for your y/N.
// Ctrl-C stops a turn; Ctrl-D ends the session.

// -- paths --

fn ascii(s: string): bool => s.chars().all((c) => c <= '~')

/// \`path\` as a path inside this folder. Refused: absolute paths, "..", and anything behind a symbolic link.
fn inside(path: string): Result<string, string> {
  if path == "" || path.startsWith("/") || path.contains("\\0") { return Err("'{path}' is not a path inside the project") }
  var at = "."
  for part in path.split("/") {
    if part == "" || part == "." { continue }
    if part == ".." { return Err("'{path}' is not a path inside the project: '..' is not allowed") }
    let next = "{at}/{part}"
    match stat(next) {
      Ok(s) => if s.isLink { return Err("'{path}' goes through a symbolic link") },
      // there, but stat cannot follow it (a broken link): writing would create what it points to
      // (the disk may match other letters than ours: any link outside ASCII counts as a match)
      Err(_) => for name in listDir(at).or([]) {
        let same = name.lower() == part.lower() || !ascii(name) || !ascii(part)
        if same && stat("{at}/{name}").isErr() { return Err("'{path}' goes through a broken link") }
      },
    }
    at = next
  }
  Ok(at)
}

/// At most 6000 bytes, so one result does not fill the model's context.
fn clip(text: string): string => if text.len <= 6000 { text } else { text.bytes().slice(0, 6000).textLossy() + "\\n(cut: {text.len} bytes in all)" }

// -- files --

/// List the files and folders in a folder of the project ("." is the project itself).
tool fn listFiles(dir: string): Result<string, string> {
  let names = listDir(inside(dir)?)?
  Ok(clip(join(names, "\\n")))
}

/// Read a text file of the project.
tool fn readText(path: string): Result<string, string> => Ok(clip(readFile(inside(path)?)?))

/// Create a new file in the project.
guarded tool fn createFile(path: string, text: string): Result<string, string> {
  let file = inside(path)?
  if exists(file) { return Err("{path} already exists: change it with editFile") }
  writeFile(file, text)?
  Ok("created {path}")
}

/// Replace one piece of text in a file. \`old\` must appear in it exactly once.
guarded tool fn editFile(path: string, old: string, new: string): Result<string, string> {
  let file = inside(path)?
  let parts = readFile(file)?.split(old)
  if old == "" || parts.len != 2 { return Err("old must appear exactly once in {path}") }
  writeFile(file, parts[0] + new + parts[1])?
  Ok("edited {path}")
}

// -- shell --

fn sh(line: string): Result<ExecResult, string> => command("/bin/sh", ["-c", line]).timeout(60s).run()

/// Run a shell command in the project folder and return what it printed.
guarded tool fn shell(command: string): Result<string, string> {
  let r = sh(command)?
  Ok(clip("exit {r.status}\\n{r.stdout}{r.stderr}"))
}

// -- memory --

/// The one folder memories live in: TIN_CODER_MEMORY (also a path inside the project), else .tin-coder/memory.
fn memoryDir(): string => if env("TIN_CODER_MEMORY") != "" { env("TIN_CODER_MEMORY") } else { ".tin-coder/memory" }

/// A memory name is 1 to 64 of a-z, 0-9, - and _: no dots and no slashes, so it cannot name another folder.
fn goodName(name: string): bool => name.len >= 1 && name.len <= 64 && name.chars().all((c) => (c >= 'a' && c <= 'z') || c.isDigit() || c == '-' || c == '_')

/// The file of one memory.
fn memoryFile(name: string): Result<string, string> {
  if !goodName(name) { return Err("'{name}' is not a memory name: use 1 to 64 of a-z, 0-9, - and _") }
  inside("{memoryDir()}/{name}.md")
}

/// The names of the saved memories.
tool fn memoryList(): string[] {
  var names: string[] = []
  for file in listDir(inside(memoryDir()).or("")).or([]) {
    let name = file.replace(".md", "")
    if file == "{name}.md" && goodName(name) { names.push(name) }
  }
  names
}

/// Read one memory.
tool fn memoryRead(name: string): Result<string, string> => Ok(clip(readFile(memoryFile(name)?)?))

/// Save a new memory: a fact to know in later sessions.
guarded tool fn memoryCreate(name: string, text: string): Result<string, string> {
  let file = memoryFile(name)?
  if exists(file) { return Err("memory '{name}' already exists: use memoryUpdate") }
  mkdirAll(memoryDir())?
  writeFile(file, text)?
  Ok("saved memory {name}")
}

/// Replace the text of a saved memory.
guarded tool fn memoryUpdate(name: string, text: string): Result<string, string> {
  let file = memoryFile(name)?
  if !exists(file) { return Err("there is no memory '{name}': use memoryCreate") }
  writeFile(file, text)?
  Ok("updated memory {name}")
}

/// Delete a saved memory.
guarded tool fn memoryDelete(name: string): Result<string, string> {
  remove(memoryFile(name)?)?
  Ok("deleted memory {name}")
}

/// Every memory as one block of text, for the system prompt.
fn memories(): string {
  var out = ""
  for name in memoryList() {
    match memoryRead(name) {
      Ok(text) => out = out + "\\n- {name}: {text}",
      Err(_) => {},
    }
  }
  clip(out)
}

// -- the agent --

fn instructions(): string {
  let rules = "You are a coding agent in the user's project folder. Paths are relative to it. Look with tools before you answer. If a call is not approved, say so and do not repeat it. Answer in a few lines."
  let saved = memories()
  if saved == "" { rules } else { "{rules}\\n\\nYour memories:{saved}" }
}

fn defaultModel(): string => if env("TIN_MODEL") != "" { env("TIN_MODEL") } else { "tin:2b" }

/// A new conversation with the coding agent. The memories saved so far are in its instructions.
fn start(model: string): Agent => agent {
  model: model
  system: instructions()
  tools: [listFiles, readText, createFile, editFile, shell, memoryList, memoryRead, memoryCreate, memoryUpdate, memoryDelete]
  on toolCall(name, input) => print("  {name} {input}")
  // printed by the program, not the model: a small model may say it saved what was refused
  on toolResult(name, _, ok) => if !ok { print("  {name}: refused or failed, nothing to rely on") }
}

/// Talk to the agent until Ctrl-D.
fn run() {
  let coder = start(defaultModel())
  print("coder: {defaultModel()}, {memoryList().len} memories. Ctrl-C stops a turn, Ctrl-D ends.")
  while true {
    match prompt("\\n> ") {
      Some(q) => if q != "" {
        match coder.try(q) {
          Ok(reply) => print(reply),
          Err(Failed(why)) => if why != "stopped" { print("error: {why}") },
          Err(e) => print("error: {e}"),
        }
      },
      None => break,
    }
  }
}
`

const CODER_MAIN = `// {{name}}: a coding agent for the folder you run it in.
//
//   tin model pull                     the local model, once (about 1.75 GB; needs uv)
//   tin run main.tin                   work on this folder
//   cd ~/project && tin run <this folder>/main.tin
//
// The agent is coder.tin: read it, change it, it is yours.

import "./coder.tin" as coder

fn main() { coder.run() }
`

const CODER_README = `# {{name}}

A coding agent in [Tin](https://github.com/cagataycali/tin), on a model on your machine.

\`\`\`sh
tin model pull       # once, about 1.75 GB (Apple silicon, needs uv)
tin run main.tin     # Ctrl-C stops a turn, Ctrl-D ends
\`\`\`

It works on the folder you start it in: \`cd ~/project && tin run <this folder>/main.tin\`.

It lists and reads files without asking. Each command, file change and memory change shows
\`allow ...? [y/N]\` first: read it before you type \`y\`. An approved command can do anything you can.
Do not run it with \`--yes\`.

Memories are files in \`.tin-coder/memory/\` of that folder. \`TIN_MODEL=tin:4b\` picks a bigger model.
A cloud model in \`TIN_MODEL\` receives every file the agent reads.
`

const README = `# {{name}}

A [Tin](https://github.com/cagataycali/tin) program.

\`\`\`sh
tin run main.tin     # run it
tin test main.tin    # run its tests
\`\`\`
`

export interface Scaffolded {
  dir: string
  files: string[]
}

/** Create the project. Throws an Error with a readable message on a bad name or a non-empty directory. */
export function scaffold(target: string, template: Template = 'agent'): Scaffolded {
  const dir = resolve(target)
  const name = basename(dir)
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) throw new Error(`'${name}' is not a good project name: use letters, digits, - and _, starting with a letter`)
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${target} already exists and is not empty`)
  mkdirSync(dir, { recursive: true })
  const files = scaffoldFiles(template)
  for (const [file, text] of files) writeFileSync(join(dir, file), text.replaceAll('{{name}}', name))
  return { dir, files: files.map((f) => f[0]) }
}

/** The files of a template, in order, with {{name}} where the project's name goes (compiler/scaffold.tin has the same, for the native tin). */
export function scaffoldFiles(template: Template): [string, string][] {
  if (template === 'coder') {
    return [['main.tin', CODER_MAIN], ['coder.tin', CODER], ['README.md', CODER_README], ['.gitignore', '*.wasm\n*.tape.json\n.env\n.env.local\n.tin-coder/\n']]
  }
  return [
    ['main.tin', template === 'plain' ? PLAIN : template === 'hello-agent' ? HELLO_AGENT : template === 'harness' ? HARNESS : AGENT],
    ['README.md', template === 'hello-agent' ? HELLO_README : README],
    ['.gitignore', template === 'hello-agent' ? '*.wasm\n!deploy/**/*.wasm\n*.tape.json\ndist/\n.env\n.env.*\n.vercel\n.wrangler\n' : '*.wasm\n*.tape.json\n.env\n.env.local\n'],
  ]
}

export const TEMPLATES: Template[] = ['agent', 'plain', 'hello-agent', 'harness', 'coder']

/** The next steps tin new prints after creating a project. */
export const scaffoldNext = (target: string, template: Template, files: string[]) =>
  `created ${target}/ (${files.join(', ')})\n\nnext:\n  cd ${target}\n  ${template === 'hello-agent' ? 'tin serve main.tin\n  tin deploy main.tin --target cloudflare' : 'tin run main.tin'}`
