# @tin/jsonschema

Validate JSON against a JSON Schema and get every problem with its path. Good for checking what a model or an API
sent before you use it, and for sending the errors back to the model to fix.

Keywords (draft 2020-12 meanings): `type` (one or a list), `enum`, `const`, `properties`, `required`,
`additionalProperties`, `items`, `minItems`, `maxItems`, `uniqueItems`, `minimum`, `maximum`, `exclusiveMinimum`,
`exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `pattern` (std/regex, linear time), `allOf`, `anyOf`,
`oneOf`, `not`, `$ref` to `#` and `#/$defs/name`. Other keywords are ignored (no `format`, no remote `$ref`).

```
import "@tin/jsonschema"

fn main() {
  let schema = parseJson(readFile("user.schema.json").unwrap()).unwrap()
  match jsonschema.parseValid(schema, readFile("input.json").unwrap()) {
    Ok(user) => print(user.field("name"))
    Err(problems) => print(problems)   // with {"name": "ada", "age": -1}:
                                       // /name: does not match the pattern ^[A-Z]
                                       // /age: -1.0 is below the minimum 0.0
  }
}
```

Pure: no capabilities.
