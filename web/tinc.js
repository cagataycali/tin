// The Tin compiler for JavaScript hosts: compiler/tinc.tin as WebAssembly (build/tinc.wasm, from sh bootstrap.sh),
// run in this process over an in-memory file system. Plain JavaScript, no imports, synchronous: it works in a browser
// worker, in Node and in a Cloudflare Worker.
//
//   const tin = createCompiler(new WebAssembly.Module(bytes))
//   const { wasm, meta } = tin.compile(source, 'main.tin')      // throws CompileError, worded as `tin check` words it
//   tin.caps(source)                                            // the object `tin caps --json` prints
//
// Only the imports tinc really uses are answered: strings, numbers, files, arguments, the clock. It never reaches the
// network or runs a program from here.
// Options as src/compiler.ts CompileOptions: serve, tests, action, poison (compile only), segments (a source already
// joined from several files). Without `files` or `segments` the program is one file: an import of another file is
// refused as src/compiler.ts refuses it (the standard modules are always there). Not here (library and the
// WASI/native layout options, which `tin build --target wasi` and `--native` handle themselves): asking for one is an
// error, not a silent plain build.

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: false })

export class CompileError extends Error {
  constructor(message, diagnostic, diagnostics = diagnostic ? [diagnostic] : []) {
    super(message)
    this.name = 'CompileError'
    this.diagnostic = diagnostic
    this.diagnostics = diagnostics
  }
}

class Exit { constructor(code) { this.code = code } }

// src/runtime.ts formatFloat: a whole number below 1e16 keeps its .0; from 1e16 the shortest digits in exponent form
const formatFloat = (v) => {
  if (Number.isNaN(v)) return 'NaN'
  if (!Number.isFinite(v)) return v > 0 ? 'inf' : '-inf'
  if (Math.abs(v) >= 1e16) {
    const s = String(v)
    if (s.includes('e')) return s
    const neg = s.startsWith('-')
    const d = neg ? s.slice(1) : s
    const sig = d.replace(/0+$/, '')
    return `${neg ? '-' : ''}${sig[0]}${sig.length > 1 ? '.' + sig.slice(1) : ''}e+${d.length - 1}`
  }
  return Number.isInteger(v) ? v.toFixed(1) : String(v)
}

/** a/b/../c, without a leading slash: the keys of the file map */
const norm = (path) => {
  const out = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return out.join('/')
}

/** What a warm instance takes (compiler/web.tin tinWarmRun): the commands this host sends. */
const WARM = new Set(['build', 'check', 'caps'])
/** A warm instance whose memory has grown past this is dropped, and the next compile makes a new one. */
const WARM_LIMIT = 384 * 1024 * 1024

/**
 * options.warm (default true): keep one instance with the standard library parsed and compile in it, which is what
 * makes a small program take milliseconds. false: a new instance for every call.
 */
