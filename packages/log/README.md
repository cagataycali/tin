# @tin/log

Structured logging: levels, key/value fields, text or JSON lines on stderr.

```
import "@tin/log"

fn main() {
  let l = log.json().at(log.levelOf(env("LOG_LEVEL"))).with([("service", "api")])
  l.info("started", [("port", "8080")])
  // {"ts":"2026-11-20T04:30:00.000Z","level":"info","msg":"started","service":"api","port":"8080"}
  log.text().warn("slow", [("ms", "812")])
  // 2026-11-20T04:30:00.000Z WARN  slow ms=812
}
```

Reaches: output, clock.
