# @tin/redis

A Redis client speaking RESP2 over plain TCP: any command with `cmd`, helpers for strings, counters, lists, hashes
and expiry, and pipelines (many commands, one round trip). No TLS: use it on localhost, a private network or a
tunnel.

```
import "@tin/redis"

fn main() {
  match redis.connect("127.0.0.1", 6379, env("REDIS_PASSWORD")) {
    Ok(conn) => {
      var r = conn
      print(r.set("greeting", "hello"))         // Ok(true)
      print(r.get("greeting"))                  // Ok(Some("hello"))
      print(r.incr("visits", 1))                // Ok(1)
      print(r.pipeline([["INCRBY", "visits", "1"], ["GET", "visits"]]))
      print(r.cmd(["OBJECT", "ENCODING", "visits"]))   // anything else
      r.close()
    }
    Err(why) => print(why)
  }
}
```

Reaches: net.connect. The protocol code is unit-tested on fixed bytes, and the example above was run against a
small RESP2 test server (not a real Redis; none is installed on the machine that wrote this).
