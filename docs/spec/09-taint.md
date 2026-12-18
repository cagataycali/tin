# 9. Taint

Capabilities ([chapter 8](08-capabilities.md)) say what code can reach. Taint says what *data*
may choose where an effect goes. Some values come from outside the program's own text: a model's
reply, a client's request, a peer on the mesh, bytes from a socket. The compiler tracks them through
the program and refuses, at compile time, to let one choose a dangerous target unless a person
approves or the program cleans it first. The analysis is in `src/taint.ts`.

## 9.1 Sources

| Source | Tainted values |
|---|---|
| model | what `A.ask`, `A(...)`, `A.try` and voice sessions return, typed replies included; also `A.save()` and `A.lastReply()` |
| tool input | every parameter of a `tool fn` a model can call without approval, and every input of an agent's `on` handler: the model chose them |
| request | the parameter of a server route handler, and everything a `ws` client sends ([chapter 12](12-servers-robots.md)) |
| mesh | a peer's answer, a peer list, and every subscribed sample of `std/mesh` |
| network | what a socket gives: `read`, `readLine`, `recvFrom` |
| fetched | the body of a `fetch` or `http` response, the `headers` of an `HttpResponse` (its `status` is not tainted), and a WebSocket client's message or close reason (one kind of sink only: a program to run) |

A value is tainted if it is a source, or is computed from a tainted value: a field of one, an
interpolation containing one, an array it was pushed into, the result of a call that was given one,
an item or a part of a text that a tainted number picks.
The analysis follows values through every function, with summaries to a fixed point. A spawned call is judged as the
same call made directly: its sinks, its result, and what it stores into its arguments.

## 9.2 Sinks

| Sink | Refused from |
|---|---|
| the arguments of an `extern fn` (JavaScript, Python, MCP) | model, tool input, request, mesh, network |
| a program to run or its arguments (`exec`, `ExecCommand`) | every source, fetched data included |
| the arguments of an `extern fn` that runs programs or code: any of `node:child_process`, `node:vm`, Python's `subprocess`, `pty`, `runpy` and `code`, `os.system`, `popen`, `startfile`, `exec*`, `spawn*`, `posix_spawn*`, and `builtins.eval`, `exec`, `compile`, `__import__` | every source, fetched data included |
| the URL of `fetch`, `http()` or `wsConnect` | model, tool input, request, mesh, network |
| building a `Url` (`std/url`) | model |
| the host or port of a socket (`tcpConnect`, `tcpListen`, `udpBind`, `UdpSocket.sendTo`, `resolve`) | model, tool input, request, mesh, network |
| the path of a file write or change, or of opening a database | model, tool input, request, mesh, network |
| the path of a file read or listing | request, mesh, network |
| a response header or cookie name, value, path or domain | model, tool input, request, mesh, network |
| a robot pose outside `arm.drive` | model, tool input, mesh |
| the key of a mesh publish | mesh |

What is *sent* (the body of a request, the bytes written to a socket, the contents of a file) may
come from anywhere. Only the arguments that choose *where* are sinks.

## 9.3 The ways out

There is no cast. A tainted value reaches a sink only in one of these ways:

1. **Approval.** Inside a `guarded tool fn` called through `approve` (or offered to an agent), a
   person sees the exact call first. Guarded functions are not checked, except one that hands back a
   function or an agent: what that does later was not part of the call.
2. **Decide in code.** Branch on the tainted value and call the sink with values the program writes
   itself. Matching a reply against cases and running `"ls"` in one arm is clean: `"ls"` is a literal.
3. **Sanitize, for the one sink the sanitizer fits.** `parseInt` and `parseFloat` (to a number)
   clean tool, request, mesh, network and fetched input for every sink but a socket port and the host
   of a URL. `encodeUri` cleans such input for a URL part and a header value; it does not clean text
   for an `extern fn` or a program to run. A model's reply in the program's own code is cleaned by
   these two only for a URL part and a header value. In a URL, either works only after text the program wrote has ended
   the host (`scheme://host/` or `?`): neither stops a value from naming a host. For the same reason
   `encodeUri` may not supply the host of a redirect (a response header after `https://` or `//`). `staticFile` keeps a request's path inside its directory. `escapeHtml` cleans for
   no sink (it protects HTML the program builds itself). SQL has no sanitizer.
4. **Numbers, for request, tool, mesh and network input.** A call that returns a number, `bool` or
   `char` gives a harmless value (`s.contains(x)`, `s.byteAt(0)`), and so is a number or `bool`
   parameter of a tool: formatted as a number (`"files/{id}.json"`) it may reach a sink. A port is the
   exception: a number can still choose port 6379, so socket ports are cleaned only by approval or by
   matching.

### 9.3.1 Harmless values and text

What is harmless in the last two ways is harmless only as it is. It is tainted again as soon as it

- becomes text: `char(n)` or a `char` printed or put in a string (`"{c}"`, `fromChars`, a type's `show`
  of a char), `bytesOf`, `hexBytes`, `base64Bytes`, hex or binary formatting (`"{n:x}"`), `fromJson` and the
  other decoders, SQL (a query given such a value), the result of an `extern fn` that is not a number;
- picks text: `xs[i]` and `m[k]` with such an index or key (of text, chars, records), `s.slice(i, j)`,
  `m.get(k)`, storing text at such a position (`slots[i] = s`, `m[k] = s`), an order chosen by such values
  (`sortBy`, `minBy`);
