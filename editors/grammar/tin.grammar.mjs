// The one source of truth for how Tin is highlighted. Plain data, no dependencies.
//
// scripts/gen-grammar.mjs turns it into the TextMate grammar (VS Code, Shiki, Sublime, GitHub Linguist), the
// tree-sitter highlight queries, and the Zed/Helix/Neovim configs; docs/src/lib/highlight.ts reads it directly to
// highlight every code block on tin.ad and the docs at build time (and the playground as you type).
// tests/grammar.test.ts pins it to the compiler: the hard keywords must equal src/lexer.ts KEYWORDS and the units must
// equal the lexer's unit tables, so the colours can never disagree with what the compiler accepts.
//
// Every regex here is written in the subset JavaScript and Oniguruma (TextMate) agree on: no lookbehind, no named groups.

/** The lexer's keywords (src/lexer.ts KEYWORDS), grouped by what they do. */
export const keywords = {
  control: ['if', 'else', 'while', 'for', 'in', 'match', 'return', 'break', 'continue'],
  declaration: ['fn', 'let', 'var', 'type', 'tool', 'agent'],
  concurrency: ['spawn', 'await'],
  boolean: ['true', 'false'],
}

/** Words that are keywords only in one place (the parser reads them as names elsewhere). `after` is the lookahead. */
export const contextual = [
  { word: 'import', after: '(?=\\s+(?:"|(?:js|mcp|py)\\s+"))', cls: 'keyword.declaration' },
  { word: 'js', after: '(?=\\s+")', before: 'import', cls: 'keyword.modifier' },
  { word: 'mcp', after: '(?=\\s+")', before: 'import', cls: 'keyword.modifier' },
  { word: 'py', after: '(?=\\s+")', before: 'import', cls: 'keyword.modifier' },
  // import "./arm.tin" as arm (src/modules.ts)
  { word: 'as', after: '(?=[ \\t]+[A-Za-z_][A-Za-z0-9_]*[ \\t]*$)', cls: 'keyword.modifier' },
  { word: 'extern', after: '(?=\\s+fn\\b)', cls: 'keyword.modifier' },
  { word: 'guarded', after: '(?=\\s+(?:tool|fn)\\b)', cls: 'keyword.guarded' },
  { word: 'approve', after: '(?=\\s+[A-Za-z_(])', cls: 'keyword.guarded' },
  { word: 'trait', after: '(?=\\s+[A-Za-z_])', cls: 'keyword.declaration' },
  { word: 'test', after: '(?=(?:\\.(?:skip|only))?\\s+")', cls: 'keyword.declaration' },
  { word: 'server', after: '(?=\\s+[A-Za-z_])', cls: 'keyword.declaration' },
  { word: 'robot', after: '(?=\\s+[A-Za-z_][A-Za-z0-9_]*\\s*=)', cls: 'keyword.declaration' },
  { word: 'voice', after: '(?=\\s+agent\\b)', cls: 'keyword.modifier' },
  { word: 'grants', after: '(?=\\s*\\[)', cls: 'keyword.modifier' },
  { word: 'inout', after: '(?=\\s+[A-Za-z_])', cls: 'keyword.modifier' },
  { word: 'resource', after: '(?=\\s+type\\b)', cls: 'keyword.modifier' },
  { word: 'loop', after: '(?=\\s*\\{)', cls: 'keyword.control' },
  { word: 'on', after: '(?=\\s+[A-Za-z_][A-Za-z0-9_]*\\s*(?:\\(|=>|\\{))', cls: 'keyword.control' },
  // routes inside a server: get "/hello/:name" (req) => ..., ws "/chat" ...
  ...['get', 'post', 'put', 'patch', 'delete', 'ws'].map((word) => ({ word, after: '(?=\\s+"/)', cls: 'keyword.route' })),
]

/** Number literal suffixes, longest first where one is a prefix of another (lexer: DURATION/FREQUENCY/ANGLE_UNITS). */
export const units = {
  duration: ['us', 'ms', 'min', 's', 'h'],
  frequency: ['Hz', 'kHz', 'MHz'],
  angle: ['rad', 'deg'],
}

export const builtinTypes = ['int', 'i64', 'float', 'bool', 'string', 'char', 'void', 'Duration', 'Frequency', 'Angle', 'Agent', 'Self']
export const constructors = ['Some', 'None', 'Ok', 'Err']

/** Every token class, with its TextMate scope, tree-sitter capture, web class (one letter, bytes matter on tin.ad) and
 *  LSP semantic token type. `web: ''` means it is printed unstyled. */
