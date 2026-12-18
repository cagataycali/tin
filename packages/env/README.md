# @tin/env

Typed environment variables and `.env` parsing.

```
import "@tin/env"

fn config(): Result<string, string> {
  let port = env.integer("PORT", 8080)?      // Err when PORT is set but not a number
  let debug = env.flag("DEBUG", false)?      // 1/true/yes/on, 0/false/no/off
  let key = env.required("API_KEY")?         // Err("API_KEY is not set")
  for kv in env.parse(readFile(".env")?)? { print("{kv.0}={kv.1}") }
  Ok("port {port}, debug {debug}")
}

fn main() {
  print(config())
}
```

Reaches: env.
