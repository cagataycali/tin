// Runs one "Learn Tin today" snippet with the real compiler and checks it against
// what the page promises. Used at docs build (components/Learn.astro) and by
// `npm test` (tests/learn.test.ts), so a chapter can never drift from the language.
//
// Conventions, all under examples/learn/<NN-chapter>/:
//   name.tin          must compile and run; its output must equal name.out
//   name.fails.tin    must be rejected; the compiler's message must equal name.err
//   name.panics.tin   must compile, then stop with a panic; name.out holds output + 'panic: …'
//   name.test.tin     run like `tin test`: each test block in a fresh instance; name.out holds
//                     one '✔ test' or '✖ test' + message line per test, then 'N passed, M failed'
//   task-N.tin        a task's starting point (must compile and match task-N.out)
//   task-N.solution.tin + .out   the hidden solution, checked like any snippet
//   name.caps.tin     prints what `tin caps` prints: what each agent can reach
//                     (a first line `// run: --reach fn` prints `tin caps --reach fn` instead)
//   name.tools.tin    prints what `tin tools` prints: the tool specs a model sees, as JSON
//   name.serve.tin    a server (\`tin serve\`): each line of name.requests (\`GET /path\`, or
//                     \`POST /path the body\`) is sent to its fetch handler; name.out holds each
//                     request, the status and the body. Not run in the page (no server there).
// A first line `// run: --replay tests/tapes/x.json` runs from a recorded tape (path from the repo root).
// A first line `// run: --trace` adds the agent-loop trace (which `tin run --trace` writes to stderr)
// to the output, where it happened. A first line `// run: --yes` approves every guarded tool call (like `tin run --yes`).
// A snippet that imports "std/mesh" runs on its own in-process mesh (src/mesh-host.ts memMesh): no network.
//   *.mjs             a JS module a snippet imports with `import js "./x.mjs"` (resolved like `tin run`)
//   name.in           stdin for name.tin: one line per input() call
//   (files)           a snippet that calls readFile, writeFile, listDir, mkdirAll or command() runs in a new empty
//                     folder, and has no playground link (a browser has no files)
//   lib/*.tin         a module some snippet imports (`import "./lib/x.tin"`); not run on its own.
//                     Imports are joined in memory the way `tin run` joins them (src/modules.ts).

import { bundle } from '../../../src/modules.ts'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatReport } from '../../../src/caps.ts'
import { compile, CompileError } from '../../../src/compiler.ts'
import { describeError, instantiate } from '../../../src/runtime.ts'
import { loadImports } from '../../../src/interop.ts'
import { standInModels } from '../../../src/stand-in.ts'
import { nodeFs } from '../../../src/fs-node.ts'
import type { FsHost } from '../../../src/fs-host.ts'
import { memMesh } from '../../../src/mesh-host.ts'

/** The repo root, for `--replay` tapes. */
// From source that is three levels up; once Astro has bundled this file it may live elsewhere,
// so fall back to the working directory (the repo root for npm test, docs/ for the docs build).
export const REPO = [resolve(dirname(fileURLToPath(import.meta.url)), '../../..'), process.cwd(), resolve(process.cwd(), '..')]
  .find((d) => existsSync(resolve(d, 'tests/tapes'))) ?? process.cwd()

export interface Snippet {
  /** e.g. '01-hello/hello' or '01-hello/typo.fails' */
  name: string
  src: string
  /** contents of name.out (run) or name.err (fails) */
  expected: string | undefined
  /** reads another learn file by name ('13-modules/lib/joints'), for `import` */
  lookup?: (name: string) => string | undefined
}

const IMPORT = /^import\s+"([^"]+)"[ \t]*$/gm

