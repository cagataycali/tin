# @tin/vectors

A small vector index for retrieval: cosine similarity, top-k search, saved as JSON.

```
import "@tin/vectors"

fn main() {
  var index = vectors.newIndex()
  print(index.add("a", "cats purr", [0.9, 0.1]))
  print(index.add("b", "cars drive", [0.1, 0.9]))
  match index.search([0.8, 0.2], 1) {
    Ok(hits) => print(hits)
    Err(why) => print(why)
  }
  let saved = index.save()
  print(vectors.loadIndex(saved).isOk())
}
```

Reaches: nothing (pure). Embeddings come from you (for example std/openai). Search looks at every item: right for thousands, not millions.
