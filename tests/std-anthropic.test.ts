// import "std/anthropic": the Anthropic API beyond one agent turn, written in Tin.
// FIXTURE-VERIFIED: a local server answers with the response examples of the official API
// reference (tests/fixtures/anthropic-api/*.json, copied from platform.claude.com/docs/en/api/*.md)
// and records every request, which is checked against the documented shape.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const fixture = (name: string) => JSON.parse(readFileSync(join(root, 'tests/fixtures/anthropic-api', name + '.json'), 'utf8'))

export interface Seen { method: string; url: string; headers: IncomingMessage['headers']; body: Buffer }
type Reply = (req: Seen, res: ServerResponse) => void

/** A fake api.anthropic.com: route(seen, res) answers; every request is kept. */
export async function fakeApi(route: Reply) {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const s = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) }
      seen.push(s)
      route(s, res)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  return { seen, base: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) }
}

export const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', 'request-id': 'req_test_1', ...headers })
  res.end(JSON.stringify(body))
}

/** Runs a Tin program (with import "std/anthropic") against base; stdout lines. */
export async function runWith(base: string, program: string, env: Record<string, string> = {}): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'tin-anth-'))
  writeFileSync(join(dir, 'main.tin'), program)
  const { stdout } = await promisify(execFile)(tin, ['run', join(dir, 'main.tin')], {
    encoding: 'utf8', env: { ...process.env, ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: base, ...env },
  })
  return stdout.trimEnd().split('\n')
}

test('countTokens posts the request without max_tokens/stream and returns input_tokens', async () => {
  const api = await fakeApi((s, res) => json(res, 200, fixture('messages_count_tokens')))
  try {
    const out = await runWith(api.base, `import "std/anthropic"
fn main() {
  let c = anthropic.fromEnv().beta("token-counting-2024-11-01")
  let req = Obj([("model", Str("claude-haiku-4-5")), ("max_tokens", Num(100.0)), ("stream", Bool(true)),
    ("system", Str("be brief")), ("messages", Arr([Obj([("role", Str("user")), ("content", Str("Hello"))])]))])
  print(c.countTokens(req).unwrap())
  print(c.countText("claude-haiku-4-5", "", "Hi").unwrap())
}`)
    assert.deepEqual(out, ['2095', '2095'])
    const [a, b] = api.seen
    assert.equal(a.method, 'POST')
    assert.equal(a.url, '/v1/messages/count_tokens')
    assert.equal(a.headers['x-api-key'], 'sk-test')
    assert.equal(a.headers['anthropic-version'], '2026-10-21')
    assert.equal(a.headers['anthropic-beta'], 'token-counting-2024-11-01')
    assert.equal(a.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(a.body.toString()), { model: 'claude-haiku-4-5', system: 'be brief', messages: [{ role: 'user', content: 'Hello' }] })
    assert.deepEqual(JSON.parse(b.body.toString()), { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'Hi' }] })
  } finally {
    await api.close()
  }
})

