// JSON: write 100,000 records as text, parse them with the standard library, sum fields, serialize again.
const n = 100000
const parts = []
for (let i = 0; i < n; i++) {
  parts.push(`{"id":${i},"name":"user${i}","tags":["t${i % 7}","t${i % 11}"],"score":${(i * 7) % 1000},"active":${i % 3 === 0 ? 'false' : 'true'}}`)
}
const text = '[' + parts.join(',') + ']'
const doc = JSON.parse(text)
let total = 0, tags = 0, active = 0
for (const r of doc) {
  if (r.active) {
    active++
    total += r.score
  }
  tags += r.tags.length
}
const out = JSON.stringify(doc)
console.log(`${text.length} bytes in, ${doc.length} records, ${active} active, score ${total}, ${tags} tags, ${out.length} bytes out`)
