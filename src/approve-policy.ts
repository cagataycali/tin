// Who approves a guarded tool call when tin runs a program (tin run, tin repl, tin mcp), the same rules as the
// WASI/native shim (wasi-shim/src/lib.rs tin_approve_call):
//   --yes                    everything (tin run / repl / mcp only)
//   TIN_APPROVE=all|none|a,b the tools that may run, decided without asking
//   stdin is a terminal      a person, with `allow tool(input)? [y/N]` on stderr
//   otherwise                no, and a line on stderr that says why and how to approve: a pipe or a file is not a
//                            person, and piped text may come from anywhere (a model's output included), so it is never
//                            read as an answer (`printf 'y\n' | tin run` used to deny without a word)

/** TIN_APPROVE's decision for this tool, or undefined when it is not set. */
export function approvePolicy(policy: string | undefined, tool: string): boolean | undefined {
  if (policy === undefined) return undefined
  if (policy === 'all') return true
  return policy.split(',').some((n) => n.trim() === tool)
}

/** What is written to stderr when a call is denied because there is no one to ask. */
export const noTerminal = (tool: string) =>
  `\ndenied ${tool}: nobody to ask (stdin is not a terminal); to approve it without asking, set TIN_APPROVE=${tool} (or TIN_APPROVE=all; tin run also takes --yes)\n`

/**
 * Text of an approval question as it may be put on a screen: the characters JSON.stringify leaves raw that can move or
 * hide what is read (DEL and the C1 controls, bidirectional controls, line and paragraph separators) as \uXXXX, so
 * what a person reads is what runs. The WASI/native shim writes the same (wasi-shim/src/lib.rs write_shown).
 */
export const shownText = (text: string): string => text.replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))

const turns = new WeakMap<object, Promise<unknown>>()

/**
 * One question at a time for \`who\` (an approver, a terminal): \`ask\` runs when the question before it has been
 * answered, so an answer can only be about the question in front of the person. Runs at once, and stays synchronous,
 * when nothing is waiting. A question that fails does not hold up the ones behind it.
 */
export function inTurn<T>(who: object, ask: () => T | Promise<T>): T | Promise<T> {
  const before = turns.get(who)
  const answer = before ? before.then(ask) : ask()
  if (typeof (answer as { then?: unknown } | null | undefined)?.then === 'function') {
    const over = () => {
      if (turns.get(who) === after) turns.delete(who)
    }
    const after: Promise<void> = (answer as Promise<T>).then(over, over)
    turns.set(who, after)
  }
  return answer
}
