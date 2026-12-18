// Three rules that std/x402 needs, on modules of the program's own: `approve m.f(x)` approves a guarded fn of a module
// imported with a name (its full name is what is asked and what TIN_APPROVE takes); a generic fn of a module names its
// own types wherever it is called from; and in a server's header, base64 of text that encodeUri made harmless stays
// harmless, while base64 of the raw request is still refused.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, CompileError } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'

const dir = mkdtempSync(join(tmpdir(), 'tin-approve-module-'))
writeFileSync(join(dir, 'shop.tin'), `/// A price in cents.
type Price = { cents: int }

fn Price.show(p: Price): string => "{p.cents} cents"

/// Charge a card. Cannot be undone.
guarded fn charge(card: string, p: Price): string => "charged {card} {p}"

/// The cost of anything, in this shop's Price.
fn cost<T>(item: T, p: Price): string => "{item}: {p}"
`)

const built = (src: string) => {
  const j = bundle(join(dir, 'main.tin'), src)
  return compile(j.src, join(dir, 'main.tin'), { segments: j.segments })
}
const refused = (src: string): string => {
  try {
    built(src)
  } catch (e) {
    if (e instanceof CompileError) return e.message
    throw e
  }
  throw new Error('compiled')
}

test('approve m.f(x) asks about a guarded fn of a module by its full name, and runs it only on a yes', async () => {
  const { wasm } = built(`import "./shop.tin" as shop
fn main() {
  match approve shop.charge("visa", shop.Price { cents: 250 }) {
    Ok(r) => print(r)
    Err(why) => print(why)
  }
}
`)
  for (const yes of [true, false]) {
    let out = ''
    const asked: [string, unknown][] = []
    const instance = await instantiate(wasm, { write: (t) => (out += t), approve: async (tool, input) => (asked.push([tool, input]), yes) })
    await instance.run()
    assert.deepEqual(asked, [['shop.charge', { call: 'shop.charge("visa", 250 cents)' }]])
    assert.equal(out, yes ? 'charged visa 250 cents\n' : 'denied: shop.charge\n')
  }
})

test('a guarded fn of a module still needs approve, and approve takes a module function only', () => {
  assert.match(refused(`import "./shop.tin" as shop\nfn main() { print(shop.charge("visa", shop.Price { cents: 1 })) }\n`), /'shop\.charge' is a guarded tool, and this call skips approval[\s\S]*path: main → shop\.charge/)
  assert.match(refused(`import "./shop.tin" as shop\nfn main() {\n  let p = shop.Price { cents: 1 }\n  print(approve p.show())\n}\n`), /`approve` takes a call to a guarded tool by name: `approve deleteFile\(path\)`, or `approve m\.deleteFile\(path\)` for one of module m/)
  assert.match(refused(`import "./shop.tin" as shop\nfn main() { print(approve shop.cost(1, shop.Price { cents: 1 })) }\n`), /`approve` is for calling a `guarded tool fn` directly/)
})

test('a generic fn of a module names its own types, wherever it is called from', async () => {
  let out = ''
  const instance = await instantiate(built(`import "./shop.tin" as shop\nfn main() { print(shop.cost("tea", shop.Price { cents: 250 })) }\n`).wasm, { write: (t) => (out += t) })
  await instance.run()
  assert.equal(out, 'tea: 250 cents\n')
})

test('in a header, base64 of text encodeUri made harmless is allowed; base64 of the raw request is not', () => {
  const server = (value: string) => `server S grants [net.listen] {\n  get "/a/*rest" (req) {\n    var r = respond(200, "ok")\n    r.headers["x-path"] = ${value}\n    r\n  }\n}\n`
  compile(server('encodeUri(req.path).bytes().base64()'), 'h.tin')
  assert.throws(() => compile(server('req.path.bytes().base64()'), 'h.tin'), /the request's input reaches a response header/)
  assert.throws(() => compile(server('bytesOf([req.path.byteAt(0)]).base64()'), 'h.tin'), /the request's input reaches a response header/)
})
