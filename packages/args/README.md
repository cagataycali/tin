# @tin/args

Command-line arguments: `--flag`, `--key value`, `--key=value`, `-x`, positionals, `--`, and a help text.
Unknown options are an error, so typos are caught.

```
import "@tin/args"

fn main() {
  let spec = [args.value("port", "p", "port to listen on"), args.flag("verbose", "v", "say more")]
  match args.get(spec) {
    Ok(a) => print("port {a.int("port", 8080)} verbose {a.has("verbose")} files {a.positional}")
    Err(why) => print("{why}\n\n{args.help("serve", "[options] <files>", spec)}")
  }
}
```

Reaches: env (args()). `args.parse(spec, list)` is pure.
