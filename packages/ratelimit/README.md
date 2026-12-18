# @tin/ratelimit

Rate limiting per key: a token bucket (bursts, steady refill) and a sliding window (at most N per span).

```
import "@tin/ratelimit"

fn main() {
  var perIp = ratelimit.tokenBucket(5.0, 10)       // 5/s, bursts of 10
  var perUser = ratelimit.slidingWindow(100, 1h)   // 100 per hour
  if perIp.allow("1.2.3.4") && perUser.allow("ada") { print("ok") } else { print("429") }
}
```

`allowAt` / `waitAt` take the time explicitly, for tests. Reaches: clock.
