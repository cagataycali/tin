# @tin/retry

Retry a fallible call with exponential backoff and full jitter.

```
import "@tin/retry"

fn main() {
  let page = retry.run(retry.standard().waits(), (attempt) => fetch("https://example.com"))
  // only retry server errors:
  let p = retry.Policy { attempts: 3, base: 200ms, factor: 2.0, max: 2s, jitter: true }
  let r = retry.runIf(p.waits(), (e) => e.contains("503"), (attempt) => fetch("https://example.com/api"))
}
```

Reaches: clock, random (not net.fetch: the call you pass decides that).
