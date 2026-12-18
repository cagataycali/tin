# @tin/http

An HTTP client on the built-in `http()`: a base URL and default headers, query strings, JSON and form bodies, and
an `Err` for any non-2xx status that carries the status and the start of the body.

```
import "@tin/http"

fn main() {
  let gh = http.client("https://api.github.com").header("user-agent", "tin").bearer(env("GITHUB_TOKEN"))
  match gh.getJson("/search/repositories", [("q", "language:tin"), ("per_page", "5")]) {
    Ok(j) => print(j.field("total_count"))
    Err(why) => print(why)                      // e.g. 401 Unauthorized: {"message":"Bad credentials",…}
  }
  print(http.client("https://httpbin.org").post("/post", Obj([("hi", Str("tin"))])))
}
```

Reaches: net.fetch. Checked live against a local server (GET JSON, 404 body in the Err).
