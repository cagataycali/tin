// TechEmpower-style tests on node:http: /plaintext, /json, /db (SQLite world.db through node:sqlite, one
// connection opened at startup). node server.mjs [port]
import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
const port = Number(process.argv[2] ?? 8080)
const db = new DatabaseSync('world.db', { readOnly: true })
const one = db.prepare('SELECT id, randomNumber FROM World WHERE id = ?')
globalThis.worldDb = db // keep the connection reachable: on Node 22 a collected DatabaseSync finalizes its statements
http.createServer((req, res) => {
  if (req.url === '/plaintext') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('Hello, World!')
  } else if (req.url === '/json') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'Hello, World!' }))
  } else if (req.url === '/db') {
    const row = one.get(1 + Math.floor(Math.random() * 10000))
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: row.id, randomNumber: row.randomNumber }))
  } else {
    res.writeHead(404).end()
  }
}).listen(port, () => console.log(`listening on http://localhost:${port}`))
