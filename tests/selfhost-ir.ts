// The text form of a checked Program that the self-hosted checker (compiler/check.tin) must
// reproduce exactly: every function in order with its body as an s-expression, the static data,
// the host imports and the metadata. Types are written with typeStr, functions by their index.

import { wsDriverSource, wsHandlerFns } from '../src/ws-handlers.ts'
import type { IR, IRFunc, Program, Type } from '../src/ir.ts'
import { typeStr } from '../src/ir.ts'
import { formatFloat } from '../src/runtime.ts'
import { parse } from '../src/parser.ts'
import { Checker } from '../src/checker.ts'
import { TinError } from '../src/errors.ts'
import { PRELUDE } from '../src/prelude.ts'
import { SERVE_PRELUDE } from '../src/serve-prelude.ts'
import { ROBOT_PRELUDE, ROBOT_WORLD_PRELUDE, ROBOT_KIN_ONLY_PRELUDE, POLICY_HOST_PRELUDE, POLICY_NONE_PRELUDE, ROBOT_MOUNT_PRELUDE, ROBOT_MOUNT_NONE_PRELUDE, ROBOT_MESHWORLD_PRELUDE, ROBOT_MESHWORLD_NONE_PRELUDE } from '../src/robot-prelude.ts'
import { byteAt } from './selfhost-helpers.ts'

const ty = (t: Type | undefined) => (t ? typeStr(t) : '?')

export function dumpProgram(p: Program): string {
  const index = new Map<IRFunc, number>(p.funcs.map((f, i) => [f, i]))
  const fi = (f: IRFunc) => String(index.get(f) ?? `?${f.name}`)
  const e = (ir: IR | undefined): string => {
    if (!ir) return '_'
    const t = ty(ir.t)
    switch (ir.k) {
      case 'int':
        return `(int ${ir.big !== undefined ? ir.big.toString() : String(ir.v)} ${t})`
      case 'float':
        return `(float ${formatFloat(ir.v)} ${t})`
      case 'local':
        return `(local ${ir.id} ${t})`
      case 'set':
        return `(set ${ir.id} ${e(ir.v)})`
      case 'bin':
        return `(${ir.op} ${e(ir.l)} ${e(ir.r)} ${t})`
      case 'un':
        return `(${ir.op} ${e(ir.e)} ${t})`
      case 'call':
        return `(call ${fi(ir.fn)}${ir.approved ? ' approved' : ''}${ir.args.map((a) => ' ' + e(a)).join('')} ${t})`
      case 'calli':
        return `(calli ${e(ir.callee)} [${ir.params.map(ty).join(', ')}]${ir.args.map((a) => ' ' + e(a)).join('')} ${t})`
      case 'host':
        return `(host ${ir.name}${ir.args.map((a) => ' ' + e(a)).join('')} ${t})`
      case 'if':
        return `(if ${e(ir.c)} ${e(ir.a)} ${e(ir.b)} ${t})`
      case 'seq':
        return `(seq${ir.items.map((a) => ' ' + e(a)).join('')} ${t})`
      case 'loop':
        return `(loop ${e(ir.cond)} ${e(ir.body)} ${e(ir.step)})`
      case 'break':
      case 'continue':
      case 'unreachable':
        return `(${ir.k} ${t})`
      case 'return':
        return `(return ${e(ir.v)} ${t})`
      case 'load':
        return `(load ${ir.w} ${ir.off} ${e(ir.p)} ${t})`
      case 'store':
        return `(store ${ir.w} ${ir.off} ${e(ir.p)} ${e(ir.v)})`
      case 'data':
        return `(data ${ir.id} ${t})`
      case 'fnref':
        return `(fnref ${fi(ir.fn)} ${t})`
      case 'drop':
        return `(drop ${e(ir.e)})`
      case 'alloc':
        return `(alloc ${e(ir.size)} ${t})`
      case 'copy':
        return `(copy ${e(ir.d)} ${e(ir.s)} ${e(ir.n)})`
      case 'free':
        return `(free ${e(ir.p)})`
      case 'heapbase':
        return '(heapbase)'
    }
  }
  const out: string[] = []
  p.funcs.forEach((f, i) => {
    const flags = [f.exportName !== undefined ? `export=${JSON.stringify(f.exportName)}` : '', f.tool ? 'tool' : '', f.guarded ? 'guarded' : '', f.route ? 'route' : '', f.user ? 'user' : ''].filter(Boolean).join(' ')
    out.push(`F ${i} ${JSON.stringify(f.name)} (${f.params.map(ty).join(', ')}) ${ty(f.ret)}${flags ? ' ' + flags : ''}`)
    out.push(`  L ${f.locals.map(ty).join(', ')}`)
    out.push(`  ${e(f.body ?? undefined)}`)
  })
  p.data.forEach((d, i) => {
    out.push(`D ${i} ${d.bytes.map((b) => b.toString(16).padStart(2, '0')).join('')}${d.relocs.map((r) => ` @${r.off}=${fi(r.fn)}`).join('')}`)
  })
  out.push(`H ${[...p.hosts].join(' ')}`)
  // exactly the wasm's tin.meta section (src/codegen.ts), so stage 4 can emit the same bytes
  out.push(`M ${JSON.stringify(p.meta)}`)
  return out.join('\n') + '\n'
}

