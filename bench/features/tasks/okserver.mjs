// GET → "ok", for the fetch fan-out (keep-alive on)
import http from 'node:http'
http.createServer((q, r) => r.end('ok')).listen(Number(process.argv[2]), '127.0.0.1', () => console.error('ok server'))
