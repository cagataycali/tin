// `ws "/p" { open / message / close }`: the Tin each such route compiles to. The handlers are the
// user's own fns (__ws<i>_open / _message / _close, parsed in src/parser.ts wsHandlers); __ws<i>(h) is one connection,
// run as its own task by the host: open once, message for each message in order, close exactly once (also when the
// client vanished: code 1006). The connection's data (what open returns) lives in that task, so message may change it
// in place and close sees it last. The same source on every host; the host only owns sockets, queues and topics.

import type { Decl, ServerDecl, TypeExpr } from './ast.ts'

/** A type as written (the connection's data type, for the generated source). */
export const typeText = (t: TypeExpr): string =>
  t.k === 'array' ? `${typeText(t.elem)}[]` : t.k === 'fn' ? `(${t.params.map(typeText).join(', ')}) => ${typeText(t.ret)}` : t.args.length ? `${t.name}<${t.args.map(typeText).join(', ')}>` : t.name

/**
 * The driver fns of a server's handler routes (Tin source, parsed as the compiler's own). `catching` (a native server's
 * hub, built with catchPanics): each handler call runs under __catch, so a panic ends that connection (1011, its close
 * handler does not run) and not the hub with every other one; under tin serve the host does that (src/serve.ts).
 */
export function wsDriverSource(server: ServerDecl, catching = false): string {
  return server.wsHandlers.map((w, i) => {
    const data = !!w.data
    const call = (c: string, n: string) => (catching ? [`  let ${n} = __catch(${c})`, `  if ${n} != 0 {`, `    __tin_ws_panic(h, ${n})`, '    return', '  }'] : [`  ${c}`])
    const lines: string[] = []
    if (catching && w.open && data) {
      // open's value comes back through a box (__catch answers the panic, not the value)
      lines.push(`type WsOpen${i}__ = { v: Option<${typeText(w.data!)}> }`, `fn __ws${i}_open_into(c: WsPeer, b: inout WsOpen${i}__) {`, `  b.v = Some(__ws${i}_open(c))`, '}', '')
    }
    lines.push(`fn __ws${i}(h: int) {`, '  let c = __wsPeer(h)')
    if (w.open) {
      if (!data) lines.push(...call(`__ws${i}_open(c)`, 'po'))
      else if (!catching) lines.push(`  var s = __ws${i}_open(c)`)
      else lines.push(`  var box = WsOpen${i}__ { v: None }`, ...call(`__ws${i}_open_into(c, &box)`, 'po'), '  var s = box.v.unwrap()')
    }
    const msg = `__ws${i}_message(c, m${data && w.message.params.length > 2 ? ', &s' : ''})`
    lines.push(
      '  loop {',
      '    let k = __host_wsp_next(h)',
      '    if k == 0 { break }',
      '    let m = if k == 1 { WsText(__host_wsp_data(h)) } else { WsBinary(Bytes { __s: __host_wsp_data(h) }) }',
      ...call(msg, 'pm').map((l) => '  ' + l),
      '  }',
    )
    if (w.close) lines.push(...call(`__ws${i}_close(c, __host_wsp_code(h), __host_wsp_reason(h)${data && w.close.params.length > 3 ? ', s' : ''})`, 'pc'))
    lines.push('  __host_wsp_done(h)', '}', '')
    return lines.join('\n')
  }).join('\n')
}

/** The user's handler fns of a server, as top-level fns the checker sees. */
export function wsHandlerFns(server: ServerDecl): Decl[] {
  return server.wsHandlers.flatMap((w) => [w.open, w.message, w.close].filter((f) => !!f))
}
