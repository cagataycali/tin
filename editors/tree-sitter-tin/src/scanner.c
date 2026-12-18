// Where a new line ends a Tin statement (src/parser.ts endOfStatement and the `nl` checks around it).
// A new line is a terminator unless the next line starts with something that can only continue the expression:
// `.field`, `|>`, `||`, `&&`, `else`, `,`, `:`, `)`, `]`, or a binary operator other than `-` (which starts `-x`).

#include "tree_sitter/parser.h"
#include <stdbool.h>

enum TokenType { TERMINATOR, ERROR_SENTINEL };

void *tree_sitter_tin_external_scanner_create(void) { return NULL; }
void tree_sitter_tin_external_scanner_destroy(void *p) { (void)p; }
unsigned tree_sitter_tin_external_scanner_serialize(void *p, char *b) { (void)p; (void)b; return 0; }
void tree_sitter_tin_external_scanner_deserialize(void *p, const char *b, unsigned n) { (void)p; (void)b; (void)n; }

static bool ident_char(int32_t c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
}

bool tree_sitter_tin_external_scanner_scan(void *payload, TSLexer *lexer, const bool *valid) {
  (void)payload;
  if (valid[ERROR_SENTINEL] || !valid[TERMINATOR]) return false;
  lexer->result_symbol = TERMINATOR;
  bool newline = false;
  for (;;) {
    int32_t c = lexer->lookahead;
    if (c == ' ' || c == '\t' || c == '\r') lexer->advance(lexer, true);
    else if (c == '\n') { newline = true; lexer->advance(lexer, true); }
    else break;
  }
  // only a consumed new line ends anything: a zero-width terminator at the end of the file would repeat forever
  if (!newline) return false;
  lexer->mark_end(lexer);
  if (lexer->eof(lexer)) return true;
  // look past comment lines: the line that decides is the next one with code on it
  for (;;) {
    int32_t c = lexer->lookahead;
    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') { lexer->advance(lexer, false); continue; }
    if (c != '/') break;
    lexer->advance(lexer, false);
    if (lexer->lookahead == '/') {
      while (!lexer->eof(lexer) && lexer->lookahead != '\n') lexer->advance(lexer, false);
    } else if (lexer->lookahead == '*') {
      lexer->advance(lexer, false);
      for (;;) {
        if (lexer->eof(lexer)) return true;
        int32_t d = lexer->lookahead;
        lexer->advance(lexer, false);
        if (d == '*' && lexer->lookahead == '/') { lexer->advance(lexer, false); break; }
      }
    } else return false; // a line that starts with `/` (division) continues
  }
  if (lexer->eof(lexer)) return true;
  switch (lexer->lookahead) {
    case '.': case ',': case ':': case ')': case ']': case '*': case '%': case '^': case '|': case '&':
    case '=': case '<': case '>': case '+':
      return false;
    case '!':
      lexer->advance(lexer, false);
      return lexer->lookahead != '=';
    case 'e': {
      const char *rest = "lse";
      lexer->advance(lexer, false);
      for (const char *r = rest; *r; r++) {
        if (lexer->lookahead != *r) return true;
        lexer->advance(lexer, false);
      }
      return ident_char(lexer->lookahead);
    }
    default:
      return true;
  }
}
