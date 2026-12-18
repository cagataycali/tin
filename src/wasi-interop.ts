// `import py` and `import js` in native builds: the client written in Tin, compiled into the program, that answers
// their extern fns through a python3 process and a node process, as tin run's src/py.ts and src/interop.ts do.
// compileNoJs and compileWasiServer (src/wasi-agents.ts, src/wasi-serve.ts) add it (externsSource, here, with
// mcpExterns of src/wasi-mcp.ts; compiler/nojs.tin njInteropExterns writes the same text for tinc): one function
// __tin_extern_<name> per extern, which the checker calls in place of js_call (src/checker.ts externBody), and
// __tin_extern_check, which the checker makes the first call of main.
//
// The same behaviour as tin run:
// - Python: one process per program (python3 on the PATH, or $PYTHON, or a .venv next to the source), running
//   PY_BRIDGE, the bridge tin run runs; one JSON object per line; arguments by name; every extern checked before main
//   (the module imports, the name is a function, its parameters match), with the same messages.
// - JavaScript: one node process runs JS_BRIDGE: it imports each module (a relative path, node:, an installed package)
//   and resolves every extern as src/interop.ts loadImports does, with its messages; async functions are awaited.
//   What the JavaScript writes to stdout is the program's output, as in tin run, where it runs in the same process.
// - Values cross as JSON and come back through the strict decoders of the agent runtime (runtime.ts fromJS's words);
//   i64 crosses as {"__int": "digits"}, as tin run sends it.
// - A Python exception or a JS throw is Err(message) for an extern that returns Result, else the program stops with
//   "runtime error: <message>" (describeError's words). Where panics are caught (a program whose agents have tools, a
//   server's request) it is a panic with the same message: a tool's error for the model, the request's 500.
// - The bridges' stdout carries only the protocol: Python's goes to a descriptor of its own (PY_BRIDGE), node's
//   writes come back as {"out": text}. Their stderr is the program's (src/native/tinhost.c, the "b" option).
// - A bridge starts at the extern check, before main (a server: at its request's first extern call), and goes when the
//   program does: tinhost.c kills it at exit, a panic and a runtime error included; Ctrl-C reaches it with the program.
//   A server's worker keeps its bridges for its next request (tinhost.c hands the same process back, already checked).
// - Cancelling: a task waits for an answer the way sleep waits (it reads only what is there, then naps), so other
//   tasks run, `within` ends the wait and a stopped task stops there. The call itself runs to its end in the bridge,
//   as under tin run, and its answer is skipped when it comes. A program without tasks waits in the read.
//
// What differs from tin run: a synchronous JS throw stops the program without the JavaScript frames of its backtrace;
// a panic (where panics are caught) says "panic:" where tin run says "runtime error:"; a server checks its externs at
// a worker's first request that needs them, not at start; an extern of no import block, in a program that also
// imports an MCP server, is answered by the js imports only; the modules are found in the folder of the source as it
// was when built; and a JavaScript call is a JSON round trip (tens of microseconds) instead of a call in-process.
//
// Browser-safe: imports nothing from Node.

import type { CompileResult } from './compiler.ts'
import type { TypeDesc } from './ir.ts'
import { mcpExterns, mcpImports } from './wasi-mcp.ts'

