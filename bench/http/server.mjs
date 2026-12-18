// HTTP hello: GET / answers "hello" (text/plain). node:http on Node; Bun and Deno run the same file through their node:http.
import http from 'node:http'

http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('hello')
}).listen(Number(process.env.PORT), '127.0.0.1')
