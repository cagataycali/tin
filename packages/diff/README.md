# @tin/diff

Unified line diffs (as diff -u and git write them) and applying them, refusing a patch that does not match.

```
import "@tin/diff"

fn main() {
  let before = "name = demo\nport = 80\n"
  let after = "name = demo\nport = 8080\n"
  match diff.unified(before, after, "app.conf", 3) {
    Ok(patch) => {
      print(patch)
      print(diff.apply(before, patch) == Ok(after))
    }
    Err(why) => print(why)
  }
}
```

Reaches: nothing (pure). apply() applies one file's hunks at the exact lines named (no fuzz, no offset search). The tests check the format and round trips; it was not run against the diff or patch programs.
