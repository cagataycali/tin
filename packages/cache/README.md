# @tin/cache

An in-memory LRU cache with an optional time-to-live, plus hit/miss counts.

```
import "@tin/cache"

fn main() {
  var c = cache.new(1000, 5min)     // 1000 entries, 5 minutes each (0s: forever)
  c.set("user:1", "ada")
  print(c.get("user:1"))           // Some("ada")
  print("{c.hits} hits, {c.misses} misses")
}
```

`getAt` / `setAt` take the time explicitly, for tests. Reaches: clock.