export function createCompiler(module, { warm: keep = true } = {}) {
  if (!(module instanceof WebAssembly.Module)) module = new WebAssembly.Module(module)
  // a module built with `--export tinWarm --export tinWarmRun` (sh bootstrap.sh); another one runs cold
  const warmable = keep && WebAssembly.Module.exports(module).some((e) => e.name === 'tinWarmRun')
  let warm

  /** An instance of the compiler. `call` holds what the current run reads and writes. */
  function instantiate() {
    const call = { args: [], files: new Map(), env: {}, stdout: '', stderr: '', parsed: false }
    let ex
    const mem = () => new Uint8Array(ex.memory.buffer)
    const len = (p) => new DataView(ex.memory.buffer).getInt32(p >>> 0, true)
    const raw = (p) => mem().slice((p >>> 0) + 4, (p >>> 0) + 4 + len(p))
    const str = (p) => dec.decode(raw(p))
    const give = (b) => {
      if (typeof b === 'string') b = enc.encode(b)
      const p = ex.__alloc(4 + b.length) >>> 0
      new DataView(ex.memory.buffer).setInt32(p, b.length, true)
      mem().set(b, p + 4)
      return p
    }
    const reply = (b) => { const out = new Uint8Array(b.length + 1); out[0] = 43; out.set(b, 1); return give(out) }
    const isDir = (k) => k === '' || [...call.files.keys()].some((f) => f.startsWith(k + '/'))
    const tin = {
      print: (p) => { call.stdout += str(p) + '\n' },
      write: (p) => { call.stdout += str(p) },
      eprint: (p) => { call.stderr += str(p) + '\n' },
      panic: (p) => { throw new Error('tinc panicked: ' + str(p)) },
      exit: (code) => { throw new Exit(code) },
      args: () => give(call.args.join('\0')),
      env: (p) => give(call.env[str(p)] ?? ''),
      now: () => performance.now(),
      float_to_str: (v) => give(formatFloat(v)),
      parse_float: (p) => { const s = str(p).trim(); const v = s === '' ? NaN : Number(s); call.parsed = !Number.isNaN(v); return call.parsed ? v : 0 },
      parse_ok: () => (call.parsed ? 1 : 0),
      // base64 and hex: none here, the prelude's own loops do it all (src/host.ts bytes_encode)
      bytes_encode: () => 0,
      bytes_decode: () => 0,
      random_bytes: (n) => give(globalThis.crypto.getRandomValues(new Uint8Array(n))),
      // no synchronous hash in a browser: the compiler's own Tin code hashes (src/prelude.ts hashing)
      digest: () => 0,
      fs_read: (p) => { const name = str(p); const f = call.files.get(norm(name)); return f ? reply(f) : give(`-${name}: no such file`) },
      fs_write: (p, d) => { call.files.set(norm(str(p)), raw(d)); return give('') },
      fs_stat: (p) => { const k = norm(str(p)); return call.files.has(k) ? 1 : isDir(k) ? 2 : 0 },
      fs_list: (p) => {
        const name = str(p), k = norm(name)
        if (!isDir(k)) return give(`-${name}: no such directory`)
        const pre = k === '' ? '' : k + '/'
        return give('+' + [...new Set([...call.files.keys()].filter((f) => f.startsWith(pre)).map((f) => f.slice(pre.length).split('/')[0]))].sort().join('\n'))
      },
    }
    const imports = {}
    for (const i of WebAssembly.Module.imports(module)) {
      imports[i.module] ??= {}
      imports[i.module][i.name] = tin[i.name] ?? (() => { throw new Error(`the compiler in JavaScript has no ${i.name} (no network, no programs)`) })
    }
    ex = new WebAssembly.Instance(module, imports).exports
    return { ex, call }
  }

  /** `tinc <args>` over these files (Map of path -> Uint8Array; written to by the compiler). */
  function run(args, files, env = {}) {
    const hot = warmable && WARM.has(args[0])
    // taken while it runs: after a panic or a trap (a stack overflow in a deeply nested program) it is not used again
    let it = hot ? warm : undefined
    if (hot) warm = undefined
    it ??= instantiate()
    Object.assign(it.call, { args, files, env, stdout: '', stderr: '', parsed: false })
    let status = 0, sound = true
    try {
      if (hot) {
        it.std ??= it.ex.tinWarm()
        status = it.ex.tinWarmRun(it.std)
      } else it.ex.main()
    } catch (e) {
      sound = false
      if (!(e instanceof Exit)) throw e
      status = e.code
    }
    const { stdout, stderr } = it.call
    it.call.files = new Map()
    if (hot && sound && it.ex.memory.buffer.byteLength <= WARM_LIMIT) warm = it
    // a warm run that failed has printed the diagnostics as well as the words
    return { status, stdout, stderr, files, both: hot }
  }

  const fileMap = (src, file, more) => {
    const m = new Map()
    for (const [k, v] of Object.entries(more ?? {})) m.set(norm(k), typeof v === 'string' ? enc.encode(v) : v)
    m.set(norm(file), enc.encode(src))
    return m
  }

  const SEGMENTS = '\u0001segments'
  /** `tinc <command> <file> …` for these options, over these files. */
  const call = (command, src, file, options, more = [], allowed = ['serve', 'tests', 'action']) => {
    const flags = []
    const files = fileMap(src, file, options.files)
    for (const [k, v] of Object.entries(options)) {
      if (k === 'files' || k === 'segments' || v === undefined || v === false) continue
      if (!allowed.includes(k)) throw new Error(`the compiler in JavaScript does not take the option '${k}' here`)
      flags.push('--' + k)
    }
    if (options.segments?.length) {
      // src/modules.ts counts in UTF-16 units, the compiler in bytes
      const at = (i) => enc.encode(src.slice(0, i)).length
      files.set(SEGMENTS, enc.encode(options.segments.map((g) => [at(g.start), at(g.end), g.std ? 1 : 0, g.ns ?? '', g.file].join('\t')).join('\n') + '\n'))
      flags.push('--segments', SEGMENTS)
    } else if (!options.files) flags.push('--one-file')
    return run([command, file, ...more, ...flags], files)
  }

  function fail(r, src, file, options) {
    const { status } = r
    const text = r.stderr.replace(/\n$/, '')
    const { poison, ...checkable } = options
    // a warm build or check answered both in one run; otherwise ask for the diagnostics
    const j = r.both && r.stdout.startsWith('{') ? r : call('check', src, file, checkable, ['--json'])
    let diagnostics = []
    try { const v = JSON.parse(j.stdout); diagnostics = Array.isArray(v) ? v : v.diagnostics ?? [] } catch {}
    // `caps --json` says why only as JSON: ask for the words
    const words = text || call('check', src, file, checkable).stderr.replace(/\n$/, '')
    const e = new CompileError(words, diagnostics[0], diagnostics)
    // 1: errors in the program; 3: something the compiler written in Tin cannot compile yet
    e.status = status
    throw e
  }

  const answer = (command, src, file, options, more, allowed) => {
    const r = call(command, src, file, options, more, allowed)
    if (r.status !== 0) fail(r, src, file, options)
    return r
  }

  /** What the program can reach, asked of the compiler when first wanted: the parts of src/caps.ts Capabilities hosts use. */
  const capabilitiesOf = (src, file, options) => {
    const { poison, ...o } = options
    let report, sandbox
    return {
      report: () => (report ??= JSON.parse(answer('caps', src, file, o, ['--json']).stdout)),
      sandbox: () => (sandbox ??= JSON.parse(answer('caps', src, file, o, ['--sandbox']).stdout)) ?? undefined,
    }
  }

  return {
    run,
    /** options.files: other files the program imports or embeds, by path */
    compile(src, file = 'main.tin', options = {}) {
      // --library: compiled for this host, as src/compiler.ts compile() does, not a build to ship (compiler/tinc.tin Modes)
      const r = answer('build', src, file, options, ['-o', '\u0001out.wasm', '--library'], ['serve', 'tests', 'action', 'poison'])
      const wasm = r.files.get('\u0001out.wasm')
      const sections = WebAssembly.Module.customSections(new WebAssembly.Module(wasm), 'tin.meta')
      const meta = sections.length ? JSON.parse(dec.decode(sections[0])) : undefined
      return { wasm, meta, capabilities: capabilitiesOf(src, file, options) }
    },
    check(src, file = 'main.tin', options = {}) {
      answer('check', src, file, options)
    },
    caps(src, file = 'main.tin', options = {}) {
      return JSON.parse(answer('caps', src, file, options, ['--json']).stdout)
    },
    capsText(src, file = 'main.tin', reach, options = {}) {
      return answer('caps', src, file, options, reach ? ['--reach', reach] : []).stdout
    },
  }
}
