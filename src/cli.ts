// The `tin` command line.

import { approvePolicy, noTerminal, inTurn, shownText } from './approve-policy.ts'
import { noEndpointsNote } from './server-check.ts'
import { installPreludeCache } from './prelude-cache.ts'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, closeSync, openSync, readSync, writeSync, constants as fsConstants } from 'node:fs'
import { basename, dirname, join, relative as relativePath, resolve as resolvePath } from 'node:path'
import { createInterface } from 'node:readline'
import { homedir, tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { compile, CompileError } from './compiler.ts'
import type { CompileResult } from './compiler.ts'
import { formatReport } from './caps.ts'
import { nodeFs } from './fs-node.ts'
import { nodeRobotHost } from './robot-mujoco-node.ts'
import { zenohMesh } from './mesh-zenoh.ts'
import { meshCli } from './mesh-cli.ts'
import { describeError, instantiate, TinExit, TinPanic, tinBacktrace } from './runtime.ts'
import { HELD_OPEN, nodeModels, tinServerAnswers } from './providers.ts'
import { emptyTape, TapeMismatch } from './tape.ts'
import { scaffold, scaffoldNext, TEMPLATES } from './scaffold.ts'
import type { Template } from './scaffold.ts'
import { format } from './fmt.ts'
import { Repl, REPL_HELP } from './repl.ts'
import { TinError, formatError } from './errors.ts'
import { loadImports } from './interop.ts'
import { bundle } from './modules.ts'
import { buildWasi, parseModule, shimDataEnd, shimTableEnd, sqliteFlavor, WasiLinkError, type ShimFlavor } from './wasi.ts'
import { compileWasiServer, WasiServeError } from './wasi-serve.ts'
import { compileNoJs, WasiAgentsError } from './wasi-agents.ts'
import { buildNative, NativeBuildError, usesMesh } from './native.ts'
import type { Tape } from './tape.ts'
import { deployCli } from './deploy-cli.ts'
import { refuseOutput, refuseOutputDir } from './output-guard.ts'
import { DotenvError, dotenvLine, loadDotenv } from './dotenv.ts'
import { SnapshotFile } from './snapshots.ts'
import { localNames, withLocalSecrets } from './local-secrets.ts'
import { cloudCli, CLOUD_COMMANDS } from './cloud-cli.ts'
import { TARGET_NAMES } from './deploy.ts'

const VERSION = '0.1.0'
const USAGE = `tin ${VERSION} — a small typed language with agents built in, compiled to WebAssembly

start:
  tin new <name> [--plain]                create a project (an agent example; --plain for hello world)
  tin new <name> --template hello-agent   an agent ready to deploy: tin deploy main.tin --target cloudflare
  tin new <name> --template harness       your own agent CLI with a shell tool, on the local Tin model
  tin new <name> --template coder         a coding agent: files, an approved shell and memories
  tin run <file.tin> [args] [flags]       compile and run; args (and all after --) go to args()
  tin repl [--yes]                        type Tin and see the result (every entry is compiled to wasm)
  tin test [file.tin | dir] [--filter text] [--json] [--update] [--target wasi | --native]   run the test "name" { ... } blocks: one file, a directory,
                                          or (no file) every file with tests in the project (deps/ skipped)

packages:
  tin add @scope/name[@range]             add a package from tin.ad (prints what it can reach), pin it in tin.lock
  tin add <git url|path> [--name n] [--rev r]   add a git or folder dependency
  tin install [--frozen] [--offline]      fetch everything in tin.toml at the versions/commits in tin.lock (--offline: ~/.tin/cache only)
  tin update [name...] [--yes]            move packages to their newest version/commit; stops if one could newly do more
  tin publish [--dry-run]                 check this package (compile, caps, targets, API diff) and publish it to tin.ad
  tin search <words> | tin info <name>    find packages on tin.ad; one package's versions, caps and targets
  tin yank <name>@<version> [--undo]      stop new installs picking a version (locked projects keep it)
  tin outdated | tin why <name> | tin remove <name>   newer commits upstream; why a package is here; drop one

inspect:
  tin check <file.tin> [--json] [--caps]  type-check only; --json prints diagnostics with fixes; --caps = tin caps
  tin fix <file.tin>                      apply the compiler's suggested fixes until the file compiles
  tin fmt <file.tin>... [--check]         format in place (one style, no options); --check only lists files that need it
  tin tools <file.tin>                    print the JSON schemas generated for tool fns
  tin caps <file.tin> [--reach <name>]    what each agent and tool can reach, and what needs approval
  tin mcp <file.tin> [--yes]              serve the file's tool fns as an MCP server on stdin/stdout
  tin serve <file.tin> [--port n] [--host addr]   run the file's server (or its agents as endpoints) on 127.0.0.1 (or --host); reloads on save
  tin lsp                                 a language server on stdin/stdout, for any editor
  tin mesh ca | cert NAME | whoami         mesh identities for std/mesh (strands-robots' format)
  tin doc [file.tin...] [-o dir] [--json] API docs from /// comments (default: the project's files, into doc/)
  tin model [ls|pull|serve|stop] [tin:2b|tin:0.8b|tin:4b]   the Tin model on this machine, the default for agents

ship:
  tin build <file.tin> [-o out.wasm]      compile to a .wasm file (for the JS host: tin run, the browser, Node)
  tin build <file.tin> --target wasi [--preview1]   a WASI 0.2 component (or a p1 module) for any WASI runtime, no JS:  wasmtime run hello.wasm
  tin build <file.tin> --native           a native executable (via wasm2c and your C compiler):  ./hello
  tin build <file.tin> --native --cross linux-arm64|linux-x64   a static Linux executable (zig cc)
  tin build <file.tin> --target <platform> [-o dir] [--repo <github url>]   a deployable server: cloudflare, vercel,
                                          cloudrun, azure, lambda; --repo puts a one-click Deploy button in dir/DEPLOY.md
  tin deploy <file.tin> [--name n]                   to https://<name>.tin.ad (anonymous: 24 h; --yes sends env secrets)
  tin deploy <file.tin> --target <platform> [--yes]   build, set its secrets in the platform's store (asks first), upload
  tin ls | tin logs [name]                           your tin.ad deployments (keys in ~/.tin/cloud.json)
  tin undeploy <name> [--yes]                        delete a deployment for good (asks first)
  tin logs -f [--level error] [--grep text]          follow the logs live
  tin requests [name] [-f] [--status 5xx]            recent requests: status, duration, tokens, model, trace id
  tin traces [name] [--errors] | tin traces <name> <id>  traces, or one trace as a tree
  tin metrics [name] [--range 1h|24h|7d]             requests, errors, latency, tokens, est. cost
  tin robots [trace id] | tin robots --env           robot runs sent with --console: ticks, misses, latency; env for WASI/native
  tin login | tin logout | tin whoami                GitHub sign-in for tin.ad: deploys are kept and owned, --name works
  tin secrets [ls|set NAME|unset NAME] [--app name]   a tin.ad deployment's secrets (value asked, never argv)
  tin secrets [ls|set NAME|unset NAME] --local       this machine's keychain: model keys for tin run/test/serve
  tin register [name] [--agent A] [--chain base-sepolia] [--agent-id N]   EIP-8004 on a testnet (opt-in; your wallet)
  tin version

run flags:
  --trace           print each agent-loop step (model calls, tool calls, results) to stderr
  --console         send this run's traces to your tin.ad console (after tin login): robot runs show under Robots
  --yes             approve every guarded tool call without asking
  --watch           run, test or check again whenever a file it is built from changes
  --no-env-file     don't read ./.env.local and ./.env (run, test and serve load them for keys not already set)
  --record <tape>   save every model response, fetch, input and random number to a tape
  --replay <tape>   run from a tape: no network, no model, the same answers
  --mic <file.wav|->      what mic() hears: a WAV file, or raw 24 kHz PCM16 on stdin (default: sox if installed)
  --speaker <file.wav>    where speaker() plays: written as WAV at exit (default: sox, or afplay on macOS)

examples:
  tin new hello && tin run hello/main.tin   a project with one agent, offline
  tin caps hello/main.tin --reach close     how its guarded tool can be reached
  tin test hello/main.tin                   its tests`

// One line reader for the whole run, so piped input (`echo hi | tin run chat.tin`)
// is handed out a line at a time instead of being swallowed by the first prompt.
const lines: string[] = []
const waiting: ((line: string | null) => void)[] = []
let reader: ReturnType<typeof createInterface> | undefined
let piped = false
let ended = false

/**
 * The next line, or null once input has ended (readLine() gives None). One question on the terminal at a time: an
 * input() asked while an approval waits (or the other way round) is printed once that one has its line, so a typed
 * line always answers the question printed last.
 */
const readInput = (question: string, signal?: AbortSignal, approval?: boolean): Promise<string | null> =>
  Promise.resolve(inTurn(terminal, async () => {
    if (approval && process.stdin.isTTY) await discardTypedAhead()
    return readLine(question, signal)
  }))
const terminal = {}

/**
 * Before an approval is asked on a terminal: what was typed before the question was on screen answers nothing. Lines
 * already read but not taken, and what the terminal still holds (a line not yet ended with Enter too) are dropped.
 */
async function discardTypedAhead(): Promise<void> {
  // lines the reader is about to hand over
  for (let i = 0; i < 2; i++) await new Promise((r) => setImmediate(r))
  let fd: number | undefined
  try {
    // raw mode makes an unfinished line readable; /dev/tty opened non-blocking is read until nothing waits
    process.stdin.setRawMode(true)
    fd = openSync('/dev/tty', fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
    const buf = Buffer.alloc(1024)
    while (readSync(fd, buf, 0, buf.length, null) > 0);
  } catch {
    // EAGAIN: nothing more waits. No /dev/tty (Windows): only the lines already read are dropped
  } finally {
    if (fd !== undefined) closeSync(fd)
    try {
      process.stdin.setRawMode(false)
    } catch {}
  }
  lines.length = 0
}

/** \`signal\`: the question is withdrawn (nobody waits for its line any more): null, and the next line is not taken. */
function readLine(question: string, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return Promise.resolve(null)
  process.stdout.write(question)
  if (!reader && !piped) {
    const give = (line: string) => {
      const next = waiting.shift()
      if (next) next(line)
      else lines.push(line)
    }
    const end = () => {
      ended = true
      for (const next of waiting.splice(0)) next(null)
    }
    if (process.stdin.isTTY) {
      // a terminal: readline's line editing
      reader = createInterface({ input: process.stdin })
      reader.on('line', give)
      reader.on('close', end)
    } else {
      // a pipe or a file: lines end at \n (a \r before it is dropped), as the native and WASI hosts read them. readline
      // also ends a line at a lone \r and at U+2028 / U+2029, which JSON leaves in its strings unescaped
      piped = true
      let rest = ''
      process.stdin.setEncoding('utf8')
      process.stdin.on('data', (d: string) => {
        rest += d
        let from = 0
        for (let i = rest.indexOf('\n'); i >= 0; i = rest.indexOf('\n', from)) {
          give(rest.slice(from, i > from && rest[i - 1] === '\r' ? i - 1 : i))
          from = i + 1
        }
        rest = rest.slice(from)
      })
      process.stdin.on('end', () => {
        if (rest) give(rest.endsWith('\r') ? rest.slice(0, -1) : rest)
        rest = ''
        end()
      })
    }
  }
  if (lines.length) return Promise.resolve(lines.shift()!)
  if (ended) return Promise.resolve(null)
  return new Promise((resolve) => {
    const take = (line: string | null) => {
      signal?.removeEventListener('abort', withdraw)
      resolve(line)
    }
    const withdraw = () => {
      const at = waiting.indexOf(take)
      if (at >= 0) waiting.splice(at, 1)
      process.stderr.write('(withdrawn: nobody waits for this answer any more)\n')
      resolve(null)
    }
    waiting.push(take)
    signal?.addEventListener('abort', withdraw, { once: true })
  })
}

/**
 * Ctrl-C while an agent waits for its model stops that turn (the call answers "", the program goes on, as Ctrl-C
 * in a shell stops the command, not the shell); Ctrl-C at any other time ends the program as usual (130).
 */
function turnStops(): () => { stopped: Promise<void>; done: () => void } {
  const waiting = new Set<() => void>()
  process.on('SIGINT', () => {
    if (!waiting.size) process.exit(130)
    process.stderr.write('\n\x1b[2m(stopped)\x1b[0m\n')
    for (const stop of [...waiting]) stop()
    waiting.clear()
  })
  return () => {
    let stop!: () => void
    const stopped = new Promise<void>((r) => (stop = r))
    waiting.add(stop)
    return { stopped, done: () => waiting.delete(stop) }
  }
}

/** The next line; "" once input has ended, or when the question is withdrawn. */
const ask = async (question: string, signal?: AbortSignal, approval?: boolean): Promise<string> => (await readInput(question, signal, approval)) ?? ''

/** A check's "at line L:C" (lines of the joined program) as "at file:L:C" in the file the line belongs to. */
export function placed(msg: string, file: string, src: string, segments: { file: string; start: number; end: number }[] = []): string {
  return msg.replace(/ at line (\d+):(\d+)$/, (all, l: string, c: string) => {
    // one file: the same words as WASI and native builds print (they know no file names)
    if (!segments.length) return all
    // where line l starts in the joined source
    let at = 0
    for (let i = 1; i < +l; i++) at = src.indexOf('\n', at) + 1
    const seg = segments.find((g) => at >= g.start && at <= g.end)
    if (!seg) return all
    const before = src.slice(0, seg.start).split('\n').length - 1
    return ` at ${seg.file}:${+l - before}:${c}`
  })
}

/** Levenshtein distance, for "did you mean" on mistyped commands. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]
}

/** Model provider keys: the environment (.env included), then `tin secrets set NAME --local` (src/local-secrets.ts). */
let providerLookup: ((name: string) => string | undefined) | undefined
const tinHome = () => process.env.TIN_HOME ?? join(homedir(), '.tin')
const providerEnv = () => (providerLookup ??= withLocalSecrets((name) => process.env[name], tinHome()))

/** What each tin test of one file found (for a project run, which adds them up). */
const testCounts: { quietEmpty: boolean; header: string; files: { file: string; passed: number; failed: number; skipped?: number; standIn?: number }[] } = { quietEmpty: false, header: '', files: [] }

/** Under a test summary: the offline mock answered in some tests, so their passing says nothing about a model. */
const standInNote = (n: number) => `note: the offline mock, not a model, answered in ${n} test${n === 1 ? '' : 's'}: a pass there says nothing about a model, and no guarded call was approved`

/** What tin run and tin test pass to nodeModels so a named Tin model that cannot run gets the stand-in mock. */
async function standInOptions(compiled: CompileResult, wasm: Uint8Array, want: boolean): Promise<{ mockForTin: boolean; serverUp: boolean }> {
  // never for a program that listens or holds a connection: the mock would be answering other people
  const mockForTin = want && compiled.meta.agents.length > 0 && !parseModule(wasm).imports.some((i) => HELD_OPEN.includes(i.name))
  return { mockForTin, serverUp: mockForTin ? await tinServerAnswers(providerEnv()) : false }
}

/**
 * tin test [dir] [--filter text]: every .tin file with a test under dir (default: the project, from the nearest
 * tin.toml up, else here), skipping deps/, node_modules/ and hidden directories. Each file is compiled and run as
 * `tin test file` would; a file that does not compile counts as a failure.
 */
async function testProject(dir: string | undefined, rest: string[]): Promise<number> {
  let root = dir ?? '.'
  if (!dir) {
    for (let d = process.cwd(); ; d = dirname(d)) {
      if (existsSync(join(d, 'tin.toml'))) {
        root = relativePath(process.cwd(), d) || '.'
        break
      }
      if (dirname(d) === d) break
    }
  }
  const files = findTestFiles(root)
  if (!files.length) {
    console.error(`tin test: no .tin file under ${root} has a test. Declare one with:  test "name" { assertEq(1 + 1, 2) }`)
    return 1
  }
  const own = rest.filter((a, i) => a !== dir || i !== rest.indexOf(dir))
  if (!own.includes('--no-env-file')) {
    try {
      process.stderr.write(dotenvLine(loadDotenv('.', process.env, localNames(tinHome()))))
    } catch (e) {
      if (!(e instanceof DotenvError)) throw e
      console.error(`tin test: ${e.message}  (or skip it: --no-env-file)`)
      return 2
    }
  }
  const started = performance.now()
  testCounts.quietEmpty = true
  testCounts.files = []
  let broken = 0
  for (const f of files) {
    const before = testCounts.files.length
    // the file's name goes out before its first result (with --filter, a file none of whose tests match prints nothing)
    testCounts.header = `\n${f}`
    // the file's own run prints its results; a compile error is printed by it too and counts as a broken file
    await main(['test', f, '--no-env-file', ...own.filter((a) => a !== '--no-env-file')])
    if (testCounts.files.length === before) {
      broken++
      testCounts.files.push({ file: f, passed: 0, failed: 0 })
    }
  }
  testCounts.header = ''
  testCounts.quietEmpty = false
  const passed = testCounts.files.reduce((n, x) => n + x.passed, 0)
  const failed = testCounts.files.reduce((n, x) => n + x.failed, 0)
  const skipped = testCounts.files.reduce((n, x) => n + (x.skipped ?? 0), 0)
  const ran = testCounts.files.filter((x) => x.passed + x.failed + (x.skipped ?? 0) > 0).length
  const ms = (performance.now() - started).toFixed(0)
  if (own.includes('--filter') && passed + failed === 0) {
    console.error(`tin test: no test name contains '${flagOf(own, '--filter')}' in ${files.length} file${files.length === 1 ? '' : 's'}`)
    return 1
  }
  const standIn = testCounts.files.reduce((n, x) => n + (x.standIn ?? 0), 0)
  if (own.includes('--json')) {
    console.log(JSON.stringify({ type: 'summary', passed, failed, skipped, files: ran, broken, ms: Number(ms), ...(standIn ? { standIn } : {}) }))
    return failed || broken ? 1 : 0
  }
  console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}${broken ? `, ${broken} file${broken === 1 ? '' : 's'} did not compile` : ''} in ${ran} file${ran === 1 ? '' : 's'} (${ms} ms)`)
  if (standIn) console.log(standInNote(standIn))
  return failed || broken ? 1 : 0
}

/** The files a run of file depends on: the file, what it imports (not std), what it embeds, and tin.toml. */
function watchedFiles(file: string | undefined): string[] {
  const out = new Set<string>()
  if (existsSync('tin.toml')) out.add('tin.toml')
  if (!file || (existsSync(file) && statSync(file).isDirectory())) {
    // a project or a directory: every .tin file in it (a new test file shows up on the next change)
    const walk = (d: string) => {
      let names: string[] = []
      try {
        names = readdirSync(d)
      } catch {
        return
      }
      for (const n of names) {
        if (n.startsWith('.') || n === 'deps' || n === 'node_modules') continue
        const p = d === '.' ? n : join(d, n)
        try {
          if (statSync(p).isDirectory()) walk(p)
          else if (n.endsWith('.tin') || n.endsWith('.snap')) out.add(p)
        } catch {}
      }
    }
    walk(file ?? '.')
    return [...out]
  }
  out.add(file)
  try {
    const joined = bundle(file, readFileSync(file, 'utf8'))
    for (const s of joined.segments) if (!s.file.startsWith('std/') && existsSync(s.file)) out.add(s.file)
    try {
      const c = compile(joined.src, file, { segments: joined.segments, tests: true })
      const dir = dirname(file)
      for (const e of c.meta.embeds ?? []) out.add(dir === '.' ? e.path : join(dir, e.path))
    } catch {}
  } catch {}
  return [...out]
}

/**
 * tin run|test|check --watch: the command in a child process, started again (the old one stopped) whenever a file it
 * depends on changes. One line before each run, "changed: f.tin", so an agent driving it can follow.
 */
async function watchLoop(cmd: string, file: string | undefined, args: string[]): Promise<number> {
  const { watch } = await import('node:fs')
  const { spawn } = await import('node:child_process')
  let child: ReturnType<typeof spawn> | undefined
  let watchers: ReturnType<typeof watch>[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const start = () => {
    for (const w of watchers) w.close()
    const files = watchedFiles(file)
    watchers = files.map((f) => watch(f, () => changed(f)))
    child = spawn(process.execPath, [process.argv[1], cmd, ...args], { stdio: 'inherit' })
    child.on('exit', (code) => {
      if (child && child.exitCode !== null) console.error(`[watch] exit ${code ?? 'signal'}; waiting for a change to ${files.length === 1 ? files[0] : `${files.length} files`} (Ctrl+C stops)`)
    })
  }
  const changed = (f: string) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      console.error(`[watch] changed: ${f}`)
      const old = child
      child = undefined
      if (old && old.exitCode === null && old.signalCode === null) {
        const kill = setTimeout(() => old.kill('SIGKILL'), 1000)
        old.once('exit', () => (clearTimeout(kill), start()))
        old.kill('SIGTERM')
      } else start()
    }, 100)
  }
  start()
  await new Promise<void>((resolve) => process.once('SIGINT', () => (child?.kill('SIGTERM'), resolve())))
  for (const w of watchers) w.close()
  return 0
}

const flagOf = (args: string[], f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined)

/** The .tin files under root with a `test "..."` declaration, sorted; not in deps/, node_modules/ or hidden directories. */
function findTestFiles(root: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    let names: string[] = []
    try {
      names = readdirSync(d).sort()
    } catch {
      return
    }
    for (const n of names) {
      if (n.startsWith('.')) continue
      const p = d === '.' ? n : join(d, n)
      let st
      try {
        st = statSync(p)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (n !== 'deps' && n !== 'node_modules') walk(p)
      } else if (n.endsWith('.tin') && /^[ \t]*test(\.skip|\.only)?[ \t]+"/m.test(readFileSync(p, 'utf8'))) out.push(relativePath(process.cwd(), p) || p)
    }
  }
  walk(root)
  return out
}

installPreludeCache()

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv
  // tin's own flags come before \`--\`; everything after it belongs to the program (\`-- --yes\` must not approve tools)
  const flags = new Set((rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest).filter((a) => a.startsWith('--')))
  const oIndex = rest.indexOf('-o')
  const outFile = oIndex >= 0 ? rest[oIndex + 1] : undefined
  const valueFlags = ['--filter', '-o', '--cross', '--reach', '--record', '--replay', '--target', '--mic', '--speaker', '--repo', '--template', '--port', '--host']
  const dashdash = rest.indexOf('--')
  const own = dashdash >= 0 ? rest.slice(0, dashdash) : rest
  let file = own.find((a, i) => !a.startsWith('-') && !valueFlags.includes(own[i - 1]))
  // the program's own arguments: words after the file (not tin's flags), and everything after --
  const fileAt = file ? own.indexOf(file) : -1
  const programArgs = [...(fileAt >= 0 ? own.slice(fileAt + 1).filter((a, i, xs) => !a.startsWith('-') && !valueFlags.includes(xs[i - 1] ?? own[fileAt])) : []), ...(dashdash >= 0 ? rest.slice(dashdash + 1) : [])]
  // -o into a directory that is not there yet: make it, as go build -o and zig -femit-bin do (tinc does the same)
  if (cmd === 'build' && outFile && dirname(outFile) !== '.') {
    try {
      mkdirSync(dirname(outFile), { recursive: true })
    } catch (e) {
      let f = dirname(outFile)
      while (dirname(f) !== f && !existsSync(f)) f = dirname(f)
      console.error(`tin build: -o ${outFile}: ${existsSync(f) && !statSync(f).isDirectory() ? `${f} is a file` : `cannot make the directory ${dirname(outFile)} (${(e as Error).message})`}`)
      return 2
    }
  }
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(USAGE)
    return 0
  }
  // tin.ad commands parse their own flags; `tin deploy --target X` stays with the deploy lane
  if (cmd === 'mesh') return meshCli(rest)
  if (CLOUD_COMMANDS.includes(cmd) && !(cmd === 'deploy' && own.includes('--target'))) return cloudCli(cmd, rest)
  const known = ['--yes', '--trace', '--console', '--record', '--replay', '--mic', '--speaker', '--json', '--frozen', '--plain', '--check', '--caps', '--native', '--cross', '--preview1', '--target', '--reach', '--name', '--rev', '--allow-access-keys', '--repo', '--template', '--help', '--port', '--host', '--no-env-file', '--filter', '--update', '--watch', '--offline', '--allow', '--dry-run', '--undo', '--reason']
  const unknown = [...flags].find((f) => !known.includes(f))
  if (unknown && cmd !== 'lsp') {
    const near = known.find((k) => editDistance(k, unknown) <= 2)
    console.error(`tin: unknown flag ${unknown}${near ? ` (did you mean ${near}?)` : ''}`)
    if (['run', 'test', 'mcp'].includes(cmd)) console.error(`  to give it to the program, put it after --:  tin ${cmd} ${file ?? '<file.tin>'} -- ${unknown}`)
    console.error('  tin help lists every flag')
    return 2
  }
  const targetFlag = own.includes('--target') ? own[own.indexOf('--target') + 1] : undefined
  if (cmd === 'deploy' || (cmd === 'build' && (TARGET_NAMES.includes(targetFlag as never) || targetFlag === 'server'))) {
    // a platform build empties its folder: not one that holds anything else (src/output-guard.ts)
    const known = TARGET_NAMES.includes(targetFlag as never) || (cmd === 'build' && targetFlag === 'server')
    const refused = known && file ? refuseOutputDir(outFile ?? join('dist', targetFlag as string), file) : undefined
    if (refused) {
      console.error(`tin ${cmd}: ${refused}`)
      return 2
    }
    return deployCli(cmd, file, targetFlag, outFile, flags, own.includes('--repo') ? own[own.indexOf('--repo') + 1] : undefined)
  }
  if (cmd === 'version' || cmd === '--version') {
    console.log(VERSION)
    return 0
  }
  if (cmd === 'model') {
    const { modelCommand } = await import('./local-model-node.ts')
    return modelCommand(rest)
  }
  if (cmd === 'repl') {
    const tty = !!process.stdin.isTTY
    const repl = new Repl({
      bundle: (src) => bundle(join(process.cwd(), '<repl>.tin'), src),
      input: ask,
      env: (name) => process.env[name],
      fs: nodeFs,
      robots: nodeRobotHost(),
      mesh: zenohMesh(),
      models: nodeModels(providerEnv()),
      compile,
      approve: async (tool, input, context) => {
        if (flags.has('--yes')) return true
        const policy = approvePolicy(process.env.TIN_APPROVE, tool)
        if (policy !== undefined) return policy
        if (!tty) return process.stderr.write(noTerminal(tool)), false
        const answer = await ask(`\nallow ${tool}(${shownText(JSON.stringify(input))})? [y/N] `, context?.signal, true)
        return /^y(es)?$/i.test(answer.trim())
      },
    })
    if (tty) console.log(`tin ${VERSION} repl — :help for commands, Ctrl-D to leave`)
    for (;;) {
      let entry = await ask(tty ? 'tin> ' : '')
      if (ended && !entry && !lines.length) break
      while (Repl.incomplete(entry) && !(ended && !lines.length)) entry += '\n' + (await ask(tty ? '...  ' : ''))
      const command = entry.trim()
      if (command === ':quit' || command === ':q') break
      if (command === ':help') { console.log(REPL_HELP); continue }
      if (command === ':reset') { repl.reset(); console.log('session cleared'); continue }
      if (command === ':list') { process.stdout.write(repl.list()); continue }
      const r = await repl.eval(entry)
      if (r.out) process.stdout.write(r.out)
      if (r.error) console.error(r.error)
    }
    return 0
  }
  if (cmd === 'lsp') {
    // the editor talks JSON-RPC on stdin/stdout, so nothing else may print there
    const { serve } = await import('./lsp.ts')
    return serve()
  }
  if (cmd === 'doc') {
    const { docModule, pageHtml } = await import('./doc.ts')
    const { findRoot, readManifest } = await import('./pkg.ts')
    const { mkdirSync, readdirSync, existsSync } = await import('node:fs')
    let files = rest.filter((a, i) => !a.startsWith('-') && rest[i - 1] !== '-o')
    let title = files.length === 1 ? basename(files[0]) : 'API'
    if (!files.length) {
      // a project: every .tin file next to tin.toml and in src/, except main.tin
      const root = findRoot(process.cwd())
      // no tin.toml: a folder tin new made documents its main.tin
      if (!root && existsSync('main.tin')) files.push('main.tin')
      else if (!root) {
        console.error('tin doc: which files?  e.g.  tin doc lib.tin   (or run it in a folder with a tin.toml or a main.tin)')
        return 2
      }
      if (root) {
        title = readManifest(root).name
        const rel = (p: string) => relativePath(process.cwd(), p) || p
        for (const dir of [root, join(root, 'src')]) {
          if (!existsSync(dir)) continue
          for (const f of readdirSync(dir).sort()) if (f.endsWith('.tin') && f !== 'main.tin') files.push(rel(join(dir, f)))
        }
      }
    }
    const modules = []
    for (const f of files) {
      let text: string
      try {
        text = readFileSync(f, 'utf8')
      } catch {
        console.error(`tin: cannot read ${f}`)
        return 2
      }
      try {
        modules.push(docModule(text, f))
      } catch (e) {
        console.error(e instanceof TinError ? formatError(e, text, f) : `${f}: ${(e as Error).message}`)
        return 1
      }
    }
    if (flags.has('--json')) {
      console.log(JSON.stringify(modules, null, 2))
      return 0
    }
    const dir = outFile ?? 'doc'
    // every page is checked before the first is written
    for (const name of [...modules.map((m) => m.name), 'index']) {
      const refused = refuseOutput(join(dir, `${name}.html`), files, 'page')
      if (refused) {
        console.error(`tin doc: ${refused}`)
        return 2
      }
    }
    mkdirSync(dir, { recursive: true })
    for (const m of modules) writeFileSync(join(dir, `${m.name}.html`), pageHtml(modules, `${title}: ${m.name}`, m))
    writeFileSync(join(dir, 'index.html'), pageHtml(modules, title))
    const count = modules.reduce((n, m) => n + m.items.length, 0)
    console.log(`${join(dir, 'index.html')}  ${modules.length} file${modules.length === 1 ? '' : 's'}, ${count} item${count === 1 ? '' : 's'}`)
    return 0
  }
  if (cmd === 'publish' || cmd === 'yank' || cmd === 'search' || cmd === 'info') {
    const p = await import('./pkg-publish.ts')
    const out = { log: (x: string) => console.log(x), err: (x: string) => console.error(x) }
    const args = rest.filter((a, i) => !a.startsWith('-') && rest[i - 1] !== '--reason')
    if (cmd === 'search') return p.search(args, out)
    if (cmd === 'info' || cmd === 'yank') {
      if (!args[0]) {
        console.error(`tin ${cmd}: which package?  e.g.  tin ${cmd} @tin/tools${cmd === 'yank' ? '@0.1.0' : ''}`)
        return 2
      }
      return cmd === 'info' ? p.info(args[0], out) : p.yank(args[0], { undo: flags.has('--undo'), reason: rest.includes('--reason') ? rest[rest.indexOf('--reason') + 1] : undefined }, out)
    }
    const { findRoot } = await import('./pkg.ts')
    const root = findRoot(process.cwd())
    if (!root) {
      console.error('tin publish: no tin.toml here or above; a package needs one with [package] name = "@you/name" and version = "0.1.0"')
      return 2
    }
    return p.publish(root, { dryRun: flags.has('--dry-run') }, out)
  }
  if (cmd === 'add' || cmd === 'install') {
    const { add, install, findRoot } = await import('./pkg.ts')
    const value = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined)
    try {
      if (cmd === 'add') {
        const source = rest.find((a, i) => !a.startsWith('-') && !['--name', '--rev', '--allow'].includes(rest[i - 1]))
        if (!source) {
          console.error('tin add: what should be added?  e.g.  tin add https://github.com/you/geometry.git  or  tin add ../geometry')
          return 2
        }
        const r = await add(process.cwd(), source, { name: value('--name'), rev: value('--rev'), offline: flags.has('--offline'), allow: value('--allow')?.split(',') })
        if (r.created) console.log(`created tin.toml`)
        for (const line of r.result.log) console.log(`  ${line}`)
        console.log(`added ${r.name}${r.registry ? ` = "${r.registry}"` : ''}: import "${r.name}/<file>" (its <file>.tin), or import "${r.name}" (its lib.tin)`)
        return 0
      }
      const root = findRoot(process.cwd())
      if (!root) {
        console.error('tin install: no tin.toml here or above; create one with tin add <git url|path>')
        return 2
      }
      const r = await install(root, { frozen: flags.has('--frozen'), offline: flags.has('--offline'), allow: value('--allow')?.split(',') })
      for (const line of r.log) console.log(`  ${line}`)
      console.log(`${r.locked.length} package${r.locked.length === 1 ? '' : 's'} installed, tin.lock up to date`)
      return 0
    } catch (e) {
      console.error(`tin ${cmd}: ${(e as Error).message}`)
      return 1
    }
  }
  if (cmd === 'update' || cmd === 'outdated' || cmd === 'why' || cmd === 'remove') {
    const { findRoot } = await import('./pkg.ts')
    const h = await import('./pkg-hygiene.ts')
    const root = findRoot(process.cwd())
    if (!root) {
      console.error(`tin ${cmd}: no tin.toml here or above; create one with tin add <git url|path>`)
      return 2
    }
    const names = rest.filter((a) => !a.startsWith('-'))
    try {
      if (cmd === 'why' || cmd === 'remove') {
        if (names.length !== 1) {
          console.error(`tin ${cmd}: which package?  e.g.  tin ${cmd} geometry`)
          return 2
        }
        if (cmd === 'why') {
          const chains = h.why(root, names[0])
          if (!chains.length) {
            console.error(`tin why: nothing needs '${names[0]}'`)
            return 1
          }
          for (const c of chains) console.log(c.join(' → '))
          return 0
        }
        const r = await h.remove(root, names[0])
        console.log(`removed ${names[0]} from tin.toml`)
        if (r.stillNeeded.length) console.log(`  still installed: ${r.stillNeeded.map((c) => c.join(' → ')).join('; ')}`)
        console.log(`${r.result.locked.length} package${r.result.locked.length === 1 ? '' : 's'} installed, tin.lock up to date`)
        return 0
      }
      if (cmd === 'outdated') {
        let behind = 0
        for (const o of h.outdated(root)) {
          if (o.note) console.log(`${o.name}  ${o.note}`)
          else if (o.latest === o.locked) console.log(`${o.name}  ${o.locked.slice(0, 7)}  up to date`)
          else {
            behind++
            console.log(`${o.name}  ${o.locked.slice(0, 7)} → ${o.latest!.slice(0, 7)}  (tin update ${o.name})`)
          }
        }
        return behind ? 1 : 0
      }
      const r = await h.update(root, names, flags.has('--yes'))
      if (!r.changes.length) {
        console.log('everything is up to date')
        return 0
      }
      for (const c of r.changes) console.log(`  ${h.describeChange(c)}`)
      if (!r.applied) {
        console.error(`tin update: a package can now do more than before; tin.lock is unchanged. Read the change, then: tin update ${names.join(' ')}${names.length ? ' ' : ''}--yes`)
        return 1
      }
      console.log(`tin.lock updated`)
      return 0
    } catch (e) {
      console.error(`tin ${cmd}: ${(e as Error).message}`)
      return 1
    }
  }
  if (cmd === 'new') {
    const target = file
    if (!target) {
      console.error('tin new: what should the project be called?  e.g.  tin new hello')
      return 2
    }
    try {
      const template = own.includes('--template') ? own[own.indexOf('--template') + 1] : flags.has('--plain') ? 'plain' : 'agent'
      if (!(TEMPLATES as string[]).includes(template)) {
        console.error(`tin new: unknown template '${template}' (templates: ${TEMPLATES.join(', ')})`)
        return 2
      }
      const { files } = scaffold(target, template as Template)
      console.log(scaffoldNext(target, template as Template, files))
      return 0
    } catch (e) {
      console.error(`tin new: ${(e as Error).message}`)
      return 1
    }
  }
  if (cmd === 'fmt') {
    const files = rest.filter((a) => !a.startsWith('-'))
    if (!files.length) {
      console.error('tin fmt: which files?  e.g.  tin fmt main.tin')
      return 2
    }
    let bad = 0
    for (const f of files) {
      let src: string
      try {
        src = readFileSync(f, 'utf8')
      } catch {
        console.error(`tin: cannot read ${f}`)
        return 2
      }
      let out: string
      try {
        out = format(src)
      } catch (e) {
        console.error(e instanceof TinError ? formatError(e, src, f) : `${f}: ${(e as Error).message}`)
        return 1
      }
      if (out === src) continue
      bad++
      if (flags.has('--check')) console.log(f)
      else writeFileSync(f, out)
    }
    if (!flags.has('--check') && bad) console.error(`formatted ${bad} file${bad === 1 ? '' : 's'}`)
    return flags.has('--check') && bad ? 1 : 0
  }
  if (cmd === 'check' && flags.has('--caps')) return main(['caps', ...rest.filter((a) => a !== '--caps')])
  if (!['run', 'build', 'check', 'tools', 'caps', 'fix', 'test', 'mcp', 'serve'].includes(cmd)) {
    const near = ['run', 'build', 'check', 'tools', 'caps', 'fix', 'fmt', 'new', 'repl', 'test', 'lsp', 'add', 'install', 'update', 'outdated', 'why', 'remove', 'publish', 'yank', 'search', 'info', 'doc', 'mcp', 'serve', 'model', 'mesh', 'version', ...CLOUD_COMMANDS].find((c) => editDistance(c, cmd) <= 2)
    console.error(`tin: unknown command '${cmd}'${near ? ` (did you mean 'tin ${near}'?)` : ''}\n\nrun 'tin --help' for the full list`)
    return 2
  }
  // --watch: run it again whenever one of the files it is built from changes (its imports, embeds, tin.toml)
  if ((cmd === 'run' || cmd === 'test' || cmd === 'check') && flags.has('--watch')) return watchLoop(cmd, file, rest.filter((a) => a !== '--watch'))
  // tin test with no file, or a directory: every .tin file with tests under it (watchedFiles / the test walk in this file)
  if (cmd === 'test' && (!file || (existsSync(file) && statSync(file).isDirectory()))) return testProject(file, rest)
  if (!file) {
    // a project's main.tin (what tin new makes), as go test and cargo run need no file name
    if (existsSync('main.tin')) file = 'main.tin'
    else {
      let here: string[] = []
      try {
        here = readdirSync('.').filter((f) => f.endsWith('.tin')).sort()
      } catch {}
      console.error(`tin ${cmd}: which file? there is no main.tin here${here.length ? `; the .tin files here: ${here.slice(0, 8).join(', ')}${here.length > 8 ? ', ...' : ''}` : ''}\n  tin ${cmd} <file.tin>    (tin --help lists every command)`)
      return 2
    }
  }
  let src: string
  try {
    src = readFileSync(file, 'utf8')
  } catch {
    console.error(`tin: cannot read ${file}`)
    return 2
  }
  if (cmd === 'fix') {
    // Apply one suggested fix at a time and re-check, until it compiles or the compiler has no suggestion.
    const stubs: string[] = []
    // fixes that compile with a value or arm the compiler chose (S43): never silent
    const guesses: string[] = []
    for (let round = 0; round < 50; round++) {
      try {
        // with its imports, as tin run compiles it (the main file comes first, so its offsets are its own)
        let joined: ReturnType<typeof bundle>
        try {
          joined = bundle(file, src)
        } catch (e) {
          console.error(`tin: ${(e as Error).message}`)
          return 1
        }
        compile(joined.src, file, { segments: joined.segments })
        console.log(round ? `${file}: compiles after ${round} fix(es)${guesses.length ? `; ${guesses.length} of them made something up, check ${guesses.length === 1 ? 'it' : 'them'}:` : ''}` : `${file}: ok, nothing to fix`)
        for (const g of guesses) console.log(`  ${g}`)
        // a stub method compiles but panics: say so, so "compiles" is not read as "done"
        if (stubs.length) console.log(`${stubs.length} stub(s) panic until you write them: ${stubs.join(', ')}`)
        if (round) writeFileSync(file, src)
        return 0
      } catch (e) {
        if (!(e instanceof CompileError)) throw e
        // the first error in this file that has a fix: an error without one doesn't stop the others
        const d = e.diagnostics.find((x) => x.fix && x.file === file && src.slice(x.fix.start, x.fix.end) !== x.fix.text)
        const fix = d?.fix
        if (!d || !fix) {
          if (round) writeFileSync(file, src)
          console.error(e.message)
          if (guesses.length) console.error(`\nplaceholders already written, check them:\n${guesses.map((g) => `  ${g}`).join('\n')}`)
          const n = e.diagnostics.length
          console.error(`\ntin fix: ${round} fix(es) applied; ${n === 1 ? 'this error has' : `these ${n} errors have`} no automatic fix`)
          return 1
        }
        console.log(`${file}:${d.line}: ${d.message}\n  fix: ${fix.label}${fix.placeholder ? ' (a placeholder)' : ''}`)
        if (fix.placeholder) guesses.push(`line ${d.line}: ${fix.placeholder}`)
        for (const m of fix.text.matchAll(/panic\("([^"]+) is not written yet"\)/g)) stubs.push(m[1])
        src = src.slice(0, fix.start) + fix.text + src.slice(fix.end)
      }
    }
    console.error('tin fix: gave up after 50 rounds')
    return 1
  }
  // ./.env.local and ./.env for the keys the environment doesn't have (names on stderr, never values); launchers
  // only: tin build / --native / deploy never read them, so no artifact carries a secret (src/dotenv.ts)
  if ((cmd === 'run' || cmd === 'test' || cmd === 'serve') && !flags.has('--no-env-file')) {
    try {
      process.stderr.write(dotenvLine(loadDotenv('.', process.env, localNames(tinHome()))))
    } catch (e) {
      if (!(e instanceof DotenvError)) throw e
      console.error(`tin ${cmd}: ${e.message}  (or skip it: --no-env-file)`)
      return 2
    }
  }
  let wasm: Uint8Array
  let compiled: CompileResult
  // the program as compiled (imports joined): a panic's "at line L:C" is mapped back to its file
  let ran: { src: string; segments: { file: string; start: number; end: number }[] } = { src, segments: [] }
  try {
    let joined: ReturnType<typeof bundle>
    try {
      joined = bundle(file, src)
      ran = joined
    } catch (e) {
      console.error(`tin: ${(e as Error).message}`)
      return 1
    }
    const target = own.includes('--target') ? own[own.indexOf('--target') + 1] : undefined
    if (target !== undefined && !(cmd === 'build' && ['wasi', 'js'].includes(target)) && !(cmd === 'test' && target === 'wasi')) {
      console.error(cmd !== 'build' ? `tin ${cmd}: --target only applies to tin build (and tin test --target wasi)` : `tin build: unknown target '${target}' (targets: js, wasi, server, ${TARGET_NAMES.join(', ')})`)
      return 2
    }
    const native = (cmd === 'build' || cmd === 'test') && flags.has('--native')
    const wasi = target === 'wasi' || native
    if (flags.has('--preview1') && target !== 'wasi') {
      console.error('tin: --preview1 goes with --target wasi (a preview-1 core module instead of a WASI 0.2 component)')
      return 2
    }
    let flavor: ShimFlavor = native ? 'abi' : flags.has('--preview1') ? 'wasi' : 'p2'
    const testDispatch = cmd === 'test' && wasi ? true : undefined
    // a build runs somewhere else: only the agents a server lists get endpoints (tin serve, run and test are local)
    const deployed = cmd === 'build' || undefined
    const first = (serve: boolean) => compile(joined.src, file, { tests: cmd === 'test' || cmd === 'mcp', testDispatch, serve, deployed, segments: joined.segments, dataStart: wasi ? shimDataEnd(flavor) : undefined, backtrace: wasi || undefined })
    let implicit = false
    try {
      compiled = first(cmd === 'serve')
    } catch (e) {
      // agents and no main, for WASI / native: a server of their endpoints, as tin serve and tin deploy make it
      if (!(wasi && e instanceof CompileError && e.diagnostics.length === 1 && /no `fn main\(\)` found/.test(e.message))) throw e
      compiled = first(true)
      if (!compiled.meta.agents.length) throw e
      implicit = true
    }
    // std/sqlite on WASI: the shim with SQLite compiled in, whose data is larger, so Tin's data starts above it
    if (target === 'wasi' && sqliteFlavor(compiled.wasm, flavor) !== flavor) {
      flavor = sqliteFlavor(compiled.wasm, flavor)
      compiled = first(cmd === 'serve' || implicit)
    }
    // tasks without JSPI: the resumable lowering (src/resumable.ts), scheduled by the shim (wasi-shim/src/tasks.rs)
    // and agents: their loop and the mock model as Tin code (src/wasi-agents.ts). A program with a main is built as one
    // also when it declares a server (a build gives agents endpoints only through such a list: tin deploy reads it)
    const hasMain = () => WebAssembly.Module.exports(new WebAssembly.Module(compiled.wasm as BufferSource)).some((x) => x.name === 'main')
    if (cmd === 'build' && target === 'wasi' && flags.has('--preview1') && (compiled.meta.server || implicit) && !hasMain()) {
      console.error(`${file}: remove --preview1 to build the WASI 0.2 HTTP component this server needs`)
      return 1
    }
    if (wasi && !implicit && (!compiled.meta.server || hasMain())) {
      try {
        compiled = compileNoJs(joined.src, file, { tests: cmd === 'test' || undefined, testDispatch, deployed, segments: joined.segments, dataStart: shimDataEnd(flavor), backtrace: true, ...(native ? { sourceDir: dirname(resolvePath(file)) } : {}) })
      } catch (e) {
        if (!(e instanceof WasiAgentsError)) throw e
        console.error(`${file}: ${native ? '--native' : '--target wasi'}: ${e.message}; use \`tin run\``)
        return 1
      }
    }
    // a server (and no main) for WASI 0.2: a wasi:http/incoming-handler component, routed in Tin (src/wasi-serve.ts)
    if (target === 'wasi' && (flavor === 'p2' || flavor === 'p2sql') && (compiled.meta.server || compiled.meta.agents.some((a) => !a.voice)) && !WebAssembly.Module.exports(new WebAssembly.Module(compiled.wasm as BufferSource)).some((x) => x.name === 'main')) {
      try {
        compiled = compileWasiServer(joined.src, file, { segments: joined.segments, dataStart: shimDataEnd('p2serve'), tableStart: shimTableEnd('p2serve'), backtrace: true, deployed })
      } catch (e) {
        if (!(e instanceof WasiServeError)) throw e
        console.error(`${file}: --target wasi: ${e.message}`)
        return 1
      }
      flavor = 'p2serve'
    }
    // a server (and no main) natively: the same Tin router, behind the Host ABI's tin_serve(req) (src/native/abi.c listens)
    if (native && (compiled.meta.server || compiled.meta.agents.some((a) => !a.voice)) && !WebAssembly.Module.exports(new WebAssembly.Module(compiled.wasm as BufferSource)).some((x) => x.name === 'main')) {
      try {
        compiled = compileWasiServer(joined.src, file, { segments: joined.segments, dataStart: shimDataEnd('abiserve'), tableStart: shimTableEnd('abiserve'), backtrace: true, deployed, sourceDir: dirname(resolvePath(file)) }, true)
      } catch (e) {
        if (!(e instanceof WasiServeError)) throw e
        console.error(`${file}: --native: ${e.message}`)
        return 1
      }
      flavor = 'abiserve'
    }
    if (wasi) {
      try {
        wasm = buildWasi(compiled.wasm, flavor)
      } catch (e) {
        if (!(e instanceof WasiLinkError)) throw e
        console.error(`${file}: ${e.message}`)
        return 1
      }
    } else wasm = compiled.wasm
  } catch (e) {
    if (e instanceof CompileError) {
      // tin test --json: one line, like every other record, with the diagnostics and their fixes
      if (cmd === 'test' && flags.has('--json')) {
        console.log(JSON.stringify({ type: 'compile-error', file, diagnostics: e.diagnostics }))
        return 1
      }
      if (testCounts.header) console.log(testCounts.header)
      if (flags.has('--json')) console.log(JSON.stringify({ ok: false, diagnostics: e.diagnostics }, null, 2))
      else console.error(e.message)
      return 1
    }
    throw e
  }
  if (cmd === 'build') {
    const note = noEndpointsNote(compiled.meta)
    if (note) console.error(note)
  }
  if (cmd === 'serve') return serve(file, compiled, wasm, own)
  if (cmd === 'run' && compiled.meta.server && !compiled.meta.tests?.length && !WebAssembly.Module.exports(new WebAssembly.Module(wasm as BufferSource)).some((x) => x.name === 'main')) {
    console.error(`${file}: this program is a server (no fn main): start it with  tin serve ${file}`)
    return 1
  }
  if (cmd === 'check') {
    console.log(flags.has('--json') ? JSON.stringify({ ok: true, diagnostics: [] }) : `${file}: ok`)
    return 0
  }
  if (cmd === 'caps') {
    const reachIndex = own.indexOf('--reach')
    if (reachIndex >= 0) {
      const name = rest[reachIndex + 1]
      const who = name ? compiled.capabilities.whoReaches(name) : undefined
      if (!who) {
        console.error(`tin caps: no function named '${name ?? ''}' in ${file}`)
        return 2
      }
      console.log(`agents that can reach ${name}:    ${who.agents.join(', ') || 'none'}`)
      console.log(`functions that can reach ${name}: ${who.functions.join(', ') || 'none'}`)
      return 0
    }
    console.log(flags.has('--json') ? JSON.stringify(compiled.capabilities.report(), null, 2) : formatReport(compiled.capabilities.report()))
    return 0
  }
  // what this command reads: an output may not be one of them (src/output-guard.ts)
  const inputs = () => [file!, ...ran.segments.map((s) => s.file).filter((f) => !f.startsWith('std/')), ...(compiled.meta.embeds ?? []).map((e) => join(dirname(file!), e.path)), 'tin.toml']
  if (cmd === 'build') {
    const out = outFile ?? basename(file).replace(/\.tin$/, '') + (flags.has('--native') ? '' : '.wasm')
    const refused = refuseOutput(out, inputs(), 'build')
    if (refused) {
      console.error(`tin build: ${refused}`)
      return 2
    }
  }
  if (cmd === 'build' && flags.has('--native')) {
    const out = outFile ?? basename(file).replace(/\.tin$/, '')
    const hasRobotOpen = parseModule(compiled.wasm).imports.some((i) => i.name === 'robot_open')
    const unsupportedWorld = hasRobotOpen ? /\bworld\s*:\s*(feetech|py)\b/.exec(ran.src)?.[1] : undefined
    if (unsupportedWorld) {
      console.error(`${file}: --target wasi and --native do not support world: ${unsupportedWorld} yet; use \`tin run\``)
      return 1
    }
    try {
      // robots in a MuJoCo world: their verified files go to ~/.tin/robots/<id>/, where the executable loads them. A
      // program whose robots are in the built-in world or devices on the mesh links no MuJoCo (compiler/tinc.tin the same)
      const robots = hasRobotOpen && /\bworld\s*:\s*mujoco\b/.test(ran.src)
      if (robots) {
        const { materializeRobots } = await import('./robot-mujoco-node.ts')
        const { robotAssets } = await import('./robot-assets-load.ts')
        await materializeRobots((compiled.meta.robots ?? []).map((r) => r.id).filter((id) => robotAssets(id)))
      }
      await buildNative(wasm, out, { robots, mesh: usesMesh(compiled.wasm), sqlite: parseModule(compiled.wasm).imports.some((i) => i.name === 'sqlite_open'), http: parseModule(compiled.wasm).imports.some((i) => i.name === 'fetch' || i.name === 'http_start' || i.name === 'wsc_open'), port: compiled.meta.server ? compiled.meta.server.port ?? 8080 : undefined, hub: !!compiled.meta.server?.wsh?.length, guarded: compiled.meta.tools.filter((t) => t.guarded).map((t) => t.name), ceiling: compiled.meta.ceiling, cross: own.includes('--cross') ? own[own.indexOf('--cross') + 1] : undefined })
    } catch (e) {
      if (!(e instanceof NativeBuildError)) throw e
      console.error(`tin build --native: ${e.message}`)
      return 1
    }
    console.log(`${out}  native executable, ${statSync(out).size} bytes`)
    return 0
  }
  if (cmd === 'build') {
    const out = outFile ?? basename(file).replace(/\.tin$/, '') + '.wasm'
    writeFileSync(out, wasm)
    console.log(`${out}  ${wasm.length} bytes`)
    return 0
  }
  const flagValue = (name: string) => (own.includes(name) ? own[own.indexOf(name) + 1] : undefined)
  const speaker = flagValue('--speaker')
  const unplayable = speaker === undefined || speaker === '-' ? undefined : refuseOutput(speaker, inputs(), 'audio')
  if (unplayable) {
    console.error(`tin ${cmd}: --speaker: ${unplayable}`)
    return 2
  }
  const recordPath = flagValue('--record')
  const unrecordable = recordPath === undefined ? undefined : refuseOutput(recordPath, inputs(), 'tape')
  if (unrecordable) {
    console.error(`tin ${cmd}: --record: ${unrecordable}`)
    return 2
  }
  const replayPath = flagValue('--replay')
  const record = recordPath ? emptyTape() : undefined
  let replay: Tape | undefined
  if (replayPath) {
    try {
      replay = JSON.parse(readFileSync(replayPath, 'utf8'))
    } catch {
      console.error(`tin: cannot read tape ${replayPath}`)
      return 2
    }
  }
  if (cmd === 'test') {
    // Each test gets a fresh instance, so one test cannot disturb the next.
    const all = compiled.meta.tests ?? []
    if (!all.length) {
      console.error(`${file}: no tests. Declare one with:  test "name" { assertEq(1 + 1, 2) }`)
      return 1
    }
    // --filter text: the tests whose name contains it
    const filter = flagValue('--filter')
    const tests = filter === undefined ? all : all.filter((t) => t.name.includes(filter))
    if (!tests.length) {
      testCounts.files.push({ file, passed: 0, failed: 0 })
      if (testCounts.quietEmpty) return 0
      console.error(`${file}: no test name contains '${filter}' (tests: ${all.map((t) => JSON.stringify(t.name)).join(', ')})`)
      return 1
    }
    const colour = process.stdout.isTTY
    const paint = (code: string, text: string) => (colour ? `\x1b[${code}m${text}\x1b[0m` : text)
    // --json: one line per test, for agents (as check --json): where it is, how long it took, and for a failed
    // assertEq the call with expected and actual as separate fields
    const json = flags.has('--json')
    const lineOf = (name: string) => {
      const at = src.search(new RegExp(`^[ \\t]*test(\\.skip|\\.only)?[ \\t]+${JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm'))
      return at < 0 ? 0 : src.slice(0, at).split('\n').length
    }
    const record = (r: Record<string, unknown>) => console.log(JSON.stringify({ type: 'test', file, ...r }))
    let failed = 0
    let skipped = 0
    const started = performance.now()
    if (testCounts.header && !json) console.log(testCounts.header)
    const snaps = new SnapshotFile(file, flags.has('--update'), !!process.env.CI && process.env.CI !== 'false' && process.env.CI !== '0')
    const ranAll = new Set<string>()
    // tin test --target wasi / --native: the module or executable built once (with the dispatch main), run once per test
    const onHost = own.includes('--target') ? 'wasi' : flags.has('--native') ? 'native' : undefined
    let runBuilt: ((i: number) => { status: number | null; stdout: string; stderr: string }) | undefined
    if (onHost) {
      const tmp = mkdtempSync(join(tmpdir(), 'tin-test-'))
      if (onHost === 'native') {
        const exe = join(tmp, 'tests')
        try {
          await buildNative(wasm, exe, { robots: false, mesh: usesMesh(compiled.wasm), http: parseModule(compiled.wasm).imports.some((i) => i.name === 'fetch' || i.name === 'http_start' || i.name === 'wsc_open') })
        } catch (e) {
          if (!(e instanceof NativeBuildError)) throw e
          console.error(`tin test --native: ${e.message}`)
          return 1
        }
        runBuilt = (i) => {
          const r = spawnSync(exe, [String(i)], { encoding: 'utf8', env: { ...process.env, TIN_TEST_ASSERT: '1' } })
          return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
        }
      } else {
        const mod = join(tmp, 'tests.wasm')
        writeFileSync(mod, wasm)
        const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
        if (!wasmtime) {
          console.error('tin test --target wasi: wasmtime is not installed (curl https://wasmtime.dev/install.sh -sSf | bash)')
          return 1
        }
        runBuilt = (i) => {
          // a WASI 0.2 component may use wasi:http; a preview-1 core module cannot ask for it
          const r = spawnSync(wasmtime, ['run', ...(flags.has('--preview1') ? [] : ['-S', 'http']), '--dir', '.', '--env', 'TIN_TEST_ASSERT=1', mod, String(i)], { encoding: 'utf8' })
          return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
        }
      }
    }
    // how many tests the offline mock answered in (a named or default model that cannot run here)
    let standIns = 0
    const modelOptions = onHost ? { mockForTin: false, serverUp: false } : await standInOptions(compiled, wasm, true)
    // test.only: when a file has one, only those run; test.skip never runs (both are still type-checked)
    const only = tests.some((t) => t.only)
    for (const t of tests) {
      if (t.skip || (only && !t.only)) {
        skipped++
        if (json) record({ name: t.name, line: lineOf(t.name), status: 'skipped', why: t.skip ? 'test.skip' : 'not test.only' })
        else console.log(`${paint('33', '-')} ${t.name} ${paint('2', t.skip ? '(skipped)' : '(not test.only)')}`)
        continue
      }
      let output = ''
      let assertion: { call: string; expected: string; actual: string } | undefined
      const t0 = performance.now()
      if (runBuilt) {
        const r = runBuilt(Number(t.export.slice(5)))
        const ms = Number((performance.now() - t0).toFixed(1))
        output = r.stdout
        // the shim's marker line (tin_test_fail): <n>:<call><n>:<expected><n>:<actual>
        let err = r.stderr
        const mark = err.indexOf('\x1etin-assert ')
        if (mark >= 0) {
          const end = err.indexOf('\n', mark)
          const line = Buffer.from(err.slice(mark + 12, end < 0 ? undefined : end))
          const parts: string[] = []
          let at = 0
          for (let k = 0; k < 3 && at < line.length; k++) {
            const colon = line.indexOf(58, at)
            const n = Number(line.subarray(at, colon).toString())
            parts.push(line.subarray(colon + 1, colon + 1 + n).toString())
            at = colon + 1 + n
          }
          if (parts.length === 3) assertion = { call: parts[0], expected: parts[1], actual: parts[2] }
          err = err.slice(0, mark) + (end < 0 ? '' : err.slice(end + 1))
        }
        if (r.status === 0) {
          if (json) record({ name: t.name, line: lineOf(t.name), status: 'pass', ms, ...(output ? { output } : {}) })
          else console.log(`${paint('32', '✔')} ${t.name} ${paint('2', `(${ms} ms)`)}`)
        } else {
          failed++
          // "panic: <message>\n  in ..." as the JS runner says <message>
          const p = err.match(/(?:^|\n)panic: ([^]*?)(?:\n {2}in |\n*$)/)
          const message = p ? p[1].trimEnd() : `exited with status ${r.status}${err.trim() ? `: ${err.trim()}` : ''}`
          if (json) record({ name: t.name, line: lineOf(t.name), status: 'fail', ms, message, ...(assertion ? { assertion } : {}), ...(output ? { output } : {}) })
          else {
            console.log(`${paint('31', '✖')} ${t.name}`)
            console.log(message.split('\n').map((l) => `    ${l}`).join('\n'))
            if (output) console.log(output.trimEnd().split('\n').map((l) => '    | ' + l).join('\n'))
          }
        }
        continue
      }
      try {
        const instance = await instantiate(wasm, {
          externs: await loadImports(compiled.meta, file),
          replay: replay ? structuredClone(replay) : undefined,
          write: (text) => (output += text),
          env: (name) => process.env[name],
      fs: nodeFs,
      robots: nodeRobotHost(),
      mesh: zenohMesh(),
          models: nodeModels(providerEnv(), modelOptions),
          onStandIn: () => standIns++,
          compile,
          // --yes, else TIN_APPROVE (as tin run); a test never prompts
          approve: async (tool) => flags.has('--yes') || (approvePolicy(process.env.TIN_APPROVE, tool) ?? false),
          onAssert: (call, expected, actual) => (assertion = { call, expected, actual }),
          snapshot: (text) => {
            const r = snaps.check(t.name, text)
            if (r.error && r.expected !== undefined) assertion = { call: 'assertSnapshot', expected: r.expected, actual: text }
            return r.error
          },
        })
        await settled(instance.run(t.export))
        ranAll.add(t.name)
        const ms = Number((performance.now() - t0).toFixed(1))
        if (json) record({ name: t.name, line: lineOf(t.name), status: 'pass', ms, ...(output ? { output } : {}) })
        else console.log(`${paint('32', '✔')} ${t.name} ${paint('2', `(${ms} ms)`)}`)
      } catch (e) {
        failed++
        const ms = Number((performance.now() - t0).toFixed(1))
        const message = `${e instanceof TinPanic ? '' : 'runtime error: '}${describeError(e)}`
        if (json) record({ name: t.name, line: lineOf(t.name), status: 'fail', ms, message, ...(e instanceof TinPanic && assertion ? { assertion } : {}), ...(output ? { output } : {}) })
        else {
          console.log(`${paint('31', '✖')} ${t.name}`)
          console.log(message.split('\n').map((l) => `    ${l}`).join('\n'))
          if (output) console.log(output.trimEnd().split('\n').map((l) => '    | ' + l).join('\n'))
        }
      }
    }
    const ms = (performance.now() - started).toFixed(0)
    // with --filter, tests that did not run keep their snapshots
    snaps.save(filter === undefined ? ranAll : new Set())
    const snapNote = snaps.written || snaps.updated ? `${[snaps.written ? `${snaps.written} snapshot${snaps.written === 1 ? '' : 's'} written` : '', snaps.updated ? `${snaps.updated} updated` : ''].filter(Boolean).join(', ')} (${snaps.path})` : ''
    if (snapNote && !json) console.log(`  ${snapNote}`)
    testCounts.files.push({ file, passed: tests.length - failed - skipped, failed, skipped, standIn: standIns })
    if (json && !testCounts.quietEmpty) console.log(JSON.stringify({ type: 'summary', passed: tests.length - failed - skipped, failed, skipped, files: 1, ms: Number(ms), ...(standIns ? { standIn: standIns } : {}) }))
    else if (!testCounts.quietEmpty) {
      console.log(`\n${tests.length - failed - skipped} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''} ${paint('2', `(${ms} ms)`)}`)
      if (standIns) console.log(standInNote(standIns))
    }
    return failed ? 1 : 0
  }
  let externs
  try {
    // import mcp: a server's questions are asked at the terminal (never under tin mcp, whose stdin is the protocol);
    // its progress and log lines go to --trace, its warnings to stderr
    const dim = (line: string) => process.stderr.write(`\x1b[2m${line}\x1b[0m\n`)
    externs = await loadImports(compiled.meta, file, {
      ask: cmd !== 'mcp' && process.stdin.isTTY ? (question, signal) => readInput(question, signal, true) : undefined,
      trace: flags.has('--trace') ? dim : undefined,
      warn: (line) => process.stderr.write(line + '\n'),
    })
  } catch (e) {
    console.error(`tin: ${(e as Error).message}`)
    return 1
  }
  const { nodeVoiceHost } = await import('./audio-node.ts')
  const { voiceModels } = await import('./voice-models.ts')
  const voice = nodeVoiceHost({ mic: flagValue('--mic'), speaker: flagValue('--speaker'), models: voiceModels(providerEnv()) })
  const { telemetryFromEnv } = await import('./otel.ts')
  if (flags.has('--console')) {
    const { consoleTelemetryEnv } = await import('./cloud-cli.ts')
    const e = consoleTelemetryEnv({ env: (n) => process.env[n], home: process.env.TIN_HOME ?? join(homedir(), '.tin') })
    if ('error' in e) { console.error(`tin run --console: ${e.error}`); return 1 }
    Object.assign(process.env, e)
  }
  const telemetry = telemetryFromEnv((name) => process.env[name], { service: basename(file).replace(/\.tin$/, ''), writeErr: (s) => process.stderr.write(s), sdk: { language: 'tin', version: VERSION }, secrets: Object.entries(process.env) })
  const instance = await instantiate(wasm, {
    telemetry,
    voice: voice.host,
    externs,
    record,
    replay,
    // under tin mcp, stdout carries the protocol: the program's own output goes to stderr
    write: (text) => (cmd === 'mcp' ? process.stderr : process.stdout).write(text),
    writeErr: (text) => process.stderr.write(text),
    input: cmd === 'mcp' ? undefined : readInput,
    env: (name) => process.env[name],
      fs: nodeFs,
      robots: nodeRobotHost(),
      mesh: zenohMesh(),
    args: programArgs,
    models: nodeModels(providerEnv(), await standInOptions(compiled, wasm, cmd === 'run')),
    compile,
    trace: flags.has('--trace') ? (line) => process.stderr.write(`\x1b[2m${line}\x1b[0m\n`) : undefined,
    interrupt: cmd === 'run' ? turnStops() : undefined,
    approve: async (tool, input, context) => {
      if (flags.has('--yes')) return true
      const policy = approvePolicy(process.env.TIN_APPROVE, tool)
      if (policy !== undefined) return policy
      // tin mcp: the person behind the MCP client, when it can show a form (elicitation)
      const call = context?.via as import('./mcp-server.ts').McpCall | undefined
      if (cmd === 'mcp' && call?.elicit) return (await import('./mcp-server.ts')).askByElicitation(call, tool, input, context?.signal)
      if (!process.stdin.isTTY) return process.stderr.write(noTerminal(tool)), false
      const answer = await ask(`\nallow ${tool}(${shownText(JSON.stringify(input))})? [y/N] `, context?.signal, true)
      return /^y(es)?$/i.test(answer.trim())
    },
  })
  if (cmd === 'tools') {
    console.log(JSON.stringify(instance.toolSpecs(), null, 2))
    return 0
  }
  if (cmd === 'mcp') {
    if (!compiled.meta.tools.length) {
      console.error(`${file}: no tool fns to serve. Declare one with:  tool fn add(a: int, b: int): int => a + b`)
      return 1
    }
    const { serveMcp } = await import('./mcp.ts')
    await serveMcp({ instance, name: basename(file).replace(/\.tin$/, ''), version: VERSION, input: process.stdin, output: process.stdout, capabilities: compiled.capabilities.toolCapabilities() })
    return 0
  }
  try {
    await settled(instance.run())
    return 0
  } catch (e) {
    if (e instanceof TinExit) return e.code
    // an agent with no key / provider is a setup problem with a fix, not a bug in the program: no "panic", no backtrace
    const setup = e instanceof TinPanic && /^[\w.]+: (no model key: |no model provider for |model call failed: (not authorised |no model server |the Tin model ))/.test(e.message)
    const kind = setup ? 'error' : e instanceof TinPanic ? 'panic' : e instanceof TapeMismatch ? 'replay' : 'runtime error'
    const trace = kind === 'replay' || setup ? [] : tinBacktrace(e)
    console.error(`\n${kind}: ${placed(describeError(e), file, ran.src, ran.segments)}${trace.map((l) => `\n  ${l}`).join('')}`)
    return 1
  } finally {
    await voice.close()
    // spans still queued go out before exit (bounded: a dead collector cannot hold the exit)
    await telemetry?.shutdown()
    if (record && recordPath) {
      writeFileSync(recordPath, JSON.stringify(record, null, 1) + '\n')
      console.error(`recorded ${record.model.length} model call(s) to ${recordPath}${record.model.length ? '' : ' (nothing called a real model; agents on "mock" answer the same every run without a tape)'}`)
    }
  }
}

/**
 * A run that must end: when Node has nothing left that could wake it and it has not, it never will. (Node would then
 * exit with status 0, and tin test would report nothing, as if every test had passed.)
 */
async function settled(run: Promise<void>): Promise<void> {
  let idle!: () => void
  // (rejected from the event loop, not from beforeExit itself: whatever runs next needs the loop to go on)
  const never = new Promise<never>((_, reject) => (idle = () => setImmediate(() => reject(new TinPanic('main never finished: it waits for something that can no longer happen')))))
  process.once('beforeExit', idle)
  try {
    await Promise.race([run, never])
  } finally {
    process.off('beforeExit', idle)
  }
}

// `tin run big.tin | head` closes the pipe early; that is the reader's choice, not a crash.
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') process.exit(0)
  throw e
})

/**
 * tin serve's log, a line per request: the lines of one turn of the event loop leave in one write (a write per line
 * was a tenth of a hello request's time), in order with everything else on stdout, and the last ones before an exit.
 */
const serveLines: string[] = []
let serveFlushing = false
const flushServeLog = (atExit = false) => {
  serveFlushing = false
  if (!serveLines.length) return
  const text = serveLines.join('\n') + '\n'
  serveLines.length = 0
  if (!atExit) return void process.stdout.write(text)
  try {
    writeSync(1, text)
  } catch {}
}
let serveExitHooked = false
const serveLog = (line: string) => {
  serveLines.push(line)
  if (!serveExitHooked) (serveExitHooked = true), process.on('exit', () => flushServeLog(true))
  if (serveFlushing) return
  serveFlushing = true
  setImmediate(flushServeLog)
}

/** \`tin serve\`: the program's server on localhost, recompiled when the file changes. */
async function serve(file: string, compiled: CompileResult, wasm: Uint8Array, own: string[]): Promise<number> {
  const { createHandler } = await import('./serve.ts')
  const { voiceModels } = await import('./voice-models.ts')
  const { listen } = await import('./serve-node.ts')
  const { watch } = await import('node:fs')
  const value = (name: string) => (own.includes(name) ? own[own.indexOf(name) + 1] : undefined)
  const portText = value('--port') ?? process.env.PORT ?? String(compiled.meta.server?.port ?? 8080)
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`tin serve: --port must be a number from 0 to 65535, not '${portText}'`)
    return 2
  }
  const host = value('--host') ?? '127.0.0.1'
  // POST /mcp: one MCP server across reloads, so a client listening hears toolsListChanged
  const { mcpShared, mcpCapabilities } = await import('./serve.ts')
  const shared = mcpShared()
  const mcpOf = (c: CompileResult) => ({
    capabilities: mcpCapabilities(c.capabilities),
    origins: (process.env.TIN_MCP_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean),
    shared,
  })
  const make = async (c: CompileResult, w: Uint8Array) =>
    createHandler({
      mcp: mcpOf(c),
      wasm: new WebAssembly.Module(w as BufferSource),
      wasmBytes: w,
      env: (name) => process.env[name],
      fs: nodeFs,
      robots: nodeRobotHost(),
      mesh: zenohMesh(),
      // provider keys come from providerEnv() (env + `tin secrets set --local`), as for run/test/repl
      models: () => nodeModels(providerEnv()),
      voiceModels: () => voiceModels(providerEnv()),
      log: serveLog,
      // TIN_APPROVE comes from env above (a project's .env never sets it: src/dotenv.ts); host: its warning
      host,
      runtime: { externs: await loadImports(c.meta, file), compile },
    })
  let handler = await make(compiled, wasm)
  flushServeLog()  // what making the handler said (the TIN_APPROVE note) comes before the address
  const { port: actual } = await listen(() => handler, port, host)
  const base = `http://${host === '0.0.0.0' ? 'localhost' : host}:${actual}`
  console.log(`${handler.server.name} on ${base}`)
  for (const r of handler.server.routes) console.log(`  ${r.method.padEnd(6)} ${base}${r.path}`)
  const wsBase = base.replace(/^http/, 'ws')
  for (const w of handler.server.wsh ?? []) console.log(`  WS     ${wsBase}${w.path}   (handlers)`)
  for (const w of handler.server.ws) console.log(`  WS     ${wsBase}${w.path} → ${w.agent}`)
  for (const a of handler.server.agents) {
    if (handler.meta.agents.find((x) => x.name === a)?.voice) {
      console.log(`  WS     ${wsBase}/agents/${a}/ws   (voice agent: PCM16 audio in and out)`)
      continue
    }
    console.log(`  POST   ${base}/agents/${a}   (agent; SSE with Accept: text/event-stream)`)
    console.log(`  WS     ${wsBase}/agents/${a}/ws   (one conversation per socket)`)
  }
  if (handler.server.agents.some((a) => !handler.meta.agents.find((x) => x.name === a)?.voice) || handler.server.tools?.length) console.log(`  MCP    ${base}/mcp`)
  console.log('reloads when the file or what it imports or embeds changes; Ctrl+C stops')
  let timer: ReturnType<typeof setTimeout> | undefined
  // the same files as --watch (imports, embeds, tin.toml), re-read after every reload since imports can change
  let watchers: ReturnType<typeof watch>[] = []
  const rewatch = () => {
    for (const w of watchers) w.close()
    watchers = watchedFiles(file).map((f) => watch(f, reload))
  }
  const reload = () => {
    clearTimeout(timer)
    timer = setTimeout(async () => {
      try {
        const src = readFileSync(file, 'utf8')
        const joined = bundle(file, src)
        const c = compile(joined.src, file, { segments: joined.segments, serve: true })
        handler = await make(c, c.wasm)
        console.log(`reloaded ${file}`)
      } catch (e) {
        console.error(e instanceof CompileError ? `${e.message}\n(still serving the last version that compiled)` : `tin serve: ${(e as Error).message}`)
      }
      rewatch()
    }, 50)
  }
  rewatch()
  return new Promise<number>(() => {})
}

// Exit once stdout and stderr have handed everything to the OS: on macOS a pipe is written asynchronously, and
// process.exit drops what is still queued (a program's last lines were lost when its reader was slow, under load)
function exitFlushed(code: number) {
  let pending = 1
  const done = () => { if (--pending === 0) process.exit(code) }
  for (const s of [process.stdout, process.stderr]) {
    if (s.writableLength > 0 && !s.destroyed) {
      pending++
      s.write('', done)
    }
  }
  done()
}

main(process.argv.slice(2)).then(
  (code) => exitFlushed(code),
  (e) => {
    console.error(e)
    exitFlushed(70)
  },
)
