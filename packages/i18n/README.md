# @tin/i18n

Translations: message catalogs per locale with fallback (`pt-BR` → `pt` → default), `{name}` placeholders, and plural
forms by CLDR integer rules for English-like languages, fr/pt, ru/uk, pl, ar, and ja/zh/ko (always "other").

messages.json:

```json
{"en": {"hi": "Hello, {name}!", "files": {"one": "{count} file", "other": "{count} files"}},
 "ru": {"files": {"one": "{count} файл", "few": "{count} файла", "many": "{count} файлов"}}}
```

```
import "@tin/i18n"

fn main() {
  match i18n.load(readFile("messages.json").unwrap(), "en") {
    Ok(c) => {
      print(i18n.plural(c, "ru", "files", 3, []))    // 3 файла
      print(i18n.plural(c, "de", "files", 1, []))    // 1 file (falls back to en)
      print(i18n.t(c, "en", "hi", [("name", "Ada")]))
    }
    Err(why) => print(why)
  }
}
```

Pure: no capabilities.
