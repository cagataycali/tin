// Bytes (binary data, not only UTF-8) and std http(): a streamed HTTP client in Tin.
// The model providers written in Tin are built on these two. Tests use a scripted fetch.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'

test('Bytes: from text and numbers, hex, base64, text() checks UTF-8', async () => {
  assert.deepEqual(await lines(main(`let b = "héllo".bytes()
print(b.len)
print(b.hex())
print(b.base64())
print(base64Bytes("aMOpbGxv").unwrap().text().unwrap())
let raw = bytesOf([255, 0, 104, 105])
print(raw)
print(raw.text())
print(raw.slice(2, 4).text())
print(hexBytes("FF0068").unwrap() == raw.slice(0, 3))
print(raw.concat("!".bytes()).indexOf(33, 0))
print(bytesOf([1]).base64())
print(bytesOf([1, 2]).base64())
print(base64Bytes("AQI").unwrap().toArray())
print(base64Bytes("-_8").unwrap().toArray())
print(bytesOf([226, 130]).text())
print(bytesOf([237, 160, 128]).text().isErr())
print(bytesOf([240, 159, 152, 128]).text().unwrap().chars().len)`)), [
    '6', '68c3a96c6c6f', 'aMOpbGxv', 'héllo', 'bytes(4: ff006869)', 'Err("not UTF-8: byte 0 is 255")', 'Ok("hi")', 'true', '4',
    'AQ==', 'AQI=', '[1, 2]', '[251, 255]', 'Err("not UTF-8: the bytes end inside a character at byte 0")', 'true', '1',
  ])
})

test('Bytes: bad input is an Err or a panic, never a wrong value', async () => {
  assert.deepEqual(await lines(main('print(hexBytes("abc"))\nprint(hexBytes("zz"))\nprint(base64Bytes("a"))\nprint(base64Bytes("a$=="))')), [
    'Err("hex text has an odd number of digits (3)")', 'Err("not a hex digit at 0")', 'Err("base64 text has a bad length (1)")', 'Err("not base64 at 1")',
  ])
  const r = await runTin(main('print(bytesOf([256]))'))
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /256 at index 0 is not a byte/)
  const at = await runTin(main('print("ab".bytes().at(2))'))
  assert.match(at.error!, /at\(2\) is out of range/)
})

/** A fetch that answers from a script and records what it was asked. */
function scripted(reply: (url: string, init: RequestInit) => Response) {
  const seen: { url: string; method: string; headers: Record<string, string>; body: string }[] = []
  const f = (async (url: string, init: RequestInit) => {
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((v, k) => (headers[k] = v))
    seen.push({ url, method: String(init.method), headers, body: init.body ? Buffer.from(init.body as Uint8Array).toString('latin1') : '' })
    return reply(url, init)
  }) as unknown as typeof fetch
  return { fetch: f, seen }
}

/** A body that arrives in the given chunks. */
const chunked = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
  start(c) {
    for (const x of chunks) c.enqueue(x)
    c.close()
  },
})

test('http(): method, headers and a binary body go out; status, headers and chunks come back', async () => {
  const s = scripted(() => new Response(chunked([new Uint8Array([104, 105]), new Uint8Array([0xff]), new Uint8Array([10])]), { status: 201, headers: { 'X-Thing': 'yes' } }))
  const out = await lines(main(`let r = http("post", "https://example.test/x", [("content-type", "application/octet-stream"), ("x-key", "k1")], bytesOf([0, 1, 254])).unwrap()
print(r.status)
print(r.headers.get("x-thing"))
var n = 0
while true {
  match r.read().unwrap() {
    Some(c) => {
      n += 1
      print(c.hex())
    }
    None => break,
  }
}
print(n)`), { fetch: s.fetch })
  assert.deepEqual(out, ['201', 'Some("yes")', '6869', 'ff', '0a', '3'])
  assert.equal(s.seen.length, 1)
  assert.equal(s.seen[0].method, 'POST')
  assert.equal(s.seen[0].headers['x-key'], 'k1')
  assert.equal(s.seen[0].body, '\x00\x01\xfe')
})

test('http(): text() joins the chunks, a 500 is Ok with its status, no response is Err', async () => {
  const euro = new TextEncoder().encode('€ ok')
  const s = scripted((url) => url.endsWith('/down') ? (() => { throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND down.test') }) })() : new Response(chunked([euro.slice(0, 1), euro.slice(1)]), { status: url.endsWith('/err') ? 500 : 200 }))
  const out = await lines(main(`let a = http("GET", "https://x.test/a", [], "".bytes()).unwrap()
print(a.text())
let b = http("GET", "https://x.test/err", [], "".bytes()).unwrap()
print(b.status)
b.close()
print(http("GET", "https://x.test/down", [], "".bytes()))
print(http("GET", "https://x.test/a", [("bad:name", "v")], "".bytes()))`), { fetch: s.fetch })
  assert.deepEqual(out, ['Ok("€ ok")', '500', 'Err("getaddrinfo ENOTFOUND down.test")', `Err("header 'bad:name' has a line break or a colon in the wrong place")`])
  assert.equal(s.seen.length, 3)
})
