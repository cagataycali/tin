// Model output may not reach outside code unapproved.
//
// A free tool or an `on` handler already may not reach an extern fn (caps.ts): it runs on what a
// model said. This closes the same hole in trusted code: in `main`,
//
//   let r: Plan = planner.ask("what should I run?")
//   execSync(r.cmd)                 // error: a model's reply reaches extern fn execSync
//
// A value is *from a model* if it comes out of `agent.ask` / `agent.try`, or is computed from one.
// It may reach an extern fn (JavaScript, an MCP server, Python) only through `approve` of a
// guarded tool fn, where a person sees the exact call first. Values built from literals are clean,
// so matching a reply against known cases and calling with your own constants needs no approval:
//
//   match r.action { Action.List => execSync("ls"), ... }     // fine: "ls" is the program's own
//
// The same holds for the other things that reach outside the program: a program to run, a file written, a socket's
// host and port, a response header, a robot pose, and the URL of fetch, http() and wsConnect. For a URL, encodeUri or
// parsing makes the value usable only after text the program wrote has ended the host (scheme://host/ or ?): neither
// stops a value from naming a host (the second URL pass, `hostMode`).
//
// Where numbers, bools and chars are let through (the request rules below), they stay marked: harmless while they are
// only numbers, outside text again as soon as they become characters or pick text (see MARKED).
//
// The analysis is conservative and runs on the IR, per function, with summaries to a fixpoint:
// - which functions return model output by themselves (`source`);
// - which parameters, when they carry model output, reach an extern inside (`sinks`);
// - which parameters a function stores an outside value into (`outs`), and from which other parameter (`flows`).
// Inside a function a local is tainted if any value stored into it, or into memory it points to,
// is tainted; a call with any tainted argument taints its result and its pointer arguments. It
// over-approximates (a length of a reply is still "from the model"). A task's result is followed
// from \`spawn\` to \`await\`, and a call through a function value is from a model when any function of
// that type used as a value returns model output.

import { Capabilities } from './caps.ts'
import { TinError } from './errors.ts'
import type { IR, IRFunc, Program, Type } from './ir.ts'
import { same } from './ir.ts'

// agent_save / agent_reply: the conversation (A.save()) and what the last call reported (A.lastReply(): raw, citations,
// error text) carry the model's words too
const MODEL_SOURCES = new Set(['agent_ask', 'agent_try', 'agent_save', 'agent_reply', 'voice_next', 'voice_talk', 'voice_save'])
let SOURCES = MODEL_SOURCES
/**
 * Mesh taint (std/mesh): a peer's answer, a peer list and every subscribed sample came from another machine. They get
 * the request rules, one pass per kind of sink: no extern fn or program to run, no URL of a fetch (only encodeUri or
 * parsing cleans it), no file path, no key of a mesh publish (only parsing cleans those) and no robot pose.
 */
const MESH_SOURCES = new Set(['mesh_bt_peers', 'mesh_bt_receive', 'mesh_peers', 'mesh_ask', 'mesh_next', 'mesh_take', 'mesh_devices', 'mesh_rpc'])
let SINKS = new Set(['js_call'])
/** File calls: a model's reply may not choose the path written (fs_write); a request's input may not choose any path. */
const FS_PATH = new Set(['fs_read', 'fs_write', 'fs_list', 'fs_stat', 'fs_info', 'fs_mkdir', 'fs_remove', 'fs_rename', 'fs_append', 'sqlite_open'])
/** The file calls that change something: a model's reply may not choose their paths (fs_rename: either one; sqlite_open makes a file) */
const FS_WRITES = ['fs_write', 'fs_mkdir', 'fs_remove', 'fs_rename', 'fs_append', 'sqlite_open']
// tcp_connect / tcp_listen (std tcpConnect / tcpListenOn): the host or address and port of a socket
/**
 * Socket calls and the arguments that choose where: host (or address) and port (a datagram's are udp_send's second and
 * third). Only those sink; what is sent may come from anywhere. A port is a sink too (a model may not pick port
 * 6379 on localhost any more than the host), so a number does not clean it: `approve`, or match against ports the program
 * writes itself.
 */
const SOCKET_ARG: Record<string, number[]> = { tcp_connect: [0, 1], tcp_listen: [0, 1], udp_bind: [0, 1], udp_send: [1, 2], dns_resolve: [0] }
const SOCKET_SINKS = Object.keys(SOCKET_ARG)
/**
 * Every host call that fetches a URL the program gives it: fetch, std http() (http_start) and wsConnect (wsc_open).
 * http_start takes (method, url, headers, body): only the URL chooses where it goes (the body is what is sent, as for a
 * socket write), so only argument 1 sinks. A model's reply, a tool's parameter, a request, the mesh and a socket's data
 * may not choose it; encodeUri after the program's own scheme and host, or parsing, cleans.
 */
const URL_SINKS = ['fetch', 'http_start', 'wsc_open']
const URL_ARG: Record<string, number[]> = { http_start: [1] }
/**
 * Each URL sink is checked twice. The first pass lets encodeUri and parsing clean (a part of a path or a query). The
 * second, \`hostMode\`, asks who chooses the host: encodeUri does not change a host name (169.254.169.254, .evil.com)
 * and a number can be an address, so neither cleans there. A value is harmless to the host only when it is joined after
 * text that has already ended it: the program's own \`scheme://host/\` (or \`?\`, \`#\`, a path starting with one \`/\`).
 */
