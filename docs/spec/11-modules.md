# 11. Modules and foreign code

A Tin program is one namespace built from one or more files, plus the standard library and any
foreign modules it imports. File imports are resolved by the module bundler (`src/modules.ts`)
before parsing; foreign imports are declarations the compiler checks.

## 11.1 File imports

```ebnf
fileImport ::= "import" string [ "as" ident ]     (* a whole line *)
```

| Spec | Is |
|---|---|
| `"./util.tin"`, `"../lib/x.tin"` | a file, relative to the importing file; must end in `.tin` |
| `"std/name"` | the standard module `std/name.tin`, named `name` |
| `"pkg"` | package `pkg`'s `lib.tin`, named `pkg` |
| `"pkg/file"` | package `pkg`'s `file.tin` (or `src/file.tin`), named `file` |
| `"@scope/pkg"`, `"@scope/pkg/file"` | the same, for a scoped registry package |

A file import must be a whole line. Every file is read once, however often it is imported, and the
files are joined in first-import order after the main file. Errors point at the file and line they
are in.

**Namespaces.** A relative file imported without `as` joins the one top-level namespace, as if it
were part of the importing file; a name defined in two files is the usual "already defined" error.
A file imported `as m`, every `std/` module and every package lives in namespace `m`: its types,
functions, constants and agents are `m.Name`, `m.fn`, `m.CONST`, `m.Agent` outside it and plain names
inside it. A namespaced type's methods follow the type (`j.over()` on an `m.Joint`). Three things
stay global: variant names, `extern fn`s, and methods on built-in types (`fn string.shout`). A tool's
name as a model sees it has no dot (`arm.canReach` is offered as `arm_canReach`).

Rules: a file is imported one way (with the same name, or without) everywhere; two different files
cannot share a name; a module name is lowercase and may not be a built-in type name
(`string`, `int`, `i64`, `float`, `bool`, `Array`, `Map`, `Option`, `Result`, `Agent`, `Task`,
`Duration`, `Frequency`, `Angle`, `std`); the main file cannot be imported with a name. A
single-file compile (the playground, `compile()` without the CLI) refuses file imports.

## 11.2 Packages

A project's `tin.toml` lists its dependencies:

```text
[package]
name = "app"
version = "0.1.0"

[dependencies]
"@tin/text" = "^1.0"                                       # the tin.ad registry, a semver range
geometry = { git = "https://github.com/you/geometry.git", rev = "v1.2" }
units = { path = "../units" }
```

`tin add` adds one, `tin install` fetches what `tin.lock` pins (with a sha256 of each package's
`.tin` files; a changed file is an error), `--frozen` refuses to change the lock. Registry versions
are chosen by minimal version selection; git and path dependencies are taken as they are. Each
package name has one source and one version for the whole program, transitive dependencies
included: two packages asking for the same name from different places is an error that names both.

## 11.3 The standard library

The prelude ([chapter 13](13-std.md)) needs no import. Larger modules written in Tin are imported by
name: `import "std/regex"` then `regex.compile(...)`. They run on every host because they are plain
Tin.

## 11.4 Foreign modules

```ebnf
foreignImport ::= "import" ( "js" | "mcp" | "py" ) string [ "{" { "extern" fnDecl } "}" ]
externDecl    ::= "extern" fnDecl                        (* no body *)
```

| Import | The string is | Each `extern fn` is |
|---|---|---|
| `import js "m"` | a file (`./x.mjs`), a Node built-in (`node:os`) or an installed package | an export of the module |
| `import mcp "cmd"` | a command that starts a stdio MCP server, or an `https://` URL (Streamable HTTP; `#bearer=VAR` sends a key from the environment) | the server's tool of that name (`-` and `.` match `_`) |
| `import py "m" { ... }` | a Python module; the block is required | a function of the module |

An `extern fn` inside an import's block is answered by that module only. A top-level `extern fn` is
answered by the one imported module that provides that name; none, or two, stops the program before
`main`. An `extern fn` with no import to answer it is an error. An `extern fn` has no body.

```tin-error
// error: an `extern fn` needs somewhere to come from
extern fn hostThing(x: int): int
fn main() {}
```

```tin
import js "node:path" {
  extern fn basename(path: string): string
  extern fn extname(path: string): string
}
fn main() { print(basename("/robots/arm/pose.tin")) }
```

**Crossing.** Values cross as plain data, checked against the declared Tin types when they arrive:
a wrong type from foreign code is an error naming the function and the argument (foreign code that
returns the wrong type has a bug). An extern declared to return `Result<T, string>` turns a thrown
exception or an MCP tool error into `Err(message)`. An `i64` crosses as a JavaScript BigInt; a
JavaScript `async` function needs nothing special (the calling task pauses). An MCP extern's
arguments go by name, and every extern is checked against the server's tool list before `main` runs.

**Safety.** Foreign code can do anything on the machine. Every `extern fn` is the capability `js`;
a tool a model can call freely, or an `on` handler, may not reach one ([8.5](08-capabilities.md#85-rule-2-outside-code-from-a-model-needs-approval));
and model, request, mesh and network data may not reach an extern's arguments
([chapter 9](09-taint.md)).
