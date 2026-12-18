# Tin in editors

Every editor reads the same grammar: `grammar/tin.grammar.mjs` is the one source, and `node scripts/gen-grammar.mjs`
(`npm run grammar`) writes the TextMate grammar, the TextMate/Sublime bundle and every editor's tree-sitter queries from
it. `npm test` fails when a generated file is stale or disagrees with the compiler's lexer.

| Editor | Highlighting | Language server (`tin lsp`) | Folder |
|---|---|---|---|
| VS Code / Cursor | TextMate grammar + LSP semantic tokens | yes, built in | `vscode/` |
| Neovim 0.11+ | tree-sitter | yes (`vim.lsp.config`) | `nvim/` |
| Helix | tree-sitter (+ textobjects, indents) | yes | `helix/` |
| Zed | tree-sitter (+ outline, brackets, indents) | no (a Zed LSP needs a Rust extension) | `zed/` |
| Sublime Text, TextMate 2 | TextMate bundle | via the LSP package | `textmate/Tin.tmbundle` |
| GitHub | Linguist entry + samples, not submitted yet | | `linguist/` |
| Anything else with tree-sitter | `tree-sitter-tin/` (grammar.js, src/parser.c, queries/) | | |

## VS Code
`ln -s "$PWD/vscode" ~/.vscode/extensions/tin-lang`, then reload. See `vscode/README.md`.

## Neovim
```lua
-- lazy.nvim
{ dir = '/path/to/tin/editors/nvim', build = './build.sh' }
```
`build.sh` compiles the parser into `nvim/parser/tin.so` (needs a C compiler). Highlighting starts on any `.tin` file;
`tin lsp` starts when `tin` is on your PATH (`vim.g.tin_lsp = false` turns it off, `vim.g.tin_cmd` picks another binary).
Checked with Neovim 0.11.5: the parser loads, `.tin` files get filetype `tin`, captures resolve (`guarded` →
`@keyword.guarded`, `250ms` → `@number`).

## Helix
Merge `helix/languages.toml` into `~/.config/helix/languages.toml` (set the grammar `path` to this repo's
`editors/tree-sitter-tin`), copy `helix/runtime/queries/tin` to `~/.config/helix/runtime/queries/tin`, then
`hx --grammar build`. `hx --health tin` should show the parser and all four query files with ✓ (checked with Helix 25.07.1).

## Zed
Command palette → *zed: install dev extension* → pick `editors/zed`. The grammar comes from this repo's
`editors/tree-sitter-tin` at `rev` in `zed/extension.toml`; for a local checkout, set `repository` to `file:///path/to/tin`.

## Sublime Text / TextMate 2
Copy `textmate/Tin.tmbundle` into `~/Library/Application Support/Sublime Text/Packages/Tin` (Sublime) or double-click it
(TextMate). For the language server, install Sublime's LSP package and add a client with `"command": ["tin", "lsp"]`,
`"selector": "source.tin"`.

## tree-sitter
```sh
cd editors/tree-sitter-tin && npm ci && npx tree-sitter test && npx tree-sitter parse ../../examples/01-hello.tin
```
New lines end statements as they do in the compiler; `src/scanner.c` makes that decision. Every `.tin` file in the
repo parses with 0 ERROR nodes, except the programs that are broken on purpose: the `*.fails.tin` ones
the Learn pages show, and `tests/diag/`
(`tests/tree-sitter.test.ts`).
