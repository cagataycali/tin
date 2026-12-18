# @tin/toml

TOML config files on top of `std/toml`: typed values by dotted path, and a file laid over defaults.

```
import "@tin/toml"

fn port(): Result<int, string> {
  let conf = toml.load("[server]\nport = 80\n", readFile("app.toml")?)?
  let hosts = toml.getStrings(conf, "db.hosts")?
  toml.getInt(conf, "server.port", 8080)                  // Err when it is there but not an integer
}

fn main() {
  print(port())
}
```

Pure: no capabilities (read the file yourself).
