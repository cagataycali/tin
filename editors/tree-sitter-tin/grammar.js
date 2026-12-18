/**
 * @file tree-sitter grammar for Tin (https://tin.ad)
 * @license UNLICENSED
 *
 * Structure mirrors src/parser.ts. Keyword, unit and contextual-keyword lists are shared with every other highlighter
 * through editors/grammar/tin.grammar.mjs; tests/tree-sitter.test.ts checks this file names each of them.
 *
 * Tin has no semicolons: a statement ends at a new line unless the next line starts with something that can only
 * continue it (`.method`, `|>`, `else`, a binary operator other than `-`). src/scanner.c decides that, like the lexer's
 * `nl` flag; anywhere a new line can't end anything (inside `( )`, `[ ]`, a struct literal) it is plain whitespace.
 */

/* eslint-disable no-undef */
const PREC = {
  pipe: 1, or: 2, and: 3, compare: 4, bitor: 5, bitxor: 6, bitand: 7, add: 8, mul: 9,
  unary: 10, postfix: 11, lambda: -1, assign: -2,
}

const UNITS = ['us', 'ms', 'min', 's', 'h', 'Hz', 'kHz', 'MHz', 'rad', 'deg']

const commaSep = (rule) => optional(seq(rule, repeat(seq(',', rule)), optional(',')))
const commaSep1 = (rule) => seq(rule, repeat(seq(',', rule)), optional(','))
/** Items with at least one separator between two of them; separators may also lead and trail. */
const lines = (item, sep) => seq(repeat(sep), optional(seq(item, repeat(seq(repeat1(sep), item)), repeat(sep))))

