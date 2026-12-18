# @tin/web

Web tools for agents.

```
import "@tin/web"

agent Reader { model: "mock", tools: [web.getShort] }

fn main() { print(Reader("what is on https://example.com?")) }
```

Can reach: `net.fetch` only. The model chooses the URL, so `get` and `getShort` are guarded tools: a person approves each fetch.