- is taken apart: `byteAt` gives a harmless number again, but `slice`, `split`, `chars` and every other
  standard function that is not formatting, joining or moving whole values gives tainted text. This covers
  a sanitizer's result (`encodeUri(x).slice(..)`) and a URL with the program's own host (cutting the
  host off a string does not give the rest back clean);
- reaches an `extern fn` as a `char`.

`std/url` keeps a harmless URL harmless through `url.parse` and `text()`, which write the parts back in
order, so `url.parse("https://api.example.com/?q={encodeUri(x)}")` may be fetched. Reading its parts
(`u.query`, `u.params()`, `withQuery`) is taking it apart.

Reading a number out of an array at such an index gives a harmless number. Reading changes nothing:
after `let c = cs[i]` what was picked is outside data, and `cs` is as it was. A `char` parameter of a tool
is harmless until it is printed. Writing at such a position, whether the program writes there itself
(`slots[i] = s`, `cells[i].n = 1`) or passes the item to a function that changes it (`bump(&cells[i])`),
makes the whole array outside data: still harmless as numbers if only numbers went in, tainted if text did.

### 9.3.2 What is not followed

Deciding in code is allowed, so a program that rebuilds a text by comparing it is accepted:

```tin
/// Say it back, one letter at a time.
tool fn say(word: string): string {
  var out = ""
  for i in 0..word.len {
    if word.byteAt(i) == 97 { out += "a" }
  }
  match exec("echo", [out]) { Ok(r) => r.stdout, Err(e) => e }
}
agent Echo { model: "mock", tools: [say] }
fn main() { print(Echo("say 'aaa'")) }
```

The text that reaches `echo` is built from the program's own `"a"`; which and how many the program
decided from the input. Branches, `match`, loop counts and `find` or `filter` with a predicate are all
decisions of this kind. A program that writes a loop which compares every character against a full
alphabet has written a copy by hand, and the checker accepts it. Values are also not followed through
storage: a file, a database, a network service or an agent's saved conversation.

For model replies the analysis is stricter still: even a reply's length is "from the model". Values
are followed from `spawn` to `await`, through closures, function values and `map`. Fetched data may still reach
any other `extern fn`, a URL, a file path, a socket's host and port, a response header and the bytes written to a
program started with `start()`: following a link, proxying and downloading are what programs fetch for. A file's contents
start a new, untainted value: a program checks text read from a file before it runs it, and writes
a URL's scheme and host in the same string. What is read or fetched by a path or URL that holds an
outside number (`readFile("notes/{id}.txt")`) is one step stricter, because a failure names what was
asked for: it is used as it is, and counts as outside data once it is taken apart.

## 9.4 Examples

A reply reaching outside code is refused:

```tin-error
// error: a value from a model's reply reaches extern fn execSync without anyone approving it
import js "node:child_process" {
  extern fn execSync(command: string): string
}
agent Planner { model: "mock", system: "Answer with one shell command." }
fn main() {
  let cmd = Planner.ask("what lists the files here?")
  print(execSync(cmd))
}
```

Deciding in code, or approving, is clean:

```tin
import js "node:child_process" {
  extern fn execSync(command: string): string
}
type Listing = Files | Hidden
agent Planner { model: "mock", system: "Pick one." }
/// Run a shell command (a person approves each one).
guarded tool fn shell(command: string): string => execSync(command)
fn main() {
  let pick: Listing = Planner.ask("plain listing or with hidden files?")
  match pick {
    Files => print(execSync("ls"))
    Hidden => print(execSync("ls -a"))
  }
  let cmd = Planner.ask("anything else?")
  match approve shell(cmd) {
    Ok(out) => print(out)
    Err(why) => print("not run: {why}")
  }
}
```

A tool's parameter is model output:

```tin-error
// error: tool 'page' lets the model choose the URL of fetch without anyone approving it
/// Read a web page.
tool fn page(url: string): string => fetch(url).or("unreachable")
agent Browser { model: "mock", tools: [page] }
fn main() { print(Browser("read example.com")) }
```

```tin
/// Read a Wikipedia article.
tool fn page(title: string): string => fetch("https://en.wikipedia.org/wiki/{encodeUri(title)}").or("unreachable")
agent Browser { model: "mock", tools: [page] }
fn main() { print(Browser("read about Tin")) }
```

A client's request is untrusted input:

```tin-error
// error: the request's input reaches the URL of fetch
server Proxy grants [net.listen(8080), net.fetch] {
  get "/go/:target" (req) => fetch(req.params["target"]).or("down")
}
fn main() {}
```

```tin
server Proxy grants [net.listen(8080), net.fetch] {
  get "/wiki/:title" (req) => fetch("https://en.wikipedia.org/wiki/{encodeUri(req.params["title"])}").or("down")
}
fn main() {}
```

A response header or cookie from outside is an open redirect or a planted session; `encodeUri`
keeps it a plain value:

```tin-error
// error: the request's input reaches a response header
server Api grants [net.listen] {
  get "/" (req) => respond(200, "ok").setCookie(cookie("sid", req.query["s"]))
}
```

```tin
server Api grants [net.listen] {
  get "/" (req) => respond(200, "ok").setCookie(cookie("sid", encodeUri(req.query["s"])))
}
```