module.exports = grammar({
  name: 'tin',

  word: $ => $.identifier,

  externals: $ => [$._terminator, $._error_sentinel],

  extras: $ => [/\s/, $.comment, $.doc_comment, $.block_comment],

  supertypes: $ => [$._declaration],

  conflicts: $ => [
    [$.option_object, $.block],
    [$.call_expression],
    [$.tuple_type, $.function_type],
    // `if P {` : a struct literal or the condition then the block (the parser says: the block, `noStruct`)
    [$._primary, $.struct_literal],
    [$.agent_field, $.option_object],
    [$._primary, $.lambda],
    [$.parameter_list_lambda, $._primary],
    [$.tuple_expression, $.parameter_list_lambda],
    [$._type, $.function_type],
  ],

  rules: {
    source_file: $ => lines($._declaration, choice(';', $._terminator)),

    // ── declarations ─────────────────────────────────────────────────────
    _declaration: $ => choice(
      $.function_declaration, $.type_declaration, $.trait_declaration, $.agent_declaration, $.server_declaration,
      $.robot_declaration, $.test_declaration, $.import_declaration, $.const_declaration,
    ),

    function_declaration: $ => seq(
      optional(field('extern', 'extern')),
      optional(field('guarded', 'guarded')),
      optional(field('tool', 'tool')),
      'fn',
      optional(seq(field('receiver', choice($.type_identifier, $.identifier)), '.')),
      field('name', choice($.identifier, $.type_identifier)),
      optional($.type_parameters),
      field('parameters', $.parameters),
      optional(seq(':', field('return_type', $._type))),
      optional($.grants),
      optional(field('body', choice($.block, seq('=>', $._expression)))),
    ),

    type_parameters: $ => seq('<', commaSep1(seq($.type_identifier, optional(seq(':', $.type_identifier, repeat(seq('+', $.type_identifier)))))), '>'),

    parameters: $ => seq('(', commaSep($.parameter), ')'),
    parameter: $ => seq(field('name', $.identifier), ':', optional('inout'), field('type', $._type), optional(seq('=', field('default', $._expression)))),

    type_declaration: $ => seq(
      optional('resource'), 'type', field('name', $.type_identifier), optional($.type_parameters), '=',
      field('body', choice($.field_declarations, $.variant_list)),
    ),
    field_declarations: $ => seq('{', lines($.field_declaration, choice(',', ';', $._terminator)), '}'),
    field_declaration: $ => seq(field('name', $._field_name), ':', field('type', $._type)),
    variant_list: $ => seq(optional('|'), $.variant, repeat(seq('|', $.variant))),
    variant: $ => seq(
      field('name', $.type_identifier),
      optional(choice($.field_declarations, seq('(', commaSep($._type), ')'))),
    ),

    trait_declaration: $ => seq('trait', field('name', $.type_identifier), '{', lines($.trait_method, choice(';', $._terminator)), '}'),
    trait_method: $ => seq('fn', field('name', $.identifier), field('parameters', $.parameters), optional(seq(':', field('return_type', $._type)))),

    agent_declaration: $ => seq(optional('voice'), 'agent', field('name', choice($.type_identifier, $.identifier)), optional($.grants), field('body', $.agent_body)),
    agent_body: $ => seq('{', lines(choice($.agent_field, $.agent_handler), choice(',', ';', $._terminator)), '}'),
    agent_field: $ => seq(field('key', $._field_name), ':', field('value', choice($._expression, $.option_object))),
    agent_handler: $ => seq(
      'on', field('event', $.identifier),
      optional(seq('(', commaSep($.identifier), ')')),
      field('body', choice(seq('=>', $._expression), $.block)),
    ),
    option_object: $ => seq('{', lines($.option_entry, choice(',', $._terminator)), '}'),
    option_entry: $ => seq(field('key', choice($._field_name, $.string)), ':', field('value', choice($._expression, $.option_object))),

    server_declaration: $ => seq(
      'server', field('name', choice($.type_identifier, $.identifier)),
      optional($.grants),
      '{', lines(choice($.route, $.ws_route, $.agent_field), choice(';', $._terminator)), '}',
    ),
    grants: $ => seq('grants', '[', commaSep($.grant), ']'),
    grant: $ => seq($.identifier, repeat(seq('.', $.identifier)), optional(seq('(', choice($.integer, commaSep1($.string)), ')'))),
    route: $ => seq(
      field('method', choice('get', 'post', 'put', 'patch', 'delete')),
      field('path', $.string),
      optional(seq('(', commaSep($.identifier), ')')),
      optional(seq(':', field('return_type', $._type))),
      field('body', choice(seq('=>', $._expression), $.block)),
    ),
    // ws "/p" = Agent, or ws "/p" { maxMessage: 4096  open(c): T => ..  message(c, m, s: inout T) {..}  close(..) {..} }
    ws_route: $ => seq('ws', field('path', $.string), choice(
      seq('=', field('agent', choice($.type_identifier, $.identifier))),
      field('body', $.ws_block),
    )),
    ws_block: $ => seq('{', lines(choice($.agent_field, $.ws_handler), choice(',', ';', $._terminator)), '}'),
    ws_handler: $ => seq(
      field('event', $.identifier), '(', commaSep($.ws_parameter), ')',
      optional(seq(':', field('return_type', $._type))),
      field('body', choice(seq('=>', $._expression), $.block)),
    ),
    ws_parameter: $ => seq(field('name', $.identifier), optional(seq(':', optional('inout'), field('type', $._type)))),

    robot_declaration: $ => seq(
      'robot', field('name', choice($.type_identifier, $.identifier)), '=', field('model', $.identifier),
      optional(seq('{', lines($.agent_field, choice(',', $._terminator)), '}')),
    ),

    // test "x" { }, test.skip "x" { } (type-checked, not run), test.only "x" { } (src/parser.ts)
    test_declaration: $ => seq('test', optional(seq(token.immediate('.'), field('mode', alias(choice('skip', 'only'), $.test_mode)))), field('name', $.string), field('body', $.block)),

    import_declaration: $ => seq(
      'import', optional(field('lang', choice('js', 'mcp', 'py'))), field('source', $.string),
      optional(seq('as', field('alias', $.identifier))),
      optional(seq('{', lines($.function_declaration, choice(';', $._terminator)), '}')),
    ),

    const_declaration: $ => seq('let', field('name', choice($.identifier, $.type_identifier)), optional(seq(':', field('type', $._type))), '=', field('value', $._expression)),

    // ── types ────────────────────────────────────────────────────────────
    _type: $ => choice($.generic_type, $.array_type, $.function_type, $.tuple_type, $._simple_type),
    _simple_type: $ => choice(alias($.identifier, $.primitive_type), $.type_identifier, $.scoped_type),
    scoped_type: $ => seq($.identifier, '.', $.type_identifier),
    generic_type: $ => prec(1, seq($._simple_type, '<', commaSep1($._type), '>')),
    array_type: $ => prec(2, seq($._type, '[', ']')),
    tuple_type: $ => seq('(', commaSep($._type_item), ')'),
    function_type: $ => prec.right(seq('(', commaSep($._type_item), ')', '=>', $._type)),
    _type_item: $ => choice($._type, seq($.identifier, ':', $._type)),

    // ── statements ───────────────────────────────────────────────────────
    block: $ => seq('{', lines($._statement, choice(';', $._terminator)), '}'),

    _statement: $ => choice($.let_statement, $.assignment, $.expression_statement),

    let_statement: $ => seq(
      choice('let', 'var'),
      field('pattern', choice($.identifier, $.type_identifier, seq('(', commaSep1($.identifier), ')'))),
      optional(seq(':', field('type', $._type))),
      '=', field('value', $._expression),
    ),
    assignment: $ => prec(PREC.assign, seq(field('left', $._expression), field('operator', choice('=', '+=', '-=', '*=', '/=')), field('right', $._expression))),
    expression_statement: $ => $._expression,

    // ── expressions ──────────────────────────────────────────────────────
    _expression: $ => choice(
      $._primary, $.binary_expression, $.unary_expression, $.lambda,
      $.if_expression, $.match_expression, $.while_expression, $.for_expression, $.loop_expression,
      $.return_expression, $.break_expression, $.continue_expression, $.spawn_expression, $.await_expression,
      $.approve_expression, $.agent_expression,
    ),

    _primary: $ => choice(
      $.identifier, $.type_identifier, $.integer, $.float, $.unit_literal, $.boolean, $.string, $.raw_string, $.char,
      $.call_expression, $.member_expression, $.index_expression, $.try_expression, $.with_expression,
      $.parenthesized_expression, $.tuple_expression, $.array_expression, $.block,
      // a struct literal can be the object of a call or a field: `Usdc { atomic: a }.show()`
      $.struct_literal,
    ),

    binary_expression: $ => {
      const table = [
        [PREC.pipe, '|>'], [PREC.or, '||'], [PREC.and, '&&'],
        [PREC.compare, choice('==', '!=', '<', '>', '<=', '>=')],
        [PREC.bitor, '|'], [PREC.bitxor, '^'], [PREC.bitand, '&'],
        [PREC.add, choice('+', '-')], [PREC.mul, choice('*', '/', '%')],
      ]
      return choice(...table.map(([p, op]) => prec.left(p, seq(field('left', $._expression), field('operator', op), field('right', $._expression)))))
    },
    unary_expression: $ => prec(PREC.unary, seq(field('operator', choice('-', '!', '&')), field('operand', $._expression))),
    spawn_expression: $ => prec(PREC.unary, seq('spawn', $._expression)),
    await_expression: $ => prec(PREC.unary, seq('await', $._expression)),
    approve_expression: $ => prec(PREC.unary, seq('approve', $._expression)),

    call_expression: $ => prec(PREC.postfix, seq(field('function', $._primary), field('arguments', $.arguments), optional(field('trailing', $.block)))),
    arguments: $ => seq(token.immediate(prec(1, /[ \t]*\(/)), commaSep(choice($.labeled_argument, $._expression)), ')'),
    // f(a, size: 3): the parameter a value fills
    labeled_argument: $ => prec(1, seq(field('name', $.identifier), ':', field('value', $._expression))),
    member_expression: $ => prec(PREC.postfix, seq(field('object', $._primary), '.', field('field', choice($._field_name, alias(/[0-9]+/, $.field_index))))),
    with_expression: $ => prec(PREC.postfix + 1, seq(field('object', $._primary), '.', 'with', field('body', $.agent_body))),
    index_expression: $ => prec(PREC.postfix, seq(field('object', $._primary), token.immediate(prec(1, /[ \t]*\[/)), field('index', $._expression), ']')),
    try_expression: $ => prec(PREC.postfix, seq($._primary, token.immediate(prec(1, /[ \t]*\?/)))),

    parenthesized_expression: $ => seq('(', $._expression, ')'),
    tuple_expression: $ => seq('(', $._expression, ',', commaSep($._expression), ')'),
    array_expression: $ => seq('[', optional(choice(commaSep1($._expression), seq($._expression, ';', $._expression))), ']'),

    struct_literal: $ => prec.dynamic(-1, seq(
      field('name', choice($.type_identifier, seq($.identifier, '.', $.type_identifier))),
      '{',
      commaSep(choice($.field_initializer, alias($._field_name, $.shorthand_field))),
      '}',
    )),
    field_initializer: $ => seq(field('name', $._field_name), ':', field('value', $._expression)),

    lambda: $ => prec.right(PREC.lambda, seq(
      field('parameters', choice($.identifier, $.parameter_list_lambda)),
      '=>', field('body', $._expression),
    )),
    parameter_list_lambda: $ => seq('(', commaSep(seq($.identifier, optional(seq(':', $._type)))), ')'),

    if_expression: $ => prec.right(seq(
      'if', field('condition', $._expression), field('consequence', $.block),
      optional(seq('else', field('alternative', choice($.block, $.if_expression)))),
    )),
    match_expression: $ => seq('match', field('subject', $._expression), '{', lines($.match_arm, choice(',', $._terminator)), '}'),
    match_arm: $ => prec.right(seq(
      field('pattern', seq($._pattern, repeat(seq('|', $._pattern)))),
      optional(seq('if', field('guard', $._expression))),
      '=>', field('value', choice($._expression, $.assignment)),
    )),
    while_expression: $ => seq('while', field('condition', $._expression), field('body', $.block)),
    for_expression: $ => seq(
      'for',
      optional(seq(field('index', $.identifier), ',')),
      field('pattern', choice($.identifier, seq('(', commaSep1($.identifier), ')'))),
      'in', field('iterable', $._expression), optional(seq('..', field('end', $._expression))),
      field('body', $.block),
    ),
    loop_expression: $ => seq('loop', field('body', $.block)),
    return_expression: $ => prec.right(seq('return', optional($._expression))),
    break_expression: _ => 'break',
    continue_expression: _ => 'continue',
    agent_expression: $ => seq('agent', $.agent_body),

    // ── patterns ─────────────────────────────────────────────────────────
    _pattern: $ => choice(
      $.integer, $.negative_integer, $.char, $.string, $.boolean, $.identifier,
      $.tuple_pattern, $.variant_pattern,
    ),
    negative_integer: $ => seq('-', $.integer),
    tuple_pattern: $ => seq('(', commaSep($._pattern), ')'),
    variant_pattern: $ => prec.right(seq(
      field('name', $.type_identifier),
      optional(choice(
        seq('(', commaSep($._pattern), ')'),
        seq('{', commaSep(choice(seq($._field_name, ':', $._pattern), $._field_name)), '}'),
      )),
    )),

    // ── tokens ───────────────────────────────────────────────────────────
    _field_name: $ => choice(
      alias($.identifier, $.field_identifier), alias($.type_identifier, $.field_identifier),
      alias(choice('type', 'tool', 'agent', 'fn', 'in', 'match', 'for', 'if', 'while', 'let', 'var', 'spawn', 'await', 'return', 'break', 'continue', 'else', 'with'), $.field_identifier),
    ),
    identifier: _ => /[a-z_][A-Za-z0-9_]*/,
    type_identifier: _ => /[A-Z][A-Za-z0-9_]*/,
    boolean: _ => choice('true', 'false'),

    integer: _ => token(choice(/0[xX][0-9a-fA-F_]+/, /[0-9][0-9_]*([eE][+-]?[0-9]+)?/)),
    float: _ => token(/[0-9][0-9_]*\.[0-9][0-9_]*([eE][+-]?[0-9]+)?/),
    unit_literal: _ => token(seq(/[0-9][0-9_]*(\.[0-9][0-9_]*)?/, choice(...UNITS))),

    string: $ => seq('"', repeat(choice($.string_content, $.escape_sequence, $.interpolation)), token.immediate('"')),
    // above the comment tokens: "// not a comment" is text
    string_content: _ => token.immediate(prec(3, /[^"\\{\n]+/)),
    escape_sequence: _ => token.immediate(/\\(u\{[0-9a-fA-F]+\}|.)/),
    interpolation: $ => seq(token.immediate('{'), $._expression, optional($.format_spec), '}'),
    format_spec: _ => token(seq(':', /[^}"]*/)),
    raw_string: _ => token(choice(seq('r#"', /([^"]|"+[^"#])*/, /"+#/), seq('r"', /[^"]*/, '"'))),
    char: _ => token(seq("'", choice(/[^'\\\n]/, /\\(u\{[0-9a-fA-F]+\}|.)/), "'")),

    doc_comment: _ => token(prec(2, seq('///', /[^\n]*/))),
    comment: _ => token(prec(1, seq('//', /[^\n]*/))),
    block_comment: _ => token(seq('/*', /[^*]*\*+([^/*][^*]*\*+)*/, '/')),
  },
})
