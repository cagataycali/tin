# @tin/forms

URL-encoded forms, multipart/form-data uploads, safe file names and CORS headers for web servers.

```
import "@tin/forms"

fn main() {
  let fields = forms.parseForm("name=Ada+Lovelace&lang=tin")
  print(forms.field(fields, "name"))
  print(forms.corsHeaders("https://app.example", ["https://app.example"], true))
}
```

Reaches: nothing (pure). Tested on bodies written by hand, not captured from browsers. The whole body is held in memory.
