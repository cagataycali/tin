# The Tin Language Specification

Status: draft, derived from the reference compiler (`src/lexer.ts`, `src/parser.ts`,
`src/checker.ts`, `src/taint.ts`, `src/caps.ts`, `src/modules.ts`, `src/prelude.ts`).
Where this text and the compiler disagree, the compiler is the reference and this text has a bug.

`tests/spec.test.ts` checks the spec against the compiler on every `npm test`:

- every keyword, operator, unit suffix and word the parser treats specially is named here;
- every production of the parser is a nonterminal of the grammar in [chapter 2](02-grammar.md);
- every `tin` example compiles, and every `tin-error` example is refused with the message shown.

## Chapters

1. [Lexical structure](01-lexical.md): characters, comments, tokens, literals, line breaks
2. [Grammar](02-grammar.md): the complete syntax in EBNF
3. [Types](03-types.md): scalars, units, strings, arrays, tuples, records, sum types, generics, traits, function types
4. [Expressions and statements](04-expressions.md): evaluation, operators, control flow, patterns
5. [Declarations](05-declarations.md): functions, methods, types, traits, constants, tests
6. [Values and memory](06-values.md): copies, `inout`, ownership, `&`
7. [Agents, tools and approval](07-agents.md): `agent`, `tool fn`, `guarded`, `approve`, handlers, options
8. [Capabilities](08-capabilities.md): what a program can reach, `grants` on servers, fns and agents, `tin caps`
9. [Taint](09-taint.md): model output and request input, and where they may not go
10. [Concurrency](10-concurrency.md): `spawn`, `await`, tasks, structured scopes
11. [Modules and foreign code](11-modules.md): `import`, packages, `std/`, `import js`, `import py`, `import mcp`, `extern fn`
12. [Servers and robots](12-servers-robots.md): `server`, routes, WebSockets, `robot`
13. [The standard surface](13-std.md): the prelude and the `std/` modules
14. [Appendix: spellings from other languages](14-habits.md): the words the compiler answers with Tin's spelling

## Notation

Grammar rules use EBNF:

| Form | Meaning |
|---|---|
| `a ::= b` | `a` is defined as `b` |
| `"x"` | the token `x`, spelled exactly |
| `a b` | `a` then `b` |
| `a \| b` | `a` or `b` |
| `[ a ]` | `a`, optionally |
| `{ a }` | `a`, zero or more times |
| `( a )` | grouping |
| `NL` | a line break before the next token (see [1.6](01-lexical.md#16-line-breaks)) |
| `SAMELINE` | the next token is on the same line as the previous one |

Example code blocks marked `tin` are whole programs or libraries that compile. Blocks marked
`tin-error` are programs the compiler refuses; when the first line is `// error: ...`, the
compiler's message contains that text.

"Is an error" in this text means a compile-time error: the compiler reports it and produces no
program. "Panics" means a run-time stop with a message.
