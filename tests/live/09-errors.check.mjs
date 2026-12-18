import { createServer } from 'node:http'
import { compile } from '../../src/compiler.ts'
import { instantiate } from '../../src/runtime.ts'
import { nodeModels } from '../../src/providers.ts'
import { providerInfo } from '../../src/provider-info.ts'

const prog = (model) => `agent A { model: "${model}" }\nfn main() {\n  match A.try("Say yes.") {\n    Ok(s) => print("OK {s}")\n    Err(e) => print("ERR {e}")\n  }\n}\n`

async function run(model, env) {
  let out = ''
  const t0 = performance.now()
  try {
    const p = await instantiate(compile(prog(model), 'e.tin').wasm, { write: (s) => (out += s), env, models: nodeModels(env) })
    await p.run()
  } catch (e) {
    out += `CRASH ${e?.message ?? e}`
  }
  return { out: out.trim(), ms: Math.round(performance.now() - t0) }
}

/** A local stand-in: `mode` decides what every request gets. Records the headers it saw. */
function standIn(mode) {
  const seen = []
  const server = createServer((req, res) => {
    seen.push(req.headers)
    req.resume()
    if (mode === '429') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
      return res.end(JSON.stringify({ error: { message: 'Rate limit reached for requests', type: 'requests', code: 'rate_limit_exceeded' } }))
    }
    // 'cut': start a stream, then drop the connection
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Ye' } }] })}\n\n`)
    if (mode === 'end') return res.end()   // a clean close, with no finish reason and no [DONE]
    setTimeout(() => res.socket.destroy(), 50)
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() })))
}

export default async (out, target, { env }) => {
  const prefix = target.model.slice(0, target.model.indexOf(':'))
  const info = providerInfo.find((p) => p.prefix === prefix)
  const keyVar = target.id === 'compat' ? 'OPENAI_API_KEY' : info.env.find((v) => /KEY|TOKEN/.test(v) && env(v))
  const baseVar = info.env.find((v) => /BASE_URL/.test(v)) ?? (prefix === 'openai' ? 'OPENAI_BASE_URL' : undefined)
  const over = (o) => (n) => (n in o ? o[n] : env(n))
  const rows = []
  const report = (name, r, re) => {
    console.log(`         ${name}: ${r.ms} ms: ${r.out.slice(0, 220)}`)
    rows.push([re.test(r.out) && !/CRASH/.test(r.out), name, r.out.slice(0, 200)])
  }

  report('errors.bad-key', await run(target.model, over({ [keyVar]: 'invalid-key-tin-live' })), /^ERR Failed\(.*(key|401|403|auth|credential|token)/is)
  report('errors.no-key', await run(target.model, over({ [keyVar]: undefined, AWS_ACCESS_KEY_ID: undefined })), /^ERR Failed\(.*(no model key|set [A-Z_]+|key)/is)
  report('errors.bad-model', await run(`${prefix}:no-such-model-tin-live`, env), /^ERR Failed\(.*no-such-model-tin-live/is)
  if (baseVar) {
    report('errors.unreachable', await run(target.model, over({ [baseVar]: 'http://127.0.0.1:9' })), /^ERR Failed\(.*(reach|connect|network|ECONNREFUSED|fetch failed)/is)
    if (prefix === 'openai') {
      const cut = await standIn('cut')
      report('errors.stream-cut', await run(target.model, over({ [baseVar]: cut.url, OPENAI_HEADERS: '{"x-tin-live":"1"}' })), /^ERR Failed\(.*connection closed mid-reply/is)
      rows.push([cut.seen.some((h) => h['x-tin-live'] === '1' && /^Bearer /.test(h.authorization ?? '')), 'errors.stand-in.headers', 'OPENAI_HEADERS / the key did not reach the custom base URL'])
      cut.close()
      const end = await standIn('end')
      report('errors.stream-early-end', await run(target.model, over({ [baseVar]: end.url })), /^ERR Failed\(.*ended before the reply finished/is)
      end.close()
      const rl = await standIn('429')
      const r = await run(target.model, over({ [baseVar]: rl.url }))
      report('errors.rate-limit', r, /^ERR Failed\(.*(429|rate limit)/is)
      rows.push([rl.seen.length > 1, 'errors.rate-limit.retried', `requests=${rl.seen.length}`])
      rl.close()
    }
  }
  return rows
}