test('models() follows pages; model(id) reads one; capabilities through supports()', async () => {
  const list = fixture('models_list')
  const one = list.data[0]
  const api = await fakeApi((s, res) => {
    if (s.url === '/v1/models?limit=1000') return json(res, 200, { data: [one], has_more: true, first_id: one.id, last_id: one.id })
    if (s.url === `/v1/models?limit=1000&after_id=${one.id}`) return json(res, 200, { ...list, data: [{ ...one, id: 'claude-x-1', display_name: 'X' }], has_more: false })
    if (s.url === '/v1/models/claude%20odd') return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'model: claude odd' } })
    if (s.url.startsWith('/v1/models/')) return json(res, 200, fixture('models_retrieve'))
    json(res, 500, {})
  })
  try {
    const out = await runWith(api.base, `import "std/anthropic"
fn main() {
  let c = anthropic.fromEnv()
  let all = c.models().unwrap()
  print(all.len)
  for m in all { print("{m.id} {m.displayName} {m.lifecycle}") }
  let m = c.model("claude-opus-5-5").unwrap()
  print(m.id)
  print(m.supports("thinking"))
  print(m.supports("server_tools.web_search"))
  print(m.supports("no.such"))
  match c.model("claude odd") {
    Ok(_) => print("?"),
    Err(e) => {
      print(e.status)
      print(e.kind)
      print(e.show())
    }
  }
}`)
    const r = fixture('models_retrieve')
    assert.deepEqual(out, [
      '2', `${one.id} ${one.display_name} ${one.lifecycle}`, 'claude-x-1 X active', r.id,
      String(r.capabilities.thinking.supported), String(r.capabilities.server_tools.web_search.supported), 'false',
      '404', 'not_found_error', 'Anthropic API 404 not found: model: claude odd (request-id req_test_1)',
    ])
    assert.equal(api.seen.length, 4)
    assert.ok(api.seen.every((s) => s.method === 'GET' && s.body.length === 0 && !s.headers['content-type']))
  } finally {
    await api.close()
  }
})

test('429/5xx are retried; 4xx is not; a bearer token is sent when there is no key', async () => {
  let n = 0
  const api = await fakeApi((s, res) => {
    n++
    if (n === 1) return json(res, 529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })
    if (n === 2) return json(res, 429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, { 'retry-after': '0' })
    if (n === 3) return json(res, 200, { input_tokens: 7 })
    json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'messages: field required' } })
  })
  try {
    const out = await runWith(api.base, `import "std/anthropic"
fn main() {
  var c = anthropic.fromEnv()
  c.retryDelay = 1ms
  print(c.countText("m", "", "x").unwrap())
  match c.countTokens(Obj([("model", Str("m"))])) {
    Ok(_) => print("?"),
    Err(e) => print("{e.status} {e.kind}"),
  }
}`, { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: 'oat-1' })
    assert.deepEqual(out, ['7', '400 invalid_request_error'])
    assert.equal(api.seen.length, 4)
    assert.equal(api.seen[0].headers.authorization, 'Bearer oat-1')
    assert.equal(api.seen[0].headers['x-api-key'], undefined)
  } finally {
    await api.close()
  }
})

test('import "std/…": unknown modules list what exists; internal std/models is not importable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-anth-'))
  writeFileSync(join(dir, 'a.tin'), 'import "std/nope"\nfn main() {}\n')
  writeFileSync(join(dir, 'b.tin'), 'import "std/models/common"\nfn main() {}\n')
  for (const f of ['a.tin', 'b.tin']) {
    const err = await promisify(execFile)(tin, ['check', join(dir, f)], { encoding: 'utf8' }).then(() => '', (e) => String(e.stderr))
    assert.match(err, /no such std module; std modules: .*"std\/anthropic"/)
  }
})

