## Reading standard input (a note added for the A/B condition `--context=tin+io`; every line is compiled by bench/llm/io-note.tin)

- `readLine(): Option<string>` reads one line without its newline; `None` at the end of input. `readLine().or("")` gives a string.
- `input(prompt: string): string` prints the prompt first; with no prompt write `input("")`. There is no `input()`.
- `fn main()` returns nothing, so `?` cannot be used inside `main`; use `.or(default)` or `match`.
- Every remaining line:
  `var lines: string[] = []`
  `while true { match readLine() { Some(l) => lines.push(l), None => break } }`
- `parseInt(s): Option<int>`: `parseInt(s.trim()).or(0)`.
- `xs.sortBy((a, b) => a < b)`: the function says whether `a` goes before `b` (a bool, not -1/0/1).
- `s.charAt(i)` is a one-letter `string`; `s.chars()` is a `char[]`. A char literal is `'a'`, a string `"a"`; they do not compare with each other. `int(c)` is a char's code, `char(n)` the char for a code, `fromChars(cs)` a string.
