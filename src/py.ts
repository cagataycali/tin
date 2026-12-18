// `import py "module" { extern fn ... }`: call Python functions from Tin.
//
// One Python process per program (python3, or $PYTHON, or ./.venv next to the file) runs
// the bridge below and speaks one JSON object per line on stdin/stdout. Arguments go by
// name (`f(a=1, b=2)`), values cross as plain data and come back checked against the Tin
// types, the same boundary `import js` uses. Before main runs, every extern is checked:
// the module imports, the name is a function, and its parameters match the Tin ones.
//
// Honest scope: a process boundary, so a call costs a JSON round trip (tens of microseconds),
// and only JSON-shaped values cross (numbers, strings, bools, lists, dicts/structs, None).
// The bridge script is PY_BRIDGE (src/wasi-interop.ts): native builds run the same one.

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { delimiter, dirname, join, resolve } from 'node:path'
import type { Meta } from './ir.ts'
import { PY_BRIDGE } from './wasi-interop.ts'

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const p = join(dir, name)
    if (dir && existsSync(p)) return p
  }
  return undefined
}

/** $PYTHON, else a .venv next to the program, else python3 on PATH. */
export function findPython(programDir: string): string | undefined {
  if (process.env.PYTHON) return process.env.PYTHON
  for (const venv of ['.venv', 'venv']) {
    const p = join(programDir, venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    if (existsSync(p)) return p
  }
  return onPath('python3') ?? onPath('python')
}

class PyBridge {
  private child: ChildProcess
  private nextId = 1
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private stderr = ''
  private gone?: string

  constructor(python: string, cwd: string) {
    this.child = spawn(python, ['-u', '-c', PY_BRIDGE], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONPATH: [cwd, process.env.PYTHONPATH].filter(Boolean).join(delimiter) } })
    createInterface({ input: this.child.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line, (_, v) => (v && typeof v === 'object' && Object.keys(v).length === 1 && typeof v.__int === 'string' ? BigInt(v.__int) : v))
      if (typeof msg.printed === 'string') {
        process.stderr.write(msg.printed)
        return
      }
      const w = this.waiting.get(msg.id)
      if (!w) return
      this.waiting.delete(msg.id)
      this.hold(this.waiting.size > 0)
      if (msg.ok) w.resolve(msg.value)
      else w.reject(new Error(msg.error))
    })
    // Python's own stderr (warnings, tracebacks at exit) is passed through
    this.child.stderr!.on('data', (d) => {
      this.stderr = (this.stderr + d).slice(-2000)
      process.stderr.write(d)
    })
    const end = (why: string) => {
      this.gone = why
      for (const w of this.waiting.values()) w.reject(new Error(`Python ${why}`))
      this.waiting.clear()
    }
    this.child.on('exit', (code, signal) => end(signal ? `was stopped by ${signal}` : `exited with code ${code}`))
    this.child.on('error', (e) => end(`could not start (${e.message})`))
    process.once('exit', () => this.child.kill())
    this.hold(false)
  }

  /** Hold the event loop only while a call is out, so an idle Python never keeps a finished program alive. */
  private hold(on: boolean) {
    for (const h of [this.child, this.child.stdin, this.child.stdout, this.child.stderr] as any[]) h?.[on ? 'ref' : 'unref']?.()
  }

  send(req: Record<string, unknown>): Promise<any> {
    if (this.gone) return Promise.reject(new Error(`Python ${this.gone}`))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      this.hold(true)
      // i64 values arrive as BigInt: send them as exact integers
      this.child.stdin!.write(JSON.stringify({ id, ...req }, (_, v) => (typeof v === 'bigint' ? { __int: v.toString() } : v)) + '\n')
    })
  }
}

const bridges = new Map<string, PyBridge>()

/** Where the floats are in a Tin type: 'f', [shape] for arrays, {field: shape} for structs. */
function floatShape(meta: Meta, id: number, depth = 0): unknown {
  const t: any = meta.types[id]
  if (depth > 8) return null
  if (t.k === 'float' || t.k === 'duration' || t.k === 'frequency' || t.k === 'angle') return 'f'
  if (t.k === 'array') return [floatShape(meta, t.elem, depth + 1)]
  if (t.k === 'enum' && t.base === 'Option') return floatShape(meta, t.variants[0].fields[0].type, depth + 1)
  if (t.k === 'struct') return Object.fromEntries(t.fields.map((f: any) => [f.name, floatShape(meta, f.type, depth + 1)]))
  return null
}

/**
 * `import py "module"`: check every extern this import answers, then return a "module" whose
 * functions call Python by name.
 */
export async function pyModule(spec: string, meta: Meta, file: string, NAMED: symbol): Promise<Record<string, any>> {
  const module = spec.slice(3)
  const cwd = dirname(resolve(file))
  const python = findPython(cwd)
  if (!python) throw new Error(`import py "${module}": Python was not found (install python3, or set PYTHON to the interpreter)`)
  const key = python + '\0' + cwd
  let bridge = bridges.get(key)
  if (!bridge) bridges.set(key, (bridge = new PyBridge(python, cwd)))
  const mine = (meta.externs ?? []).filter((x) => x.module === spec)
  const mod: Record<string, any> = {}
  for (const x of mine) {
    const fields = (meta.types[x.args] as any).fields as { name: string; type: number }[]
    const params = fields.map((f) => f.name)
    const shapes = Object.fromEntries(fields.map((f) => [f.name, floatShape(meta, f.type)]))
    let problem: string | null
    try {
      problem = await bridge.send({ op: 'check', module, name: x.name, params })
    } catch (e) {
      const first = (e as Error).message.split('\n')[0]
      // a missing top-level package: say which interpreter looked, and how to install it there
      const missing = /ModuleNotFoundError: No module named '([^'.]+)/.exec(first)?.[1]
      if (missing && !existsSync(join(cwd, missing + '.py')) && !existsSync(join(cwd, missing))) {
        const reqs = existsSync(join(cwd, 'requirements.txt'))
        const venv = python.startsWith(cwd + '/')
        const fix = reqs && !venv && !process.env.PYTHON
          ? `requirements.txt is next to the program; make a .venv there (Tin uses it first):  cd ${cwd} && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`
          : reqs ? `install requirements.txt there:  ${python} -m pip install -r ${join(cwd, 'requirements.txt')}`
          : `install it there:  ${python} -m pip install ${missing}  (the pip name can differ; a .venv next to the program is used first, PYTHON overrides both)`
        throw new Error(`import py "${module}": ${first}\n  ${python} does not have it; ${fix}`)
      }
      throw new Error(`import py "${module}": ${first}`)
    }
    if (problem) throw new Error(`import py "${module}": ${problem}`)
    const b = bridge
    const fn = (args: Record<string, unknown>) => b.send({ op: 'call', module, name: x.name, args, shapes })
    ;(fn as any)[NAMED] = true
    mod[x.name] = fn
  }
  return mod
}