test('Files: multipart upload, paged list, metadata, download bytes, delete, typed error codes, file_id blocks', async () => {
  const meta = fixture('files_retrieve_metadata')
  const api = await fakeApi((s, res) => {
    if (s.method === 'POST' && s.url === '/v1/files') return json(res, 200, { ...fixture('files_upload'), filename: 'notes.txt', mime_type: 'text/plain', size_bytes: 3 })
    if (s.url === '/v1/files?limit=1000') return json(res, 200, { ...fixture('files_list'), has_more: true, next_page: 'p 2' })
    if (s.url === '/v1/files?limit=1000&page=p%202') return json(res, 200, { data: [{ ...meta, id: 'file_2' }], has_more: false, next_page: null })
    if (s.url === '/v1/files/file_out/content') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      return res.end(Buffer.from([0, 255, 104, 105]))
    }
    if (s.url === '/v1/files/file_mine/content') return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'File is not downloadable', details: { error_code: 'file_not_downloadable' } } })
    if (s.method === 'DELETE') return json(res, 200, fixture('files_delete'))
    if (s.url.startsWith('/v1/files/')) return json(res, 200, meta)
    json(res, 500, {})
  })
  try {
    const out = await runWith(api.base, `import "std/anthropic"
fn main() {
  let c = anthropic.fromEnv()
  let up = c.upload("dir/notes.txt", "text/plain", bytesOf([104, 105, 0]), 2h).unwrap()
  print("{up.id} {up.filename} {up.mimeType} {up.sizeBytes} {up.downloadable}")
  let all = c.files().unwrap()
  print(all.len)
  print(all[1].id)
  let m = c.file("${meta.id}").unwrap()
  print("{m.filename} {m.expiresAt}")
  print(c.download("file_out").unwrap().toArray())
  match c.download("file_mine") {
    Ok(_) => print("?"),
    Err(e) => print("{e.status} {e.kind} {e.code}"),
  }
  print(c.deleteFile("${meta.id}").unwrap())
  print(c.upload("x", "", "".bytes(), 1s).isErr())
  print(anthropic.fileDocument(up.id))
  print(anthropic.fileImage("file_i"))
  print(anthropic.containerUpload("file_c"))
}`)
    const up = fixture('files_upload')
    assert.deepEqual(out, [
      `${up.id} notes.txt text/plain 3 ${up.downloadable}`, '2', 'file_2', `${meta.filename} ${meta.expires_at}`, '[0, 255, 104, 105]',
      '400 invalid_request_error file_not_downloadable', fixture('files_delete').id, 'true',
      `{"type":"document","source":{"type":"file","file_id":"${up.id}"}}`,
      '{"type":"image","source":{"type":"file","file_id":"file_i"}}', '{"type":"container_upload","file_id":"file_c"}',
    ])
    const u = api.seen[0]
    const ct = String(u.headers['content-type'])
    const boundary = ct.match(/^multipart\/form-data; boundary=(.+)$/)![1]
    // the body parses as standard multipart form data with the file part and expires_in_seconds
    const form = await new Request('http://x', { method: 'POST', headers: { 'content-type': ct }, body: u.body }).formData()
    const file = form.get('file') as File
    assert.equal(file.name, 'notes.txt')
    assert.equal(file.type, 'text/plain')
    assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [104, 105, 0])
    assert.equal(form.get('expires_in_seconds'), '7200')
    assert.ok(u.body.toString('latin1').endsWith(`--${boundary}--\r\n`))
    assert.equal(api.seen.filter((s) => s.method === 'DELETE').length, 1)
    assert.equal(api.seen.length, 7) // the 1 s expiry is refused before any request
  } finally {
    await api.close()
  }
})

