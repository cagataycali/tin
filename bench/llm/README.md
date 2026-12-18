# Can a model write Tin?

100 small programs (`tasks_src.py` → `tasks.json`, 383 tests), each solved by a model in **Tin** and in
**Python**. Every task reads standard input and prints to standard output; expected outputs come from
running the Python reference solution in `tasks_src.py` (`python3 bench/llm/gen_tasks.py`), never typed by hand.

What is measured, per model and language:

- **pass@1**: the first program the model writes passes every test of the task.
- **pass after compiler feedback**: when a program fails to compile (`tin check` / `python3 -m py_compile`)
  or crashes at run time, the error text goes back to the model, up to 3 more rounds. Wrong output alone
  is never fed back (that would be test feedback, a different measurement).

What the model is told: for Tin, a snapshot of the published language and standard-library reference
(`context/tin.md`, from tin.ad/docs/ref/language and /ref/stdlib, dated in its first line) and nothing
else. For Python, nothing: models already know Python. That asymmetry is the point of the benchmark: it
measures how far published docs get a model that has never seen the language.

Run (Node ≥ 24 for `tin run`; keys from the environment, as for any Tin agent):

```sh
node bench/llm/run.mjs --models=bedrock:global.anthropic.claude-haiku-4-5-20251001-v1:0 --concurrency=4
node bench/llm/run.mjs --models=ollama:qwen3:4b --only=sum-two,rle --langs=tin
node bench/llm/report.mjs     # rebuilds RESULTS.md from results/*.json
```

Every task is solvable in Tin: `ref-tin/` holds a passing Tin program for all 100 (`node bench/llm/ref-solve.mjs --check`). They were written by a model with full test feedback (`ref-solve.mjs`), which is NOT the measurement — they only prove solvability.

Output is compared after trimming trailing whitespace at the end of the output.

Results: [RESULTS.md](RESULTS.md) (dated, generated from `results/`).

Known artifact: in the 2026-11-20T0431Z opus-5-5 run, Python `caesar` failed on an empty reply (0 output tokens), scored as a fail. Since then `run.mjs` retries an empty reply twice and records it as a model error; re-asked alone, the model passed.

## What the 2026-11-20 runs show (numbers: [RESULTS.md](RESULTS.md); each claim is one row or one table there)

1. **With the published docs alone, first-try Tin is rare for every model except the largest.** pass@1 was
   0–5/100 for haiku-4.5, qwen3-coder-30b, gpt-oss-120b, nova-pro and llama4-maverick, and 93/100 for opus-5-5.
   The same models wrote Python at 94–100/100.
2. **Compiler feedback recovers most of it for strong models.** Up to 3 rounds of `tin check` errors took
   gpt-oss-120b from 5 to 94, haiku-4.5 from 2 to 82 and opus-5-5 from 93 to 100. Weaker models recover less
   (nova-pro 0 → 12, llama4-maverick 3 → 53).
3. **Most first-try failures are about reading input, not about the problem.** For haiku-4.5, 62 of 98 failed
   first programs called `input()` with no prompt, and 18 used `?` inside `fn main`.
4. **An 8-line note on reading standard input ([context/io-note.md](context/io-note.md)) moves pass@1 a lot:**
   haiku-4.5 2 → 71, gpt-oss-120b 5 → 79, qwen3-coder-30b 1 → 40, llama4-maverick 3 → 26, nova-pro 0 → 9, opus-5-5 93 → 98
   (after feedback: llama4-maverick 53 → 72, nova-pro 12 → 40).
   That is a documentation fix the language reference can adopt; a zero-argument `input()` and `?` in `main`
   would remove the same failures in the language itself.
5. **Silent traps** (wrong output, no compiler error), from the failed programs:
   `for k, v in pairs` over an array of tuples binds the index and the tuple (Python unpacks the tuple);
   `s.charAt(i)` is a `string` while `s.chars()` gives `char`s; `sortBy` wants a bool "goes before" function.

Not measured here: speed, cost (output tokens are recorded per run), or any model without a key on this machine
(Gemini's key was rejected; the local tin-2b was not downloaded; local ollama models wait for an idle machine).
