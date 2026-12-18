// std/mesh natively (src/native/mesh.c): the JSON of what peers send, read and written. Everything read here came off
// the network: lengths are explicit (a string may hold NUL), nothing is trusted. mj_parse_json accepts what JavaScript's
// JSON.parse accepts, up to MJ_MAX_DEPTH levels and MJ_MAX_NODES values (past those it refuses), and mj_utf8 decodes
// bytes as Node does (invalid UTF-8 becomes U+FFFD). No other dependencies, so a test builds it alone with sanitizers.
#pragma once
#include <stddef.h>
#include <stdint.h>

enum { MJ_NULL, MJ_FALSE, MJ_TRUE, MJ_NUMBER, MJ_STRING, MJ_ARRAY, MJ_OBJECT };
#define MJ_MAX_DEPTH 64
#define MJ_MAX_NODES 65536

typedef struct {
  uint8_t kind;
  int next;  // the node after this value and everything inside it
  const char* key;  // an object member's name, decoded (NULL elsewhere)
  size_t key_len;
  const char* str;  // a string's value, decoded; a number's own text
  size_t str_len;
} MjNode;

/** The values in document order: node 0 is the whole document, a container's members follow it. */
typedef struct {
  MjNode* nodes;
  int n, cap;
  char* pool;
  size_t used;
  int lone;  // a lone surrogate was read (as U+FFFD): what was signed cannot be told from the text any more
} MjDoc;

/** 0, or -1 when `text` (valid UTF-8) is not JSON or is over the limits; after -1 there is nothing to free. */
int mj_parse_json(MjDoc* d, const char* text, size_t len);
void mj_free(MjDoc* d);
/** The member `key` of object node `obj` (the last one wins, as with JSON.parse), or -1. */
int mj_get(const MjDoc* d, int obj, const char* key);

/** A growing byte buffer; `bad` is set once memory ran out (what it holds is then incomplete). */
typedef struct {
  char* p;
  size_t n, cap;
  int bad;
} MjBuf;
void mj_put(MjBuf* b, const char* p, size_t n);
void mj_text(MjBuf* b, const char* s);
/** `s` as a JSON string, escaped as JSON.stringify does it. */
void mj_quote(MjBuf* b, const char* s, size_t n);
void mj_drop(MjBuf* b);
/** The value at node `at` as JSON.stringify writes what JSON.parse read: numbers as JavaScript prints them (null when
 *  not finite), a name said twice once (the last value), array-index names first. 0, or -1 when memory ran out. */
int mj_stringify(MjBuf* out, const MjDoc* d, int at);
/** The names of object `at` in that order: indexes of the members that count into `m` (room for `count`); how many. */
int mj_members(const MjDoc* d, int at, int* m, int count);
/** A double as JavaScript prints it (String(x), and so JSON.stringify of a finite one). */
void mj_number(MjBuf* b, double x);
/** A finite double as Python's repr prints it (what a mesh signature covers: src/mesh-identity.ts pyFloat). */
void mj_pyfloat(MjBuf* b, double x);
/** `in` as UTF-8, invalid sequences replaced by U+FFFD, appended to `out`. */
void mj_utf8(MjBuf* out, const unsigned char* in, size_t n);
