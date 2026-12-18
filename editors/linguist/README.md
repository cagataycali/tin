# GitHub Linguist files for Tin

- `languages.yml`: the entry to add to linguist's `lib/linguist/languages.yml`. The colour is Solder heat (#ff7a1a).
- `samples/`: real programs from `examples/` for linguist's `samples/Tin/` (its classifier trains on them).
- Grammar: linguist pulls TextMate grammars from a public git repo, as a submodule under `vendor/grammars`. Use
  `editors/textmate/Tin.tmbundle` or `editors/vscode/syntaxes/tin.tmLanguage.json`, which both come from one source.

Linguist only adds a language that is already used in hundreds of public repositories, so that pull request waits.
