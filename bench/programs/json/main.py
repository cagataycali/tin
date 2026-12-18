# JSON: write 100,000 records as text, parse them with the standard library, sum fields, serialize again.
import json

n = 100000
parts = []
for i in range(n):
    active = "false" if i % 3 == 0 else "true"
    parts.append(f'{{"id":{i},"name":"user{i}","tags":["t{i % 7}","t{i % 11}"],"score":{i * 7 % 1000},"active":{active}}}')
text = "[" + ",".join(parts) + "]"
doc = json.loads(text)
total = tags = active = 0
for r in doc:
    if r["active"]:
        active += 1
        total += r["score"]
    tags += len(r["tags"])
out = json.dumps(doc, separators=(",", ":"))
print(f"{len(text)} bytes in, {len(doc)} records, {active} active, score {total}, {tags} tags, {len(out)} bytes out")