let hostMode = false
/** The program's data blobs: the text of the literals a URL starts with. */
let literals: Program['data'] = []
/** Stands for text the program computes itself: unknown, but not chosen from outside. */
const OWN = '\u0001'
/** Whether text that starts a URL has ended its host, so that what is joined after it cannot change it. */
function endsHost(prefix: string): boolean {
  const at = prefix.indexOf('://')
  if (at >= 0) return /^[^/?#]+[/?#]/.test(prefix.slice(at + 3))
  if (prefix.startsWith('//')) return /^[^/?#]+[/?#]/.test(prefix.slice(2))
  if (prefix.startsWith('/')) return true
  // "https:/" and "mailto:" have not named a host yet
  return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(prefix) && /^[^/?#]+[/?#]/.test(prefix)
}
// an interpolation's pieces are appended to the string __raw_str_room started (src/checker.ts interpolate): a join too
const isConcat = (fn: IRFunc) => !fn.user && (label(fn) === '__str_concat' || label(fn) === '__raw_str_append' || label(fn) === '__raw_str_append_int')
/** The texts a clean string value may be (OWN where the program computes it); more than a few: just OWN. */
function texts(e: IR, defs: Map<number, IR[]>, seen: Set<number> = new Set()): string[] {
  switch (e.k) {
    case 'data': {
      const b = literals[e.id]?.bytes
      return b ? [new TextDecoder().decode(new Uint8Array(b.slice(4)))] : [OWN]
    }
    case 'seq':
      return e.items.length ? texts(e.items[e.items.length - 1], defs, seen) : [OWN]
    case 'if':
      return e.b ? [...texts(e.a, defs, seen), ...texts(e.b, defs, seen)].slice(0, 8) : [OWN]
    case 'local': {
      const all = defs.get(e.id)
      if (!all) return [OWN]
      // \`url = url + more\`: what is appended keeps a host that the other definitions ended
      if (seen.has(e.id)) return []
      seen.add(e.id)
      const out = all.flatMap((d) => texts(d, defs, seen))
      seen.delete(e.id)
      return out.length > 8 ? [OWN] : out
    }
    case 'call': {
      // the start of an interpolation: its first piece (the room after it holds nothing yet)
      if (!e.fn.user && label(e.fn) === '__raw_str_room') return texts(e.args[0], defs, seen)
      if (!isConcat(e.fn)) return [OWN]
      const a = texts(e.args[0], defs, seen)
      if (a.length && a.every(endsHost)) return a
      const b = texts(e.args[1], defs, seen)
      const out = a.flatMap((x) => (endsHost(x) || !b.length ? [x] : b.map((y) => x + y)))
      return out.length > 8 ? [OWN] : out
    }
    default:
      return [OWN]
  }
}
/** Whether every value a text may be has ended the host. */
function endedBy(e: IR, defs: Map<number, IR[]>): boolean {
  const all = texts(e, defs)
  return all.length > 0 && all.every(endsHost)
}
/** A header that starts a scheme or // and has not ended its host: what is joined to it chooses where a redirect goes. */
const opensHost = (prefix: string) => (prefix.startsWith('//') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(prefix)) && !endsHost(prefix)
/** Every value each local is set to. */
function definitions(body: IR): Map<number, IR[]> {
  const out = new Map<number, IR[]>()
  const walk = (e: IR) => {
    if (e.k === 'set') {
      if (!out.has(e.id)) out.set(e.id, [])
      out.get(e.id)!.push(e.v)
    }
    for (const c of children(e)) walk(c)
  }
  walk(body)
  return out
}
/** The std function behind a URL sink, for the messages. */
const urlCall = (sink: string) => (sink === 'host:wsc_open' ? 'wsConnect' : sink === 'host:http_start' ? 'http' : 'fetch')
const isUrlSink = (h: { sink: string; via: string[] }) => URL_SINKS.some((u) => h.sink === `host:${u}`) || h.via.at(-1) === 'fetch'
/** What a socket sink chooses, for the messages. */
const socketWhat = (sink: string) => ({ 'host:tcp_listen': 'the address or port a socket listens on', 'host:udp_bind': 'the address or port a socket listens on', 'host:udp_send': 'the host or port a datagram goes to', 'host:dns_resolve': 'a name looked up in DNS' } as Record<string, string>)[sink] ?? 'the host or port of a TCP connection'
/** The std socket methods send what they are given to the OS: they store nothing into their arguments (a write does not
 * make the connection, or the listener it came from, carry what was written). */
const SOCKET_METHODS = new Set(['TcpConn.write', 'TcpConn.writeBytes', 'TcpConn.read', 'TcpConn.readLine', 'TcpConn.timeout', 'TcpConn.close', 'TcpListener.accept', 'TcpListener.close', 'UdpSocket.sendTo', 'UdpSocket.sendTextTo', 'UdpSocket.recvFrom', 'UdpSocket.timeout', 'UdpSocket.close'])
/** Standard functions that send what they are given and store nothing into it: a model's text in a request body does
 * not make the headers (or the client they were read from) carry it. */
const SENDS_ONLY = new Set(['http', 'fetch', 'wsConnect', 'wsConnectWithin'])
/** Calls that sink only their first argument (fs_rename: both): a file call's path, a mesh publish's key (the value may come from anywhere). */
const ARG0_SINK = new Set([...FS_PATH, 'mesh_put'])
// mesh_act moves a robot on another machine (std/mesh act): the same sink as a local robot pose
const MODEL_SINKS = ['js_call', ...FS_WRITES, 'proc_run', 'proc_run2', 'proc_spawn', 'proc_write', 'robot', 'url', 'mesh_act', ...SOCKET_SINKS]
/**
 * Robot writes by the program's own code (src/robot-prelude.ts): act/reach go through __robot_set and
 * run/runUntil through __robot_run, where the gate clips to the ranges. A model's reply may move a robot
 * only through arm.drive, where the gate refuses instead (and the operator approved the drive), so a
 * reply reaching the pose (argument 1) of these is an error. The robot itself (argument 0) may carry
 * taint after a drive; that is allowed.
 */
const ROBOT_SINKS = new Map([['__robot_set', 1], ['__robot_run', 1]])
const ROBOT_GATED = new Set(['__robot_gate', '__robot_set', '__robot_run', '__robot_advance'])
/** The standard library's robot functions: they store into the robot only through the gate, and never into their other arguments. */
const robotGated = (fn: IRFunc) => !fn.user && (ROBOT_GATED.has(baseName(fn)) || label(fn).startsWith('Robot.'))
const robotSink = (fn: IRFunc) => ROBOT_SINKS.get(baseName(fn))
/**
 * std/url builds every Url through __url_from(text) (prelude): a model's reply may not be that text unapproved. A Url is
 * a fetch target, and a prompt can point it at an internal address or put the program's data in its query; text from
 * a model may still be shown, compared or parsed by the program's own code. (Request input that becomes a Url is the
 * fetch pass's: url.text() of it reaching fetch is the request's input reaching the URL of a fetch.)
 */
const urlSink = (fn: IRFunc) => baseName(fn) === '__url_from'
/**
 * Request taint (servers): a route handler's parameter is the request, and everything in it came
 * from the client. It may not reach an extern fn (SQL, a shell, any JS/Python/MCP) or the URL of a
 * fetch. Two differences from model taint, both because the attack is injection into text:
 * a call that returns a number, bool or char gives a harmless value (\`s.contains(..)\`, \`s.byteAt(0)\`),
 * and so do the sanitizers below: parseInt/parseFloat (an Option of a number),
 * \`encodeUri\` for a URL part, \`escapeHtml\`. Harmless is a level of its own (MARKED): it is tainted again as soon
 * as it becomes text. Only calls count: inside the IR a pointer is an int too, so a load's type says nothing
 * (\`req.body.len\` stays tainted; over-approximate, never under).
 */
let requestMode = false
/** A pass whose sinks include a port: a number is not clean there (src/taint.ts SOCKET_ARG). */
let portMode = false
/**
 * A sanitizer is clean only for the sink it was made for (B2): HTML escaping leaves \`;\` and \`$(..)\` for
 * a shell and \`'\` survives encodeUri, so neither cleans text for an extern fn. Parsing to a number
 * cleans for every sink. SQL has no sanitizer: an extern that takes text from a client needs the
 * value parsed, matched against the program's own text, or a guarded tool fn behind approve.
 * escapeHtml is for HTML you build yourself; it cleans for no sink the checker knows today.
 */
export const SANITIZERS_FOR: Record<'extern' | 'fetch' | 'path', Set<string>> = {
  extern: new Set(['parseInt', 'parseFloat']),
  fetch: new Set(['encodeUri', 'parseInt', 'parseFloat']),
  // a request's file path: __staticPath (staticFile) keeps it a relative path inside the directory (no .., no hidden part)
  path: new Set(['parseInt', 'parseFloat', '__staticPath']),
}
let SANITIZERS = SANITIZERS_FOR.extern
const SCALAR = new Set(['int', 'i64', 'float', 'bool', 'char', 'duration', 'frequency', 'angle', 'void'])
/** The scalar types no address is ever held in (inside the IR a pointer is an int). */
const NEVER_ADDRESS = new Set(['i64', 'float', 'bool', 'char', 'duration', 'frequency', 'angle'])

/**
 * What is known about a value. CLEAN: the program's own. MARKED: from outside, but harmless where it is: a number, bool
 * or char (`s.len`, `s.contains(x)`, `s.byteAt(0)`, a tool's int parameter), a sanitizer's result (encodeUri, parseInt),
 * or in the host pass text joined after the program's own host. TAINTED: from outside, refused at a sink. A MARKED value
 * becomes TAINTED as soon as it is turned into characters (char(n) then "{c}", fromChars, bytes, any standard function
 * that is not in KEEPS), or picks text (xs[i], m[k], s.slice(i, j)). Without that, any text could be copied through its
 * byte values and come out clean. Only the request rules make MARKED values: model replies in trusted code stay TAINTED.
 */
type Level = 0 | 1 | 2
const CLEAN = 0
const MARKED = 1
const TAINTED = 2
const join = (...l: Level[]): Level => l.reduce<Level>((a, b) => (b > a ? b : a), CLEAN)

/**
 * The standard functions that hand on, or format, the values they are given: what is MARKED going in is MARKED coming
 * out. Every other standard function that is given a MARKED value and returns more than a number gives TAINTED text
 * (fromChars, bytesOf, hexBytes, s.slice, s.chars, fromJson ...), so a new one is safe until it is listed here.
 */
const KEEPS = new Set([
  // interpolation, formatting and copies
  '__str_concat', '__raw_str_append', '__raw_str_append_bytes', '__raw_str_room', '__raw_str_append_int', '__int_to_str', '__i64_to_str', '__float_to_str', '__float_fixed', '__hz_to_str', '__rad_to_str', 'float.fixed',
  '__show_quoted', '__fmt_pad', '__fmt_zero', '__fmt_trunc', '__fmt_upper', 'join', '__arr_to_str', '__map_to_str', '__map_keys_to_str',
  '__copy_str', '__copy_arr', '__copy_flat', '__copy_fn', '__copy_task', '__parts_prompt', 'jsonQuote', 'Json.stringify', 'Json.show', 'toJsonl', 'string.bytes',
  // base64 of harmless text stays harmless: its letters, digits, + / and = cannot end a header or make a host (x402's
  // headers are base64 JSON); MARKED Bytes only come from MARKED text (string.bytes), never from numbers (bytesOf)
  'Bytes.base64',
  'string.upper', 'string.lower', 'string.trim', 'string.trimStart', 'string.trimEnd', 'string.padLeft', 'string.padRight',
  // sanitizers, where the running pass does not count them as cleaning
  'encodeUri', 'escapeHtml', '__staticPath', 'parseInt', 'parseFloat',
  // collections, options and results move whole values
  'map', 'filter', 'reduce', 'flatMap', 'flatten', 'find', 'first', 'last', 'sum', 'zip', 'each', 'filled', '__filled_owned', '__sort_int',
  'Array.concat', 'Array.reverse', 'Array.slice', 'Array.swap', 'min', 'max', 'abs', 'clamp', 'sort', 'sortBy', 'Array.min', 'Array.max', 'Array.minBy', 'Array.maxBy',
  'newMap', 'newSet', 'mapOf', 'setOf', 'Map.set', 'Map.get', 'Map.at', 'Map.getOr', 'Map.remove', 'Map.keys', 'Map.values', 'Map.entries',
  'Set.add', 'Set.remove', 'Set.values', 'Set.union', 'Set.intersect',
  'Option.or', 'Option.map', 'Option.unwrap', 'Option.okOr', 'Result.or', 'Result.ok', 'Result.map', 'Result.mapErr', 'Result.unwrap', '__unwrap_none_at', '__unwrap_err_at',
  'Json.asStr', 'Json.asNum', 'Json.asBool', 'Json.asInt', 'Json.field', 'Json.item', 'Json.items', 'Json.entries', 'Json.with',
  '__json_field_str', '__json_field_int', '__json_field_num', '__json_field_bool', 'span', 'within',
  '__json_field_str_or', '__json_field_int_or', '__json_field_num_or', '__json_field_bool_or',
  // programs: what one prints back may be what it was given
  'exec', 'execInherit', 'command', '__exec_args', '__exec_reply', '__command_opts',
  // writing to a path the program built from a number
  'writeFile', 'writeBytes', 'appendFile', 'appendBytes', 'mkdir', 'mkdirAll', 'remove', 'removeAll', 'rename',
  // a server's responses
  '__responseHeaders', '__headerValue', 'respond', 'respondBytes', 'staticFile', 'cookie', '__cookieAttr', 'Response.setCookie',
])
const keeps = (name: string) => KEEPS.has(name) || /^(ExecCommand|ExecProcess|Cookie)\./.test(name)
/** What is read from the world is new data, not the value that named it (taint is not followed through a file). */
const FRESH = new Set(['readFile', 'readBytes', 'listDir', 'stat', 'fetch', 'http', 'input'])
/** The arguments of a kept function that choose which item or which part: chosen from outside, the result is TAINTED. */
const PICKS: Record<string, number[]> = { 'Array.slice': [1, 2], 'Array.swap': [1, 2], 'Map.get': [1], 'Map.at': [1], 'Map.getOr': [1], 'Map.remove': [1], 'Map.set': [1], 'Json.field': [1], 'Json.item': [1], 'Json.with': [1], '__json_field_str': [1], '__json_field_int': [1], '__json_field_num': [1], '__json_field_bool': [1], '__json_field_str_or': [1], '__json_field_int_or': [1], '__json_field_num_or': [1], '__json_field_bool_or': [1] }
/** The ones that change their first argument. */
const MUTATORS = new Set(['Array.swap', 'Map.set', 'Map.remove', 'Set.add', 'Set.remove'])
/** The std functions a program's body changes its first argument with. */
const changesFirst = (name: string) => MUTATORS.has(name) || name === '__drop_replace'
/** A copy the compiler makes of a value (value semantics): nothing written into it reaches what it was made from.
 * Closures, agents and tasks are shared, not copied. */
const isCopy = (f: IRFunc) => !f.user && /^(copy:|share:|__copy_flat$|__copy_arr(<|$)|__copy_str$|__share_str$)/.test(f.name)
/** The std reads whose answer is new: what the map or array holds, copied. */
const COPIES = new Set(['Map.get', 'Map.at', 'Map.getOr', 'Array.slice'])
/** The std functions that change what the program's own code hands them: the mutators, push (__arr_grow), \`r = [1]\` on
 * an inout array, and what moves a socket, a pacer or a robot on. Every other one only reads: the program passes it values. */
const mutates = (f: IRFunc) => {
  const name = baseName(f)
  return changesFirst(name) || name === '__arr_grow' || name === 'WsConn.next' || name.startsWith('Pacer.') || name.startsWith('Robot.')
}
/** The standard library's records that stand for something the host holds (a process, a socket, a robot): a copy of one
 * is the same thing, so what is written through the copy reaches it. tests/taint-review.test.ts holds this list to the
 * library's sources. */
export const HANDLES = new Set(['ExecProcess', 'HttpResponse', 'WsConn', 'WsPeer', 'TcpConn', 'TcpListener', 'UdpSocket', 'Audio', 'AudioIn', 'AudioOut', 'Session', 'Sub', 'Served', 'Db', 'Robot', 'PolicyHandle'])
/** Data all through: no function, agent or task in it, and no handle. A type's answer is kept (types are immutable and
 *  shared): the analysis asks it of every value it follows, and walking a big record each time was a third of check. */
const inertKnown = new WeakMap<Type, boolean>()
function inert(t: Type, seen?: Set<Type>): boolean {
  if (!seen) {
    let v = inertKnown.get(t)
    if (v === undefined) inertKnown.set(t, (v = inertWalk(t, new Set())))
    return v
  }
  return inertWalk(t, seen)
}
function inertWalk(t: Type, seen: Set<Type>): boolean {
  if (t.k === 'fn' || t.k === 'agent' || t.k === 'task') return false
  if (seen.has(t)) return true
  seen.add(t)
  if (t.k === 'array') return inert(t.elem, seen)
  if (t.k === 'struct') return !HANDLES.has(t.name.replace(/<.*$/, '').replace(/^.*\./, '')) && t.fields.every((f) => inert(f.type, seen))
  if (t.k === 'enum') return t.variants.every((v) => v.fields.every((f) => inert(f.type, seen)))
  return true
}
/** Whether a value is a copy, however it is chosen. */
function newCopy(v: IR): boolean {
  if (v.k === 'seq') return !!v.items.length && newCopy(v.items[v.items.length - 1])
  if (v.k === 'if') return newCopy(v.a) && !!v.b && newCopy(v.b)
  return v.k === 'call' && (isCopy(v.fn) || (!v.fn.user && COPIES.has(baseName(v.fn))))
}
/** Whether a value is an item of an array, or a part of one, as it lies there (a borrow), or a copy. */
function itemRead(v: IR, defs: Map<number, IR[]>): boolean {
  if (v.k === 'seq') return !!v.items.length && itemRead(v.items[v.items.length - 1], defs)
  if (v.k === 'if') return itemRead(v.a, defs) && !!v.b && itemRead(v.b, defs)
  return newCopy(v) || (v.k === 'load' && holders(v.p, defs).length > 0)
}
/** The locals something may be written through: where a store or a copy goes, a pointer stored away, and one handed to
 * whatever might change it (a function of the program that does, a std function that mutates, a function value, the
 * host). */
function writtenThrough(body: IR, defs: Map<number, IR[]>): Set<number> {
  const out = new Set<number>()
  const word = (v: IR) => !!v.t && (NEVER_ADDRESS.has(v.t.k) || v.t.k === 'string')
  // (a number loaded and passed on is not the pointer it was loaded through)
  const handed = (a: IR) => !word(a) && !(a.k === 'load' && a.t.k === 'int')
  const walk = (e: IR) => {
    if (e.k === 'store') startsFrom(e.p, defs, out), handed(e.v) && startsFrom(e.v, defs, out)
    if (e.k === 'copy') startsFrom(e.d, defs, out)
    if (e.k === 'call') e.args.forEach((a, i) => (e.fn.user ? changes.get(e.fn)?.has(i) : mutates(e.fn) && handed(a)) && startsFrom(a, defs, out))
    if (e.k === 'calli' || e.k === 'host') for (const a of e.args) if (handed(a)) startsFrom(a, defs, out)
    for (const c of children(e)) walk(c)
  }
  walk(body)
  return out
}
/** Whether a mutator puts text (not only numbers) at a place its arguments choose: Map.set's value, a swapped item. */
const placesText = (name: string, f: IRFunc): boolean => {
  if (name === 'Map.set') return !NUMERIC.has(f.params[2]?.k)
  const xs = f.params[0]
  return name === 'Array.swap' && xs?.k === 'array' && !NUMERIC.has(xs.elem.k)
}
/** The std functions that only ask their function yes or no, to decide which of their values go on. */
const DECIDERS = new Set(['filter', 'find'])
/** Functions that choose by comparing: an order of the program's own text chosen from outside spells outside text. */
const ORDERS = new Set(['sort', 'sortBy', 'Array.min', 'Array.max', 'Array.minBy', 'Array.maxBy'])
/** The std printers call a type's own \`show\`, so their result is also whatever that returns. */
const PRINTERS = new Set(['__arr_to_str', '__map_to_str', '__map_keys_to_str'])
/** Host calls that give back what they were given: printed, or named in why they failed (agent_restore names a tool of
 * the saved conversation it refuses). A model's own words (agent_ask, agent_save, voice_next) are sources instead. */
const ECHO_HOSTS = new Set(['float_to_str', 'float_fixed', 'duration_to_str', 'proc_run', 'proc_run2', 'proc_spawn', 'proc_read', 'agent_restore'])
/** Host calls that can make characters of numbers (a decoder, SQL) or pick by a name (env). Foreign code too. */
const DECODE_HOSTS = new Set(['json_decode', 'sqlite_run', 'env'])
/** Kinds that hold no text of their own: reading one at an outside index gives a number, not characters. */
const NUMERIC = new Set(['int', 'i64', 'float', 'bool', 'duration', 'frequency', 'angle', 'void'])
/** The library's own helpers that return a number or a bool and never an address: j.field("k").asInt().or(0) and the
 * like, which the checker reads in place (src/checker.ts "Json reads"), are harmless as Option.or is. */
const SCALAR_READS = new Set(['__json_field_int_or', '__json_field_num_or', '__json_field_bool_or'])
/**
 * std/url reads a text into parts and writes it back in the same order (parse(u.text()) gives u back), so a MARKED URL
 * stays MARKED through the two: \`url.parse("https://api.example.com/?q=" + encodeUri(term))\` may be fetched. Reading
 * one of its parts is taking the text apart. parse is the function that calls __url_from; the Url is what it returns.
 */
let urlType = ''
const isUrlParse = (fn: IRFunc) => !!fn.body && callsUrlFrom(fn.body)
const callsUrlFrom = (e: IR): boolean => (e.k === 'call' && urlSink(e.fn)) || children(e).some(callsUrlFrom)
const urlWhole = (fn: IRFunc) => !!urlType && (isUrlParse(fn) || (label(fn).endsWith('Url.text') && fn.params[0]?.k === 'struct' && fn.params[0].name === urlType))
function urlTypeOf(prog: Program): string {
  for (const f of prog.funcs) {
    if (!isUrlParse(f) || f.ret?.k !== 'enum') continue
    const t = f.ret.variants[0]?.fields[0]?.type
    if (t?.k === 'struct') return t.name
  }
  return ''
}
/** Whether a type is, or holds, one of these kinds. */
function holds(t: Type, kind: 'char' | 'string', seen: Set<Type> = new Set()): boolean {
  if (t.k === kind) return true
  if (seen.has(t)) return false
  seen.add(t)
  if (t.k === 'array') return holds(t.elem, kind, seen)
  if (t.k === 'task') return holds(t.inner, kind, seen)
  if (t.k === 'struct') return t.fields.some((f) => holds(f.type, kind, seen))
  if (t.k === 'enum') return t.variants.some((v) => v.fields.some((f) => holds(f.type, kind, seen)))
  return false
}
/** Off only while an error is worded: whether the value is refused because a number became text (see madeText). */
let characterizing = true
/** The level a MARKED value has once it has become characters or picked text. */
const asText = (): Level => (characterizing ? TAINTED : MARKED)

/** The standard library's functions (its lambdas included), by name. The rules that turn MARKED into TAINTED are made
 * at the calls into it: inside it a value keeps its level. Set per program. */
let stdFns = new Set<IRFunc>()
const rootName = (name: string) => name.replace(/(\$fn\d+(\$drop)?)+$/, '')
function standardFns(prog: Program): Set<IRFunc> {
  const names = new Set(prog.funcs.filter((f) => f.user === false).map((f) => f.name))
  return new Set(prog.funcs.filter((f) => !f.user && names.has(rootName(f.name))))
}
/** Whether a value of this type is, or holds, code that runs later: a function or an agent. */
function holdsCode(t: Type, seen: Set<Type> = new Set()): boolean {
  if (t.k === 'fn' || t.k === 'agent') return true
  if (seen.has(t)) return false
  seen.add(t)
  if (t.k === 'array') return holdsCode(t.elem, seen)
  if (t.k === 'task') return holdsCode(t.inner, seen)
  if (t.k === 'struct') return t.fields.some((f) => holdsCode(f.type, seen))
  if (t.k === 'enum') return t.variants.some((v) => v.fields.some((f) => holdsCode(f.type, seen)))
  return false
}
/**
 * Whether a person's approval covers everything this function does: a guarded fn's body runs after a person approved the
 * call. One that hands back code (a plain \`guarded fn\` returning a function or an agent, or filling an \`inout\` record of
 * them) is checked like any other, since what it made runs later, again and again, with nobody asked. A tool fn's values
 * are plain data.
 */
const covered = (fn: IRFunc) => !!fn.guarded && !(!!fn.ret && holdsCode(fn.ret)) && !fn.params.some((p) => (p.k === 'array' || p.k === 'struct' || p.k === 'enum') && holdsCode(p))
/** The functions whose own findings are reported: the program's own, then the code the compiler made out of the program's
 * text (a lambda, an \`on\` handler, an agent's \`system:\`), unless it is part of a guarded fn whose approval covers it. */
function reported(prog: Program, fns: IRFunc[]): { f: IRFunc; at: IRFunc }[] {
  const own = fns.filter((f) => f.user && !covered(f)).map((f) => ({ f, at: f }))
  const byName = new Map(prog.funcs.map((f) => [f.name, f]))
  const made: { f: IRFunc; at: IRFunc }[] = []
  for (const f of fns) {
    // (a task's body is judged where it is spawned: alone, the task record it writes would taint its operands)
    if (f.user || covered(f) || stdFns.has(f) || isThunk(f)) continue
    const parent = byName.get(rootName(f.name))
    if (parent && covered(parent)) continue
    made.push({ f, at: f.span ? f : parent ?? f })
  }
  return [...own, ...made]
}

type Hit = { sink: string; via: string[] }

interface Summary {
  /** the level of what the function returns by itself */
  source: Level
  /** parameter index → the extern fn it reaches when TAINTED, and the calls on the way */
  sinks: Map<number, Hit>
  /** the same for a MARKED argument: the function turns it into text on the way */
  msinks: Map<number, Hit>
  /** parameters the function stores an outside value into by itself (\`fn fill(p: inout P) { p.cmd = A("?") }\`) */
  outs: Map<number, Level>
  /** parameter index → the other parameters a TAINTED value of it is stored into (\`fn put(xs: inout string[], v: string)\`) */
  flows: Map<number, Map<number, Level>>
  /** the same for a MARKED argument */
  mflows: Map<number, Map<number, Level>>
  /** in hostMode, the parameters whose tainted value the function returns (a URL builder may put one after its host) */
  rets: Set<number>
  /** parameter index → the level of the result when that argument is MARKED */
  mrets: Map<number, Level>
}

/** Whether a callee may store into this parameter: strings are values; in the program's own code numbers are too (the
 * standard library's raw memory takes addresses as int). */
const writable = (fn: IRFunc, i: number) => fn.params[i]?.k !== 'string' && !(fn.user && SCALAR.has(fn.params[i]?.k))

/** Functions used as values (lambdas, fn values): what an indirect call may run. Set per program. */
let valueFns: IRFunc[] = []

/** The parameters each of the program's functions changes (changedParams). Set per program. */
let changes = new Map<IRFunc, Set<number>>()

/** Standard functions that only hand their arguments to another: a message names the one the program called
 * (writeFile, not the writeBytes behind it). compiler/check.tin forwardsTo is the same table. */
const FORWARDS: Record<string, string> = { writeFile: 'writeBytes', appendFile: 'appendBytes', readFile: 'readBytes', wsConnect: 'wsConnectWithin', tcpConnect: 'tcpConnectWithin', tcpListen: 'tcpListenOn', udpBind: 'udpBindOn' }
const shownVia = (via: string[]): string[] => via.filter((n, k) => !(k > 0 && FORWARDS[via[k - 1]] === n))
const labels = new WeakMap<IRFunc, string>()
const label = (fn: IRFunc) => {
  let l = fn.label ?? labels.get(fn)
  if (l === undefined) labels.set(fn, (l = fn.name.replace(/^agent:/, '').replace(/(\$fn\d+)+$/, '')))
  return l
}
/** label(fn) without its type arguments (`Map.get<string, int>` → `Map.get`), kept per function: the analysis asks it on
 *  every call it follows */
const bases = new WeakMap<IRFunc, string>()
const baseName = (fn: IRFunc) => {
  let b = bases.get(fn)
  if (b === undefined) bases.set(fn, (b = label(fn).replace(/<.*$/, '')))
  return b
}

/** The body \`spawn\` makes (checker.ts checkSpawn): [env] → loads the operands, runs the call, stores the result at task+4. */
const isThunk = (fn: IRFunc) => /\$task\d+$/.test(fn.name)

/** What \`spawn\` stored into each environment local: the thunk (offset 0), the task (offset 4), the operands (8 on). */
interface Spawned {
  thunk?: IRFunc
  task?: IR
  operands: IR[]
}
function spawns(body: IR): Map<number, Spawned> {
  const out = new Map<number, Spawned>()
  const walk = (e: IR) => {
    if (e.k === 'store' && e.p.k === 'local') {
      if (e.off === 0 && e.v.k === 'fnref' && isThunk(e.v.fn)) out.set(e.p.id, { thunk: e.v.fn, operands: [] })
      else {
        const s = out.get(e.p.id)
        if (s) e.off === 4 ? (s.task = e.v) : s.operands.push(e.v)
      }
    }
    for (const c of children(e)) walk(c)
  }
  walk(body)
  return out
}

/** The call a thunk makes: after it loads its operands, `store(task + 4, f(…))`, or the bare or dropped call. */
function spawnedCall(thunk: IRFunc): IR | undefined {
  const items = thunk.body?.k === 'seq' ? thunk.body.items : []
  const core = items.find((e) => !(e.k === 'set' && e.v.k === 'load'))
  return core?.k === 'store' ? core.v : core?.k === 'drop' ? core.e : core
}

/** Locals an address expression is computed from (the "roots" a store writes through). */
function roots(e: IR, out: Set<number> = new Set()): Set<number> {
  if (e.k === 'local') out.add(e.id)
  else if (e.k === 'set') out.add(e.id), roots(e.v, out)
  // a host call's result is new (a fresh string, a number), and so is a string a call returns:
  // neither is another name for its arguments' memory
  else if (e.k === 'host' || ((e.k === 'call' || e.k === 'calli') && e.t.k === 'string')) return out
  // what a robot method returns (an Observation, a RunResult, a Pose of its targets) is a fresh value, not the robot
  else if (e.k === 'call' && robotGated(e.fn)) return out
  // nor what a std socket method returns (a TcpConn, a Datagram, a line) or http() (a response): fresh, not its argument
  else if (e.k === 'call' && !e.fn.user && (SOCKET_METHODS.has(label(e.fn)) || SENDS_ONLY.has(label(e.fn)))) return out
  // what the program's own function returns is its own value (value semantics), not a name for an argument: what it
  // stores into one is in its summary
  else if (e.k === 'call' && e.fn.user) return out
  // nor is a call's result another name for a string or number argument: nothing can store into one
  else if (e.k === 'call') e.args.forEach((a, i) => e.fn.params[i]?.k !== 'string' && !SCALAR.has(e.fn.params[i]?.k) && roots(a, out))
  else if (e.k === 'calli') roots(e.callee, out), e.args.forEach((a, i) => e.params[i]?.k !== 'string' && roots(a, out))
  // a seq's value is its last item (earlier ones are sets and frees; a set's own name aliases through collect)
  else if (e.k === 'seq') { if (e.items.length) roots(e.items[e.items.length - 1], out) }
  else for (const c of children(e)) roots(c, out)
  return out
}

function children(e: IR): IR[] {
  switch (e.k) {
    case 'set': return [e.v]
    case 'bin': return [e.l, e.r]
    case 'un': return [e.e]
    case 'call': return e.args
    case 'calli': return [e.callee, ...e.args]
    case 'host': return e.args
    case 'if': return e.b ? [e.c, e.a, e.b] : [e.c, e.a]
    case 'seq': return e.items
    case 'loop': return [e.cond, e.body, e.step].filter(Boolean) as IR[]
    case 'return': return e.v ? [e.v] : []
    case 'load': return [e.p]
    case 'store': return [e.p, e.v]
    case 'drop': return [e.e]
    case 'alloc': return [e.size]
    case 'copy': return [e.d, e.s, e.n]
    case 'free': return [e.p]
    case 'catch': return [e.call]
    case 'throw': return [e.v]
    default: return []
  }
}

/** Whether an indirect call may run \`g\`: same shape (the first parameter is the closure's environment). */
const couldBe = (e: Extract<IR, { k: 'calli' }>, g: IRFunc) => g.params.length === e.params.length && g.params.every((p, k) => k === 0 || same(p, e.params[k])) && (!g.ret || same(g.ret, e.t))
/** The functions a closure value is made of (its record's table slot, in the code or in the data). */
const closureFns = (e: IR, out: IRFunc[] = []): IRFunc[] => {
  if (e.k === 'fnref') out.push(e.fn)
  else if (e.k === 'data') for (const r of literals[e.id]?.relocs ?? []) out.push(r.fn)
  for (const c of children(e)) closureFns(c, out)
  return out
}

/** The closures a host call hands to the host to run later: an agent's \`system:\` (agent_ctl 19, checker.ts
 *  dynamicSystem) and the \`on\` handlers of an agent (agent_new) or a voice agent (voice_new). No call names them, so
 *  what each captured is followed from here: by index into the call's arguments. */
const heldClosures = (e: Extract<IR, { k: 'host' }>): number[] => {
  if (e.name === 'agent_ctl') return e.args[0]?.k === 'int' && e.args[0].v === 19 ? [2] : []
  if (e.name === 'agent_new') return [5, 6, 7]
  return e.name === 'voice_new' ? [6, 7, 8, 9, 10, 11] : []
}

/** The locals a load or store goes through: pointers, whatever their type says. */
function addresses(body: IR): Set<number> {
  const out = new Set<number>()
  const base = (p: IR) => {
    if (p.k === 'local') out.add(p.id)
    else if (p.k === 'bin') base(p.l)
    else if (p.k === 'seq' && p.items.length) base(p.items[p.items.length - 1])
    else if (p.k === 'set') out.add(p.id)
  }
  const walk = (e: IR) => {
    if (e.k === 'load' || e.k === 'store' || e.k === 'free') base(e.p)
    if (e.k === 'copy') base(e.d), base(e.s)
    for (const c of children(e)) walk(c)
  }
  walk(body)
  return out
}

/** The element access an address is: the index that chooses, and the block it chooses in. xs[i] is
 * `data + i * size`, through a local when the element is replaced; a push or pop at the array's own length is not one. */
function element(p: IR, defs: Map<number, IR[]>, seen: Set<number> = new Set()): { index: IR; base: IR } | undefined {
  if (p.k === 'seq') return p.items.length ? element(p.items[p.items.length - 1], defs, seen) : undefined
  if (p.k === 'local') {
    if (seen.has(p.id)) return undefined
    seen.add(p.id)
    for (const d of defs.get(p.id) ?? []) {
      const found = element(d, defs, seen)
      if (found) return found
    }
    return undefined
  }
  if (p.k !== 'bin' || p.op !== 'i32.add' || p.r.k !== 'bin' || p.r.op !== 'i32.mul' || p.r.r.k !== 'int') return undefined
  const base = p.l
  const index = p.r.l
  if (index.k === 'load' && index.off === 0 && base.k === 'load' && base.off === 8 && index.p.k === 'local' && base.p.k === 'local' && index.p.id === base.p.id) return undefined
  return { index, base }
}

/** The element accesses a pointer was reached through: the address of cells[i].v, and the argument rows[i], go through
 * the item i chose; g[i][j] through both. */
function holders(p: IR, defs: Map<number, IR[]>, seen: Set<number> = new Set(), out: { index: IR; base: IR }[] = []): { index: IR; base: IR }[] {
  if (p.k === 'seq') { if (p.items.length) holders(p.items[p.items.length - 1], defs, seen, out) }
  else if (p.k === 'local') {
    if (!seen.has(p.id)) {
      seen.add(p.id)
      for (const d of defs.get(p.id) ?? []) holders(d, defs, seen, out)
    }
  } else if (p.k === 'load') holders(p.p, defs, seen, out)
  else if (p.k === 'if') holders(p.a, defs, seen, out), p.b && holders(p.b, defs, seen, out)
  else if (p.k === 'bin') {
    const at = element(p, defs)
    if (at) out.push(at)
    holders(at ? at.base : p.l, defs, seen, out)
  }
  return out
}

/** The locals an address is built on: what `data + i * size`, a field's offset or a pointer read out of a block starts from. */
function startsFrom(p: IR, defs: Map<number, IR[]>, out: Set<number> = new Set()): Set<number> {
  if (p.k === 'local') {
    if (!out.has(p.id)) {
      out.add(p.id)
      for (const d of defs.get(p.id) ?? []) startsFrom(d, defs, out)
    }
  } else if (p.k === 'set') out.add(p.id), startsFrom(p.v, defs, out)
  else if (p.k === 'load') startsFrom(p.p, defs, out)
  else if (p.k === 'bin') startsFrom(p.l, defs, out)
  else if (p.k === 'if') startsFrom(p.a, defs, out), p.b && startsFrom(p.b, defs, out)
  else if (p.k === 'seq') { if (p.items.length) startsFrom(p.items[p.items.length - 1], defs, out) }
  return out
}

/** Which parameters each of the program's functions changes: it stores through them, or hands them to a function of the
 * program or a std mutator (Map.set) that does. `r = [1]` on an inout array is a call of __drop_replace. */
function changedParams(fns: IRFunc[]): Map<IRFunc, Set<number>> {
  const out = new Map<IRFunc, Set<number>>()
  const passed: { f: IRFunc; g: IRFunc; j: number; from: Set<number> }[] = []
  for (const f of fns) {
    if (!f.user || !f.body) continue
    const defs = definitions(f.body)
    const mine = new Set<number>()
    out.set(f, mine)
    const add = (p: IR) => startsFrom(p, defs).forEach((id) => id < f.params.length && mine.add(id))
    const walk = (e: IR) => {
      if (e.k === 'store') add(e.p)
      if (e.k === 'copy') add(e.d)
      if (e.k === 'call') {
        if (e.fn.user) e.args.forEach((a, j) => passed.push({ f, g: e.fn, j, from: startsFrom(a, defs) }))
        else if (e.args.length && changesFirst(baseName(e.fn))) add(e.args[0])
      }
      for (const c of children(e)) walk(c)
    }
    walk(f.body)
  }
  for (let grew = true; grew; ) {
    grew = false
    for (const { f, g, j, from } of passed) {
      if (!out.get(g)?.has(j)) continue
      const mine = out.get(f)!
      for (const id of from) if (id < f.params.length && !mine.has(id)) mine.add(id), (grew = true)
    }
  }
  return out
}

/** The function values an argument may be: the one it makes, when it says so, else any of its type. */
function closures(arg: IR, t: Extract<Type, { k: 'fn' }>): IRFunc[] {
  const made = (e: IR): IRFunc | undefined => {
    if (e.k === 'data') return literals[e.id]?.relocs?.[0]?.fn
    if (e.k !== 'seq') return undefined
    for (const x of e.items) if (x.k === 'store' && x.off === 0 && x.v.k === 'fnref') return x.v.fn
    return undefined
  }
  const one = made(arg)
  if (one) return [one]
  return valueFns.filter((g) => g.params.length === t.params.length + 1 && t.params.every((p, i) => same(p, g.params[i + 1])) && (!g.ret || same(g.ret, t.ret)))
}

/** The level of what a call into the standard library returns, given an argument that is MARKED and none TAINTED. */
function stdResult(e: Extract<IR, { k: 'call' }>, ts: Level[], sums: Map<IRFunc, Summary>): Level {
  const name = baseName(e.fn)
  // what is read is new data, but a failure says what was asked for (the path, the URL): from an outside number, it is
  // outside data. input() gives what the person typed, whatever its prompt.
  if (FRESH.has(name)) return name === 'input' ? CLEAN : MARKED
  if (!keeps(name)) return asText()
  if (PICKS[name]?.some((i) => ts[i])) return asText()
  // an order chosen from outside: by a function that saw outside data, or among outside text
  if (ORDERS.has(name) && e.args.some((_, i) => ts[i] && (e.fn.params[i]?.k === 'fn' || !NUMERIC.has((e.fn.params[i] as { elem?: Type })?.elem?.k ?? e.fn.params[i]?.k ?? '')))) return asText()
  // a char printed is the character
  if (holds(e.t, 'string') && e.args.some((_, i) => ts[i] && e.fn.params[i] && holds(e.fn.params[i], 'char'))) return asText()
  // a function it calls may be the one that makes text
  const data = ts.some((t, i) => t && e.fn.params[i]?.k !== 'fn')
  for (let i = 0; i < e.args.length; i++) {
    const p = e.fn.params[i]
    if (p?.k !== 'fn') continue
    for (const g of closures(e.args[i], p)) {
      const s = sums.get(g)
      if (!s) continue
      if (join(s.source, ...[...s.mrets].filter(([k]) => (k === 0 ? ts[i] : data)).map(([, l]) => l)) === TAINTED) return TAINTED
    }
  }
  return MARKED
}

/** What an analysis reads of a function's body and never changes, collected once per function: the names that share
 * memory, what its spawns hold, every value each local is set to, and the locals something is loaded or stored through. */
interface Body {
  alias: Map<number, Set<number>>
  spawned: Map<number, Spawned>
  defs: Map<number, IR[]>
  pointers: Set<number>
  /** whether it hands anything to foreign code */
  foreign: boolean
  /** element() and holders() of its addresses, as they are first asked */
  at: Map<IR, { index: IR; base: IR } | undefined>
  through: Map<IR, { index: IR; base: IR }[]>
}
let bodies = new WeakMap<IRFunc, Body>()
function bodyOf(fn: IRFunc): Body {
  const known = bodies.get(fn)
  if (known) return known
  // `a = b` where b is (or holds) a pointer makes a and b two names for the same memory: a store
  // through either taints both. Edges are collected once, before the fixpoint.
  const alias = new Map<number, Set<number>>()
  const link = (a: number, b: number) => {
    if (a === b) return
    if (!alias.has(a)) alias.set(a, new Set())
    if (!alias.has(b)) alias.set(b, new Set())
    alias.get(a)!.add(b)
    alias.get(b)!.add(a)
  }
  // a number that is never an address (and, in the program's own code, a string: a value nothing stores into) is no
  // second name for what it was computed from: `var wait = c.retryDelay; wait = fromReply` does not taint `c`
  const value = (id: number) => {
    const k = fn.locals[id]?.k
    return !!k && (NEVER_ADDRESS.has(k) || (!!fn.user && k === 'string'))
  }
  const defs = fn.body ? definitions(fn.body) : new Map<number, IR[]>()
  // in the program's own code, a local bound to a copy is no second name for what was copied, and neither is one bound
  // to an item that nothing is written through: what picked the item is then the local's, not the array's
  const own = !stdFns.has(fn)
  const written = own && fn.body ? writtenThrough(fn.body, defs) : new Set<number>()
  const apart = (id: number, v: IR) => own && !!fn.locals[id] && inert(fn.locals[id]) && (newCopy(v) || (!written.has(id) && itemRead(v, defs)))
  const collect = (e: IR) => {
    if (e.k === 'set' && !value(e.id) && !apart(e.id, e.v)) for (const r of roots(e.v)) link(e.id, r)
    for (const c of children(e)) collect(c)
  }
  if (fn.body) collect(fn.body)
  const out: Body = {
    alias,
    spawned: fn.body ? spawns(fn.body) : new Map<number, Spawned>(),
    defs,
    pointers: fn.body ? addresses(fn.body) : new Set<number>(),
    foreign: foreign(fn),
    at: new Map(),
    through: new Map(),
  }
  bodies.set(fn, out)
  return out
}

/**
 * Analyse one function body with some parameters from outside (at a level each). Returns the level of the result, and
 * every sink a TAINTED value reaches (directly, or through a callee's summary).
 */
function analyse(fn: IRFunc, taintedParams: Map<number, Level>, sums: Map<IRFunc, Summary>): { ret: Level; hits: Hit[]; tainted: Map<number, Level> } {
  const T = new Map<number, Level>(taintedParams)
  const body = bodyOf(fn)
  const { alias, spawned, defs, pointers: addressed } = body
  const elementOf = (p: IR) => {
    if (!body.at.has(p)) body.at.set(p, element(p, defs))
    return body.at.get(p)
  }
  // the header passes look at what a URL starts with too (see opensHost), and xs[i] may go through a local
  const headers = SINKS.has('header')
  const thunk = isThunk(fn)
  // the program's own code, and what the compiler made of it: here a number can become text
  const strict = !stdFns.has(fn)
  // and here a number that nothing is stored through is a value, not a second name for a container: a MARKED mark
  // does not travel through it (`let n = xs.len` must not mark xs when n is later set to a harmless number)
  const pointers = strict ? addressed : new Set<number>()
  const plain = (id: number) => strict && SCALAR.has(fn.locals[id]?.k) && !pointers.has(id)
  // an extern given a char gets a character, however it was made
  if (T.size && body.foreign) for (const [i, l] of T) if (l === MARKED && fn.params[i] && holds(fn.params[i], 'char')) T.set(i, asText())
  let ret: Level = CLEAN
  let hits: Hit[] = []
  // flow-insensitive: repeat until the levels stop growing
  for (let changed = true; changed; ) {
    changed = false
    hits = []
    const mark = (ids: Iterable<number>, level: Level) => {
      if (!level) return
      const todo = [...ids]
      while (todo.length) {
        const id = todo.pop()!
        if ((T.get(id) ?? CLEAN) >= level) continue
        T.set(id, level)
        changed = true
        if (level === MARKED && plain(id)) continue
        for (const a of alias.get(id) ?? []) if (level !== MARKED || !plain(a)) todo.push(a)
      }
    }
    // whether a value is from outside before any cleaning: encodeUri(x), or a local holding it, still is
    const uncleaned = (e: IR, seen: Set<number> = new Set()): boolean => {
      if (e.k === 'seq') return !!e.items.length && uncleaned(e.items[e.items.length - 1], seen)
      if (e.k === 'if') return uncleaned(e.a, seen) || (!!e.b && uncleaned(e.b, seen))
      if (e.k === 'local' && T.get(e.id) !== TAINTED && !seen.has(e.id) && defs.has(e.id)) {
        seen.add(e.id)
        return defs.get(e.id)!.some((d) => uncleaned(d, seen))
      }
      if (e.k === 'call' && !e.fn.user && (SANITIZERS.has(label(e.fn)) || isConcat(e.fn))) return e.args.some((a) => uncleaned(a, seen))
      return visit(e) > CLEAN
    }
    // what a call writes into its arguments, direct or spawned: a callee may store an outside value into an argument
    // by itself, or a tainted argument into another one (xs.push(reply)). The program's own functions say which (their
    // summaries); the standard library's, which write through raw addresses, are taken to store a TAINTED value into
    // every argument.
    // (not into a string: strings are values, nothing can store into one). The robot gate stores into the robot only
    // what it checked (clipped, or for an agent within every bound), and never into its pose: a robot an agent drove, or
    // a pose next to it, stays clean.
    const callWrites = (f: IRFunc, args: IR[], ts: Level[]) => {
      if (robotGated(f) || (!f.user && (SOCKET_METHODS.has(label(f)) || SENDS_ONLY.has(label(f))))) return
      // a copy of data, and a read that answers with one, store nothing into what they read
      if ((isCopy(f) || (!f.user && COPIES.has(baseName(f)))) && !!f.params[0] && inert(f.params[0])) return
      const s = sums.get(f)
      const top = join(...ts)
      const name = baseName(f)
      args.forEach((a, i) => {
        if (!writable(f, i)) return
        // a std function that only reads, given data as it is read out of an item or copied: there is nothing for it to
        // write into, and what chose the item stays with what was read
        if (strict && !f.user && !mutates(f) && inert(f.params[i]) && itemRead(a, defs)) return
        // an item chosen from outside that the callee changes: which one was changed was chosen from outside
        if (strict && (changes.get(f)?.has(i) || (i === 0 && MUTATORS.has(name)))) chose(a, holds(f.params[i], 'string'))
        let into = s?.outs.get(i) ?? CLEAN
        if (f.user && s) ts.forEach((t, k) => t && (into = join(into, (t === TAINTED ? s.flows : s.mflows).get(k)?.get(i) ?? CLEAN)))
        else if (top === TAINTED) into = TAINTED
        else if (top === MARKED) {
          // a number put into a collection stays a number; it is not stored into the numbers given with it
          if (!SCALAR.has(f.params[i]?.k) || label(f).startsWith('__')) ts.forEach((t, k) => t && (into = join(into, s?.mflows.get(k)?.get(i) ?? CLEAN)))
          // m[k] = "x" with an outside k builds a table outside data chose
          if (i === 0 && MUTATORS.has(name)) into = join(into, strict && PICKS[name]?.some((k) => ts[k]) && placesText(name, f) ? asText() : MARKED)
        }
        mark(roots(a), into)
      })
    }
    // the same for a call through a function value: any function of that type used as a value might be it
    const calliWrites = (e: Extract<IR, { k: 'calli' }>, args: IR[], ts: Level[]) => {
      if (join(...ts) === TAINTED) args.forEach((a) => mark(roots(a), TAINTED))
      else
        ts.forEach((t, k) => {
          if (!t) return
          for (const g of valueFns) if (couldBe(e, g)) for (const [j, l] of sums.get(g)?.mflows.get(k) ?? []) if (args[j]) mark(roots(args[j]), l)
        })
      // or one of them stores an outside value into an argument by itself
      args.forEach((a, i) => {
        if (e.params[i]?.k !== 'string') for (const g of valueFns) if (couldBe(e, g)) mark(roots(a), sums.get(g)?.outs.get(i) ?? CLEAN)
      })
    }
    // something written into an item (or into what an item holds) that outside data chose: the array it is an item of
    // is outside data from here on, as numbers if only numbers went in
    const chose = (p: IR, text: boolean) => {
      let through = body.through.get(p)
      if (!through) body.through.set(p, (through = holders(p, defs)))
      for (const at of through) if (visit(at.index)) mark(roots(at.base), !requestMode ? TAINTED : text ? asText() : MARKED)
    }
    const sinksOf = (g: IRFunc, i: number, t: Level) => (t === TAINTED ? sums.get(g)?.sinks.get(i) : t === MARKED ? sums.get(g)?.msinks.get(i) : undefined)
    const visit = (e: IR): Level => {
      switch (e.k) {
        case 'local':
          return T.get(e.id) ?? CLEAN
        case 'set': {
          const t = visit(e.v)
          mark([e.id], t)
          return t
        }
        case 'store': {
          visit(e.p)
          const t = visit(e.v)
          // a thunk "returns" by storing its call's result into the task record: that is not a store into its operands,
          // which it loads from the same environment
          if (thunk && e.off === 4) {
            ret = join(ret, t)
            return CLEAN
          }
          const at = strict ? elementOf(e.p) : undefined
          // (a harmless value stored at xs[i] goes into xs; the index it was stored at stays what it was)
          mark(roots(t === MARKED && at ? at.base : e.p), t)
          // xs[i] = "a", cells[i].v = 1, g[i][0] = 1 at an outside i: which item holds what was chosen from outside
          if (strict) chose(e.p, !NUMERIC.has(e.v.t.k))
          return CLEAN
        }
        case 'host': {
          const ts = e.args.map(visit)
          // spawn f(x): the task runs the call on its own stack, so follow it: tainted operands reach what the call
          // reaches, and a result from a model makes the task (and so every `await` of it) from a model
          const sp = e.name === 'spawn' && e.args[1]?.k === 'local' ? spawned.get(e.args[1].id) : undefined
          if (sp?.thunk) {
            const s = sums.get(sp.thunk)
            const given = join(...sp.operands.map(visit))
            const hit = sinksOf(sp.thunk, 0, given)
            if (hit) hits.push(hit)
            if (sp.task) mark(roots(sp.task), join(s?.source ?? CLEAN, given ? analyse(sp.thunk, new Map([[0, given]]), sums).ret : CLEAN))
            // and it writes into its operands what the direct call would: `spawn feed(p, text)` as `feed(p, text)`
            const call = spawnedCall(sp.thunk)
            if (call?.k === 'call') callWrites(call.fn, sp.operands, sp.operands.map(visit))
            if (call?.k === 'calli') calliWrites(call, sp.operands.slice(1), sp.operands.slice(1).map(visit))
          }
          // a closure the host runs later (system:, an on handler): what it captured goes where its body sends it
          for (const k of heldClosures(e)) {
            if (!ts[k]) continue
            for (const g of closureFns(e.args[k])) {
              const hit = sinksOf(g, 0, ts[k])
              if (hit) hits.push({ sink: hit.sink, via: shownVia([label(g), ...hit.via].filter((n, k, all) => n !== all[k - 1] && n !== hit.sink)) })
            }
          }
          // a file call sinks only its path (argument 0; both for fs_rename), a mesh publish only its key, a socket its host
          // (or address) and port: the bytes written may come from anywhere; a program's stdin is not: a model's text piped
          // to a program can be a script (sh, python, sql)
          const bad = ts.map((t) => t === TAINTED)
          // a robot on the mesh moves to its own targets, which only the gate wrote (refusing a model's): not a pose a
          // model chose (src/robot-prelude.ts __robot_remote_step)
          const ownTargets = e.name === 'mesh_act' && baseName(fn) === '__robot_remote_step'
          if (!ownTargets && SINKS.has(e.name) && !(e.name === 'js_call' && externSinks && !(e.args[0]?.k === 'int' && externSinks.has(e.args[0].v))) && (e.name in SOCKET_ARG ? SOCKET_ARG[e.name].some((i) => bad[i]) : e.name in URL_ARG ? URL_ARG[e.name].some((i) => bad[i]) : ARG0_SINK.has(e.name) ? bad[0] || (e.name === 'fs_rename' && bad[1]) : bad.some(Boolean))) hits.push({ sink: e.name === 'js_call' ? label(fn) : e.name === 'mesh_act' ? 'robot' : `host:${e.name}`, via: [] })
          if (SOURCES.has(e.name) && !(e.name === 'wsc_error' && (label(fn) === 'wsConnect' || label(fn) === 'wsConnectWithin'))) return TAINTED
          const top = join(...ts)
          if (top !== MARKED || !strict) return top
          // foreign code may make anything of a number (extern fn chr(n: int): string): the host answers with a box,
          // so what counts is the type the extern fn returns
          if (e.name === 'js_call' || e.name === 'extern_call') return NUMERIC.has(fn.ret.k) ? MARKED : asText()
          if (SCALAR.has(e.t.k)) return top
          return DECODE_HOSTS.has(e.name) ? asText() : ECHO_HOSTS.has(e.name) ? MARKED : CLEAN
        }
        case 'call': {
          const ts = e.args.map(visit)
          const top = join(...ts)
          // a sanitizer or parse reads its argument and writes nothing; its result is clean where it is
          // (the standard library's own: a program's fn of the same name cleans nothing)
          if (requestMode && !e.fn.user && SANITIZERS.has(label(e.fn))) return top ? MARKED : CLEAN
          // a Response's headers (B3): the checker passes every Response { headers: … } through here
          if (requestMode && SINKS.has('header') && (label(e.fn) === '__responseHeaders' || label(e.fn) === '__headerValue') && ts[0] === TAINTED) hits.push({ sink: 'header', via: [] })
          const ri = SINKS.has('robot') ? robotSink(e.fn) : undefined
          if (ri !== undefined && ts[ri] === TAINTED) hits.push({ sink: 'robot', via: [] })
          if (SINKS.has('url') && urlSink(e.fn) && ts[0] === TAINTED) hits.push({ sink: 'url', via: [] })
          const s = sums.get(e.fn)
          if (!e.approved && s) {
            ts.forEach((t, i) => {
              const hit = sinksOf(e.fn, i, t)
              if (hit) hits.push({ sink: hit.sink, via: shownVia([label(e.fn), ...hit.via].filter((n, k, all) => n !== all[k - 1] && n !== hit.sink)) })
            })
          }
          callWrites(e.fn, e.args, ts)
          const own = s?.source ?? CLEAN
          // a call that returns a number, bool or char gives a harmless value in a server (`s.contains(..)`), still
          // MARKED, but only after its sinks and its writes into arguments were counted above (B1: `m.set(k, v)`
          // returns void and stores v into m; `run(req.body)` returns void and sends it to sql inside).
          // (only calls: inside the IR a pointer is an int too, so a load's type says nothing)
          // (not the library's __ helpers, whose int may be an address; except the Json readers that only return a value)
          if (requestMode && !portMode && SCALAR.has(e.t.k) && (!label(e.fn).startsWith('__') || SCALAR_READS.has(label(e.fn)))) return join(top, own) ? MARKED : CLEAN
          if (top === MARKED && urlWhole(e.fn)) return MARKED
          // a redirect: encodeUri keeps a value a path, but after "https://" or "//" it is the host
          if (headers && isConcat(e.fn) && texts(e.args[0], defs).some(opensHost) && uncleaned(e.args[1])) return TAINTED
          if (hostMode) {
            // joined after text that already ended the host, a value cannot change where the URL goes
            if (isConcat(e.fn)) return ts[0] === TAINTED || (ts[1] === TAINTED && !endedBy(e.args[0], defs)) ? TAINTED : top ? MARKED : CLEAN
            // a builder of URLs returns what it does with an argument (its own text may have ended the host first)
            if (e.fn.user && s) return join(own, ...ts.map((t, i): Level => (t === TAINTED ? (s.rets.has(i) ? TAINTED : MARKED) : t ? s.mrets.get(i) ?? CLEAN : CLEAN)))
          }
          if (top === TAINTED) return TAINTED
          if (!stdFns.has(e.fn)) return join(own, ...ts.map((t, i): Level => (t ? s?.mrets.get(i) ?? CLEAN : CLEAN)))
          // filter and find only ask their function yes or no: deciding in code, which adds nothing of its own to what
          // they hand on (map with the same function would: its answers are the result)
          const name = baseName(e.fn)
          const given = ts.map((t, i): Level => (DECIDERS.has(name) && e.fn.params[i]?.k === 'fn' ? CLEAN : t))
          if (!join(...given)) return own
          const shown = PRINTERS.has(name) && s ? join(...s.mrets.values()) : CLEAN
          return join(own, shown, strict && !SCALAR.has(e.t.k) ? stdResult(e, given, sums) : MARKED)
        }
        case 'calli': {
          visit(e.callee)
          const ts = e.args.map(visit)
          // the callee is a function value: any function used as a value might be it, so a tainted
          // argument that one of them sends to an extern is a hit (`let f = (x) => execSync(x); f(reply)`)
          ts.forEach((t, i) => {
            if (!t) return
            for (const g of valueFns) {
              // only a function of the callee's type can be the callee
              if (!couldBe(e, g)) continue
              const hit = sinksOf(g, i, t)
              if (hit) {
                hits.push({ sink: hit.sink, via: shownVia([label(g), ...hit.via].filter((n, k, all) => n !== all[k - 1] && n !== hit.sink)) })
                break
              }
            }
          })
          const top = join(...ts)
          calliWrites(e, e.args, ts)
          const may = valueFns.filter((g) => couldBe(e, g))
          // and one of them may return model output by itself (`let f = () => A("x"); execSync(f())`)
          const own = join(...may.map((g) => sums.get(g)?.source ?? CLEAN))
          if (top !== MARKED || SCALAR.has(e.t.k) || !may.length) return join(top, own)
          return join(own, ...may.flatMap((g) => ts.map((t, i): Level => (t ? sums.get(g)?.mrets.get(i) ?? CLEAN : CLEAN))))
        }
        case 'copy': {
          visit(e.d)
          visit(e.n)
          const t = visit(e.s)
          mark(roots(e.d), t)
          return CLEAN
        }
        case 'return': {
          if (e.v) ret = join(ret, visit(e.v))
          return CLEAN
        }
        case 'seq': {
          // every item runs (its sets and stores count), but the value is the last one's: the temporaries a
          // freed argument goes through (set t = req.body; parseInt(t); free t) don't taint a clean result
          let t: Level = CLEAN
          for (const c of e.items) t = visit(c)
          return t
        }
        case 'load': {
          const t = visit(e.p)
          if (fetchedPass && !!fn.user && e.p.t?.k === 'struct' && e.p.t.name === 'HttpResponse' && e.t.k === 'struct') return TAINTED
          // a part of a URL that is harmless only whole (the copy functions the compiler writes move the whole)
          if (t === MARKED && strict && urlType && e.p.t?.k === 'struct' && e.p.t.name === urlType && (fn.label !== undefined || fn.name.includes('$fn'))) return asText()
          // xs[i] with an outside i: the item is one outside data chose
          const at = strict ? elementOf(e.p) : undefined
          if (at && visit(at.index)) return !NUMERIC.has(e.t.k) ? (requestMode ? join(t, asText()) : TAINTED) : join(t, MARKED)
          return t
        }
        case 'if': {
          // branching on a harmless value is deciding in code, which is allowed: only the branches are the value (a
          // bool made of one, a && b, is still made of it)
          const c = visit(e.c)
          const t = join(visit(e.a), e.b ? visit(e.b) : CLEAN)
          return c === TAINTED || e.t.k === 'bool' ? join(c, t) : t
        }
        default: {
          let t: Level = CLEAN
          for (const c of children(e)) t = join(t, visit(c))
          return t
        }
      }
    }
    if (fn.body) {
      const last = visit(fn.body)
      ret = join(ret, last)
    }
  }
  return { ret, hits, tainted: T }
}

/** Whether a function body hands its parameters to foreign code. */
function foreign(fn: IRFunc): boolean {
  const walk = (e: IR): boolean => (e.k === 'host' && (e.name === 'js_call' || e.name === 'extern_call')) || children(e).some(walk)
  return !!fn.body && walk(fn.body)
}

/** What to add to an error when the value is refused only because a number became text. */
const TEXT_AGAIN = 'a number, bool or char from outside stays outside data once it becomes text (char(n), fromChars, "{c}", bytes) or picks text (xs[i], m[k], s.slice(i, j)): compare it in your own code (match, if) and use values the program writes'
/** Whether the finding goes away when numbers could not become text: then the error says so. */
function madeText(prog: Program, found: (sums: Map<IRFunc, Summary>) => boolean): string[] {
  characterizing = false
  try {
    return found(summarise(prog).sums) ? [] : [TEXT_AGAIN]
  } finally {
    characterizing = true
  }
}

export function checkTaint(prog: Program): void {
  literals = prog.data
  stdFns = standardFns(prog)
  bodies = new WeakMap()
  changes = changedParams(prog.funcs)
  urlType = urlTypeOf(prog)
  characterizing = true
  hostMode = false
  SOURCES = MODEL_SOURCES
  SINKS = new Set(MODEL_SINKS)
  requestMode = false
  portMode = true
  checkModelTaint(prog)
  portMode = false
  checkToolTaint(prog)
  checkMeshTaint(prog)
  checkModelHeaderTaint(prog)
  checkModelUrlTaint(prog)
  if (prog.meta.server) {
    SOURCES = new Set()
    requestMode = true
    try {
      // one pass per kind of sink, each with only the sanitizers made for it
      SINKS = new Set(['js_call', 'proc_run', 'proc_run2', 'proc_spawn', 'proc_write'])
      SANITIZERS = SANITIZERS_FOR.extern
      checkRequestTaint(prog)
      SINKS = new Set(URL_SINKS)
      SANITIZERS = SANITIZERS_FOR.fetch
      checkRequestTaint(prog)
      // and who chooses the host: nothing cleans there (see hostMode)
      SANITIZERS = new Set()
      portMode = hostMode = true
      checkRequestTaint(prog)
      portMode = hostMode = false
      // where a socket goes (host and port): no sanitizer, a parsed number included
      SINKS = new Set(SOCKET_SINKS)
      SANITIZERS = new Set()
      portMode = true
      checkRequestTaint(prog)
      portMode = false
      // a file path from the client is path traversal (../../etc/passwd): only parsing cleans it
      SINKS = new Set(FS_PATH)
      SANITIZERS = SANITIZERS_FOR.path
      checkRequestTaint(prog)
      // a response header: encodeUri keeps client text a path (no scheme, no host, no CR/LF)
      SINKS = new Set(['header'])
      SANITIZERS = SANITIZERS_FOR.fetch
      checkRequestTaint(prog)
    } finally {
      portMode = hostMode = false
      SANITIZERS = SANITIZERS_FOR.extern
      SOURCES = MODEL_SOURCES
      SINKS = new Set(MODEL_SINKS)
      requestMode = false
    }
  }
  checkNetTaint(prog)
}

/**
 * Network input (NET): what a program reads from a TCP connection or a datagram came from whoever is on the other side, like a
 * request's input: it may not reach a program to run, an extern, the URL of fetch / host of a connection, a file path or
 * a response header — the request-taint passes with tcp_data as the source.
 */
const NET_SOURCES = new Set(['tcp_data', 'udp_data'])
function checkNetTaint(prog: Program): void {
  checkFetchedTaint(prog)
  if (![...NET_SOURCES].some((h) => prog.hosts.has(h))) return
  const saved = { SOURCES, SINKS, SANITIZERS, requestMode }
  SOURCES = NET_SOURCES
  requestMode = true
  try {
    const passes: [Iterable<string>, Set<string>, boolean?][] = [
      [['js_call', 'proc_run', 'proc_run2', 'proc_spawn', 'proc_write'], SANITIZERS_FOR.extern],
      [URL_SINKS, SANITIZERS_FOR.fetch],
      [URL_SINKS, new Set(), true],
      [SOCKET_SINKS, new Set()],
      [FS_PATH, SANITIZERS_FOR.path],
      [['header'], SANITIZERS_FOR.fetch],
    ]
    for (const [sinks, san, host] of passes) {
      SINKS = new Set(sinks)
      SANITIZERS = san
      hostMode = !!host
      portMode = sinks === SOCKET_SINKS || hostMode
      const headers = SINKS.has('header') && prog.funcs.some((f) => label(f) === '__responseHeaders' || label(f) === '__headerValue')
      if (![...SINKS].some((h) => prog.hosts.has(h)) && !headers) continue
      const { fns, sums } = summarise(prog)
      for (const { f, at } of reported(prog, fns)) {
        const { hits } = analyse(f, new Map(), sums)
        if (!hits.length) continue
        const h = hits[0]
        const why = madeText(prog, (plain) => analyse(f, new Map(), plain).hits.length > 0)
        const sock = SOCKET_SINKS.some((t) => h.sink === `host:${t}`)
        const fetch = isUrlSink(h)
        const file = h.sink.startsWith('host:fs_') || h.sink === 'host:sqlite_open'
        const proc = h.sink.startsWith('host:proc_')
        const sink = sock ? socketWhat(h.sink) : fetch ? `the URL of ${urlCall(h.sink)}` : h.sink === 'header' ? 'a response header' : file ? 'a file path' : proc ? 'a program to run or its arguments' : `extern fn ${h.sink.replace(/^extern:/, '')}`
        throw new TinError(`in ${label(f)}: data read from the network reaches ${sink}`, at.span ?? { s: 0, e: 0 }, [
          'what a socket gives (read, readLine, recvFrom) came from whoever is on the other side, like a request’s input',
          hostMode ? HOST_HINT : 'parse it to a number or bool first, match on it and make the call inside each case with values the program writes, or put the call in a `guarded tool fn` behind `approve`',
          ...why,
        ])
      }
    }
  } finally {
    ;({ SOURCES, SINKS, SANITIZERS, requestMode } = saved)
    portMode = hostMode = false
  }
}

/**
 * Fetched input (BEST F17): a fetch or http() response (body and headers) and a WebSocket message or close reason came
 * from whoever answered. They may not choose a program to run or its arguments, neither through exec / ExecCommand nor
 * through an extern fn of a module that runs programs or code (`runsCode`). Any other extern's argument, a URL, a path,
 * a socket address, a response header and bytes written to a running program may come from them: a client that follows
 * a `next` link, a proxy, a downloader and a build tool do exactly that (SECURITY.md, Known gaps). A file's contents
 * are NOT a source yet: a build tool that reads its inputs and runs a compiler on paths derived from them (tinc itself)
 * would not compile, since a call with a tainted argument taints its result.
 * So a model reply written to a file and read back is not followed (ROADMAP.md: taint through files).
 */
const FETCHED_SOURCES = new Set(['fetch', 'http_read', 'wsc_data', 'wsc_error'])
const FETCHED_SINKS = ['proc_run', 'proc_run2', 'proc_spawn']
/** Modules whose every function runs a program or code it is given (py: the Python module). */
const RUNNER_MODULES = new Set(['node:child_process', 'child_process', 'node:vm', 'vm', 'py:subprocess', 'py:pty', 'py:runpy', 'py:code'])
/** Whether the extern `name` of `module` runs a program or code. */
function runsCode(module: string, name: string): boolean {
  if (RUNNER_MODULES.has(module)) return true
  if (module === 'py:os') return name === 'system' || name === 'popen' || name === 'startfile' || name.startsWith('exec') || name.startsWith('spawn') || name.startsWith('posix_spawn')
  return module === 'py:builtins' && (name === 'eval' || name === 'exec' || name === 'compile' || name === '__import__')
}
/** The externs (by id) that are sinks of the running pass; undefined: every one. */
let externSinks: Set<number> | undefined
/**
 * In the fetched pass, reading `headers` of an HttpResponse is a source (the status stays the program's to use: the
 * whole response is not tainted), and so is a WebSocket's close reason, except where wsConnect words its own error.
 */
let fetchedPass = false
function checkFetchedTaint(prog: Program): void {
  // a top-level extern (no module of its own) may be answered by any import
  const imports = prog.meta.imports ?? []
  const runners = new Set((prog.meta.externs ?? []).flatMap((x, id) => ((x.module !== undefined ? [x.module] : imports).some((m) => runsCode(m, x.name)) ? [id] : [])))
  const proc = FETCHED_SINKS.some((h) => prog.hosts.has(h))
  const extern = runners.size > 0 && prog.hosts.has('js_call')
  if (![...FETCHED_SOURCES, 'http_headers'].some((h) => prog.hosts.has(h)) || (!proc && !extern)) return
  const saved = { SOURCES, SINKS, SANITIZERS, requestMode }
  SOURCES = FETCHED_SOURCES
  SINKS = new Set([...FETCHED_SINKS, 'js_call'])
  externSinks = runners
  fetchedPass = true
  SANITIZERS = SANITIZERS_FOR.extern
  requestMode = true
  try {
    const { fns, sums } = summarise(prog)
    for (const { f, at } of reported(prog, fns)) {
      const { hits } = analyse(f, new Map(), sums)
      if (!hits.length) continue
      throw new TinError(`in ${label(f)}: data fetched from the network reaches a program to run or its arguments`, at.span ?? { s: 0, e: 0 }, [
        'a response body (fetch, http) or a WebSocket message came from whoever answered, like a request’s input',
        'run programs and arguments the program writes itself (match on the value and make the call inside each case), parse it to a number first, or put the call in a `guarded tool fn` behind `approve`',
        ...madeText(prog, (plain) => analyse(f, new Map(), plain).hits.length > 0),
      ])
    }
  } finally {
    ;({ SOURCES, SINKS, SANITIZERS, requestMode } = saved)
    externSinks = undefined
    fetchedPass = false
  }
}

/** What to do instead when a value from outside chooses the host of a URL. */
const HOST_HINT = 'write the scheme, the host and a / yourself, then put the value through encodeUri(...) (https://api.example.com/search?q={encodeUri(value)}): encodeUri does not stop a value from being the host name'
/** What to do instead when a value from outside reaches a response header (request, model, tool and mesh taint). */
const HEADER_HINT = 'a header from outside is an open redirect (Location) or a set cookie: write the header yourself, match on the value and set the header inside each case to a value the program writes, or encodeUri it to keep it a path'
/** The program builds a Response (a server): every header it sets passes through these, so 'header' is a sink to check. */
const hasHeaders = (prog: Program) => prog.funcs.some((f) => label(f) === '__responseHeaders' || label(f) === '__headerValue')

const MESH_PASSES: { sinks: string[]; sanitizers: Set<string>; what: string; hint: string; ports?: boolean; host?: boolean }[] = [
  { sinks: ['js_call', 'proc_run', 'proc_run2', 'proc_spawn', 'proc_write'], sanitizers: SANITIZERS_FOR.extern, what: '', hint: 'match on it and make the call inside each case with values the program writes, or parse it to a number' },
  { sinks: URL_SINKS, sanitizers: SANITIZERS_FOR.fetch, what: 'the URL of fetch', hint: "build the URL from the program's own scheme and host and put the value through encodeUri(...), or match on it and fetch inside each case from a host the program writes" },
  { sinks: URL_SINKS, sanitizers: new Set(), what: 'the URL of fetch', hint: "write the scheme, the host and a / yourself, then put the value through encodeUri(...): encodeUri does not stop it from being the host name", ports: true, host: true },
  { sinks: [...FS_PATH], sanitizers: SANITIZERS_FOR.extern, what: 'a file path', hint: 'use paths the program chooses (the value may be the contents), match on it and use, inside each case, a name the program writes, or parse it to a number' },
  { sinks: ['mesh_put'], sanitizers: SANITIZERS_FOR.extern, what: 'the key of a mesh publish', hint: 'publish on keys the program writes itself (the value may come from the mesh), or match on it and use, inside each case, a name the program writes' },
  { sinks: ['robot', 'mesh_act'], sanitizers: SANITIZERS_FOR.extern, what: 'a robot pose outside arm.ask and arm.drive', hint: 'match on it and move inside each case to a pose the program writes' },
  { sinks: ['header'], sanitizers: SANITIZERS_FOR.fetch, what: 'a response header', hint: HEADER_HINT },
  // where a socket goes (NET): host and port, a number included
  { sinks: SOCKET_SINKS, sanitizers: new Set(), what: '', hint: 'connect to hosts and ports the program writes itself (match on the value and make the call inside each case)', ports: true },
]

function checkMeshTaint(prog: Program): void {
  if (![...MESH_SOURCES].some((h) => prog.hosts.has(h))) return
  const robots = prog.funcs.some((f) => robotSink(f) !== undefined)
  const saved = { SOURCES, SINKS, SANITIZERS, requestMode }
  try {
    SOURCES = MESH_SOURCES
    requestMode = true
    for (const pass of MESH_PASSES) {
      if (!pass.sinks.some((h) => prog.hosts.has(h)) && !(pass.sinks.includes('robot') && robots) && !(pass.sinks.includes('header') && hasHeaders(prog))) continue
      SINKS = new Set(pass.sinks)
      SANITIZERS = pass.sanitizers
      portMode = !!pass.ports
      hostMode = !!pass.host
      const { fns, sums } = summarise(prog)
      for (const { f, at } of reported(prog, fns)) {
        const { hits } = analyse(f, new Map(), sums)
        if (!hits.length) continue
        const via = hits[0].via.filter((n) => !n.startsWith('__host_') && !n.startsWith('__mesh_') && !n.startsWith('__robot'))
        const what = (pass.sinks === URL_SINKS ? `the URL of ${urlCall(hits[0].sink)}` : pass.what) || (pass.ports ? socketWhat(hits[0].sink) : undefined) || (hits[0].sink === 'host:proc_run' ? 'a program to run or its arguments' : `what extern fn ${hits[0].sink.replace(/^extern:/, '')} gets`)
        throw new TinError(`in ${label(f)}: a value from the mesh chooses ${what} without anyone approving it`, at.span ?? { s: 0, e: 0 }, [
          `${label(f)} gets a peer's answer, a peer list or a sample from std/mesh${via.length ? ` and passes it on through ${via.join(' → ')}` : ''}: any machine on the network can send it`,
          pass.hint,
          'or put the call in a `guarded tool fn` and call it with `approve`, so a person sees it first',
          ...madeText(prog, (plain) => analyse(f, new Map(), plain).hits.length > 0),
        ])
      }
    }
  } finally {
    ;({ SOURCES, SINKS, SANITIZERS, requestMode } = saved)
    portMode = hostMode = false
  }
}

/**
 * A model's reply in a response header (Location, Set-Cookie) is the same open redirect as a client's input: the request
 * rules (encodeUri and parsing clean it, a number is clean) with the model's replies as the source.
 */
function checkModelHeaderTaint(prog: Program): void {
  if (!hasHeaders(prog) || ![...MODEL_SOURCES].some((h) => prog.hosts.has(h))) return
  const saved = { SOURCES, SINKS, SANITIZERS, requestMode }
  try {
    SOURCES = MODEL_SOURCES
    SINKS = new Set(['header'])
    SANITIZERS = SANITIZERS_FOR.fetch
    requestMode = true
    const { fns, sums } = summarise(prog)
    for (const { f, at } of reported(prog, fns)) {
      const h = analyse(f, new Map(), sums).hits[0]
      if (!h) continue
      throw new TinError(`in ${label(f)}: a value from a model's reply reaches a response header without anyone approving it`, at.span ?? { s: 0, e: 0 }, [
        `${label(f)} gets text from agent.ask / agent.try and puts something computed from it in a header${h.via.length ? ` (through ${h.via.join(' → ')})` : ''}: a prompt can name any Location or cookie`,
        HEADER_HINT.replace('the value', 'the reply'),
        ...madeText(prog, (plain) => analyse(f, new Map(), plain).hits.length > 0),
      ])
    }
  } finally {
    ;({ SOURCES, SINKS, SANITIZERS, requestMode } = saved)
  }
}

/**
 * A model's reply in the URL of fetch, http() or wsConnect, in trusted code: a prompt can name an internal address
 * (169.254.169.254) or put what the program knows into the query of its own server. The rules of the other URL passes
 * (request, tool parameters): encodeUri and parsing clean it and a number is clean, so a URL with the program's own
 * scheme and host and the reply through encodeUri compiles. What is sent (an http() body, a socket write) is data.
 */
function checkModelUrlTaint(prog: Program): void {
  if (!URL_SINKS.some((h) => prog.hosts.has(h)) || ![...MODEL_SOURCES].some((h) => prog.hosts.has(h))) return
  const saved = { SOURCES, SINKS, SANITIZERS, requestMode }
  try {
    SOURCES = MODEL_SOURCES
    SINKS = new Set(URL_SINKS)
    SANITIZERS = SANITIZERS_FOR.fetch
    requestMode = true
    // first the parts of the URL, then its host, where nothing cleans (see hostMode)
    for (const host of [false, true]) {
      SANITIZERS = host ? new Set() : SANITIZERS_FOR.fetch
      portMode = hostMode = host
      const { fns, sums } = summarise(prog)
      for (const { f, at } of reported(prog, fns)) {
        const h = analyse(f, new Map(), sums).hits[0]
        if (!h) continue
        const call = urlCall(h.sink)
        const via = h.via.filter((n) => n !== call && !n.startsWith('__host_'))
        const why = madeText(prog, (plain) => analyse(f, new Map(), plain).hits.length > 0)
        throw new TinError(`in ${label(f)}: a value from a model's reply chooses the URL of ${call} without anyone approving it`, at.span ?? { s: 0, e: 0 }, [
          `${label(f)} gets text from agent.ask / agent.try and builds a URL from it${via.length ? ` (through ${via.join(' → ')})` : ''}: a prompt can point it at an internal address or put your data in its query`,
          host
            ? 'write the scheme, the host and a / yourself, then put the reply through encodeUri(...) (https://api.example.com/search?q={encodeUri(reply)}): encodeUri does not stop a reply from being the host name'
            : 'build the URL from the program\'s own scheme and host and put the reply through encodeUri(...) (https://api.example.com/search?q={encodeUri(reply)}), or match on the reply and fetch inside each case a URL the program writes',
          'or fetch it in a `guarded tool fn` called with `approve`, so a person sees the exact address first',
          ...why,
        ])
      }
    }
  } finally {
    ;({ SOURCES, SINKS, SANITIZERS, requestMode } = saved)
    portMode = hostMode = false
  }
}

/** Summaries for every function: which return tainted values, which parameters reach a sink. */
/** The functions whose summaries analysing f may read: those it names (and those the tasks it spawns name), and, where
 * it calls through a value or hands a function to another, `any` function used as a value. */
function reads(f: IRFunc): { named: Set<IRFunc>; any: boolean } {
  const named = new Set<IRFunc>()
  let any = false
  const thunks = new Set<IRFunc>()
  const name = (g: IRFunc) => {
    named.add(g)
    if (isThunk(g) && !thunks.has(g) && g.body) thunks.add(g), walk(g.body)
  }
  const walk = (e: IR) => {
    if (e.k === 'fnref') name(e.fn)
    if (e.k === 'data') for (const r of literals[e.id]?.relocs ?? []) name(r.fn)
    if (e.k === 'call') name(e.fn), (any ||= e.fn.params.some((p) => p.k === 'fn'))
    if (e.k === 'calli') any = true
    for (const c of children(e)) walk(c)
  }
  walk(f.body!)
  return { named, any }
}

function summarise(prog: Program): { fns: IRFunc[]; sums: Map<IRFunc, Summary> } {
  const fns = prog.funcs.filter((f) => f.body)
  // only a function that can (transitively) reach js_call can have a parameter that sinks
  const calls = new Map<IRFunc, Set<IRFunc>>()
  const direct = new Set<IRFunc>()
  for (const f of fns) {
    const out = new Set<IRFunc>()
    const walk = (e: IR) => {
      if (e.k === 'call' && !e.approved) out.add(e.fn)
      if (e.k === 'fnref' && isThunk(e.fn)) out.add(e.fn)
      // and a function that hands a closure to the host reaches what the closure reaches
      if (e.k === 'host') for (const k of heldClosures(e)) for (const g of closureFns(e.args[k])) out.add(g)
      if (e.k === 'host' && SINKS.has(e.name)) direct.add(f)
      if (e.k === 'call' && SINKS.has('header') && (label(e.fn) === '__responseHeaders' || label(e.fn) === '__headerValue')) direct.add(f)
      if (e.k === 'call' && SINKS.has('robot') && robotSink(e.fn) !== undefined) direct.add(f)
      if (e.k === 'call' && SINKS.has('url') && urlSink(e.fn)) direct.add(f)
      for (const c of children(e)) walk(c)
    }
    walk(f.body!)
    calls.set(f, out)
  }
  // functions used as values: referenced by fnref, or by a static closure record in the data section
  const taken = new Set<IRFunc>()
  const indirect = new Set<IRFunc>()
  for (const f of fns) {
    const walk = (e: IR) => {
      if (e.k === 'fnref') taken.add(e.fn)
      if (e.k === 'calli') indirect.add(f)
      for (const c of children(e)) walk(c)
    }
    walk(f.body!)
  }
  for (const blob of prog.data) for (const r of blob.relocs ?? []) taken.add(r.fn)
  valueFns = [...taken].filter((g) => g.body)
  const reaches = new Set(direct)
  for (let grew = true; grew; ) {
    grew = false
    const anyValueReaches = valueFns.some((g) => reaches.has(g))
    for (const f of fns) {
      if (reaches.has(f)) continue
      if ([...calls.get(f)!].some((g) => reaches.has(g)) || (anyValueReaches && indirect.has(f))) reaches.add(f), (grew = true)
    }
  }
  const sums = new Map<IRFunc, Summary>(fns.map((f) => [f, { source: CLEAN, sinks: new Map(), msinks: new Map(), outs: new Map(), flows: new Map(), mflows: new Map(), rets: new Set(), mrets: new Map() }]))
  // who reads whose summary: an analysis that read nothing that changed since it last ran would find what it found
  const users = new Map<IRFunc, Set<IRFunc>>()
  const anyUsers: IRFunc[] = []
  for (const f of fns) {
    const { named, any } = reads(f)
    for (const g of named) (users.get(g) ?? users.set(g, new Set()).get(g)!).add(f)
    if (any) anyUsers.push(f)
  }
  const values = new Set(valueFns)
  const stale = new Set(fns)
  // summaries to a fixpoint: all only grow
  while (stale.size) {
    for (const f of fns) {
      if (!stale.delete(f)) continue
      let changed = false
      const raise = <K>(m: Map<K, Level>, k: K, l: Level) => {
        if (l > (m.get(k) ?? CLEAN)) m.set(k, l), (changed = true)
      }
      const s = sums.get(f)!
      const own = analyse(f, new Map(), sums)
      if (own.ret > s.source) (s.source = own.ret), (changed = true)
      for (const [j, l] of own.tainted) if (j < f.params.length && writable(f, j)) raise(s.outs, j, l)
      for (let i = 0; i < f.params.length; i++) {
        // a robot's own state (argument 0 of its methods) was written only through the gate: reading it is clean
        if (i === 0 && robotGated(f)) continue
        // a guarded tool's body runs only after a person approved the call: nothing sinks inside it (what it returns,
        // and what it stores into its arguments, is still from where it came from). Under the request rules neither does
        // the agent runtime compiled in for hosts without JS (IRFunc.runtime), as JavaScript hosts run it out of sight:
        // what a request, a peer or a fetch gives an agent goes to its model, in the body of the model's call (whose URL
        // and headers come from the environment), and what the model answers is checked where it comes out (agent_ask,
        // tool calls). Followed into the model client, value by value, it would be taken for its URL.
        const sinking = !covered(f) && reaches.has(f) && !(requestMode && f.runtime)
        const writes = f.params.some((_, j) => j !== i && writable(f, j))
        const returning = hostMode && f.user && !s.rets.has(i)
        const stored = (flows: Map<number, Map<number, Level>>, tainted: Map<number, Level>) => {
          for (const [j, l] of tainted) {
            if (j === i || j >= f.params.length || !writable(f, j)) continue
            if (!flows.has(i)) flows.set(i, new Map())
            raise(flows.get(i)!, j, l)
          }
        }
        const flowing = f.user && writes
        if ((sinking && !s.sinks.has(i)) || flowing || returning) {
          const r = analyse(f, new Map([[i, TAINTED]]), sums)
          const hit = r.hits[0]
          if (returning && r.ret === TAINTED) s.rets.add(i), (changed = true)
          if (sinking && hit && !s.sinks.has(i)) s.sinks.set(i, hit), (changed = true)
          if (flowing) stored(s.flows, r.tainted)
        }
        // what a MARKED argument does: only the request rules make one
        if (!requestMode) continue
        const returns = (!stdFns.has(f) || PRINTERS.has(baseName(f))) && f.ret?.k !== 'void'
        if (!(sinking && !s.msinks.has(i)) && !writes && !returns) continue
        const r = analyse(f, new Map([[i, MARKED]]), sums)
        // (what the function does by itself is reported there, not at its callers)
        const hit = r.hits.find((h) => !own.hits.some((o) => o.sink === h.sink && o.via.join() === h.via.join()))
        if (sinking && hit && !s.msinks.has(i)) s.msinks.set(i, hit), (changed = true)
        if (writes) stored(s.mflows, r.tainted)
        if (returns) raise(s.mrets, i, r.ret)
      }
      if (!changed) continue
      for (const u of users.get(f) ?? []) stale.add(u)
      if (values.has(f)) for (const u of anyUsers) stale.add(u)
    }
  }
  return { fns, sums }
}

function checkModelTaint(prog: Program): void {
  // nothing to protect without an extern, or nothing to protect from without an agent
  const robots = prog.funcs.some((f) => robotSink(f) !== undefined || urlSink(f))
  if ((!MODEL_SINKS.some((h) => prog.hosts.has(h)) && !robots) || ![...SOURCES].some((h) => prog.hosts.has(h))) return
  const { fns, sums } = summarise(prog)
  // report in the program's own functions, where model output is produced and then misused
  for (const { f, at } of reported(prog, fns)) {
    const { hits } = analyse(f, new Map(), sums)
    if (!hits.length) continue
    const h = hits[0]
    if (FS_WRITES.some((w) => h.sink === `host:${w}`)) {
      const via = h.via.filter((n) => !n.startsWith('__host_fs_') && n !== '__host_sqlite_open')
      throw new TinError(`in ${label(f)}: a value from a model's reply chooses the path of ${h.sink === 'host:fs_write' || h.sink === 'host:sqlite_open' ? 'a file write' : 'a file change'} without anyone approving it`, at.span ?? { s: 0, e: 0 }, [
        `${label(f)} gets text from agent.ask / agent.try and builds a path from it for ${via.at(-1) ?? 'writeBytes'}${via.length > 1 ? ` (through ${via.join(' → ')})` : ''}: a prompt can name ../../.ssh/authorized_keys`,
        'write to a path the program chooses (the reply may be the contents), match on the reply and write inside each case to a path the program writes',
        'or put the write in a `guarded tool fn` and call it with `approve`, so a person sees the exact path first',
      ])
    }
    if (SOCKET_SINKS.some((t) => h.sink === `host:${t}`)) {
      const via = h.via.filter((n) => !n.startsWith('__host_tcp_') && !n.startsWith('__host_udp_') && !n.startsWith('__host_dns_'))
      const what = socketWhat(h.sink)
      throw new TinError(`in ${label(f)}: a value from a model's reply chooses ${what} without anyone approving it`, at.span ?? { s: 0, e: 0 }, [
        `${label(f)} gets text from agent.ask / agent.try and passes something computed from it to ${via.at(-1) ?? h.sink.slice(5)}${via.length > 1 ? ` (through ${via.join(' → ')})` : ''}: a prompt can point it at an internal service`,
        'connect to hosts and ports the program writes itself (match on the reply and make the call inside each case)',
        'or connect in a `guarded tool fn` called with `approve`, so a person sees the exact address first',
      ])
    }
    if (h.sink.startsWith('host:proc_')) {
      const via = h.via.filter((n) => !n.startsWith('__host_proc_'))
      throw new TinError(`in ${label(f)}: a value from a model's reply chooses a program to run or its arguments without anyone approving it`, at.span ?? { s: 0, e: 0 }, [
        `${label(f)} gets text from agent.ask / agent.try and passes something computed from it to ${via.at(-1) ?? 'exec'}${via.length > 1 ? ` (through ${via.join(' → ')})` : ''}: a prompt can say rm -rf ~`,
        'run programs and arguments the program chooses (match on the reply and make the call inside each case)',
        'or put the call in a `guarded tool fn` and call it with `approve`, so a person sees the exact command first',
      ])
    }
    if (h.sink === 'robot') {
      const via = h.via.filter((n) => !n.startsWith('__robot'))
      throw new TinError(`in ${label(f)}: a value from a model's reply moves a robot outside arm.ask and arm.drive`, at.span ?? { s: 0, e: 0 }, [
        `${label(f)} gets text from agent.ask / agent.try and builds a pose or policy from it for ${via.at(-1) ?? 'act/reach/run'}${via.length > 1 ? ` (through ${via.join(' → ')})` : ''}: there the gate clips a bad target to the range instead of refusing it, and no operator approved the motion`,
        'lend the agent the robot: `arm.ask(Agent, goal)` gives it the robot\'s verbs, the gate refuses anything outside the ranges, safe bounds or speed limits, and the operator approves once',
        'or match on the reply and move inside each case to a pose the program writes',
      ])
    }
    if (h.sink === 'url') {
      const via = h.via.filter((n) => n !== '__url_from')
      throw new TinError(`in ${label(f)}: a value from a model's reply builds a Url without anyone approving it`, at.span ?? { s: 0, e: 0 }, [
        `${label(f)} gets text from agent.ask / agent.try and makes a Url from it ${via.length ? `through ${via.join(' → ')}` : 'with url.parse'}: a Url is something to fetch, and a prompt can point it at an internal address or put your data in its query`,
        'build the Url inside each case of a match on the reply, from text the program writes (or keep the reply as plain text to show)',
        'or fetch it in a `guarded tool fn` called with `approve`, so a person sees the exact address first',
      ])
    }
    const sink = h.sink.replace(/^extern:/, '')
    const e = new TinError(`in ${label(f)}: a value from a model's reply reaches extern fn ${sink} without anyone approving it`, at.span ?? { s: 0, e: 0 }, [
      `${label(f)} gets text from agent.ask / agent.try and passes something computed from it to ${sink}${h.via.length ? ` (through ${h.via.join(' → ')})` : ''}`,
      `put the call in a \`guarded tool fn\` and call it with \`approve\`, so a person sees the exact arguments first`,
      'or match on the reply and call inside each case with values the program writes',
    ])
    throw e
  }
}

function checkRequestTaint(prog: Program): void {
  const headers = SINKS.has('header') && prog.funcs.some((f) => label(f) === '__responseHeaders' || label(f) === '__headerValue')
  if (![...SINKS].some((h) => prog.hosts.has(h)) && !headers) return
  const { fns, sums } = summarise(prog)
  for (const f of fns) {
    if (!f.route || !f.params.length) continue
    // a ws handler's connection, message, close reason and the connection's data all came from the client
    const from = new Map<number, Level>((f.wsHandler ? f.params.map((_, i) => i) : [0]).map((i) => [i, TAINTED]))
    const { hits } = analyse(f, from, sums)
    if (!hits.length) continue
    const h = hits[0]
    const fetch = isUrlSink(h)
    const sock = SOCKET_SINKS.some((t) => h.sink === `host:${t}`)
    const header = h.sink === 'header'
    const file = h.sink.startsWith('host:fs_') || h.sink === 'host:sqlite_open'
    const proc = h.sink.startsWith('host:proc_')
    const sink = sock ? socketWhat(h.sink) : fetch ? `the URL of ${urlCall(h.sink)}` : header ? 'a response header' : file ? 'a file path' : proc ? 'a program to run or its arguments' : `extern fn ${h.sink.replace(/^extern:/, '')}`
    const via = h.via.filter((n) => n !== urlCall(h.sink))
    throw new TinError(`in ${label(f)}: the ${f.wsHandler ? 'client' : 'request'}'s input reaches ${sink}`, f.span ?? { s: 0, e: 0 }, [
      `everything in the ${f.wsHandler ? 'connection (path params, query, headers, every message)' : 'request (path params, query, headers, body)'} comes from the client${via.length ? `; it gets there through ${via.join(' → ')}` : ''}`,
      sock
        ? 'a client can point it at any host or port, internal services included: match on the input and connect inside each case to a host and port the program writes'
        : file
        ? 'a client can name any file (../../etc/passwd): match on the input and use, inside each case, a name the program writes, or parse it to a number (files/{parseInt(id)}.json)'
        : header
        ? 'a header from the client is an open redirect (Location) or a set cookie: write the header yourself, match on the input and set the header inside each case to a value the program writes, or encodeUri it to keep it a path'
        : fetch && hostMode
        ? HOST_HINT
        : fetch
        ? 'build the URL from your own text and put the client\'s part through encodeUri(...), or match on it and make the call inside each case with values the program writes'
        : 'parse it to a number or bool first, match on it and make the call inside each case with values the program writes, or put the call in a `guarded tool fn` behind `approve` (escapeHtml and encodeUri do not clean text for an extern: they protect HTML and URLs, not SQL or a shell)',
      'this is how injection (SQL, shell, URL) is stopped at compile time',
      ...madeText(prog, (plain) => analyse(f, from, plain).hits.length > 0),
    ])
  }
}

/**
 * Tool taint: the model chooses every argument of a tool it calls, so a free tool fn's
 * parameters (and an `on` handler's) are model output, exactly like a reply. A text parameter may not
 * choose a program to run or its arguments, an extern fn's arguments, a file write's path, the URL of a
 * fetch, or a robot's pose, unless a person approves the call (`guarded tool fn`, or `approve` inside).
 * Like a client's input (request taint), a number, bool or char parameter is harmless while it stays one (MARKED:
 * made into text with char(n) or "{c}", it is refused), and so is text parsed to a number; for a URL, encodeUri(param) after the
 * program's own scheme and host is clean (it cannot change the host). One pass per kind of sink, each with
 * only the sanitizers made for it.
 */
export const TOOL_PASSES: { sinks: string[]; sanitizers: Set<string>; ports?: boolean; host?: boolean }[] = [
  { sinks: ['js_call', 'proc_run', 'proc_run2', 'proc_spawn', 'proc_write'], sanitizers: SANITIZERS_FOR.extern },
  { sinks: URL_SINKS, sanitizers: SANITIZERS_FOR.fetch },
  // and the host: nothing cleans there, a number parameter included (see hostMode)
  { sinks: URL_SINKS, sanitizers: new Set(), ports: true, host: true },
  // a tool's number parameter can pick a port (6379 on localhost): no sanitizer, scalars too
  { sinks: SOCKET_SINKS, sanitizers: new Set(), ports: true },
  { sinks: FS_WRITES.filter((s) => s !== 'sqlite_open'), sanitizers: SANITIZERS_FOR.extern },
  { sinks: ['robot', 'mesh_act'], sanitizers: SANITIZERS_FOR.extern },
  // a response header the model chooses is an open redirect or a set cookie, as for a client
  { sinks: ['header'], sanitizers: SANITIZERS_FOR.fetch },
]

/** The tool fns a model may call without approval, then the agents' `on` handlers (in the order caps.ts finds them). */
function toolRoots(prog: Program): { fn: IRFunc; tool?: number; agent?: string }[] {
  const out: { fn: IRFunc; tool?: number; agent?: string }[] = []
  prog.toolFns.forEach((fn, i) => {
    if (!fn.guarded && fn.body) out.push({ fn, tool: i })
  })
  for (const [fn, agent] of new Capabilities(prog).handlers) if (fn.body && !fn.guarded && !out.some((r) => r.fn === fn)) out.push({ fn, agent })
  return out
}

function checkToolTaint(prog: Program): void {
  const robots = prog.funcs.some((f) => robotSink(f) !== undefined)
  const roots = toolRoots(prog)
  if (!roots.length) return
  const saved = { SOURCES, SINKS, SANITIZERS, requestMode }
  try {
    SOURCES = new Set()
    requestMode = true
    for (const pass of TOOL_PASSES) {
      if (!pass.sinks.some((h) => prog.hosts.has(h)) && !(pass.sinks.includes('robot') && robots) && !(pass.sinks.includes('header') && hasHeaders(prog))) continue
      SINKS = new Set(pass.sinks)
      SANITIZERS = pass.sanitizers
      portMode = !!pass.ports
      hostMode = !!pass.host
      const { sums } = summarise(prog)
      for (const r of roots) {
        // (a handler's first parameter is its closure, not input: what it captured is the program's, and is followed from
        // where the agent is made, at the level each captured value has there, see heldClosures)
        for (let i = r.agent === undefined ? 0 : 1; i < r.fn.params.length; i++) {
          // a number, bool or char parameter is harmless while it stays one (not for a port: see SOCKET_ARG)
          const from = new Map<number, Level>([[i, SCALAR.has(r.fn.params[i].k) && !pass.ports ? MARKED : TAINTED]])
          const { hits } = analyse(r.fn, from, sums)
          if (!hits.length) continue
          toolTaintError(prog, r, i, hits[0], madeText(prog, (plain) => analyse(r.fn, from, plain).hits.length > 0))
        }
      }
    }
  } finally {
    ;({ SOURCES, SINKS, SANITIZERS, requestMode } = saved)
    portMode = hostMode = false
  }
}

function toolTaintError(prog: Program, r: { fn: IRFunc; tool?: number; agent?: string }, i: number, h: Hit, why: string[]): never {
  const name = label(r.fn)
  const pname = r.tool !== undefined ? prog.meta.tools[r.tool]?.params[i]?.name : undefined
  const who = r.tool !== undefined ? `tool '${name}'` : `an 'on' handler of agent '${r.agent}'`
  const what = pname ? `its parameter '${pname}'` : 'its input'
  const fetch = isUrlSink(h)
  const sock = SOCKET_SINKS.some((t) => h.sink === `host:${t}`)
  const file = FS_WRITES.some((w) => h.sink === `host:${w}`)
  const proc = h.sink.startsWith('host:proc_')
  const robot = h.sink === 'robot'
  const header = h.sink === 'header'
  const sink = sock ? socketWhat(h.sink) : header ? 'a response header' : fetch ? `the URL of ${urlCall(h.sink)}` : file ? `the path of ${h.sink === 'host:fs_write' ? 'a file write' : 'a file change'}` : proc ? 'a program to run or its arguments' : robot ? 'a robot pose outside arm.ask and arm.drive' : `extern fn ${h.sink.replace(/^extern:/, '')}`
  const via = h.via.filter((n) => n !== urlCall(h.sink) && !n.startsWith('__host_') && !n.startsWith('__robot'))
  const how = sock
    ? 'connect to hosts and ports the program writes itself (match on the parameter and connect inside each case), or make it a `guarded tool fn` so a person approves each call'
    : header
    ? HEADER_HINT.replace('the value', 'the parameter')
    : fetch && hostMode
    ? 'write the scheme, the host and a / yourself, then put the parameter through encodeUri(...) (https://api.example.com/search?q={encodeUri(q)}): encodeUri does not stop it from being the host name'
    : fetch
    ? 'build the URL from the program\'s own scheme and host and put the parameter through encodeUri(...) (https://api.example.com/search?q={encodeUri(q)}), or match on it and fetch inside each case from a host the program writes'
    : file
    ? 'write to a path the program chooses (the parameter may be the contents), match on it and use, inside each case, a name the program writes, or parse it to a number'
    : robot
    ? 'lend the agent the robot: `arm.ask(Agent, goal)` gives it the robot\'s verbs, the gate refuses anything outside the ranges, and the operator approves once; or move to poses the program writes itself'
    : 'match on it and make the call inside each case with values the program writes, or parse it to a number'
  const span = r.fn.span ?? (r.agent !== undefined ? prog.agentFns.get(r.agent)?.span : undefined) ?? { s: 0, e: 0 }
  const e = new TinError(`${who} lets the model choose ${sink} without anyone approving it`, span, [
    `${r.tool !== undefined ? `the model picks every argument of a tool call, so ${what} is` : 'an `on` handler runs with what the model said, so its input is'} model output like a reply${via.length ? `; it gets there through ${via.join(' → ')}` : ''}`,
    r.tool !== undefined ? `mark it \`guarded tool fn ${name}\` so a person approves each call (tin caps then lists it under needs approval)` : 'move the call into a `guarded tool fn` and give it to the agent, so a person approves each call',
    `or ${how}`,
    ...why,
  ])
  if (r.tool !== undefined && r.fn.span) e.fix = { span: { s: r.fn.span.s, e: r.fn.span.s }, text: 'guarded ', label: `mark ${name} as guarded` }
  throw e
}
