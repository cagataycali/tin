# @tin/pathfind

The shortest path on a grid (A*) and a priority queue, for planners and schedulers.

```
import "@tin/pathfind"

fn main() {
  var jobs = pathfind.queue()
  jobs.push(2.0, 7)
  jobs.push(1.0, 9)
  while jobs.len() > 0 { print(jobs.pop()) }
  print(pathfind.gridPath(["...", ".#.", "..."], (0, 0), (2, 2)))
}
```

Reaches: nothing (pure). The queue holds int ids (keep your items in an array): a generic queue does not work in a package yet, because the compiler cannot infer the type of a generic type's methods through a named import. Tested against hand-worked cases.
