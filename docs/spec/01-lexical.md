# 1. Lexical structure

A Tin source file is UTF-8 text. The lexer (`src/lexer.ts`) turns it into a sequence of tokens of
eleven kinds: integer, float, duration, frequency, angle, string, char, identifier, keyword,
operator, and end of file.

## 1.1 Characters and white space

Space, tab and carriage return separate tokens and are otherwise ignored. A line feed separates
tokens too, but it is not a token: each token records whether a line break came before it. The
grammar uses that bit to end statements ([1.6](#16-line-breaks)).

Outside of strings, chars and comments, only ASCII is allowed. A letter from another script is an
error that says to put the text in a string; typographic quotes (“ ” ‘ ’) are an error with a fix to
straight quotes.

```tin-error
// error: unexpected character 'é'
fn main() {
  let é = 1
}
```

## 1.2 Comments

| Form | Meaning |
|---|---|
| `// text` | a line comment, to the end of the line |
| `/// text` | a doc comment: kept, and attached to the next token |
| `/* text */` | a block comment; it ends at the first `*/` (block comments do not nest) |

A block comment that spans lines counts as a line break. A doc comment documents the
declaration, parameter or field that follows it; on a `tool fn` the compiler turns it into the
tool's description for the model ([chapter 7](07-agents.md)).

```tin
/// Adds two numbers.
/// The model reads this line as the tool's description.
tool fn add(
  /// the first number
  a: int,
  /// the second number
  b: int,
): int => a + b   /* a block comment */ // and a line comment
```

## 1.3 Identifiers and keywords

```ebnf
identStart ::= "A".."Z" | "a".."z" | "_"
identChar  ::= identStart | "0".."9"
ident      ::= identStart { identChar }
```

These identifiers are reserved keywords and cannot name anything:

`fn` `let` `var` `type` `if` `else` `while` `for` `in` `match` `return` `break` `continue`
`true` `false` `spawn` `await` `tool` `agent`

Every other word is an identifier. Some identifiers are *contextual*: they mean something only in
one position, and name ordinary things everywhere else. The editor tooling (`src/analysis.ts`)
treats the most visible of them as keywords for highlighting and refuses them as rename targets:
`voice` `guarded` `approve` `on` `inout` `import` `test` `trait`. The full list of contextual
words, with the position where each is special:

| Word | Special when it is | Chapter |
|---|---|---|
| `import` | the first word of a declaration, followed by a string or by `js`, `py` or `mcp` | [11](11-modules.md) |
| `extern` | before `fn` at the top level, or in an `import` block | [11](11-modules.md) |
| `as` | after the path of a file import | [11](11-modules.md) |
| `guarded` | before `tool fn` or `fn` | [7](07-agents.md) |
| `approve` | before a call on the same line | [7](07-agents.md) |
| `trait` | before a name, at the top level | [5](05-declarations.md) |
| `resource` | before `type`, at the top level | [6](06-values.md) |
| `test` | before a string (or `.skip` / `.only` and a string), at the top level | [5](05-declarations.md) |
| `skip`, `only` | after `test.` | [5](05-declarations.md) |
| `server` | before a name, at the top level | [12](12-servers-robots.md) |
| `grants` | after a server's or an agent's name, or a fn's signature, before `[` | [8](08-capabilities.md) |
| `get`, `post`, `put`, `patch`, `delete`, `ws` | the first word of an entry in a server body | [12](12-servers-robots.md) |
| `agents`, `tools`, `telemetry` | field names in a server body | [12](12-servers-robots.md) |
| `open`, `message`, `close` | handler names in a `ws` block | [12](12-servers-robots.md) |
| `maxMessage`, `maxBuffered`, `onSlow`, `idle` | option names in a `ws` block | [12](12-servers-robots.md) |
| `robot` | before `Name =`, at the top level | [12](12-servers-robots.md) |
| `voice` | before `agent`, and as a field of a voice agent | [7](07-agents.md) |
| `on` | the first word of an entry in an agent body | [7](07-agents.md) |
| `model`, `system`, `tools`, `maxTurns`, `tokenBudget`, `code`, `restartAfter` | field names in an agent body | [7](07-agents.md) |
| `with` | after `.`, followed by `{` on the same line: `base.with { ... }` | [7](07-agents.md) |
| `inout` | at the start of a parameter's type | [6](06-values.md) |
| `loop` | followed by `{` on the same line | [4](04-expressions.md) |
| `span` | called with a block after the arguments: `span("name") { ... }` | [13](13-std.md) |
| `_` | as a pattern: the wildcard | [4](04-expressions.md) |

Names of types, variants, traits, agents, servers and robots start with an uppercase letter;
the compiler requires it for type, variant, trait, robot and server names. Values and functions
are conventionally lowercase.

## 1.4 Literals

### Integers

```ebnf
decimal ::= digit { digit | "_" }
hex     ::= ( "0x" | "0X" ) hexDigit { hexDigit | "_" }
```

Underscores separate digits and are ignored: `1_000_000`. An integer literal has type `int`
(32-bit, two's complement) unless the context expects an `i64`; a literal that does not fit the
type it gets is an error. `-2147483648` is written as a negative literal; `2147483648` alone does not
fit in `int`. A hex literal may be as large as `0x7fff_ffff_ffff_ffff`; there is no unsigned
integer type.

```tin
fn main() {
  let n = 1_000_000
  let mask = 0xff_ff
  let big: i64 = 9_000_000_000
  let least = -2147483648
  print("{n} {mask} {big} {least}")
}
```

```tin-error
// error: integer literal does not fit in int (32-bit)
fn main() {
  let n = 3000000000
}
```

### Floats

```ebnf
float    ::= decimal "." digit { digit | "_" } [ exponent ] | decimal exponent
exponent ::= ( "e" | "E" ) [ "+" | "-" ] digit { digit }
```

A float needs a digit after the dot: `1.5`, `0.25`, `1e9`, `2.5E-3`. `1.foo` is the integer `1` and
a field access. Floats are IEEE 754 binary64 (`float`).

### Units: durations, frequencies, angles

A number directly followed by a unit suffix is a literal of a unit type, not a number:

| Type | Suffixes | Stored as |
|---|---|---|
| `Duration` | `us` `ms` `s` `min` `h` | milliseconds |
| `Frequency` | `Hz` `kHz` `MHz` | hertz |
| `Angle` | `rad` `deg` | radians (`deg` multiplies by π/180 written out to 17 digits) |

The suffix must end the word: `2sec` and `5m` are errors. Units are distinct types, so
`250ms + 1` is an error ([chapter 3](03-types.md)).

```tin
fn main() {
  let wait = 1.5s + 250ms + 2min
  let tick = 135Hz
  let turn = 30deg + 0.5rad
  print("{wait} {tick} {turn}")
}
```

```tin-error
// error: unexpected 'm' after number
fn main() {
  let d = 5m
}
```

### Strings

A string is written in double quotes and may not span lines. The escapes are `\n`, `\t`, `\r`,
`\0`, `\\`, `\"`, `\{`, `\}` and `\u{hex}` (one Unicode scalar value, 1 to 6 hex digits, not a
surrogate). Any other backslash is an error.

`{expr}` inside a string is an *interpolation*: the expression is parsed as Tin and its value
shown in its place. A `:` outside any brackets or nested strings starts a *format spec*:

```ebnf
formatSpec ::= [ [ fill ] align ] [ "0" ] [ width ] [ "." precision ] [ fmtType ]
align      ::= "<" | ">" | "^"
fmtType    ::= "?" | "x" | "X" | "b"
```

`<` aligns left, `>` right, `^` centres, in `width` characters padded with `fill` (a space by
default); `0` pads a number with zeros; `.precision` gives the digits after the point of a float;
`?` shows a string quoted, `x`/`X` hex, `b` binary. The lexer also reads `e` (exponent notation),
but the checker refuses it as not supported yet. An empty `{}` is an error; write `\{` for a
literal brace.

```tin
fn main() {
  let x = 3.14159
  let name = "tin"
  print("{x:.2} [{42:>6}] [{7:04}] {255:x} {255:X} {5:b} {name:?} [{name:*^9}]")
  print("braces: \{ \} tab:\t done\u{21}")
}
```

A *raw string* starts with `r"` and ends at the next `"`; `r#"` ends at the next `"#`. A raw
string has no escapes and no interpolation, and may span lines.

```tin
fn main() {
  let path = r"C:\dir\{x}"
  let quoted = r#"she said "hi""#
  print(path)
  print(quoted)
}
```

### Chars

A char is one Unicode scalar value in single quotes: `'a'`, `'\n'`, `'\u{1F600}'`. The escapes are
`\n`, `\t`, `\r`, `\0`, `\\`, `\'`, `\"` and `\u{hex}`. More than one character in single
quotes is an error with a fix that turns it into a string.

## 1.5 Operators and punctuation

The lexer reads the longest operator at each position from this list:

`|>` `=>` `==` `!=` `<=` `>=` `&&` `||` `..` `+=` `-=` `*=` `/=`
`+` `-` `*` `/` `%` `<` `>` `=` `!` `&` `^` `(` `)` `{` `}` `[` `]`
`,` `:` `;` `.` `|` `?`

There is no `->`, `**`, `++`, `--`, `===`, `??` or `:=`; the parser recognises each of them and
answers with Tin's spelling ([chapter 14](14-habits.md)).

## 1.6 Line breaks

Tin has no required semicolons. A statement ends at a line break, at a `;`, or at the `}` that
closes its block. Anything else after a complete statement on the same line is an error, with a
fix that inserts `;` when the next token starts a statement.

```tin-error
// error: expected a new line or ';' after this statement
fn main() {
  let x = 1 let y = 2
}
```

Because a line break is significant, these constructs must keep their parts on one line
(`SAMELINE` in the grammar):

- a call's `(` and an index's `[` follow the callee on the same line; on the next line they start
  a new expression;
- a `-` at the start of a line starts a new statement (a negation), it does not continue the
  previous line's expression;
- the `{` of a record literal `Point { ... }`, of a variant's fields in a type declaration, of
  `loop {`, of `base.with {`, of an `import js "m" {` block, and of a robot's settings;
- the `[]` that makes an array type (`int[]`);
- `approve` and the call it approves;
- the `?` that propagates an error.

Other binary operators may continue an expression on the next line when they end the line
before it; a line that starts with an operator other than `-` continues the previous one.

```tin
fn total(xs: int[]): int {
  let sum = xs.reduce(0, (a, x) => a + x)
  return sum
    * 2
}
```
