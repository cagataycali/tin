# Regex and strings: build a log, find every email and status code with the standard library's regex, count by status.
import re

n = 20000
lines = []
for i in range(n):
    status = [200, 201, 404, 500][i % 4]
    lines.append(f"2026-11-19 12:{i % 60}:{i % 59} user{i % 97}@host{i % 13}.example.com GET /api/v1/items/{i * 31 % 10007} {status} {i % 900}ms")
text = "\n".join(lines)
emails = re.findall(r"[a-z0-9]+@[a-z0-9]+\.example\.com", text)
code = re.compile(r" ([0-9]{3}) [0-9]+ms")
errors = 0
for line in text.split("\n"):
    m = code.search(line)
    if m and m.group(1) >= "400":
        errors += 1
hosts = {}
for e in emails:
    h = e.split("@")[1]
    hosts[h] = hosts.get(h, 0) + 1
print(f"{len(text)} chars, {len(emails)} emails, {len(hosts)} hosts, {errors} error lines")