type Meta = CompileResult['meta']
type Extern = NonNullable<Meta['externs']>[number]
const q = (s: string) => JSON.stringify(s).replace(/\{/g, '\\{')

/**
 * The bridge tin run (src/py.ts) and native programs run in Python. Natively (--stderr) print() goes straight to
 * stderr, which the program shares with Python; under tin run it is collected per call and sent with the reply.
 */
export const PY_BRIDGE = String.raw`
import sys, io, os, json, importlib, inspect, traceback, dataclasses
# the replies have a descriptor of their own: whatever Python, a C library or a program it starts writes to stdout
# goes to stderr, never into the protocol
out = os.fdopen(os.dup(1), 'w')
os.dup2(2, 1)
# a print() inside Python must not end up in the protocol: under tin run it is collected per call and sent with the
# reply, so Tin writes it to stderr in order, before the call returns; a native program (--stderr) shares its stderr
# with Python, so it goes straight there
direct = sys.argv[1:] == ['--stderr']
if direct:
    # Ctrl-C reaches Python with the program: it ends quietly, as under tin run (where node has gone first)
    import signal
    signal.signal(signal.SIGINT, signal.SIG_DFL)
mods = {}
def mod(name):
    if name not in mods:
        mods[name] = importlib.import_module(name)
    return mods[name]
def plain(v):
    if dataclasses.is_dataclass(v) and not isinstance(v, type):
        return dataclasses.asdict(v)
    if isinstance(v, (set, frozenset, tuple)):
        return list(v)
    if hasattr(v, 'tolist'):
        return v.tolist()  # numpy arrays and scalars
    if hasattr(v, 'item'):
        return v.item()
    if hasattr(v, '_asdict'):
        return v._asdict()
    raise TypeError(f'{type(v).__name__} cannot cross to Tin (only JSON-shaped values can)')
def floats(v, shape):
    # JSON writes 2.0 as 2: make Tin floats Python floats again, by the declared Tin type
    if shape == 'f':
        return float(v) if isinstance(v, int) and not isinstance(v, bool) else v
    if isinstance(shape, list) and isinstance(v, list):
        return [floats(x, shape[0]) for x in v]
    if isinstance(shape, dict) and isinstance(v, dict):
        return {k: floats(x, shape[k]) if k in shape else x for k, x in v.items()}
    return v
def exact(v):
    # integers past 2**53 do not survive a JSON number in JavaScript: send their digits
    if isinstance(v, int) and not isinstance(v, bool) and abs(v) > 2**53:
        return {'__int': str(v)}
    if isinstance(v, list):
        return [exact(x) for x in v]
    if isinstance(v, dict):
        return {k: exact(x) for k, x in v.items()}
    return v
def decode(o):
    return int(o['__int']) if set(o) == {'__int'} else o
def check(m, name, params):
    """None when the extern fits, else why not. Sets how to call: by name, or by position."""
    f = getattr(mod(m), name, None)
    if f is None:
        return f"module '{m}' has no '{name}'"
    if not callable(f):
        return f"'{m}.{name}' is not a function"
    try:
        sig = inspect.signature(f)
    except (TypeError, ValueError):
        positional.add((m, name))  # a builtin without a signature: pass in declared order
        return None
    ps = list(sig.parameters.values())
    if any(p.kind == p.VAR_POSITIONAL for p in ps) or any(p.kind == p.POSITIONAL_ONLY for p in ps):
        # f(*values) or f(a, /): Tin's parameters are passed in the order they are declared
        positional.add((m, name))
        fixed = [p for p in ps if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]
        need = len([p for p in fixed if p.default is p.empty])
        if len(params) < need or (len(params) > len(fixed) and not any(p.kind == p.VAR_POSITIONAL for p in ps)):
            most = len(fixed)
            count = str(need) if most == need else f"{need} to {most}"
            return f"'{m}.{name}' takes {count} argument{'' if most == 1 else 's'} by position; the extern fn declares {len(params)}"
        return None
    if any(p.kind == p.VAR_KEYWORD for p in ps):
        return None
    named = {p.name for p in ps}
    for p in params:
        if p not in named:
            return f"'{m}.{name}' has no parameter '{p}' (it takes: {', '.join(sig.parameters) or 'nothing'})"
    for p in ps:
        if p.default is p.empty and p.name not in params:
            return f"'{m}.{name}' needs the argument '{p.name}', which the extern fn does not declare"
    return None
positional = set()
for line in sys.stdin:
    req = json.loads(line, object_hook=decode)
    rid = req['id']
    if not direct:
        sys.stdout = printed = io.StringIO()
    try:
        if req['op'] == 'check':
            res = {'id': rid, 'ok': True, 'value': check(req['module'], req['name'], req['params'])}
        else:
            f = getattr(mod(req['module']), req['name'])
            a = {k: floats(v, req['shapes'].get(k)) for k, v in req['args'].items()}
            v = f(*a.values()) if (req['module'], req['name']) in positional else f(**a)
            # NaN and infinities are not JSON: an error, not a line the other side cannot read
            res = {'id': rid, 'ok': True, 'value': exact(json.loads(json.dumps(v, default=plain, allow_nan=False)))}
        text = json.dumps(res, default=plain, allow_nan=False)
    except BaseException as e:
        if isinstance(e, (KeyboardInterrupt, SystemExit)):
            raise
        text = json.dumps({'id': rid, 'ok': False, 'error': f'{type(e).__name__}: {e}'})
    if not direct and printed.getvalue():
        out.write(json.dumps({'id': rid, 'printed': printed.getvalue()}) + '\n')
    out.write(text + '\n')
    out.flush()
`

/**
 * The bridge a native program runs its JavaScript in: `node --input-type=module -e JS_BRIDGE`, in the folder of the
 * program's source. It finds and checks the modules and externs as src/interop.ts loadImports does, with its messages.
 */
export const JS_BRIDGE = String.raw`
// The JavaScript of a native Tin program (src/wasi-interop.ts): one JSON object per line on stdin and on stdout.
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
const write = process.stdout.write.bind(process.stdout)
const send = (o) => write(JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? { __int: v.toString() } : v)) + '\n')
// what the program's JavaScript writes to stdout is the program's output (under tin run it shares the process)
process.stdout.write = (chunk, enc, cb) => {
  send({ out: typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof enc === 'string' ? enc : 'utf8') })
  const done = typeof enc === 'function' ? enc : cb
  if (typeof done === 'function') done()
  return true
}
const modules = []
const answer = new Map()
const npmName = (spec) => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')
function listedIn(dir, pkg) {
  for (let d = dir; ; d = dirname(d)) {
    const p = join(d, 'package.json')
    if (existsSync(p)) {
      try {
        const j = JSON.parse(readFileSync(p, 'utf8'))
        if ([j.dependencies, j.devDependencies, j.optionalDependencies].some((x) => x && pkg in x)) return p
      } catch {}
    }
    if (dirname(d) === d) return undefined
  }
}
async function load(spec, dir) {
  const file = join(dir, 'main.tin')
  let url
  if (spec.startsWith('node:')) url = spec
  else if (spec.startsWith('.') || spec.startsWith('/')) {
    const path = resolve(dir, spec)
    if (!existsSync(path)) throw new Error('import js "' + spec + '": there is no file ' + path)
    url = pathToFileURL(path).href
  } else {
    try {
      url = pathToFileURL(createRequire(file).resolve(spec)).href
    } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') throw new Error('import js "' + spec + '": ' + e.message.split('\n')[0])
      const pkg = npmName(spec)
      const listed = listedIn(dir, pkg)
      const fix = listed ? listed + ' lists it; install its dependencies:  cd ' + dirname(listed) + ' && npm install' : 'install it next to the program:  npm install ' + pkg
      throw new Error('import js "' + spec + '": the npm package ' + pkg + ' is not installed (no node_modules/' + pkg + ' in ' + dir + ' or a folder above it); ' + fix)
    }
  }
  try {
    modules.push({ spec, mod: await import(url) })
  } catch (e) {
    throw new Error('import js "' + spec + '": ' + e.message.split('\n')[0])
  }
}
function resolveAll(externs, imports) {
  for (const x of externs) {
    if (x.module !== undefined) {
      const m = modules.find((m) => m.spec === x.module)
      if (!m || typeof m.mod[x.name] !== 'function') throw new Error('import js "' + x.module + '" has no exported function \'' + x.name + "'")
      answer.set(x.name, m.mod)
      continue
    }
    const found = modules.filter((m) => typeof m.mod[x.name] === 'function')
    if (!found.length) throw new Error("no imported module exports a function '" + x.name + "' (imports: " + imports.join(', ') + ')')
    if (found.length > 1) throw new Error("'" + x.name + "' is exported by " + found.map((m) => '"' + m.spec + '"').join(' and ') + '; say which one answers it:\n  import js "' + found[0].spec + '" {\n    ' + x.sig + '\n  }')
    answer.set(x.name, found[0].mod)
  }
}
const big = (_, v) => (v && typeof v === 'object' && Object.keys(v).length === 1 && typeof v.__int === 'string' ? BigInt(v.__int) : v)
createInterface({ input: process.stdin })
  .on('line', async (line) => {
    let req
    try {
      req = JSON.parse(line, big)
    } catch {
      return
    }
    const id = req.id
    try {
      if (req.op === 'import') await load(req.spec, req.dir)
      else if (req.op === 'resolve') resolveAll(req.externs, req.imports)
      else {
        const mod = answer.get(req.name)
        if (!mod) throw new Error("no imported module exports a function '" + req.name + "'")
        let v = await mod[req.name](...Object.values(req.args))
        if (v instanceof Uint8Array && req.str) v = new TextDecoder().decode(v)
        try {
          return send({ id, ok: true, value: v === undefined ? null : v })
        } catch (e) {
          throw new Error(req.name + ': ' + e.message)
        }
      }
      send({ id, ok: true })
    } catch (e) {
      // the Err of a Result extern, and what tin run says when it stops (runtime.ts describeError)
      const error = e instanceof Error ? e.message : String(e)
      const message = String(e?.message ?? e)
      send({ id, ok: false, error, ...(message !== error ? { message } : {}), ...(e instanceof RangeError ? { range: true } : {}) })
    }
  })
  .on('close', () => process.exit(0))
`

/** Which import answers an extern natively: 'py' and 'js' here, 'mcp' in src/wasi-mcp.ts, '' none. */
export function externKind(meta: Meta, x: Extern): 'py' | 'js' | 'mcp' | '' {
  const imports = meta.imports ?? []
  if (x.module !== undefined) return x.module.startsWith('py:') ? 'py' : x.module.startsWith('mcp:') ? 'mcp' : 'js'
  // an extern of no import block: the one import's when it is the only one (src/wasi-mcp.ts), else a js import's
  if (imports.length === 1 && imports[0].startsWith('mcp:')) return 'mcp'
  return imports.some((s) => !s.startsWith('py:') && !s.startsWith('mcp:')) ? 'js' : ''
}

/** Whether the program imports Python or JavaScript (then the native client checks them before main). */
export function hasInterop(meta: Meta): boolean {
  return (meta.imports ?? []).some((s) => !s.startsWith('mcp:'))
}

/** Whether every extern fn has an answer without JavaScript in the program; `mcp`: MCP servers count. */
export function allAnswered(meta: Meta, mcp = true): boolean {
  return (meta.externs ?? []).every((x) => {
    const k = externKind(meta, x)
    return k === 'py' || k === 'js' || (mcp && k === 'mcp')
  })
}

/** src/py.ts floatShape: where the floats are ('f', [shape] for arrays, {field: shape} for structs). */
function floatShape(types: TypeDesc[], id: number, depth = 0): unknown {
  const t: any = types[id]
  if (depth > 8) return null
  if (t.k === 'float' || t.k === 'duration' || t.k === 'frequency' || t.k === 'angle') return 'f'
  if (t.k === 'array') return [floatShape(types, t.elem, depth + 1)]
  if (t.k === 'enum' && t.base === 'Option') return floatShape(types, t.variants[0].fields[0].type, depth + 1)
  if (t.k === 'struct') return Object.fromEntries(t.fields.map((f: any) => [f.name, floatShape(types, f.type, depth + 1)]))
  return null
}

/** Where an argument holds an i64 ('i', [shape], {field: shape}); null: nowhere. It crosses as {"__int": "digits"}. */
function intShape(types: TypeDesc[], id: number, depth = 0): unknown {
  const t: any = types[id]
  if (depth > 8) return null
  if (t.k === 'i64') return 'i'
  if (t.k === 'array') {
    const e = intShape(types, t.elem, depth + 1)
    return e === null ? null : [e]
  }
  if (t.k === 'enum' && t.base === 'Option') return intShape(types, t.variants[0].fields[0].type, depth + 1)
  if (t.k === 'struct' && !t.std) {
    const fs = t.fields.filter((f: any) => !f.name.startsWith('__')).map((f: any) => [f.name, intShape(types, f.type, depth + 1)]).filter((f: any) => f[1] !== null)
    return fs.length ? Object.fromEntries(fs) : null
  }
  return null
}

/** src/interop.ts typeName: how the ambiguity error names a declared type. */
function shortName(types: TypeDesc[], id: number): string {
  const t = types[id] as any
  return t.k === 'array' ? shortName(types, t.elem) + '[]' : t.k === 'struct' || t.k === 'enum' ? t.name : t.k
}

/**
 * The functions that answer the program's import py / import js externs, the check before main and the client.
 * `dir`: the folder of the program's source (the bridges' working directory, where modules are found).
 * `decoder(id, true)` / `encoder(id)`: the codecs of src/wasi-agents.ts.
 */
export function interopExterns(meta: Meta, dir: string, typeName: (id: number) => string, decoder: (id: number, strict?: boolean) => string, encoder: (id: number) => string): string {
  const types = meta.types as TypeDesc[]
  const imports = meta.imports ?? []
  const out: string[] = []
  for (const x of meta.externs ?? []) {
    const kind = externKind(meta, x)
    if (kind !== 'py' && kind !== 'js') continue
    const fields = (types[x.args] as any).fields as { name: string; type: number }[]
    const params = fields.map((f) => `${f.name}: ${typeName(f.type)}`).join(', ')
    const ret: any = x.ret >= 0 ? types[x.ret] : undefined
    const result = ret?.k === 'enum' && ret.base === 'Result'
    // the request without its id and arguments, as tin run sends it (py.ts send, after the id)
    const tail = kind === 'py'
      ? { op: 'call', module: x.module!.slice(3), name: x.name, shapes: Object.fromEntries(fields.map((f) => [f.name, floatShape(types, f.type)])) }
      : { op: 'call', name: x.name, ...(ret?.k === 'string' ? { str: true } : {}) }
    const args = fields.map((f) => {
      const shape = intShape(types, f.type)
      const enc = `${encoder(f.type)}(${f.name})`
      return `(${q(f.name)}, ${shape === null ? enc : `__tin_xb_big(${enc}, ${q(JSON.stringify(shape))})`})`
    })
    const call = `__tin_xb_call(${kind === 'py' ? 0 : 1}, ${q(JSON.stringify(tail))}, Obj([${args.join(', ')}]))`
    // what comes back: i64 digits ({"__int"}) as the decimal string the decoder reads
    const ints = (id: number) => (intShape(types, id) !== null ? (j: string) => `__tin_xb_ints(${j})` : (j: string) => j)
    let body: string
    if (x.ret < 0) body = `  match ${call} {\n    Ok(_) => {}\n    Err(e) => panic(__tin_xb_fail(e))\n  }`
    else if (result) {
      const ok = ret.variants[0].fields[0].type
      const err = ret.variants[1].fields[0].type
      const okDec = decoder(ok, true)
      const errArm = (types[err] as any).k === 'string'
        ? `Err(__tin_xb_err(e))`
        : `match ${decoder(err, true)}(Str(__tin_xb_err(e)), ${q(x.name + '.value')}) {\n      Ok(v) => Err(v)\n      Err(w) => panic(__tin_xb_bad(w))\n    }`
      body = `  match ${call} {\n    Ok(j) => match ${okDec}(${ints(ok)('j')}, ${q(x.name + '.value')}) {\n      Ok(v) => Ok(v)\n      Err(e) => panic(__tin_xb_bad(e))\n    }\n    Err(e) => ${errArm}\n  }`
    } else body = `  match ${call} {\n    Ok(j) => match ${decoder(x.ret, true)}(${ints(x.ret)('j')}, ${q(x.name)}) {\n      Ok(v) => v\n      Err(e) => panic(__tin_xb_bad(e))\n    }\n    Err(e) => panic(__tin_xb_fail(e))\n  }`
    out.push(`fn __tin_extern_${x.name}(${params})${x.ret >= 0 ? `: ${typeName(x.ret)}` : ''} {\n${body}\n}`)
  }
  // the check before main: every import in order (src/interop.ts loadImports), then the js externs
  const checks: string[] = []
  for (const spec of imports) {
    if (spec.startsWith('mcp:')) continue
    if (spec.startsWith('py:')) {
      const wants = (meta.externs ?? []).filter((x) => x.module === spec).map((x) => [x.name, ((types[x.args] as any).fields as { name: string }[]).map((f) => f.name)])
      checks.push(`  __tin_xp_check(${q(spec.slice(3))}, ${q(JSON.stringify(wants))})?`)
    } else checks.push(`  __tin_xj_import(${q(spec)})?`)
  }
  const js = imports.some((s) => !s.startsWith('py:') && !s.startsWith('mcp:'))
  if (js) {
    const resolve = (meta.externs ?? []).filter((x) => externKind(meta, x) === 'js').map((x) => {
      const fields = (types[x.args] as any).fields as { name: string; type: number }[]
      const sig = `extern fn ${x.name}(${fields.map((f) => `${f.name}: ${shortName(types, f.type)}`).join(', ')})${x.ret >= 0 ? ': ' + shortName(types, x.ret) : ''}`
      return { name: x.name, ...(x.module !== undefined ? { module: x.module } : {}), sig }
    })
    checks.push(`  __tin_xj_resolve(${q(JSON.stringify(resolve))}, ${q(JSON.stringify(imports))})?`)
  }
  const py = imports.some((s) => s.startsWith('py:'))
  out.push(`fn __tin_extern_check() {\n  __tin_xb_check(true)\n}`)
  out.push(`fn __tin_xb_imports(): Result<bool, string> {\n${checks.join('\n')}\n  Ok(true)\n}`)
  out.push(`fn __tin_xb_dir(): string => ${q(dir)}`)
  out.push(`fn __tin_xp_bridge(): string => ${q(py ? PY_BRIDGE : '')}`)
  out.push(`fn __tin_xj_bridge(): string => ${q(js ? JS_BRIDGE : '')}`)
  return out.join('\n') + '\n' + INTEROP_CLIENT
}

/** What the program the client is compiled into does (the callers write it): tasks (the resumable lowering), and
 *  whether a failed call panics (a panic is caught there: agents with tools, a server) or stops it as tin run does. */
export function interopFlags(tasks: boolean, panics: boolean): string {
  return `fn __tin_xb_tasks(): bool => ${tasks}\nfn __tin_xb_panics(): bool => ${panics}\n`
}

/** The functions that answer a native program's externs: MCP servers' (src/wasi-mcp.ts), then Python's and JavaScript's. */
export function externsSource(meta: Meta, dir: string, typeName: (id: number) => string, decoder: (id: number, strict?: boolean) => string, encoder: (id: number) => string): string {
  const parts: string[] = []
  if (mcpImports(meta).length) parts.push(mcpExterns(meta, dir, typeName, decoder, encoder))
  if (hasInterop(meta)) parts.push(interopExterns(meta, dir, typeName, decoder, encoder))
  return parts.join('\n')
}

/** The client (see the header): the bridges' processes, the protocol, the checks and the errors. */
export const INTEROP_CLIENT = String.raw`
// ── import py / import js without JavaScript in the program (src/wasi-interop.ts) ──
// the cell, per bridge b (0 Python, 1 node) from 8 * b: 0 its process ("" not started, "!" and why it cannot be used);
// 1 the last request's number; 2 "1" when its externs are known to be checked; 3 the interpreter; 4 answers read for
// other calls, one per line; 5 this program's (a request's) prefix of request ids. 16: "1" once the imports are checked
fn __raw_xb_cell(): int => __ptr("\u{0}\u{0}\u{0}\u{0}tin-xb-cell") + 4
fn __raw_xb(): int {
  let cell = __raw_xb_cell()
  var p = __load32(cell)
  if p == 0 {
    let s = [""]
    p = __ptr(s)
    __store32(cell, p)
  }
  p
}
fn __tin_xb_at(s: inout string[], i: int): string => if i < s.len { s[i] } else { "" }
fn __raw_xb_get(i: int): string {
  var s: string[] = __val(__raw_xb())
  __tin_xb_at(&s, i)
}
fn __tin_xb_put(s: inout string[], i: int, v: string) {
  while s.len <= i { s.push("") }
  s[i] = v
}
fn __raw_xb_set(i: int, v: string) {
  var s: string[] = __val(__raw_xb())
  __tin_xb_put(&s, i, v)
}

fn __tin_xb_label(b: int): string => if b == 0 { "Python" } else { "node" }

/// the externs, checked once before main (and by a server's request at its first extern call): src/interop.ts
/// loadImports. tin run's words when one does not fit: "tin: <why>" and exit status 1; a panic where it is caught
fn __tin_xb_check(early: bool) {
  if __raw_xb_get(16) == "1" { return }
  __raw_xb_set(16, "1")
  // both bridges start at once, so their start-ups overlap; what goes wrong is said in the order of the imports
  if __tin_xp_bridge().len > 0 { let _ = __tin_xb_proc(0) }
  if __tin_xj_bridge().len > 0 { let _ = __tin_xb_proc(1) }
  match __tin_xb_imports() {
    Ok(_) => {}
    Err(e) => {
      if early || !__tin_xb_panics() {
        __host_eprint("tin: " + e)
        __host_exit(1)
      }
      __raw_xb_set(16, "")
      panic(e)
    }
  }
}

/// src/py.ts findPython: $PYTHON, else a .venv (or venv) next to the program, else python3 (or python) on the PATH
fn __tin_xp_find(dir: string): string {
  let given = env("PYTHON")
  if given.len > 0 { return given }
  for v in [".venv", "venv"] {
    let f = dir + "/" + v + "/bin/python"
    if exists(f) { return f }
  }
  for name in ["python3", "python"] {
    for d in env("PATH").split(":") {
      if d.len == 0 { continue }
      let f = (if d.endsWith("/") { d.slice(0, d.len - 1) } else { d }) + "/" + name
      if exists(f) { return f }
    }
  }
  ""
}

/// the bridge of b, started at its first use. A server's worker keeps it for its next request (src/native/tinhost.c,
/// the "b" option): then it comes back with a negative handle, its externs checked by the request that started it
fn __tin_xb_proc(b: int): Result<int, string> {
  let st = __raw_xb_get(8 * b)
  if st.startsWith("!") { return Err(st.slice(1, st.len)) }
  if st.len > 0 { return Ok(parseInt(st).or(0)) }
  let dir = __tin_xb_dir()
  let nul = bytesOf([0]).__s
  var cmd = "node"
  var args = ["--input-type=module", "-e", __tin_xj_bridge()]
  var envs = ""
  if b == 0 {
    cmd = __tin_xp_find(dir)
    if cmd.len == 0 { return __tin_xb_broken(b, "Python was not found (install python3, or set PYTHON to the interpreter)") }
    args = ["-u", "-c", __tin_xp_bridge(), "--stderr"]
    let pp = env("PYTHONPATH")
    envs = "PYTHONPATH=" + dir + (if pp.len > 0 { ":" + pp } else { "" }) + nul
  }
  __raw_xb_set(8 * b + 3, cmd)
  let h = __host_proc_spawn(cmd, __exec_args(args), dir + nul + "0" + nul + "0b" + nul + envs)
  if h == 0 {
    let why = __host_proc_error()
    if b == 1 && why.endsWith("no such program") { return __tin_xb_broken(b, "node is not on the PATH: a native program calls JavaScript through a node process, so it needs Node.js (install it from https://nodejs.org)") }
    return __tin_xb_broken(b, __tin_xb_label(b) + " could not start (" + why + ")")
  }
  if h < 0 { __raw_xb_set(8 * b + 2, "1") }
  let own = if h < 0 { 0 - h } else { h }
  __raw_xb_set(8 * b, str(own))
  Ok(own)
}
fn __tin_xb_broken(b: int, why: string): Result<int, string> {
  __raw_xb_set(8 * b, "!" + why)
  Err(why)
}

/// a bridge whose externs do not fit: it goes, so a server's next request starts and checks it again
fn __tin_xb_refuse(b: int, why: string): Result<bool, string> {
  let st = __raw_xb_get(8 * b)
  if st.len > 0 && !st.startsWith("!") {
    let h = parseInt(st).or(0)
    __host_proc_kill(h)
    let _ = __host_proc_wait(h)
    __raw_xb_set(8 * b, "")
  }
  Err(why)
}

/// the bridge has ended (py.ts: "Python exited with code 1"); every later call says the same
fn __tin_xb_gone(b: int, h: int): string {
  let s = __host_proc_wait(h)
  let sig = s - 128
  let names = ["", "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGKILL", "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM"]
  let why = __tin_xb_label(b) + (if sig > 0 && sig < names.len { " was stopped by " + names[sig] } else if sig > 0 { " was stopped by signal {sig}" } else { " exited with code {s}" })
  __raw_xb_set(8 * b, "!" + why)
  why
}

/// one request: its id first, then body's fields; the answer, or Err({"error": why}) when the bridge cannot answer
fn __tin_xb_ask(b: int, body: string): Result<Json, Json> {
  let h = match __tin_xb_proc(b) {
    Ok(x) => x
    Err(e) => return Err(Obj([("error", Str(e))]))
  }
  var pre = __raw_xb_get(8 * b + 5)
  if pre.len == 0 {
    // a request of a server meets the answers of an earlier request's calls that were stopped: its own prefix
    pre = "t{now() / 1ms}"
    __raw_xb_set(8 * b + 5, pre)
  }
  let n = parseInt(__raw_xb_get(8 * b + 1)).or(0) + 1
  __raw_xb_set(8 * b + 1, str(n))
  let id = pre + "-" + str(n)
  let w = __host_proc_write(h, "\{\"id\":" + Str(id).stringify() + "," + body.slice(1, body.len) + "\n")
  if w.len > 0 { return Err(Obj([("error", Str(__tin_xb_gone(b, h)))])) }
  __tin_xb_reply(b, h, id)
}

/// the answer to request id: one another call read already, else the bridge's next lines. With tasks it reads only what
/// is there and naps between, so other tasks run, within ends the wait and a stopped task stops here (its answer is
/// skipped when it comes); without, it waits in the read
fn __tin_xb_reply(b: int, h: int, id: string): Result<Json, Json> {
  let naps = [0ms, 0ms, 0.02ms, 0.05ms, 0.1ms, 0.2ms, 0.5ms, 1ms, 2ms]
  var k = 0
  while true {
    match __tin_xb_take(b, id) {
      Some(m) => return Ok(m)
      None => {}
    }
    let r = __host_proc_read(h, if __tin_xb_tasks() { 4 } else { 3 })
    if r.startsWith("+") {
      k = 0
      match __tin_xb_heard(b, id, r.slice(1, r.len)) {
        Some(m) => return Ok(m)
        None => {}
      }
    } else if r == "." {
      return Err(Obj([("error", Str(__tin_xb_gone(b, h)))]))
    } else if r.len > 1 {
      return Err(Obj([("error", Str(r.slice(1, r.len)))]))
    } else {
      sleep(naps[min(k, naps.len - 1)])
      k += 1
    }
  }
  Err(Obj([]))
}

/// a line from the bridge: the answer to id, else what it is for (the program's output, another call's answer)
fn __tin_xb_heard(b: int, id: string, line: string): Option<Json> {
  let m = match parseJson(line) {
    Ok(x) => x
    Err(_) => Null
  }
  let obj = match m {
    Obj(_) => true
    _ => false
  }
  // not the protocol (a program the JavaScript started wrote it): the program's output, as under tin run
  if !obj {
    print(line)
    return None
  }
  if m.has("out") {
    __host_write(m.field("out").asStr().or(""))
    return None
  }
  if m.has("printed") {
    let t = m.field("printed").asStr().or("")
    eprint(if t.endsWith("\n") { t.slice(0, t.len - 1) } else { t })
    return None
  }
  if m.field("id").asStr().or("") == id { return Some(m) }
  // another task's answer: kept for it (a stopped call's answers, never taken, make room after 64)
  var kept = __raw_xb_get(8 * b + 4).split("\n").filter((l) => l.len > 0)
  kept.push(line)
  if kept.len > 64 { kept = kept.slice(kept.len - 64, kept.len) }
  __raw_xb_set(8 * b + 4, join(kept, "\n"))
  None
}
fn __tin_xb_take(b: int, id: string): Option<Json> {
  let kept = __raw_xb_get(8 * b + 4)
  if kept.len == 0 { return None }
  var rest: string[] = []
  var hit = Null
  var found = false
  for l in kept.split("\n") {
    let m = parseJson(l).or(Null)
    if !found && m.field("id").asStr().or("") == id {
      hit = m
      found = true
    } else {
      rest.push(l)
    }
  }
  if !found { return None }
  __raw_xb_set(8 * b + 4, join(rest, "\n"))
  Some(hit)
}

/// an extern's call: Ok(its value) or Err(the bridge's answer: error, and message / range for describeError)
fn __tin_xb_call(b: int, tail: string, args: Json): Result<Json, Json> {
  __tin_xb_check(false)
  let r = __tin_xb_ask(b, tail.slice(0, tail.len - 1) + ",\"args\":" + args.stringify() + "}")?
  if r.field("ok").asBool().or(false) { Ok(r.field("value")) } else { Err(r) }
}

/// i64 arguments cross as {"__int": "digits"} (py.ts send), where shape says ("i", [shape], {field: shape})
fn __tin_xb_big(j: Json, shape: string): Json => __tin_xb_bigs(j, parseJson(shape).or(Null))
fn __tin_xb_bigs(j: Json, s: Json): Json {
  match s {
    Str(_) => match j {
      Str(d) => Obj([("__int", Str(d))])
      _ => j
    }
    Arr(ss) => match j {
      Arr(xs) => {
        var out: Json[] = []
        for x in xs { out.push(__tin_xb_bigs(x, ss[0])) }
        Arr(out)
      }
      _ => j
    }
    Obj(_) => match j {
      Obj(fs) => {
        var out: (string, Json)[] = []
        for kv in fs { out.push((kv.0, if s.has(kv.0) { __tin_xb_bigs(kv.1, s.field(kv.0)) } else { kv.1 })) }
        Obj(out)
      }
      _ => j
    }
    _ => j
  }
}
/// what comes back: {"__int": "digits"} as the decimal string an i64 reads
fn __tin_xb_ints(j: Json): Json {
  match j {
    Arr(xs) => {
      var out: Json[] = []
      for x in xs { out.push(__tin_xb_ints(x)) }
      Arr(out)
    }
    Obj(fs) => {
      if fs.len == 1 && fs[0].0 == "__int" {
        match fs[0].1 {
          Str(d) => return Str(d)
          _ => {}
        }
      }
      var out: (string, Json)[] = []
      for kv in fs { out.push((kv.0, __tin_xb_ints(kv.1))) }
      Obj(out)
    }
    _ => j
  }
}

/// a Result extern's Err: the exception's or the throw's text
fn __tin_xb_err(e: Json): string => e.field("error").asStr().or("")
/// a value that is not what the extern declares (fromJS's words)
fn __tin_xb_bad(e: string): string => __tin_xb_fail(Obj([("error", Str(e))]))
/// a failed call, in tin run's words (runtime.ts describeError): it stops the program with "runtime error", or where a
/// panic is caught (a tool fn, a server's request) it is the panic's message
fn __tin_xb_fail(e: Json): string {
  let msg = if e.has("message") { e.field("message").asStr().or("") } else { e.field("error").asStr().or("") }
  let low = msg.lower()
  let said = if (low.contains("memory") || low.contains("allocation failed")) && !msg.contains("out of bounds") { "out of memory" } else if e.field("range").asBool().or(false) || low.contains("call stack") { "stack overflow (infinite recursion?)" } else if msg.contains("divide by zero") || msg.contains("remainder by zero") { "division by zero" } else if msg.contains("integer overflow") || msg.contains("unrepresentable") { "integer overflow in division" } else if msg.contains("out of bounds") { "memory access out of bounds" } else if msg.contains("unreachable") { "reached unreachable code" } else { msg }
  if !__tin_xb_panics() {
    __host_eprint("\nruntime error: " + said)
    __host_exit(1)
  }
  said
}

/// import py "module": each extern of its block against the module (src/py.ts pyModule)
fn __tin_xp_check(module: string, wants: string): Result<bool, string> {
  let label = "import py \"" + module + "\": "
  match __tin_xb_proc(0) {
    Ok(_) => {}
    Err(e) => return Err(label + e)
  }
  if __raw_xb_get(2) == "1" { return Ok(true) }
  for w in parseJson(wants).or(Arr([])).items() {
    let body = Obj([("op", Str("check")), ("module", Str(module)), ("name", w.item(0)), ("params", w.item(1))]).stringify()
    match __tin_xb_ask(0, body) {
      Ok(r) => {
        if !r.field("ok").asBool().or(false) { return __tin_xb_refuse(0, label + __tin_xp_missing(r.field("error").asStr().or(""))) }
        match r.field("value") {
          Str(p) => return __tin_xb_refuse(0, label + p)
          _ => {}
        }
      }
      Err(e) => return __tin_xb_refuse(0, label + __tin_xp_missing(e.field("error").asStr().or("")))
    }
  }
  Ok(true)
}

/// a missing top-level package: which interpreter looked, and how to install it there (src/py.ts pyModule)
fn __tin_xp_missing(text: string): string {
  let first = text.split("\n")[0]
  let tag = "ModuleNotFoundError: No module named '"
  let at = first.indexOf(tag)
  if at < 0 { return first }
  var missing = ""
  for c in first.slice(at + tag.len, first.len).chars() {
    let s = "{c}"
    if s == "'" || s == "." { break }
    missing += s
  }
  let dir = __tin_xb_dir()
  if missing.len == 0 || exists(dir + "/" + missing + ".py") || exists(dir + "/" + missing) { return first }
  let python = __raw_xb_get(3)
  let reqs = exists(dir + "/requirements.txt")
  let venv = python.startsWith(dir + "/")
  let fix = if reqs && !venv && env("PYTHON").len == 0 { "requirements.txt is next to the program; make a .venv there (Tin uses it first):  cd " + dir + " && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt" } else if reqs { "install requirements.txt there:  " + python + " -m pip install -r " + dir + "/requirements.txt" } else { "install it there:  " + python + " -m pip install " + missing + "  (the pip name can differ; a .venv next to the program is used first, PYTHON overrides both)" }
  first + "\n  " + python + " does not have it; " + fix
}

/// import js "spec": node imports it (src/interop.ts loadImports, its words)
fn __tin_xj_import(spec: string): Result<bool, string> {
  match __tin_xb_proc(1) {
    Ok(_) => {}
    Err(e) => return Err("import js \"" + spec + "\": " + e)
  }
  if __raw_xb_get(10) == "1" { return Ok(true) }
  match __tin_xb_ask(1, Obj([("op", Str("import")), ("spec", Str(spec)), ("dir", Str(__tin_xb_dir()))]).stringify()) {
    Ok(r) => if r.field("ok").asBool().or(false) { Ok(true) } else { __tin_xb_refuse(1, r.field("error").asStr().or("")) }
    Err(e) => __tin_xb_refuse(1, "import js \"" + spec + "\": " + e.field("error").asStr().or(""))
  }
}

/// every js extern to the module that exports it: its block's, else the one import that does (src/interop.ts)
fn __tin_xj_resolve(externs: string, imports: string): Result<bool, string> {
  if __raw_xb_get(10) == "1" { return Ok(true) }
  let body = "\{\"op\":\"resolve\",\"externs\":" + externs + ",\"imports\":" + imports + "}"
  match __tin_xb_ask(1, body) {
    Ok(r) => if r.field("ok").asBool().or(false) { Ok(true) } else { __tin_xb_refuse(1, r.field("error").asStr().or("")) }
    Err(e) => __tin_xb_refuse(1, e.field("error").asStr().or(""))
  }
}
`
