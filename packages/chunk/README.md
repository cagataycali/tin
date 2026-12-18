# @tin/chunk

Split documents into pieces for search and retrieval: at paragraphs, lines, sentences or words, with overlap; Markdown by headings.

```
import "@tin/chunk"

fn main() {
  let doc = "# Guide\n\nInstall it first.\n\n## Use\n\nCall it from main. Then read what it says."
  for s in chunk.sections(doc) {
    for p in chunk.pieces(s.1, 40, 10) { print("{s.0}: {p.text.trim()}") }
  }
}
```

Reaches: nothing (pure). Sizes are bytes of UTF-8, not model tokens (about 4 bytes a token in English; fewer in other scripts). It has not been compared with another splitter.
