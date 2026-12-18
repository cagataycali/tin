# Tin for VS Code

- **Highlighting** for `.tin` files, including `tool fn`, `guarded`, agents, `inout` and durations.
- **Problems as you type**, with the compiler's notes. When the compiler suggests a fix
  (`unknown type 'Int'` → `use int`), it's one click in the lightbulb menu.
- **Hover** shows the inferred type (`let p: Point`) or the signature, with its `///` doc.
- **Go to Definition**, **Find All References**, **Rename Symbol**, **completion** (after `x.`:
  the fields and methods of x's type) and the **Outline**.
- **Format Document** runs `tin fmt`.
- **▶ Run / ▶ Run tests** above `fn main` and each `test` block, plus the commands *Tin: Run File*,
  *Tin: Run Tests in File* and *Tin: Show What Each Agent Can Reach* (`tin caps`), in a terminal.
- Brackets, comment toggling, `///` continuation and snippets (`main`, `tool`, `guarded`,
  `agent`, `match`).

All of that comes from `tin lsp`, the language server in the Tin CLI, which runs the real parser
and checker, so the editor and the terminal always agree. The extension has no npm dependencies:
`lib.js` holds a small LSP client. *Tin: Restart Language Server* restarts it. Other editors can
run `tin lsp` directly (see the CLI reference).

## Install from this folder

Nothing is published. Link the folder into VS Code's extensions and reload:

```sh
ln -s "$PWD" ~/.vscode/extensions/tin-lang     # run inside editors/vscode
```

The extension runs the repo's own `bin/tin` with `node` from your PATH (Node 24+). Change that
with the `tin.nodePath` and `tin.cliPath` settings.

The grammar (`syntaxes/tin.tmLanguage.json`) is plain TextMate, so it also works in Sublime
Text, Shiki and other TextMate-based highlighters. `npm test` checks it against the lexer and
tests `lib.js` and drives `extension.js` against a stand-in `vscode` module.
