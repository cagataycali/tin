// A local AWS Lambda Runtime API (2018-06-01): serves the invocations in argv[2] (JSON) to whatever runtime polls it, prints
// every response (streamed ones split into the http-integration prelude and body) as one JSON line, then exits. Used by
// tests/cloud-targets.test.ts and by scripts/emulate-targets.sh with the real AWS runtime client (aws-lambda-ric).
import http from 'node:http'
const events = JSON.parse(process.argv[2])
const results = []
let next = 0, waiting
const server = http.createServer((req, res) => {
  const u = req.url
  if (req.method === 'GET' && u.endsWith('/runtime/invocation/next')) {
    if (next >= events.length) { waiting = res; return } // hold, like Lambda between invocations
    const id = `req-${next}`
    res.writeHead(200, { 'content-type': 'application/json', 'lambda-runtime-aws-request-id': id, 'lambda-runtime-deadline-ms': String(Date.now() + 30000), 'lambda-runtime-invoked-function-arn': 'arn:aws:lambda:us-east-1:000000000000:function:tin' })
    res.end(JSON.stringify(events[next++]))
    return
  }
  const m = /\/runtime\/invocation\/([^/]+)\/(response|error)$/.exec(u)
  if (m && req.method === 'POST') {
    const chunks = []
    const t0 = Date.now(), arrivals = []
    req.on('data', (c) => { chunks.push(c); arrivals.push(Date.now() - t0) })
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      const r = { id: m[1], kind: m[2], mode: req.headers['lambda-runtime-function-response-mode'] ?? 'buffered', contentType: req.headers['content-type'], chunks: arrivals.length }
      const sep = buf.indexOf(Buffer.alloc(8))
      if (r.contentType === 'application/vnd.awslambda.http-integration-response' && sep >= 0) {
        r.prelude = JSON.parse(buf.subarray(0, sep).toString()); r.body = buf.subarray(sep + 8).toString()
      } else r.body = buf.toString()
      results.push(r)
      res.writeHead(202).end('{}')
      if (results.length === events.length) { console.log(JSON.stringify(results)); process.exit(0) }
    })
    return
  }
  if (u.endsWith('/runtime/init/error')) { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { console.log(JSON.stringify({ initError: b })); process.exit(1) }); return }
  res.writeHead(404).end()
})
server.listen(Number(process.env.RIE_PORT ?? 0), '127.0.0.1', () => console.error(`RIE ${server.address().port}`))
