// Regex and strings: build a log, find every email and status code with the standard library's regex, count by status.
const n = 20000
const lines = []
for (let i = 0; i < n; i++) {
  const status = [200, 201, 404, 500][i % 4]
  lines.push(`2026-11-19 12:${i % 60}:${i % 59} user${i % 97}@host${i % 13}.example.com GET /api/v1/items/${(i * 31) % 10007} ${status} ${i % 900}ms`)
}
const text = lines.join('\n')
const emails = [...text.matchAll(/[a-z0-9]+@[a-z0-9]+\.example\.com/g)]
const code = / ([0-9]{3}) [0-9]+ms/
let errors = 0
for (const line of text.split('\n')) {
  const m = code.exec(line)
  if (m && m[1] >= '400') errors++
}
const hosts = new Map()
for (const m of emails) {
  const h = m[0].split('@')[1]
  hosts.set(h, (hosts.get(h) ?? 0) + 1)
}
console.log(`${text.length} chars, ${emails.length} emails, ${hosts.size} hosts, ${errors} error lines`)
