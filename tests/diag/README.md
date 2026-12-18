# tests/diag — every diagnostic, triggered

One small broken program per diagnostic (`*.tin`, compile errors) and per run-time panic (`runtime/*.tin`).

- `node scripts/diag-audit.mjs` — each compile error through `tin check --json`: **ok** when it says why or how to
  fix it (a note or a fix), **WEAK** when it only says what. `--tinc <bin>` also checks tinc prints the same text and
  the same `--json` (fix spans included).
- `node scripts/diag-fix-eval.mjs --model=<model> [--tin=<other bin/tin>]` — a model gets the broken program and the
  compiler's error text only (no Tin documentation) and must reply with a program `tin check` accepts, keeping at
  least 60% of it. `--tin` takes the error text from another checkout, for a before/after comparison.

## Results, 2026-11-20 (Mac mini, darwin arm64)

| | before the error-message pass | after |
|---|---|---|
| diag-audit: diagnostics with a why or a fix | 39 of 65 | 76 of 77 |
| tinc identical to tin (stderr + --json) | not tested before | 77 of 77 |
| claude-haiku-4.5 (Bedrock) fixes from the error alone | 67 of 77 | 75 of 77 |
| qwen3:1.7b (Ollama, local; tin-2b size) fixes from the error alone | 40 of 77 | 57 of 77 |

The two programs haiku still does not fix: `inout-missing-amp` (it changes the parameter it made plain) and
`lex-empty-interp` (it escapes the braces twice). Haiku: two runs each, same counts (the second on the corpus as reformatted one statement per line). qwen3:1.7b: one run each on the reformatted corpus; small-model replies vary between runs.
