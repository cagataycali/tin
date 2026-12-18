# 2. Grammar

This is the complete syntax of Tin, transcribed from the recursive-descent parser
(`src/parser.ts`). Each nonterminal named after a `Parser` method is the language that method
accepts; `tests/spec.test.ts` fails if a production of the parser has no rule here. Terminals
are in quotes; `ident`, `int`, `float`, `duration`, `frequency`, `angle`, `string` and `char` are
the tokens of [chapter 1](01-lexical.md). `NL` and `SAMELINE` are defined in
[the notation](00-index.md#notation).

The grammar describes what parses. The checker then refuses some parsed programs (wrong types,
a name defined twice, a guarded call that is not approved); later chapters give those rules.

## 2.1 Programs and declarations

```ebnf
program     ::= { decl { ";" } }

decl        ::= importDecl
              | "extern" fnDecl
              | fnDecl
              | typeDecl
              | traitDecl
              | testDecl
              | serverDecl
              | robotDecl
              | [ "voice" ] "agent" ident [ grantsClause ] agentBody
              | "let" ident [ ":" type ] "=" expr

importDecl  ::= "import" string [ "as" ident ]                  (* a Tin file or package; read by the CLI, see 11 *)
              | "import" ( "js" | "mcp" | "py" ) string [ SAMELINE externBlock ]
externBlock ::= "{" { ";" } { "extern" fnDecl { ";" } } "}"     (* required for py *)

testDecl    ::= "test" [ "." ( "skip" | "only" ) ] string block  (* the name has no {holes} *)
```

A top-level `var` is an error (top-level values are constants: `let`). Every declaration may be
preceded by `///` doc comments.

The file-import form `import "./util.tin"` is handled before parsing by the module bundler
(`src/modules.ts`): it must be a whole line, and the bundler replaces it with the imported files.
The parser itself refuses a file import ("importing Tin files needs the tin command line").

## 2.2 Functions, types and traits

```ebnf
fnDecl      ::= [ "guarded" ] [ "tool" ] "fn" ident [ "." ident ] [ typeParams ]
                "(" [ param { "," param } [ "," ] ] ")" [ ":" ( type | tupleType ) ] [ grantsClause ] fnBody
param       ::= ident ":" [ "inout" ] type [ "=" expr ]             (* a default: a constant, after every parameter without one *)
fnBody      ::= "=>" expr | block
              | (* nothing, for an extern fn *)

typeParams  ::= "<" typeParam { "," typeParam } ">"
typeParam   ::= ident [ ":" ident { "+" ident } ]                (* bounds: traits *)

typeDecl    ::= [ "resource" ] "type" ident [ typeParams ] "=" ( fields | variants )   (* a resource has fields *)
variants    ::= [ "|" ] variant { "|" variant }
variant     ::= ident [ SAMELINE fields | SAMELINE "(" type { "," type } [ "," ] ")" ]
fields      ::= "{" { fieldName ":" type ( "," | ";" | NL ) } "}"   (* the separator is optional before "}" *)
fieldName   ::= ident | keyword                                  (* a field may be named after a keyword *)

traitDecl   ::= "trait" ident "{" { ";" } { traitMethod { ";" } } "}"
traitMethod ::= "fn" ident "(" [ param { "," param } ] ")" [ ":" type ]   (* no body, no type parameters *)
```

`fn T.name(...)` declares a method: a function callable as `x.name(...)` on a value of type `T`
([chapter 5](05-declarations.md)). Type, variant and trait names start with an uppercase letter;
a type's parameters take no bounds; a trait takes no type parameters.

## 2.3 Types

```ebnf
type        ::= baseType { SAMELINE "[" "]" }
baseType    ::= "(" [ fnParam { "," fnParam } ] ")" "=>" type    (* function type *)
              | "(" type "," type { "," type } ")"               (* tuple type *)
              | "(" type ")"                                     (* grouping *)
              | ident [ "." Ident ] [ "<" type { "," type } ">" ] (* named type; mod.Type from an aliased import *)
fnParam     ::= [ ident ":" ] type                               (* a parameter name is allowed and ignored *)
tupleType   ::= "(" [ type { "," type } ] ")"                    (* a return type followed by "=>" body *)
```

`Ident` is an identifier that starts with an uppercase letter. `tupleType` exists so that
`fn pair(): (int, int) => (1, 2)` reads `(int, int)` as the return type and `=>` as the start of
the body, not as a function type.

## 2.4 Agents

```ebnf
agentBody   ::= "{" { agentEntry ( "," | ";" | NL ) } "}"        (* the separator is optional before "}" *)
agentEntry  ::= "on" ident [ "(" [ ident { "," ident } ] ")" ] ( "=>" expr | block )
              | "model" ":" expr
              | "system" ":" expr
              | "maxTurns" ":" expr
              | "tokenBudget" ":" expr                             (* text agents only *)
              | "code" ":" expr
              | "tools" ":" "[" [ toolRef { "," toolRef } ] "]"
              | "voice" ":" expr                                 (* voice agents only *)
              | "restartAfter" ":" expr                          (* voice agents only *)
              | agentOption ":" optValue                         (* not on voice agents *)
toolRef     ::= ident [ "." fieldName ]                          (* a tool fn, an agent, or mod.tool *)
optValue    ::= "{" { ( fieldName | string ) ":" optValue ( "," | NL ) } "}"
              | expr
```

`agentOption` is one of the names listed in [7.4](07-agents.md#74-options). In `tools`, a
`mod.name(...)` call is an error (a tool list names tools; it never holds a value).

## 2.5 Servers and robots

```ebnf
serverDecl  ::= "server" ident [ grantsClause ] "{" { ";" } { serverEntry { ";" } } "}"
grantsClause ::= "grants" "[" [ grant { "," grant } ] "]"   (* on a server, a fn or an agent: 8.6, 8.7 *)
grant       ::= ident { "." ident } [ "(" ( int | string { "," string } ) ")" ]   (* plain strings, no {interpolation} *)
serverEntry ::= method path [ "(" [ ident ] ")" ] [ ":" type ] ( "=>" expr | block )
              | "ws" path ( wsHandlers | "=" ident )
              | "agents" ":" nameList
              | "tools" ":" nameList
              | "telemetry" ":" optValue
method      ::= "get" | "post" | "put" | "patch" | "delete"
path        ::= string                                           (* plain, starts with "/"; :name and a final *name *)
nameList    ::= "[" [ ident { "," ident } ] "]"

wsHandlers  ::= "{" { ";" } { wsEntry { ";" } } "}"
wsEntry     ::= ( "maxMessage" | "maxBuffered" ) ":" int
              | "onSlow" ":" ( "drop" | "close" )
              | "idle" ":" duration
              | "open" "(" ident ")" [ ":" type ] ( "=>" expr | block )
              | "message" "(" ident "," ident [ "," ident ":" "inout" type ] ")" ( "=>" expr | block )
              | "close" "(" ident "," ident "," ident [ "," ident ":" type ] ")" ( "=>" expr | block )

robotDecl   ::= "robot" Ident "=" ident [ SAMELINE "{" { fieldName ":" expr ( "," | NL ) } "}" ]
```

## 2.6 Statements and blocks

```ebnf
block       ::= "{" { stmt { ";" } } "}"
stmt        ::= ( "let" | "var" ) ident [ ":" type ] "=" expr END
              | ( "let" | "var" ) "(" ident "," ident { "," ident } ")" "=" expr END
              | expr [ assignOp expr ] END
assignOp    ::= "=" | "+=" | "-=" | "*=" | "/="
END         ::= NL | ";" | (* before "}" *) | (* end of file *)
```

A variable must be initialised. `fn` inside a block is an error (use a lambda). `x op= y` means
`x = x op y`.

## 2.7 Expressions

Binary operators, loosest first. All are left-associative.

| Level | Operators |
|---|---|
| 1 | `\|>` |
| 2 | `\|\|` |
| 3 | `&&` |
| 4 | `==` `!=` `<` `>` `<=` `>=` |
| 5 | `\|` |
| 6 | `^` |
| 7 | `&` |
| 8 | `+` `-` |
| 9 | `*` `/` `%` |

Unlike C, the bitwise operators bind tighter than comparisons: `flags & MASK == MASK` is
`(flags & MASK) == MASK`. Comparisons are not chained by the parser: `a < b < c` parses as
`(a < b) < c`, which the checker refuses: both sides of `<` must have the same type, and `a < b` is a `bool`.

```ebnf
expr        ::= binary
binary      ::= unary { binop unary }                            (* by the table above; "-" not at line start *)
unary       ::= ( "-" | "!" | "&" | "await" | "spawn" ) unary
              | postfix
postfix     ::= primary { SAMELINE "(" callArgs ")" [ SAMELINE block ]   (* call; block only after span(...) *)
                        | SAMELINE "[" expr "]"                  (* index *)
                        | "." ( int | fieldName ) [ SAMELINE agentBody ]  (* field, method, tuple item; agentBody only after .with *)
                        | SAMELINE "?" }                         (* propagate None / Err *)
callArgs    ::= [ arg { "," arg } [ "," ] ]
arg         ::= [ ident ":" ] expr                                  (* a name: the parameter it fills, in order *)
primary     ::= int | float | duration | frequency | angle | char | string
              | "true" | "false"
              | ident
              | ident "=>" expr                                  (* one-parameter lambda *)
              | "(" [ lambdaParam { "," lambdaParam } ] ")" "=>" expr
              | "(" expr ")"
              | "(" expr "," [ expr { "," expr } ] [ "," ] ")"   (* tuple *)
              | "[" [ expr { "," expr } [ "," ] ] "]"            (* array *)
              | [ ident "." ] Ident SAMELINE "{" [ fieldInit { "," fieldInit } [ "," ] ] "}"   (* record or variant value *)
              | block
              | ifExpr
              | matchExpr
              | "while" head block
              | "loop" SAMELINE block
              | "for" forBinding "in" binary [ ".." binary ] block
              | "return" [ expr ]                                (* the value must start on the same line *)
              | "break" | "continue"
              | "approve" SAMELINE postfix                       (* the postfix must be a call to a named fn: f(x), or m.f(x) of a module m *)
              | "agent" agentBody                                (* an anonymous agent value *)
lambdaParam ::= ident [ ":" type ]
fieldInit   ::= fieldName [ ":" expr ]                           (* { x } is { x: x } *)
forBinding  ::= ident [ "," ( ident | names ) ] | names
names       ::= "(" ident "," ident { "," ident } ")"

ifExpr      ::= "if" head block [ "else" ( ifExpr | block ) ]
matchExpr   ::= "match" head "{" { arm ( "," | NL ) } "}"        (* the separator is optional before "}" *)
arm         ::= pattern { "|" pattern } [ "if" guardExpr ] "=>" expr [ SAMELINE assignOp expr ]
guardExpr   ::= expr                                             (* outside brackets, ident "=>" ends the guard: no lambda *)
head        ::= expr                                             (* with no record literal outside parentheses *)
```

In a `head` (the condition of `if`, `while`, the subject of `match`, the range of `for`) a `{`
starts the body, so a record literal there must be parenthesised:

```tin-error
// error: needs parentheses
type P = { x: int }
fn main() {
  if P { x: 1 } == P { x: 1 } { print("same") }
}
```

```tin
type P = { x: int }
fn main() {
  if (P { x: 1 }) == (P { x: 1 }) { print("same") }
}
```

An arm's body may be an assignment on the same line: `Some(v) => total += v`. Every alternative
of an or-pattern (`A | B`) must bind the same names. `for i, x in xs` gives the index and the
item and needs an array, not a range.

## 2.8 Patterns

```ebnf
pattern     ::= "_"                                              (* wildcard *)
              | ident                                            (* lowercase: binds a name *)
              | [ "-" ] int | char | string | "true" | "false"   (* literals; a string has no {holes} *)
              | "(" pattern ")"
              | "(" pattern "," pattern { "," pattern } [ "," ] ")"   (* tuple *)
              | Ident [ "(" [ pattern { "," pattern } ] ")"      (* variant, by position *)
                      | "{" [ fieldPat { "," fieldPat } ] "}" ]  (* variant, by field *)
fieldPat    ::= fieldName [ ":" pattern ]                        (* { r } binds r *)
```

## 2.9 Everything at once

```tin
/// A shape.
type Shape = Circle { r: float } | Square(float)

trait Area { fn area(s: Self): float }

fn Shape.area(s: Shape): float => match s {
  Circle { r } => 3.14159 * r * r
  Square(side) => side * side
}

fn total<T: Area>(xs: T[]): float {
  var sum = 0.0
  for x in xs { sum += x.area() }
  return sum
}

test "a unit square" {
  assert(Square(1.0).area() == 1.0)
}

fn main() {
  let shapes = [Circle { r: 1.0 }, Square(2.0)]
  let (a, b) = (1, 2)
  let big = shapes |> total
  for i, s in shapes { print("{i}: {s.area():.2}") }
  var n = 0
  loop {
    n += 1
    if n >= 3 { break }
  }
  print("{big:.2} {a + b} {n}")
}
```
