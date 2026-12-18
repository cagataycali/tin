# @tin/ws

WebSocket client helpers on the built-in `wsConnect`: JSON messages, a JSON-RPC style `call` that waits for the reply
with its id, and `listen`, which reconnects with exponential backoff (500 ms doubling to 30 s).

```
import "@tin/ws"

fn main() {
  match ws.connect("wss://example.com/rpc", [("authorization", "Bearer {env("TOKEN")}")]) {
    Ok(c) => {
      print(ws.call(c, 1, "sum", Arr([Num(2.0), Num(3.0)]), (other) => { print("event: {other}"); true }))
      c.close()
    }
    Err(why) => print(why)
  }
  // stream forever, reconnecting up to 10 times in a row:
  // ws.listen("wss://stream.example.com", [], 10, (text) => { print(text); true })
}
```

Reaches: net.fetch, clock. `call` was run against a Python `websockets` server (got its event, then `Ok(5)`).
