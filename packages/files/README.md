# @tin/files

Tools that let an agent read files, and write them only after you approve.

```
import "@tin/files"

agent Helper { model: "mock", tools: [files.read, files.list, files.write] }

fn main() { print(Helper("files_list '.'")) }
```

- `read(path)`, `list(dir)`, `head(path, n)`: free tools (`fs.read`).
- `write(path, text)`: a guarded tool; every call asks a person first (`fs.write`).