/** Joins `import "./x.tin"` files in memory, like src/modules.ts does from disk. */
export function joinImports(name: string, src: string, lookup?: Snippet['lookup']): { src: string; segments: { file: string; start: number; end: number }[] } {
  let stdImports = false
  const chapter = name.split('/')[0]
  const seen = new Set<string>([name])
  const parts: { file: string; text: string }[] = []
  const pending: [string, string][] = []
  const visit = (n: string, text: string) => {
    const blanked = text.replace(IMPORT, (line, spec: string) => {
      // the standard library written in Tin (import "std/mesh"): src/modules.ts namespaces it; keep the line for it
      if (spec.startsWith('std/')) { stdImports = true; return line }
      const target = [...n.split('/').slice(0, -1), ...spec.replace(/\.tin$/, '').split('/')]
        .reduce<string[]>((acc, p) => (p === '.' || p === '' ? acc : p === '..' ? acc.slice(0, -1) : [...acc, p]), []).join('/')
      if (!seen.has(target)) {
        seen.add(target)
        const body = lookup?.(target)
        if (body === undefined) throw new Error(`learn: examples/learn/${n}.tin imports "${spec}", but examples/learn/${target}.tin does not exist`)
        pending.push([target, body])
      }
      return ' '.repeat(line.length)
    })
    parts.push({ file: n === name ? fileName(n) : n.slice(chapter.length + 1) + '.tin', text: blanked })
  }
  visit(name, src)
  while (pending.length) {
    const [n, t] = pending.shift()!
    visit(n, t)
  }
  if (stdImports) {
    // one file importing the standard library: joined the way tin run joins it
    if (parts.length !== 1) throw new Error(`learn: examples/learn/${name}.tin mixes "std/…" imports with local ones (not supported in learn snippets)`)
    const j = bundle(resolve(REPO, 'examples/learn', name + '.tin'), src)
    return { src: j.src, segments: j.segments }
  }
  if (parts.length === 1) return { src: parts[0].text, segments: [] }
  const segments: { file: string; start: number; end: number }[] = []
  let out = ''
  for (const part of parts) {
    if (out) out += '\n'
    segments.push({ file: part.file, start: out.length, end: out.length + part.text.length })
    out += part.text
  }
  return { src: out, segments }
}

/** A snippet that reads or writes files or runs programs: it runs in a new empty folder, and not in the playground.
 * Its commands run for real (they come from committed snippets and tapes: keep them harmless). */