test('Message Batches: create (checked custom_ids), get, paged list, wait, results JSONL, cancel, delete', async () => {
  const batch = fixture('messages_batches_retrieve')
  const jsonl = readFileSync(join(root, 'tests/fixtures/anthropic-api/messages_batches_results.jsonl'), 'utf8')
  const errored = { custom_id: 'bad', result: { type: 'errored', error: { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: required' } } } }
  const expired = { custom_id: 'late', result: { type: 'expired' } }
  let polls = 0
  const api = await fakeApi((s, res) => {
    const b = `/v1/messages/batches/${batch.id}`
    if (s.method === 'POST' && s.url === '/v1/messages/batches') return json(res, 200, fixture('messages_batches_create'))
    if (s.url === '/v1/messages/batches?limit=1000') return json(res, 200, { ...fixture('messages_batches_list'), has_more: true, last_id: 'lid' })
    if (s.url === '/v1/messages/batches?limit=1000&after_id=lid') return json(res, 200, { data: [{ ...batch, id: 'msgbatch_2' }], has_more: false })
    if (s.url === b && s.method === 'GET') return json(res, 200, { ...batch, processing_status: ++polls >= 3 ? 'ended' : 'in_progress' })
    if (s.url === b + '/results') {
      res.writeHead(200, { 'content-type': 'application/binary' })
      return res.end(jsonl.trimEnd() + '\n' + JSON.stringify(errored) + '\n' + JSON.stringify(expired) + '\n')
    }
    if (s.url === b + '/cancel') return json(res, 200, fixture('messages_batches_cancel'))
    if (s.method === 'DELETE') return json(res, 200, fixture('messages_batches_delete'))
    json(res, 500, {})
  })
  try {
    const out = await runWith(api.base, `import "std/anthropic"
fn main() {
  let c = anthropic.fromEnv()
  let reqs = [anthropic.batchText("my-first-request", "claude-haiku-4-5", 1024, "Hello, world"),
    anthropic.batchRequest("my-second-request", Obj([("model", Str("claude-haiku-4-5")), ("max_tokens", Num(1024.0)),
      ("messages", Arr([Obj([("role", Str("user")), ("content", Str("Hi again, friend"))])]))]))]
  let b = c.createBatch(reqs).unwrap()
  print("{b.id} {b.status} {b.processing} {b.succeeded} {b.errored} {b.canceled} {b.expired}")
  print(c.createBatch([anthropic.batchText("x", "m", 1, "a"), anthropic.batchText("x", "m", 1, "b")]).isErr())
  print(c.createBatch([]).isErr())
  print(c.batches().unwrap().len)
  let done = c.waitBatch(b.id, 1ms, 10).unwrap()
  print("{done.status} {done.ended()}")
  for r in c.batchResults(b.id).unwrap() { print("{r.customId} {r.kind} {r.text.len > 0} {r.errorKind} {r.errorMessage}") }
  print(c.cancelBatch(b.id).unwrap().status)
  print(c.deleteBatch(b.id).unwrap())
}`)
    const created = fixture('messages_batches_create')
    const n = created.request_counts
    assert.deepEqual(out, [
      `${created.id} ${created.processing_status} ${n.processing} ${n.succeeded} ${n.errored} ${n.canceled} ${n.expired}`,
      'true', 'true', String(fixture('messages_batches_list').data.length + 1), 'ended true',
      'my-second-request succeeded true  ', 'my-first-request succeeded true  ',
      'bad errored false invalid_request_error max_tokens: required', 'late expired false  ',
      fixture('messages_batches_cancel').processing_status, batch.id,
    ])
    // the create body is the documented shape: requests[{custom_id, params}]
    assert.deepEqual(JSON.parse(api.seen[0].body.toString()), { requests: [
      { custom_id: 'my-first-request', params: { model: 'claude-haiku-4-5', max_tokens: 1024, messages: [{ role: 'user', content: 'Hello, world' }] } },
      { custom_id: 'my-second-request', params: { model: 'claude-haiku-4-5', max_tokens: 1024, messages: [{ role: 'user', content: 'Hi again, friend' }] } },
    ] })
    assert.equal(polls, 3)
    assert.equal(api.seen.filter((s) => s.method === 'POST' && s.url === '/v1/messages/batches').length, 1) // bad batches never sent
  } finally {
    await api.close()
  }
})

test('memory tool (memory_20250818): every documented command and answer, traversal refused, saved and loaded as JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-mem-'))
  const program = "import \"std/anthropic\"\nfn go(m: inout anthropic.MemoryStore, j: string) {\n  let r = m.run(parseJson(j).unwrap())\n  print(\"[{r.1}] {r.0}\")\n}\nfn main() {\n  var m = anthropic.memoryStore()\n  go(&m, r#\"{\"command\":\"view\",\"path\":\"/memories\"}\"#)\n  go(&m, r#\"{\"command\":\"create\",\"path\":\"/memories/notes.txt\",\"file_text\":\"a\\nb\\nb\\n\"}\"#)\n  go(&m, r#\"{\"command\":\"create\",\"path\":\"/memories/x/y/z.md\",\"file_text\":\"deep\"}\"#)\n  go(&m, r#\"{\"command\":\"view\",\"path\":\"/memories\"}\"#)\n  go(&m, r#\"{\"command\":\"view\",\"path\":\"/memories/notes.txt\",\"view_range\":[2,-1]}\"#)\n  go(&m, r#\"{\"command\":\"str_replace\",\"path\":\"/memories/notes.txt\",\"old_str\":\"b\",\"new_str\":\"c\"}\"#)\n  go(&m, r#\"{\"command\":\"str_replace\",\"path\":\"/memories/notes.txt\",\"old_str\":\"a\",\"new_str\":\"A\"}\"#)\n  go(&m, r#\"{\"command\":\"insert\",\"path\":\"/memories/notes.txt\",\"insert_line\":9,\"insert_text\":\"q\"}\"#)\n  go(&m, r#\"{\"command\":\"insert\",\"path\":\"/memories/notes.txt\",\"insert_line\":0,\"insert_text\":\"top\\n\"}\"#)\n  go(&m, r#\"{\"command\":\"view\",\"path\":\"/memories/../../etc/passwd\"}\"#)\n  go(&m, r#\"{\"command\":\"view\",\"path\":\"/memories/%2e%2e/x\"}\"#)\n  go(&m, r#\"{\"command\":\"view\",\"path\":\"/etc\"}\"#)\n  go(&m, r#\"{\"command\":\"rename\",\"old_path\":\"/memories/x\",\"new_path\":\"/memories/w\"}\"#)\n  go(&m, r#\"{\"command\":\"delete\",\"path\":\"/memories\"}\"#)\n  go(&m, r#\"{\"command\":\"delete\",\"path\":\"/memories/w\"}\"#)\n  go(&m, r#\"{\"command\":\"view\",\"path\":\"/memories\"}\"#)\n  m.save(\"MEMFILE\").unwrap()\n  var n = anthropic.loadMemory(\"MEMFILE\").unwrap()\n  go(&n, r#\"{\"command\":\"view\",\"path\":\"/memories/notes.txt\"}\"#)\n}\n".replaceAll('MEMFILE', join(dir, 'mem.json'))
  writeFileSync(join(dir, 'main.tin'), program)
  const { stdout } = await promisify(execFile)(tin, ['run', join(dir, 'main.tin')], { encoding: 'utf8' })
  assert.equal(stdout, "[false] Here're the files and directories up to 2 levels deep in /memories, excluding hidden items and node_modules:\n4.0K\t/memories\n[false] File created successfully at: /memories/notes.txt\n[false] File created successfully at: /memories/x/y/z.md\n[false] Here're the files and directories up to 2 levels deep in /memories, excluding hidden items and node_modules:\n4.0K\t/memories\n6\t/memories/notes.txt\n4.0K\t/memories/x\n4.0K\t/memories/x/y\n[false] Here's the content of /memories/notes.txt with line numbers:\n     2\tb\n     3\tb\n[true] No replacement was performed. Multiple occurrences of old_str `b` in lines: 2, 3. Please ensure it is unique\n[false] The memory file has been edited.\n     1\tA\n     2\tb\n     3\tb\n[true] Error: Invalid `insert_line` parameter: 9. It should be within the range of lines of the file: [0, 4]\n[false] The file /memories/notes.txt has been edited.\n[true] Error: The path /memories/../../etc/passwd is not allowed: it may not contain ..\n[true] Error: The path /memories/%2e%2e/x is not allowed\n[true] Error: The path /etc is not allowed: paths start with /memories\n[false] Successfully renamed /memories/x to /memories/w\n[true] Error: The /memories directory itself cannot be deleted\n[false] Successfully deleted /memories/w\n[false] Here're the files and directories up to 2 levels deep in /memories, excluding hidden items and node_modules:\n4.0K\t/memories\n10\t/memories/notes.txt\n[false] Here's the content of /memories/notes.txt with line numbers:\n     1\ttop\n     2\tA\n     3\tb\n     4\tb\n")
  const saved = JSON.parse(readFileSync(join(dir, 'mem.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved.files), ['/memories/notes.txt'])
  const caps = await promisify(execFile)(tin, ['caps', join(dir, 'main.tin')], { encoding: 'utf8' })
  assert.match(caps.stdout, /fs\.read.*fs\.write|fs\.write.*fs\.read/)
  assert.doesNotMatch(caps.stdout, /\bnet\b/)
})

test('text editor tool (text_editor_20250728): view/create/str_replace/insert on real files, confined to one directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-ed-'))
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src/p.py'), 'def f(x)\n    return x\n')
  writeFileSync(join(dir, 'main.tin'), "import \"std/anthropic\"\nfn go(e: anthropic.TextEditor, j: string) {\n  let r = e.run(parseJson(j).unwrap())\n  print(\"[{r.1}] {r.0}\")\n}\nfn main() {\n  let e = anthropic.textEditor(args()[0])\n  go(e, r#\"{\"command\":\"view\",\"path\":\"src/\"}\"#)\n  go(e, r#\"{\"command\":\"view\",\"path\":\"src/p.py\"}\"#)\n  go(e, r#\"{\"command\":\"str_replace\",\"path\":\"src/p.py\",\"old_str\":\"def f(x)\",\"new_str\":\"def f(x):\"}\"#)\n  go(e, r#\"{\"command\":\"str_replace\",\"path\":\"src/p.py\",\"old_str\":\"zzz\",\"new_str\":\"\"}\"#)\n  go(e, r#\"{\"command\":\"insert\",\"path\":\"src/p.py\",\"insert_line\":0,\"insert_text\":\"doc\\n\"}\"#)\n  go(e, r#\"{\"command\":\"create\",\"path\":\"src/new.txt\",\"file_text\":\"hi\"}\"#)\n  go(e, r#\"{\"command\":\"view\",\"path\":\"src/p.py\",\"view_range\":[2,-1]}\"#)\n  go(e, r#\"{\"command\":\"view\",\"path\":\"../etc/passwd\"}\"#)\n  go(e, r#\"{\"command\":\"view\",\"path\":\"/etc/passwd\"}\"#)\n  go(e, r#\"{\"command\":\"view\",\"path\":\"nope.py\"}\"#)\n  go(e, r#\"{\"command\":\"undo_edit\",\"path\":\"src/p.py\"}\"#)\n}\n")
  const { stdout } = await promisify(execFile)(tin, ['run', join(dir, 'main.tin'), '--', dir], { encoding: 'utf8' })
  assert.equal(stdout, "[false] Here're the files and directories in src/:\np.py\n[false]      1\tdef f(x)\n     2\t    return x\n[false] The file src/p.py has been edited.\n[true] Error: No match found for replacement. Please check your text and try again.\n[false] The file src/p.py has been edited.\n[false] File created successfully at: src/new.txt\n[false]      2\tdef f(x):\n     3\t    return x\n[true] Error: The path ../etc/passwd is not allowed: it may not contain ..\n[true] Error: File not found: /etc/passwd\n[true] Error: File not found: nope.py\n[true] Error: unknown command 'undo_edit' (expected view, create, str_replace or insert)\n".replaceAll('ROOT', dir))
  assert.equal(readFileSync(join(dir, 'src/p.py'), 'utf8'), 'doc\ndef f(x):\n    return x\n')
  assert.equal(readFileSync(join(dir, 'src/new.txt'), 'utf8'), 'hi')
})

test('examples/anthropic compile, and tin caps says what research.tin may do', async () => {
  const dir = join(root, 'examples/anthropic')
  for (const f of ['research.tin', 'memory.tin', 'editor.tin', 'batch.tin', 'files.tin']) {
    const { stdout } = await promisify(execFile)(tin, ['check', join(dir, f)], { encoding: 'utf8' })
    assert.match(stdout, /: ok/)
  }
  const { stdout } = await promisify(execFile)(tin, ['caps', join(dir, 'research.tin')], { encoding: 'utf8' })
  assert.match(stdout, /agent Researcher[\s\S]*capabilities:\s+model, code, env, net/)
})
