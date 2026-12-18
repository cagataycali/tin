# @tin/html

HTML templates on JSON data: a small Mustache-like language with escaping by default.

| tag | meaning |
|---|---|
| `{{name}}`, `{{user.name}}` | the value, HTML-escaped |
| `{{{name}}}` | the value unescaped (trusted HTML only) |
| `{{#each items}}…{{else}}…{{/each}}` | once per item; inside, `{{.}}` is the item and names read the item first |
| `{{#if x}}…{{else}}…{{/if}}` | true, non-empty string or list, non-zero number |
| `{{! comment }}` | nothing |

page.html:

```html
<h1>{{title}}</h1><ul>{{#each posts}}<li>{{title}}</li>{{else}}<li>none yet</li>{{/each}}</ul>
```

```
import "@tin/html"

fn main() {
  let data = Obj([("title", Str("Notes <draft>")), ("posts", Arr([Obj([("title", Str("Hello"))])]))])
  match readFile("page.html") {
    Ok(page) => print(html.render(page, data))   // Ok("<h1>Notes &lt;draft&gt;</h1><ul><li>Hello</li></ul>")
    Err(why) => print(why)
  }
}
```

Missing values render as "". Unclosed or mismatched sections are an `Err`. Pure: no capabilities.