export const usesFiles = (src: string) => /\b(command|readFile|writeFile|listDir|mkdirAll)\(/.test(src)

/** The real files and programs, with `dir` as the folder relative paths and commands start in. */
function folderFs(dir: string): FsHost {
  // a path outside the folder is refused: a snippet runs on the machine of whoever builds the docs
  const at = (p: string) => {
    const full = resolve(dir, p)
    if (full !== dir && !full.startsWith(dir + sep)) throw new Error(`${p}: outside the snippet's folder`)
    return full
  }
  return {
    read: (p) => nodeFs.read(at(p)),
    write: (p, d) => nodeFs.write(at(p), d),
    list: (p) => nodeFs.list(at(p)),
    stat: (p) => nodeFs.stat(at(p)),
    info: (p) => nodeFs.info!(at(p)),
    change: (op, a, b) => nodeFs.change!(op, at(a), typeof b === 'string' ? at(b) : b),
    exec: (cmd, args, inherit, o) => nodeFs.exec!(cmd, args, inherit, { env: [], clear: false, timeoutMs: 0, ...o, cwd: at(o?.cwd ?? '') }),
  }
}

/** mock: the mock answered for the Tin model, so the page labels the output. */
export interface SnippetResult { fails: boolean; text: string; mock?: boolean }

const norm = (s: string) => s.replace(/\r\n/g, '\n').trimEnd()

export function fileName(name: string): string {
  return name.split('/').pop()!.replace(/\.(fails|panics|test|tools|caps|serve)$/, '') + '.tin'
}

export async function runSnippet({ name, src, expected, lookup }: Snippet): Promise<SnippetResult> {
  const fails = name.endsWith('.fails')
  const panics = name.endsWith('.panics')
  const where = `examples/learn/${name}.tin`
  if (expected === undefined) throw new Error(`learn: ${where} has no ${fails ? '.err' : '.out'} file next to it (write what it must print)`)
  const yes = /^\/\/ run:.*--yes/.test(src)
  const traced = /^\/\/ run:.*--trace/.test(src)
  const tapePath = /^\/\/ run:.*--replay (\S+)/.exec(src)?.[1]
  const replay = tapePath ? JSON.parse(readFileSync(resolve(REPO, tapePath), 'utf8')) : undefined
  let text: string
  let mock = false
  const models = standInModels(() => (mock = true))
  try {
    const joined = joinImports(name, src, lookup)
    const isTest = name.endsWith('.test')
    const compiled = compile(joined.src, fileName(name), { segments: joined.segments, tests: isTest, serve: name.endsWith('.serve') })
    const { wasm, meta } = compiled
    if (fails) throw new Error(`learn: ${where} should be rejected by the compiler, but it compiles`)
    let out = ''
    if (isTest) {
      const tests = meta.tests ?? []
      if (!tests.length) throw new Error(`learn: ${where} is a .test file with no test blocks`)
      let failed = 0
      for (const t of tests) {
        let output = ''
        try {
          const instance = await instantiate(wasm, { write: (x) => (output += x), models, compile, replay: replay ? structuredClone(replay) : undefined, approve: yes ? async () => true : undefined })
          await instance.run(t.export)
          out += `✔ ${t.name}\n`
        } catch (e) {
          failed++
          out += `✖ ${t.name}\n    ${describeError(e)}\n`
          if (output) out += output.trimEnd().split('\n').map((l) => '    | ' + l).join('\n') + '\n'
        }
      }
      out += `\n${tests.length - failed} passed, ${failed} failed\n`
      text = norm(out)
    } else if (name.endsWith('.caps')) {
      const reach = /^\/\/ run:.*--reach (\w+)/.exec(src)?.[1]
      if (reach) {
        const who = compiled.capabilities.whoReaches(reach)
        if (!who) throw new Error(`learn: ${where} asks --reach ${reach}, but there is no function named ${reach}`)
        text = norm(`agents that can reach ${reach}:    ${who.agents.join(', ') || 'none'}\nfunctions that can reach ${reach}: ${who.functions.join(', ') || 'none'}`)
      } else text = norm(formatReport(compiled.capabilities.report()))
    } else if (name.endsWith('.serve')) {
      const { createHandler } = await import('../../../src/serve.ts')
      const reqFile = resolve(REPO, 'examples/learn', name + '.requests')
      if (!existsSync(reqFile)) throw new Error(`learn: ${where} is a .serve file with no ${name}.requests next to it`)
      const h = createHandler({ wasm: new WebAssembly.Module(wasm as BufferSource), models: () => models, log: (line) => void (/^[A-Z]+ \S+ \d{3} \d+ms$/.test(line) || (out += line + '\n')) })   // print() shows; the access log (timings) does not
      for (const line of readFileSync(reqFile, 'utf8').split('\n').filter((l) => l.trim())) {
        const m = /^(GET|POST|PUT|PATCH|DELETE) (\S+)(?: (.*))?$/.exec(line)
        if (!m) throw new Error(`learn: ${name}.requests: '${line}' is not 'METHOD /path [body]'`)
        const res = await h.fetch(new Request('http://localhost:8080' + m[2], { method: m[1], body: m[3] }))
        const loc = res.headers.get('location')
        out += `${m[1]} ${m[2]}${m[3] ? ` '${m[3]}'` : ''}\n→ ${res.status}${loc ? ` location: ${loc}` : ''}\n${(await res.text()).trimEnd()}\n\n`
      }
      text = norm(out)
    } else if (name.endsWith('.tools')) {
      const instance = await instantiate(wasm, { write: () => {}, compile })
      text = JSON.stringify(instance.toolSpecs(), null, 2)
    } else {
      // `import js "./x.mjs"` resolves next to the snippet, as `tin run` does. A module that can't
      // answer an extern stops the program before it starts: in a .panics snippet that's the output.
      let externs
      try {
        externs = await loadImports(meta, resolve(REPO, 'examples/learn', name + '.tin'))
      } catch (e) {
        if (!panics) throw new Error(`learn: ${where} could not load its JS imports: ${(e as Error).message}`)
        text = norm(`tin: ${(e as Error).message}`)
        if (text !== norm(expected)) throw new Error(`learn: ${where} output changed.\n--- expected ---\n${norm(expected)}\n--- actual ---\n${text}`)
        return { fails, text }
      }
      // name.in next to the snippet is its stdin, one line per input() call ('' after the last, as at EOF).
      // Each line is echoed after its prompt, the way it looks when you type it in a terminal.
      const inFile = resolve(REPO, 'examples/learn', name + '.in')
      const stdin = existsSync(inFile) ? readFileSync(inFile, 'utf8').replace(/\n$/, '').split('\n') : []
      const input = async (prompt: string) => {
        const line = stdin.shift() ?? ''
        out += prompt + line + '\n'
        return line
      }
      const folder = usesFiles(joined.src) ? mkdtempSync(resolve(tmpdir(), 'tin-learn-')) : undefined
      // `import "std/mesh"`: a private in-process mesh of its own, so nothing leaves this process
      const mesh = /^import\s+"std\/mesh"/m.test(src) ? memMesh() : undefined
      const instance = await instantiate(wasm, { write: (t) => (out += t), models, input, compile, replay, externs, mesh, fs: folder ? folderFs(folder) : undefined, approve: yes ? async () => true : undefined, trace: traced ? (line: string) => (out += line + '\n') : undefined })
      try {
        await instance.run()
        if (panics) throw new Error(`learn: ${where} should panic, but it ran to the end`)
      } catch (e) {
        if (!panics || String((e as Error).message).startsWith('learn:')) throw panics ? e : new Error(`learn: ${where} failed at run time: ${describeError(e)}\n--- output so far ---\n${out}`)
        out += `panic: ${describeError(e)}\n`
      } finally {
        if (folder) rmSync(folder, { recursive: true, force: true })
      }
      text = norm(out)
    }
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    if (!fails) throw new Error(`learn: ${where} does not compile:\n${e.message}`)
    text = norm(e.message)
  }
  if (text !== norm(expected)) {
    throw new Error(`learn: ${where} ${fails ? 'error message' : 'output'} changed.\n--- expected ---\n${norm(expected)}\n--- actual ---\n${text}`)
  }
  return { fails, text, mock }
}

/**
 * A `name.host.mjs` snippet is a JavaScript host for a Tin program (chapter 28). It is run with
 * Node from the repo root, and what it prints must equal `name.host.out`. Returns that output.
 */
export async function runHost(name: string): Promise<string> {
  const { execFileSync } = await import('node:child_process')
  const file = resolve(REPO, 'examples/learn', name + '.mjs')
  const outFile = resolve(REPO, 'examples/learn', name + '.out')
  let text: string
  try {
    text = norm(execFileSync(process.execPath, [file], { cwd: REPO, encoding: 'utf8', timeout: 20000 }))
  } catch (e) {
    throw new Error(`learn: ${name}.mjs failed: ${(e as any).stderr || (e as Error).message}`)
  }
  if (process.env.LEARN_UPDATE) (await import('node:fs')).writeFileSync(outFile, text + '\n')
  if (!existsSync(outFile)) throw new Error(`learn: ${name}.mjs has no .out file next to it`)
  const expected = norm(readFileSync(outFile, 'utf8'))
  if (text !== expected) throw new Error(`learn: ${name}.mjs output changed.\n--- expected ---\n${expected}\n--- actual ---\n${text}`)
  return text
}
