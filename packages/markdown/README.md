# @tin/markdown

Markdown to HTML for the common subset: `#` headings, paragraphs, `-`/`*`/`+` and `1.` lists (one level), fenced
code with a language class, `>` quotes, `---` rules, `**bold**`, `*em*`/`_em_`, `` `code` ``, links, images, and hard
breaks. Safe by default: raw HTML is escaped and only http(s), mailto, relative and `#` URLs are kept, so text from
users or a model cannot inject script. Not CommonMark-complete (no nested lists, tables or reference links yet).

```
import "@tin/markdown"

fn main() {
  print(markdown.toHtml("# Notes\n\nShip **today**, see [the docs](https://tin.ad/docs).\n\n- one\n- two"))
  print(markdown.toText("**Bold** claim"))   // Bold claim
}
```

Pure: no capabilities.