/** The TS checker's result for one program, as compiler/check-main.tin prints it (P: it does not parse). */
const quote = (s: string) => JSON.stringify(s)
let preludeDecls: ReturnType<typeof parse> | undefined
let servePreludeDecls: ReturnType<typeof parse> | undefined

export function tsCheckDump(src: string): string {
  let decls
  try {
    decls = parse(src)
  } catch (e) {
    if (e instanceof TinError) return 'P'
    throw e
  }
  try {
    // as src/compiler.ts check(): a program with a server also gets the serve prelude (Request, Response)
    const serve = decls.some((d) => d.k === 'server') ? (servePreludeDecls ??= parse(SERVE_PRELUDE, true)) : []
    // and a program with a robot the robot preludes: its world's and its policies' (src/compiler.ts check)
    const robots = decls.some((d) => d.k === 'robot')
    const other = decls.some((d) => d.k === 'robot' && d.fields.some((f) => f.name === 'world' && !(f.value.k === 'ident' && f.value.name === 'kin'))) || /\bworld\s*:\s*(mesh|mujoco|py)\b/.test(src)
    const learned = /\b(onnx|hub|remote|agidiy|cosmos|lerobot)\s*\(/.test(src)
    const robot = robots ? [...parse(ROBOT_PRELUDE, true), ...parse(other ? ROBOT_WORLD_PRELUDE : ROBOT_KIN_ONLY_PRELUDE, true), ...parse(learned ? POLICY_HOST_PRELUDE : POLICY_NONE_PRELUDE, true), ...parse(decls.some((d) => d.k === 'robot' && d.fields.some((f) => f.name === 'mesh')) ? ROBOT_MOUNT_PRELUDE : ROBOT_MOUNT_NONE_PRELUDE, true), ...parse(decls.some((d) => d.k === 'robot' && d.fields.some((f) => f.name === 'world' && f.value.k === 'ident' && f.value.name === 'mesh')) || /\bworld\s*:\s*mesh\s*\(/.test(src) ? ROBOT_MESHWORLD_PRELUDE : ROBOT_MESHWORLD_NONE_PRELUDE, true)] : []
    // and a server with ws handler routes its handler fns and drivers (src/compiler.ts check, src/ws-handlers.ts)
    const wsServer = decls.find((d): d is Extract<typeof d, { k: 'server' }> => d.k === 'server' && d.wsHandlers.length > 0)
    const ws = wsServer ? [...wsHandlerFns(wsServer), ...parse(wsDriverSource(wsServer), true)] : []
    const checker = new Checker([...(preludeDecls ??= parse(PRELUDE, true)), ...serve, ...robot, ...decls, ...ws], src, false, false)
    if (wsServer) checker.exportFns = wsServer.wsHandlers.map((_, i) => `__ws${i}`)
    const program = checker.run()
    return dumpProgram(program).replace(/\n$/, '')
  } catch (e) {
    if (!(e instanceof TinError)) return 'X ' + String(e)
    const std = !!(e as any).inPrelude
    const at = byteAt(std ? PRELUDE : src)
    const out = [`E ${at(e.span.s)} ${at(e.span.e)} ${quote(e.message)}${std ? ' std' : ''}`]
    for (const n of e.notes) out.push(`N ${quote(n)}`)
    if (e.fix) out.push(`F ${at(e.fix.span.s)} ${at(e.fix.span.e)} ${quote(e.fix.text)} ${quote(e.fix.label)}`)
    return out.join('\n')
  }
}

