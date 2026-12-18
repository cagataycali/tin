# @tin/yaml

YAML for config files (GitHub Actions, docker-compose and k8s-style files): block maps and lists by indentation,
`- key: v` items, plain, `'single'` and `"double"` scalars, `|` and `>` blocks (with `-` chomping), flow `[a, b]`
and `{a: 1}` on one line, `#` comments, one document. Plain `true`/`false`, `null`/`~` and numbers become Json
types by the YAML 1.2 core schema, so `yes` and `no` stay strings. `encode` writes block YAML and quotes any string
that would read back as something else.

The 5 YAML files in the Tin repo (CI workflows and others) parse to the same data as PyYAML 6.0.3 does (with
PyYAML's YAML 1.1 `on:` → `true` key mapped back).

```
import "@tin/yaml"

fn main() {
  match yaml.parse(readFile(".github/workflows/ci.yml").unwrap()) {
    Ok(wf) => {
      print(wf.field("jobs").entries().map((kv) => kv.0))
      print(yaml.encode(wf.field("on")))
    }
    Err(why) => print(why)                // line 7: expected 'key: value', found …
  }
}
```

Not supported: anchors and aliases, tags, several documents in one stream, complex keys. Pure: no capabilities.
