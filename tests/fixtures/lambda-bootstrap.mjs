// A minimal Lambda Node runtime for tests (no network install): the response-streaming contract of the real one,
// aws-lambda-ric 4.0.2, as measured against tests/fixtures/lambda-runtime-api.mjs (scripts/emulate-targets.sh runs the
// real client): `awslambda.streamifyResponse`, POST /response with Lambda-Runtime-Function-Response-Mode: streaming and
// chunked transfer, and HttpResponseStream.from writing the content type application/vnd.awslambda.http-integration-response,
// the JSON prelude and 8 NUL bytes before the body.
//   AWS_LAMBDA_RUNTIME_API=host:port LAMBDA_TASK_ROOT=<dir> node lambda-bootstrap.mjs index.handler
import http from 'node:http'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const [host, port] = process.env.AWS_LAMBDA_RUNTIME_API.split(':')
const base = '/2018-06-01/runtime'
const STREAMING = Symbol.for('aws.lambda.runtime.handler.streaming')
globalThis.awslambda = {
  streamifyResponse: (fn) => Object.assign(fn, { [STREAMING]: 'response' }),
  HttpResponseStream: {
    from(stream, prelude) {
      stream.setContentType('application/vnd.awslambda.http-integration-response')
      stream.write(JSON.stringify(prelude))
      stream.write(Buffer.alloc(8))
      return stream
    },
  },
}
const [file, name] = process.argv[2].split('.')
const handler = (await import(pathToFileURL(join(process.env.LAMBDA_TASK_ROOT, `${file}.mjs`)).href))[name]

const next = () => new Promise((ok, no) => http.get({ host, port, path: `${base}/invocation/next` }, (res) => {
  let b = ''
  res.on('data', (c) => (b += c))
  res.on('end', () => ok({ id: res.headers['lambda-runtime-aws-request-id'], event: JSON.parse(b) }))
}).on('error', no))

for (;;) {
  let inv
  try { inv = await next() } catch { process.exit(0) }
  const req = http.request({ host, port, method: 'POST', path: `${base}/invocation/${inv.id}/response`, headers: { 'lambda-runtime-function-response-mode': 'streaming', 'transfer-encoding': 'chunked' } })
  let headersSent = false
  req.setContentType = (t) => { if (!headersSent) req.setHeader('content-type', t) }
  const write = req.write.bind(req)
  req.write = (c) => { headersSent = true; return write(c) }
  req.on('error', () => {})
  await handler(inv.event, req)
  await new Promise((ok) => req.on('finish', ok))
}