export const classes = {
  'comment.doc': { scope: 'comment.line.documentation.tin', capture: 'comment.documentation', web: 'd' },
  'comment.line': { scope: 'comment.line.double-slash.tin', capture: 'comment', web: 'c' },
  'comment.block': { scope: 'comment.block.tin', capture: 'comment', web: 'c' },
  string: { scope: 'string.quoted.double.tin', capture: 'string', web: 's' },
  'string.raw': { scope: 'string.quoted.raw.tin', capture: 'string', web: 's' },
  'string.escape': { scope: 'constant.character.escape.tin', capture: 'string.escape', web: 'x' },
  'string.interpolation': { scope: 'punctuation.section.interpolation.tin', capture: 'punctuation.special', web: 'i' },
  char: { scope: 'string.quoted.single.tin', capture: 'character', web: 's' },
  number: { scope: 'constant.numeric.tin', capture: 'number', web: 'n' },
  'number.unit': { scope: 'constant.numeric.unit.tin', capture: 'number', web: 'u' },
  'keyword.control': { scope: 'keyword.control.tin', capture: 'keyword', web: 'k' },
  'keyword.declaration': { scope: 'storage.type.tin', capture: 'keyword', web: 'k' },
  'keyword.concurrency': { scope: 'keyword.control.concurrency.tin', capture: 'keyword', web: 'k' },
  'keyword.modifier': { scope: 'storage.modifier.tin', capture: 'keyword.modifier', web: 'k' },
  'keyword.guarded': { scope: 'storage.modifier.guarded.tin', capture: 'keyword.guarded', web: 'g' },
  'keyword.route': { scope: 'keyword.other.route.tin', capture: 'keyword', web: 'k' },
  boolean: { scope: 'constant.language.boolean.tin', capture: 'boolean', web: 'l' },
  constructor: { scope: 'support.function.constructor.tin', capture: 'constructor', web: 'l' },
  'type.builtin': { scope: 'support.type.primitive.tin', capture: 'type.builtin', web: 't' },
  type: { scope: 'entity.name.type.tin', capture: 'type', web: 't' },
  'function.declaration': { scope: 'entity.name.function.tin', capture: 'function', web: 'f' },
  'function.call': { scope: 'entity.name.function.call.tin', capture: 'function.call', web: '' },
  property: { scope: 'variable.other.property.tin', capture: 'property', web: 'm' },
  operator: { scope: 'keyword.operator.tin', capture: 'operator', web: '' },
}

/** Operators, longest first (lexer OPS). */
export const operators = ['|>', '=>', '==', '!=', '<=', '>=', '&&', '||', '..', '+=', '-=', '*=', '/=', '+', '-', '*', '/', '%', '<', '>', '=', '!', '&', '^', '?', '|']

const ident = '[A-Za-z_][A-Za-z0-9_]*'
const words = (ws) => `\\b(?:${ws.join('|')})\\b`
const unitAlt = () => [...units.duration, ...units.frequency, ...units.angle].sort((a, b) => b.length - a.length).join('|')

/** The token rules in priority order. Strings, chars and block comments are scanned (they nest); everything else is one
 *  regex. A rule with `groups` colours its capture groups (1-based, in order); otherwise the whole match gets `cls`. */
export function rules() {
  return [
    { name: 'doc', match: '///[^\\n]*', cls: 'comment.doc' },
    { name: 'line-comment', match: '//[^\\n]*', cls: 'comment.line' },
    { name: 'number', match: `\\b(0[xX][0-9a-fA-F_]+|\\d[\\d_]*(?:\\.\\d[\\d_]*)?(?:[eE][-+]?\\d+)?)(${unitAlt()})?\\b`, groups: ['number', 'number.unit'] },
    { name: 'fn-decl', match: `\\b(fn)\\s+(?:(${ident})(\\.))?(${ident})`, groups: ['keyword.declaration', 'type', null, 'function.declaration'] },
    { name: 'type-decl', match: `\\b(type|agent|trait|server)\\s+(${ident})`, groups: ['keyword.declaration', 'type'] },
    ...contextual.map((c) => ({
      name: `ctx-${c.word}`,
      match: c.before ? `\\b(${c.before})\\s+(${c.word})\\b${c.after}` : `\\b(${c.word})\\b${c.after}`,
      groups: c.before ? [contextual.find((x) => x.word === c.before).cls, c.cls] : [c.cls],
    })),
    { name: 'keyword-control', match: words(keywords.control), cls: 'keyword.control' },
    { name: 'keyword-declaration', match: words(keywords.declaration), cls: 'keyword.declaration' },
    { name: 'keyword-concurrency', match: words(keywords.concurrency), cls: 'keyword.concurrency' },
    { name: 'boolean', match: words(keywords.boolean), cls: 'boolean' },
    { name: 'constructor', match: words(constructors), cls: 'constructor' },
    { name: 'type-builtin', match: words(builtinTypes), cls: 'type.builtin' },
    { name: 'type', match: '\\b[A-Z][A-Za-z0-9_]*\\b', cls: 'type' },
    // a field or option at the start of a line: `model: "..."`, `x: float` (not `::`)
    { name: 'property', match: `^\\s*(${ident})(?=\\s*:(?!:))`, groups: ['property'] },
    { name: 'call', match: `\\b([a-z_][A-Za-z0-9_]*)(?=\\s*\\()`, groups: ['function.call'] },
    { name: 'operator', match: operators.map((o) => o.replace(/[|.*+?^$()[\]{}\\/]/g, '\\$&')).join('|'), cls: 'operator' },
  ]
}

/** The scanned rules, for generators that need begin/end (TextMate). */
export const scanned = {
  blockComment: { begin: '/\\*', end: '\\*/', cls: 'comment.block' },
  rawHash: { begin: '\\br#"', end: '"#', cls: 'string.raw' },
  raw: { begin: '\\br"', end: '"', cls: 'string.raw' },
  string: { begin: '(?:\\bf(?="))?"', end: '"', cls: 'string', escape: '\\\\(?:u\\{[0-9a-fA-F]+\\}|.)', hole: { begin: '\\{', end: '\\}' } },
  char: { match: "'(?:\\\\(?:u\\{[0-9a-fA-F]+\\}|.)|[^'\\\\\\n])'", cls: 'char' },
}

export const fileTypes = ['tin']
export const scopeName = 'source.tin'
