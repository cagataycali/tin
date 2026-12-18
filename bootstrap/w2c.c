/* w2c: WebAssembly -> C, just enough to build tin with nothing but a C compiler.
 *
 *   w2c tin.wasm -o tin.c -n tin        writes tin.c and tin.h
 *
 * It stands where wabt's wasm2c stands in `tin build --native`: the same command line, the same names in the
 * generated C (w2c_<name>, wasm2c_<name>_instantiate / _free, imports as w2c_<module>_<field>), against the same
 * runtime (bootstrap/wasm-rt/, vendored unchanged from wabt 1.0.42), so src/native/abi.c binds to it as it is.
 * It covers what Tin's code generator and its runtime shim (wasi-shim/) emit: the MVP, sign extension, saturating
 * truncation, multi-value blocks, bulk memory copy/fill, and exceptions (tags, throw, try_table with catch and
 * catch_all: a caught panic). Anything else stops it with the opcode's number.
 *
 * Decisions: every memory access is bounds-checked in the generated code (no reliance on guard pages); the memory's
 * address and size are read into locals at entry and again after every call and memory.grow, the only places they can
 * change (a function with a try reads them each time), so a store does not make C reload them; every wasm
 * stack slot is a C local (s<depth> per type), so evaluation order is the order of the instructions; floating-point
 * contraction is switched off so results are bit-for-bit wasm's. Little-endian hosts only.
 * Set TIN_W2C_KEEP=<file> to also copy the input module there (bootstrap.sh seed uses it).
 */
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define VERSION "tin-w2c 1 (runtime: wabt 1.0.42)"

static void die(const char* fmt, ...) {
  va_list a;
  va_start(a, fmt);
  fprintf(stderr, "w2c: ");
  vfprintf(stderr, fmt, a);
  fprintf(stderr, "\n");
  va_end(a);
  exit(1);
}

static void* xalloc(size_t n) {
  void* p = calloc(n ? n : 1, 1);
  if (!p) die("out of memory");
  return p;
}

/* ---- text buffers ---- */
typedef struct { char* s; size_t n, cap; } Buf;

static void put(Buf* b, const char* fmt, ...) {
  for (;;) {
    va_list a;
    va_start(a, fmt);
    int k = vsnprintf(b->s ? b->s + b->n : NULL, b->s ? b->cap - b->n : 0, fmt, a);
    va_end(a);
    if (k < 0) die("format error");
    if (b->s && (size_t)k < b->cap - b->n) { b->n += (size_t)k; return; }
    size_t cap = b->cap ? b->cap * 2 : 1 << 16;
    while (cap < b->n + (size_t)k + 1) cap *= 2;
    b->s = realloc(b->s, cap);
    if (!b->s) die("out of memory");
    b->cap = cap;
  }
}

/* ---- reading the module ---- */
typedef struct { const uint8_t* p; const uint8_t* end; } R;

static uint8_t u8_(R* r) { if (r->p >= r->end) die("truncated module"); return *r->p++; }
static uint64_t uleb(R* r) {
  uint64_t v = 0; int s = 0; uint8_t b;
  do { b = u8_(r); if (s < 64) v |= (uint64_t)(b & 0x7f) << s; s += 7; } while (b & 0x80);
  return v;
}
static int64_t sleb(R* r) {
  uint64_t v = 0; int s = 0; uint8_t b;
  do { b = u8_(r); if (s < 64) v |= (uint64_t)(b & 0x7f) << s; s += 7; } while (b & 0x80);
  if (s < 64 && (b & 0x40)) v |= ~(uint64_t)0 << s;
  return (int64_t)v;
}
static uint32_t u32v(R* r) { return (uint32_t)uleb(r); }
static const uint8_t* bytes(R* r, size_t n) {
  if ((size_t)(r->end - r->p) < n) die("truncated module");
  const uint8_t* p = r->p; r->p += n; return p;
}
static char* name_(R* r) { uint32_t n = u32v(r); char* s = xalloc((size_t)n + 1); memcpy(s, bytes(r, n), n); return s; }

typedef struct { int np, nr; uint8_t *p, *res; int canon; } FType;
typedef struct { char *mod, *field; uint32_t type; } Import;
typedef struct { uint8_t type; int mut; uint64_t bits; } Global;
typedef struct { uint32_t table, offset, n; uint32_t* funcs; } Elem;
typedef struct { int active; uint32_t offset, n; const uint8_t* data; } Data;
typedef struct { char* name; int kind; uint32_t index; } Export;
typedef struct { uint32_t min, max; int has_max; } Limits;

static FType* types; static uint32_t ntypes;
static Import* imports; static uint32_t nimports;
static uint32_t* ftype; static uint32_t nfuncs; /* defined functions: their type */
static R* bodies;
static Global* globals; static uint32_t nglobals;
static Elem* elems; static uint32_t nelems;
static Data* datas; static uint32_t ndatas;
static Export* exports_; static uint32_t nexports;
static Limits* tables; static uint32_t ntables;
static Limits memory_; static int has_memory;
static int64_t start_func = -1;
static uint32_t* tags; static uint32_t ntags; /* exception tags: their type indices */
static const char* M = "tin";

static uint64_t const_expr(R* r) {
  uint8_t op = u8_(r); uint64_t v = 0;
  if (op == 0x41) v = (uint32_t)sleb(r);
  else if (op == 0x42) v = (uint64_t)sleb(r);
  else if (op == 0x43) { uint32_t x; memcpy(&x, bytes(r, 4), 4); v = x; }
  else if (op == 0x44) { memcpy(&v, bytes(r, 8), 8); }
  else die("constant expression opcode 0x%02x is not supported", op);
  if (u8_(r) != 0x0b) die("constant expression is too long");
  return v;
}

static Limits limits(R* r) {
  Limits l = {0, 0, 0}; uint8_t f = u8_(r);
  if (f > 1) die("shared or 64-bit limits are not supported");
  l.min = u32v(r);
  if (f == 1) { l.max = u32v(r); l.has_max = 1; }
  return l;
}

static void parse(const uint8_t* buf, size_t len) {
  if (len < 8 || memcmp(buf, "\0asm\1\0\0\0", 8) != 0) die("not a wasm module");
  R m = {buf + 8, buf + len};
  while (m.p < m.end) {
    uint8_t id = u8_(&m); uint32_t size = u32v(&m);
    R s = {bytes(&m, size), NULL}; s.end = s.p + size;
    if (id == 0) continue;
    if (id == 1) {
      ntypes = u32v(&s); types = xalloc(ntypes * sizeof *types);
      for (uint32_t i = 0; i < ntypes; i++) {
        if (u8_(&s) != 0x60) die("not a function type");
        FType* t = &types[i];
        t->np = (int)u32v(&s); t->p = xalloc(t->np); for (int k = 0; k < t->np; k++) t->p[k] = u8_(&s);
        t->nr = (int)u32v(&s); t->res = xalloc(t->nr); for (int k = 0; k < t->nr; k++) t->res[k] = u8_(&s);
        t->canon = (int)i;
        for (uint32_t j = 0; j < i; j++)
          if (types[j].np == t->np && types[j].nr == t->nr && !memcmp(types[j].p, t->p, t->np) && !memcmp(types[j].res, t->res, t->nr)) { t->canon = (int)j; break; }
      }
    } else if (id == 2) {
      nimports = u32v(&s); imports = xalloc(nimports * sizeof *imports);
      for (uint32_t i = 0; i < nimports; i++) {
        imports[i].mod = name_(&s); imports[i].field = name_(&s);
        if (u8_(&s) != 0) die("only functions can be imported (%s.%s)", imports[i].mod, imports[i].field);
        imports[i].type = u32v(&s);
      }
    } else if (id == 3) {
      nfuncs = u32v(&s); ftype = xalloc(nfuncs * sizeof *ftype);
      for (uint32_t i = 0; i < nfuncs; i++) ftype[i] = u32v(&s);
    } else if (id == 4) {
      ntables = u32v(&s); tables = xalloc(ntables * sizeof *tables);
      for (uint32_t i = 0; i < ntables; i++) { if (u8_(&s) != 0x70) die("only funcref tables are supported"); tables[i] = limits(&s); }
    } else if (id == 5) {
      uint32_t n = u32v(&s); if (n > 1) die("more than one memory");
      if (n) { memory_ = limits(&s); has_memory = 1; }
    } else if (id == 6) {
      nglobals = u32v(&s); globals = xalloc(nglobals * sizeof *globals);
      for (uint32_t i = 0; i < nglobals; i++) { globals[i].type = u8_(&s); globals[i].mut = u8_(&s); globals[i].bits = const_expr(&s); }
    } else if (id == 7) {
      nexports = u32v(&s); exports_ = xalloc(nexports * sizeof *exports_);
      for (uint32_t i = 0; i < nexports; i++) { exports_[i].name = name_(&s); exports_[i].kind = u8_(&s); exports_[i].index = u32v(&s); }
    } else if (id == 8) {
      start_func = u32v(&s);
    } else if (id == 9) {
      nelems = u32v(&s); elems = xalloc(nelems * sizeof *elems);
      for (uint32_t i = 0; i < nelems; i++) {
        uint32_t flags = u32v(&s);
        if (flags == 2) elems[i].table = u32v(&s); else if (flags != 0) die("element segment kind %u is not supported", flags);
        elems[i].offset = (uint32_t)const_expr(&s);
        if (flags == 2 && u8_(&s) != 0) die("element kind is not funcref");
        elems[i].n = u32v(&s); elems[i].funcs = xalloc(elems[i].n * sizeof(uint32_t));
        for (uint32_t k = 0; k < elems[i].n; k++) elems[i].funcs[k] = u32v(&s);
      }
    } else if (id == 10) {
      uint32_t n = u32v(&s); if (n != nfuncs) die("function and code counts differ");
      bodies = xalloc(n * sizeof *bodies);
      for (uint32_t i = 0; i < n; i++) { uint32_t sz = u32v(&s); bodies[i].p = bytes(&s, sz); bodies[i].end = bodies[i].p + sz; }
    } else if (id == 11) {
      ndatas = u32v(&s); datas = xalloc(ndatas * sizeof *datas);
      for (uint32_t i = 0; i < ndatas; i++) {
        uint32_t flags = u32v(&s);
        if (flags == 2) { if (u32v(&s) != 0) die("data for a second memory"); }
        else if (flags > 2) die("data segment kind %u", flags);
        datas[i].active = flags != 1;
        if (datas[i].active) datas[i].offset = (uint32_t)const_expr(&s);
        datas[i].n = u32v(&s); datas[i].data = bytes(&s, datas[i].n);
      }
    } else if (id == 12) { /* data count */ }
    else if (id == 13) {
      ntags = u32v(&s); tags = xalloc(ntags * sizeof *tags);
      for (uint32_t i = 0; i < ntags; i++) { if (u8_(&s) != 0) die("unknown tag kind"); tags[i] = u32v(&s); }
    }
    else die("section %d is not supported", id);
  }
}

/* ---- names and types ---- */
static const char* cty(uint8_t t) {
  switch (t) { case 0x7f: return "u32"; case 0x7e: return "u64"; case 0x7d: return "f32"; case 0x7c: return "f64"; }
  die("value type 0x%02x is not supported", t); return "";
}
static char tl(uint8_t t) { return t == 0x7f ? 'i' : t == 0x7e ? 'j' : t == 0x7d ? 'f' : 'd'; }
static const char* rty(const FType* t) { if (t->nr > 1) die("functions with more than one result are not supported"); return t->nr ? cty(t->res[0]) : "void"; }

/* wasm2c's escaping: anything but letters, digits and _ (and a leading _) as 0xHH */
static char* mangle(const char* s) {
  char* out = xalloc(strlen(s) * 4 + 1); char* o = out;
  for (const char* p = s; *p; p++) {
    unsigned char c = (unsigned char)*p;
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9' && p != s) || (c == '_' && p != s)) *o++ = (char)c;
    else o += sprintf(o, "0x%02X", c);
  }
  return out;
}

static const FType* func_type(uint32_t f) {
  uint32_t t = f < nimports ? imports[f].type : (f - nimports < nfuncs ? ftype[f - nimports] : (die("function %u does not exist", f), 0));
  if (t >= ntypes) die("type %u does not exist", t);
  return &types[t];
}

static void params(Buf* b, const FType* t, const char* first, int named) {
  put(b, "(%s", first);
  for (int k = 0; k < t->np; k++) { put(b, ", %s", cty(t->p[k])); if (named) put(b, " l%d", k); }
  put(b, ")");
}

/* ---- one function ---- */
typedef struct { int op; int label; int height; int np, nr; const uint8_t *p, *res; int unreachable; int has_else; } Ctl;
/* labels of the try_table blocks of the function being translated, to declare their unwind targets */
static int tries[4096]; static int ntries;

#define MAXSTACK 4096
#define MAXCTL 2048
static uint8_t st[MAXSTACK]; static int sp;
static uint8_t used[MAXSTACK]; /* bit per type: slot variables to declare */
static int maxslot;
static Ctl ctl[MAXCTL]; static int cp;
static Buf body;
static int labels;

static uint8_t bit(uint8_t t) { return t == 0x7f ? 1 : t == 0x7e ? 2 : t == 0x7d ? 4 : 8; }
static void push(uint8_t t) { if (sp >= MAXSTACK) die("value stack too deep"); st[sp] = t; used[sp] |= bit(t); sp++; if (sp > maxslot) maxslot = sp; }
static uint8_t pop(void) { if (sp <= ctl[cp - 1].height) die("value stack underflow"); return st[--sp]; }
/* the C name of a slot, e.g. i3 */
static const char* sv(int d) { static char ring[16][16]; static int k; char* s = ring[k++ & 15]; snprintf(s, 16, "%c%d", tl(st[d]), d); return s; }
static const char* top(int back) { return sv(sp - 1 - back); }

static void block_type(R* r, Ctl* c) {
  static const uint8_t one[4] = {0x7f, 0x7e, 0x7d, 0x7c};
  uint8_t b = *r->p;
  c->np = 0; c->nr = 0; c->p = NULL; c->res = NULL;
  if (b == 0x40) { r->p++; return; }
  for (int i = 0; i < 4; i++) if (b == one[i]) { r->p++; c->nr = 1; c->res = &one[i]; return; }
  int64_t t = sleb(r);
  if (t < 0 || (uint64_t)t >= ntypes) die("bad block type");
  c->np = types[t].np; c->p = types[t].p; c->nr = types[t].nr; c->res = types[t].res;
}

/* a jump to control entry `to` (0: the function itself) leaves the try_table blocks above it, and the one it ends:
 * the unwind target goes back to what it was outside the outermost of them */
static void leave_tries(int to, const char* ind) {
  for (int i = to; i < cp; i++) {
    if (ctl[i].op == 0x1f) { put(&body, "%swasm_rt_set_unwind_target(tin_prev%d);\n", ind, ctl[i].label); return; }
  }
}

/* the values a branch to `c` carries, moved to the slots where its target expects them */
static void branch(int depth, const char* ind) {
  if (depth >= cp) die("branch depth %d out of range", depth);
  Ctl* c = &ctl[cp - 1 - depth];
  if (cp - 1 - depth == 0) {
    leave_tries(1, ind);
    if (c->nr) put(&body, "%sreturn %s;\n", ind, top(0)); else put(&body, "%sreturn;\n", ind);
    return;
  }
  int n = c->op == 0x03 ? c->np : c->nr;
  const uint8_t* ts = c->op == 0x03 ? c->p : c->res;
  int from = sp - n;
  if (from != c->height)
    for (int k = 0; k < n; k++) {
      used[c->height + k] |= bit(ts[k]);
      put(&body, "%s%c%d = %c%d;\n", ind, tl(ts[k]), c->height + k, tl(ts[k]), from + k);
    }
  /* a loop's own entry is not left by jumping back to it; any other target block is */
  leave_tries(c->op == 0x03 ? cp - depth : cp - 1 - depth, ind);
  put(&body, "%sgoto L%d;\n", ind, c->label);
}

static void unreachable(void) { ctl[cp - 1].unreachable = 1; sp = ctl[cp - 1].height; }

static void skip_catches(R* r) {
  uint32_t n = u32v(r);
  for (uint32_t i = 0; i < n; i++) { uint8_t k = u8_(r); if (k < 2) uleb(r); uleb(r); }
}

/* step over one instruction's immediates (code after br, return or unreachable is not emitted) */
static void skip_imm(R* r, uint8_t op) {
  if (op == 0x0c || op == 0x0d || op == 0x10 || (op >= 0x20 && op <= 0x26) || op == 0xd2) uleb(r);
  else if (op == 0x08) uleb(r);
  else if (op == 0x0e) { uint32_t n = u32v(r); for (uint32_t i = 0; i <= n; i++) uleb(r); }
  else if (op == 0x11) { uleb(r); uleb(r); }
  else if (op >= 0x28 && op <= 0x3e) { uleb(r); uleb(r); }
  else if (op == 0x3f || op == 0x40) u8_(r);
  else if (op == 0x41 || op == 0x42) sleb(r);
  else if (op == 0x43) bytes(r, 4);
  else if (op == 0x44) bytes(r, 8);
  else if (op == 0x1c) { uint32_t n = u32v(r); bytes(r, n); }
  else if (op == 0xfc) { uint32_t s = u32v(r); if (s == 8) { uleb(r); u8_(r); } else if (s == 9) uleb(r); else if (s == 10) { u8_(r); u8_(r); } else if (s == 11) u8_(r); else if (s > 7) die("opcode 0xfc %u is not supported", s); }
  else if (!(op == 0x00 || op == 0x01 || op == 0x0f || op == 0x1a || op == 0x1b || (op >= 0x45 && op <= 0xc4))) die("opcode 0x%02x is not supported", op);
}

static void unop(const char* fmt, uint8_t out) {
  char a[16]; snprintf(a, sizeof a, "%s", top(0));
  pop(); push(out);
  put(&body, "  %s = ", top(0)); put(&body, fmt, a); put(&body, ";\n");
}
static void binop(const char* fmt, uint8_t out) {
  char a[16], b[16]; snprintf(a, sizeof a, "%s", top(1)); snprintf(b, sizeof b, "%s", top(0));
  pop(); pop(); push(out);
  put(&body, "  %s = ", top(0)); put(&body, fmt, a, b); put(&body, ";\n");
}

static void load(R* r, const char* fn, uint8_t out) {
  uleb(r); uint64_t off = uleb(r);
  char a[16]; snprintf(a, sizeof a, "%s", top(0));
  pop(); push(out);
  put(&body, "  %s = %s(TIN_MD, TIN_MS, (u64)%s + %lluull);\n", top(0), fn, a, (unsigned long long)off);
}
static void store(R* r, const char* fn) {
  uleb(r); uint64_t off = uleb(r);
  put(&body, "  %s(TIN_MD, TIN_MS, (u64)%s + %lluull, %s);\n", fn, top(1), (unsigned long long)off, top(0));
  pop(); pop();
}

static const char* I32CMP[] = {"==", "!=", "<", "<", ">", ">", "<=", "<=", ">=", ">="};

static void numeric(uint8_t op) {
  char f[128];
  const uint8_t I = 0x7f, J = 0x7e, F = 0x7d, D = 0x7c;
  if (op == 0x45) { unop("(u32)(%s == 0)", I); return; }
  if (op >= 0x46 && op <= 0x4f) { int k = op - 0x46; int sg = k == 2 || k == 4 || k == 6 || k == 8; snprintf(f, sizeof f, sg ? "(u32)((s32)%%s %s (s32)%%s)" : "(u32)(%%s %s %%s)", I32CMP[k]); binop(f, I); return; }
  if (op == 0x50) { unop("(u32)(%s == 0)", I); return; }
  if (op >= 0x51 && op <= 0x5a) { int k = op - 0x51; int sg = k == 2 || k == 4 || k == 6 || k == 8; snprintf(f, sizeof f, sg ? "(u32)((s64)%%s %s (s64)%%s)" : "(u32)(%%s %s %%s)", I32CMP[k]); binop(f, I); return; }
  if (op >= 0x5b && op <= 0x66) { static const char* c[] = {"==", "!=", "<", ">", "<=", ">="}; snprintf(f, sizeof f, "(u32)(%%s %s %%s)", c[(op - 0x5b) % 6]); binop(f, I); return; }
  if (op >= 0x67 && op <= 0x78) {
    switch (op) {
      case 0x67: unop("i32_clz(%s)", I); return; case 0x68: unop("i32_ctz(%s)", I); return; case 0x69: unop("(u32)__builtin_popcount(%s)", I); return;
      case 0x6a: binop("%s + %s", I); return; case 0x6b: binop("%s - %s", I); return; case 0x6c: binop("%s * %s", I); return;
      case 0x6d: binop("i32_div_s(%s, %s)", I); return; case 0x6e: binop("i32_div_u(%s, %s)", I); return;
      case 0x6f: binop("i32_rem_s(%s, %s)", I); return; case 0x70: binop("i32_rem_u(%s, %s)", I); return;
      case 0x71: binop("%s & %s", I); return; case 0x72: binop("%s | %s", I); return; case 0x73: binop("%s ^ %s", I); return;
      case 0x74: binop("%s << (%s & 31)", I); return; case 0x75: binop("(u32)((s32)%s >> (%s & 31))", I); return; case 0x76: binop("%s >> (%s & 31)", I); return;
      case 0x77: binop("i32_rotl(%s, %s)", I); return; case 0x78: binop("i32_rotr(%s, %s)", I); return;
    }
  }
  if (op >= 0x79 && op <= 0x8a) {
    switch (op) {
      case 0x79: unop("i64_clz(%s)", J); return; case 0x7a: unop("i64_ctz(%s)", J); return; case 0x7b: unop("(u64)__builtin_popcountll(%s)", J); return;
      case 0x7c: binop("%s + %s", J); return; case 0x7d: binop("%s - %s", J); return; case 0x7e: binop("%s * %s", J); return;
      case 0x7f: binop("i64_div_s(%s, %s)", J); return; case 0x80: binop("i64_div_u(%s, %s)", J); return;
      case 0x81: binop("i64_rem_s(%s, %s)", J); return; case 0x82: binop("i64_rem_u(%s, %s)", J); return;
      case 0x83: binop("%s & %s", J); return; case 0x84: binop("%s | %s", J); return; case 0x85: binop("%s ^ %s", J); return;
      case 0x86: binop("%s << (%s & 63)", J); return; case 0x87: binop("(u64)((s64)%s >> (%s & 63))", J); return; case 0x88: binop("%s >> (%s & 63)", J); return;
      case 0x89: binop("i64_rotl(%s, %s)", J); return; case 0x8a: binop("i64_rotr(%s, %s)", J); return;
    }
  }
  switch (op) {
    case 0x8b: unop("f32_abs(%s)", F); return; case 0x8c: unop("f32_neg(%s)", F); return; case 0x8d: unop("f32_ceil(%s)", F); return;
    case 0x8e: unop("f32_floor(%s)", F); return; case 0x8f: unop("f32_trunc(%s)", F); return; case 0x90: unop("f32_nearest(%s)", F); return;
    case 0x91: unop("f32_sqrt(%s)", F); return; case 0x92: binop("f32_q(%s + %s)", F); return; case 0x93: binop("f32_q(%s - %s)", F); return;
    case 0x94: binop("f32_q(%s * %s)", F); return; case 0x95: binop("f32_q(%s / %s)", F); return; case 0x96: binop("f32_min(%s, %s)", F); return;
    case 0x97: binop("f32_max(%s, %s)", F); return; case 0x98: binop("f32_copysign(%s, %s)", F); return;
    case 0x99: unop("f64_abs(%s)", D); return; case 0x9a: unop("f64_neg(%s)", D); return; case 0x9b: unop("f64_ceil(%s)", D); return;
    case 0x9c: unop("f64_floor(%s)", D); return; case 0x9d: unop("f64_trunc(%s)", D); return; case 0x9e: unop("f64_nearest(%s)", D); return;
    case 0x9f: unop("f64_sqrt(%s)", D); return; case 0xa0: binop("f64_q(%s + %s)", D); return; case 0xa1: binop("f64_q(%s - %s)", D); return;
    case 0xa2: binop("f64_q(%s * %s)", D); return; case 0xa3: binop("f64_q(%s / %s)", D); return; case 0xa4: binop("f64_min(%s, %s)", D); return;
    case 0xa5: binop("f64_max(%s, %s)", D); return; case 0xa6: binop("f64_copysign(%s, %s)", D); return;
    case 0xa7: unop("(u32)%s", I); return;
    case 0xa8: unop("i32_trunc_f32_s(%s)", I); return; case 0xa9: unop("i32_trunc_f32_u(%s)", I); return;
    case 0xaa: unop("i32_trunc_f64_s(%s)", I); return; case 0xab: unop("i32_trunc_f64_u(%s)", I); return;
    case 0xac: unop("(u64)(s64)(s32)%s", J); return; case 0xad: unop("(u64)%s", J); return;
    case 0xae: unop("i64_trunc_f32_s(%s)", J); return; case 0xaf: unop("i64_trunc_f32_u(%s)", J); return;
    case 0xb0: unop("i64_trunc_f64_s(%s)", J); return; case 0xb1: unop("i64_trunc_f64_u(%s)", J); return;
    case 0xb2: unop("(f32)(s32)%s", F); return; case 0xb3: unop("(f32)%s", F); return; case 0xb4: unop("(f32)(s64)%s", F); return; case 0xb5: unop("(f32)%s", F); return;
    case 0xb6: unop("f32_demote(%s)", F); return;
    case 0xb7: unop("(f64)(s32)%s", D); return; case 0xb8: unop("(f64)%s", D); return; case 0xb9: unop("(f64)(s64)%s", D); return; case 0xba: unop("(f64)%s", D); return;
    case 0xbb: unop("f64_promote(%s)", D); return;
    case 0xbc: unop("i32_bits(%s)", I); return; case 0xbd: unop("i64_bits(%s)", J); return; case 0xbe: unop("f32_from(%s)", F); return; case 0xbf: unop("f64_from(%s)", D); return;
    case 0xc0: unop("(u32)(s32)(s8)%s", I); return; case 0xc1: unop("(u32)(s32)(s16)%s", I); return;
    case 0xc2: unop("(u64)(s64)(s8)%s", J); return; case 0xc3: unop("(u64)(s64)(s16)%s", J); return; case 0xc4: unop("(u64)(s64)(s32)%s", J); return;
  }
  die("opcode 0x%02x is not supported", op);
}

static void call(const FType* t, const char* target, const char* first) {
  int base = sp - t->np;
  Buf a = {0};
  put(&a, "%s", first);
  for (int k = 0; k < t->np; k++) put(&a, ", %s", sv(base + k));
  for (int k = 0; k < t->np; k++) pop();
  if (t->nr) { push(t->res[0]); put(&body, "  %s = %s(%s);\n", top(0), target, a.s); }
  else put(&body, "  %s(%s);\n", target, a.s);
  put(&body, "  TIN_RELOAD;\n"); /* the callee may have grown the memory */
  free(a.s);
}

static void function(Buf* out, uint32_t idx) {
  const FType* t = &types[ftype[idx]];
  R r = bodies[idx];
  uint8_t* locals = NULL; uint32_t nlocals = 0, cap = 0;
  for (int k = 0; k < t->np; k++) { if (nlocals == cap) { cap = cap * 2 + 16; locals = realloc(locals, cap); } locals[nlocals++] = t->p[k]; }
  uint32_t groups = u32v(&r);
  for (uint32_t g = 0; g < groups; g++) {
    uint32_t n = u32v(&r); uint8_t ty = u8_(&r);
    if (n > 1000000) die("too many locals");
    for (uint32_t k = 0; k < n; k++) { if (nlocals == cap) { cap = cap * 2 + 16; locals = realloc(locals, cap); } locals[nlocals++] = ty; }
  }
  body.n = 0; put(&body, "%s", ""); sp = 0; cp = 0; labels = 0; maxslot = 0; ntries = 0; memset(used, 0, sizeof used);
  ctl[cp++] = (Ctl){0x02, 0, 0, 0, t->nr, NULL, t->res, 0, 0};
  while (cp > 0) {
    uint8_t op = u8_(&r);
    if (ctl[cp - 1].unreachable && op != 0x0b && op != 0x05) {
      if (op == 0x02 || op == 0x03 || op == 0x04 || op == 0x1f) {
        int depth = 1; Ctl tmp; block_type(&r, &tmp);
        if (op == 0x1f) skip_catches(&r);
        while (depth) {
          uint8_t o = u8_(&r);
          if (o == 0x02 || o == 0x03 || o == 0x04 || o == 0x1f) { block_type(&r, &tmp); if (o == 0x1f) skip_catches(&r); depth++; }
          else if (o == 0x0b) depth--;
          else if (o != 0x05) skip_imm(&r, o);
        }
      } else skip_imm(&r, op);
      continue;
    }
    switch (op) {
      case 0x00: put(&body, "  TIN_TRAP(UNREACHABLE);\n"); unreachable(); break;
      case 0x01: break;
      case 0x02: case 0x03: case 0x04: {
        Ctl c = {op, ++labels, 0, 0, 0, NULL, NULL, 0, 0};
        block_type(&r, &c);
        char cond[16] = "";
        if (op == 0x04) { snprintf(cond, sizeof cond, "%s", top(0)); pop(); }
        c.height = sp - c.np;
        if (cp >= MAXCTL) die("blocks nested too deeply");
        if (op == 0x03) put(&body, "L%d:;\n", c.label);
        if (op == 0x04) put(&body, "  if (!%s) goto E%d;\n", cond, c.label);
        ctl[cp++] = c;
        break;
      }
      case 0x08: {
        uint32_t tag = u32v(&r); if (tag >= ntags) die("bad tag");
        const FType* tt = &types[tags[tag]];
        int base = sp - tt->np;
        put(&body, "  {\n    char tin_exn[%d];\n", tt->np * 8 + 1);
        for (int k = 0; k < tt->np; k++) put(&body, "    memcpy(tin_exn + %d, &%s, sizeof(%s));\n", k * 8, sv(base + k), cty(tt->p[k]));
        put(&body, "    wasm_rt_load_exception(&tin_tag%u, %d, tin_exn);\n    wasm_rt_throw();\n  }\n", tag, tt->np * 8);
        unreachable(); break;
      }
      case 0x1f: {
        Ctl c = {op, ++labels, 0, 0, 0, NULL, NULL, 0, 0};
        block_type(&r, &c);
        c.height = sp - c.np;
        if (ntries >= 4096 || cp >= MAXCTL) die("too many try blocks");
        tries[ntries++] = c.label;
        put(&body, "  tin_prev%d = wasm_rt_get_unwind_target();\n  wasm_rt_set_unwind_target(&tin_here%d);\n", c.label, c.label);
        put(&body, "  if (wasm_rt_try(tin_here%d)) {\n    wasm_rt_set_unwind_target(tin_prev%d);\n", c.label, c.label);
        /* the catch clauses name labels as seen from outside this block */
        uint32_t n = u32v(&r);
        for (uint32_t i = 0; i < n; i++) {
          uint8_t kind = u8_(&r); uint32_t tag = 0;
          if (kind != 0 && kind != 2) die("catch with an exception reference is not supported");
          if (kind == 0) { tag = u32v(&r); if (tag >= ntags) die("bad tag"); }
          int d = (int)u32v(&r);
          if (d >= cp) die("catch label out of range");
          int saved = sp;
          if (kind == 0) {
            const FType* tt = &types[tags[tag]];
            put(&body, "    if (wasm_rt_exception_tag() == (wasm_rt_tag_t)&tin_tag%u) {\n", tag);
            for (int k = 0; k < tt->np; k++) { push(tt->p[k]); put(&body, "      memcpy(&%s, (char*)wasm_rt_exception() + %d, sizeof(%s));\n", top(0), k * 8, cty(tt->p[k])); }
          } else put(&body, "    {\n");
          branch(d, "      ");
          put(&body, "    }\n");
          sp = saved;
        }
        put(&body, "    wasm_rt_throw();\n  }\n");
        ctl[cp++] = c;
        break;
      }
      case 0x05: {
        Ctl* c = &ctl[cp - 1];
        if (c->op != 0x04) die("else without if");
        if (!c->unreachable) put(&body, "  goto L%d;\n", c->label);
        put(&body, "E%d:;\n", c->label);
        sp = c->height; for (int k = 0; k < c->np; k++) push(c->p[k]);
        c->unreachable = 0; c->has_else = 1;
        break;
      }
      case 0x0b: {
        Ctl c = ctl[cp - 1];
        if (cp == 1) {
          if (!c.unreachable) { if (c.nr) put(&body, "  return %s;\n", top(0)); else put(&body, "  return;\n"); }
          cp--; break;
        }
        if (c.op == 0x1f && !c.unreachable) put(&body, "  wasm_rt_set_unwind_target(tin_prev%d);\n", c.label);
        /* an if without else falls through with its parameters, which already sit where its results go */
        if (c.op == 0x04 && !c.has_else) { if (!c.unreachable) put(&body, "  goto L%d;\n", c.label); put(&body, "E%d:;\n", c.label); }
        cp--;
        sp = c.height; for (int k = 0; k < c.nr; k++) push(c.res[k]);
        if (c.op != 0x03) put(&body, "L%d:;\n", c.label);
        break;
      }
      case 0x0c: branch((int)u32v(&r), "  "); unreachable(); break;
      case 0x0d: {
        int d = (int)u32v(&r); char cond[16]; snprintf(cond, sizeof cond, "%s", top(0)); pop();
        put(&body, "  if (%s) {\n", cond); branch(d, "    "); put(&body, "  }\n");
        break;
      }
      case 0x0e: {
        uint32_t n = u32v(&r); char cond[16]; snprintf(cond, sizeof cond, "%s", top(0)); pop();
        put(&body, "  switch (%s) {\n", cond);
        for (uint32_t i = 0; i < n; i++) { int d = (int)u32v(&r); put(&body, "  case %u:\n", i); branch(d, "    "); }
        int d = (int)u32v(&r); put(&body, "  default:\n"); branch(d, "    "); put(&body, "  }\n");
        unreachable(); break;
      }
      case 0x0f: branch(cp - 1, "  "); unreachable(); break;
      case 0x10: {
        uint32_t f = u32v(&r); const FType* ft = func_type(f); char target[512];
        if (f < nimports) { snprintf(target, sizeof target, "w2c_%s_%s", mangle(imports[f].mod), mangle(imports[f].field)); char first[600]; snprintf(first, sizeof first, "instance->w2c_%s_instance", mangle(imports[f].mod)); call(ft, target, first); }
        else { snprintf(target, sizeof target, "fn%u", f); call(ft, target, "instance"); }
        break;
      }
      case 0x11: {
        uint32_t ti = u32v(&r), tab = u32v(&r);
        if (ti >= ntypes || tab >= ntables) die("bad call_indirect");
        const FType* ft = &types[ti];
        char idxv[16]; snprintf(idxv, sizeof idxv, "%s", top(0)); pop();
        Buf target = {0};
        put(&target, "((%s (*)", rty(ft)); params(&target, ft, "void*", 0);
        put(&target, ")tin_indirect(&instance->w2c_T%u, %s, &tin_type%d))", tab, idxv, ft->canon);
        Buf first = {0};
        put(&first, "instance->w2c_T%u.data[%s].module_instance", tab, idxv);
        /* the check runs first: its own statement, before the instance of that slot is read */
        put(&body, "  (void)tin_indirect(&instance->w2c_T%u, %s, &tin_type%d);\n", tab, idxv, ft->canon);
        call(ft, target.s, first.s);
        free(target.s); free(first.s);
        break;
      }
      case 0x1a: pop(); break;
      case 0x1c: { uint32_t n = u32v(&r); bytes(&r, n); } /* fall through */
      case 0x1b: {
        char c[16], a[16], b[16]; snprintf(a, sizeof a, "%s", top(2)); snprintf(b, sizeof b, "%s", top(1)); snprintf(c, sizeof c, "%s", top(0));
        pop(); pop(); uint8_t ty = pop(); push(ty);
        put(&body, "  %s = %s ? %s : %s;\n", top(0), c, a, b);
        break;
      }
      case 0x20: { uint32_t l = u32v(&r); if (l >= nlocals) die("bad local"); push(locals[l]); put(&body, "  %s = l%u;\n", top(0), l); break; }
      case 0x21: { uint32_t l = u32v(&r); if (l >= nlocals) die("bad local"); put(&body, "  l%u = %s;\n", l, top(0)); pop(); break; }
      case 0x22: { uint32_t l = u32v(&r); if (l >= nlocals) die("bad local"); put(&body, "  l%u = %s;\n", l, top(0)); break; }
      case 0x23: { uint32_t g = u32v(&r); if (g >= nglobals) die("bad global"); push(globals[g].type); put(&body, "  %s = instance->w2c_g%u;\n", top(0), g); break; }
      case 0x24: { uint32_t g = u32v(&r); if (g >= nglobals) die("bad global"); put(&body, "  instance->w2c_g%u = %s;\n", g, top(0)); pop(); break; }
      case 0x28: load(&r, "i32_load", 0x7f); break; case 0x29: load(&r, "i64_load", 0x7e); break;
      case 0x2a: load(&r, "f32_load", 0x7d); break; case 0x2b: load(&r, "f64_load", 0x7c); break;
      case 0x2c: load(&r, "i32_load8_s", 0x7f); break; case 0x2d: load(&r, "i32_load8_u", 0x7f); break;
      case 0x2e: load(&r, "i32_load16_s", 0x7f); break; case 0x2f: load(&r, "i32_load16_u", 0x7f); break;
      case 0x30: load(&r, "i64_load8_s", 0x7e); break; case 0x31: load(&r, "i64_load8_u", 0x7e); break;
      case 0x32: load(&r, "i64_load16_s", 0x7e); break; case 0x33: load(&r, "i64_load16_u", 0x7e); break;
      case 0x34: load(&r, "i64_load32_s", 0x7e); break; case 0x35: load(&r, "i64_load32_u", 0x7e); break;
      case 0x36: store(&r, "i32_store"); break; case 0x37: store(&r, "i64_store"); break;
      case 0x38: store(&r, "f32_store"); break; case 0x39: store(&r, "f64_store"); break;
      case 0x3a: store(&r, "i32_store8"); break; case 0x3b: store(&r, "i32_store16"); break;
      case 0x3c: store(&r, "i64_store8"); break; case 0x3d: store(&r, "i64_store16"); break; case 0x3e: store(&r, "i64_store32"); break;
      case 0x3f: u8_(&r); push(0x7f); put(&body, "  %s = (u32)instance->w2c_memory.pages;\n", top(0)); break;
      case 0x40: u8_(&r); put(&body, "  %s = (u32)wasm_rt_grow_memory(&instance->w2c_memory, %s);\n  TIN_RELOAD;\n", top(0), top(0)); break;
      case 0x41: { uint32_t v = (uint32_t)sleb(&r); push(0x7f); put(&body, "  %s = %uu;\n", top(0), v); break; }
      case 0x42: { uint64_t v = (uint64_t)sleb(&r); push(0x7e); put(&body, "  %s = %lluull;\n", top(0), (unsigned long long)v); break; }
      case 0x43: { uint32_t v; memcpy(&v, bytes(&r, 4), 4); push(0x7d); put(&body, "  %s = f32_from(%uu);\n", top(0), v); break; }
      case 0x44: { uint64_t v; memcpy(&v, bytes(&r, 8), 8); push(0x7c); put(&body, "  %s = f64_from(%lluull);\n", top(0), (unsigned long long)v); break; }
      case 0xfc: {
        uint32_t s = u32v(&r);
        static const char* sat[] = {"i32_sat_f32_s", "i32_sat_f32_u", "i32_sat_f64_s", "i32_sat_f64_u", "i64_sat_f32_s", "i64_sat_f32_u", "i64_sat_f64_s", "i64_sat_f64_u"};
        if (s < 8) { char f[64]; snprintf(f, sizeof f, "%s(%%s)", sat[s]); unop(f, s < 4 ? 0x7f : 0x7e); }
        else if (s == 10) { u8_(&r); u8_(&r); put(&body, "  tin_copy(&instance->w2c_memory, %s, %s, %s);\n", top(2), top(1), top(0)); pop(); pop(); pop(); }
        else if (s == 11) { u8_(&r); put(&body, "  tin_fill(&instance->w2c_memory, %s, %s, %s);\n", top(2), top(1), top(0)); pop(); pop(); pop(); }
        else die("opcode 0xfc %u is not supported", s);
        break;
      }
      default: numeric(op); break;
    }
  }
  if (r.p != r.end) die("function %u: bytes after its end", idx + nimports);
  /* after a catch (a longjmp) a local changed inside the try must still hold its value: volatile, where there is a try */
  const char* vol = ntries ? "volatile " : "";
  /* where the memory is and how long it is: in locals, except after a catch could leave them stale */
  int cached = has_memory && !ntries;
  if (cached) put(out, "#define TIN_MD tin_md\n#define TIN_MS tin_ms\n#define TIN_RELOAD (tin_md = instance->w2c_memory.data, tin_ms = instance->w2c_memory.size)\n");
  else if (has_memory) put(out, "#define TIN_MD instance->w2c_memory.data\n#define TIN_MS instance->w2c_memory.size\n#define TIN_RELOAD ((void)0)\n");
  else put(out, "#define TIN_RELOAD ((void)0)\n");
  put(out, "static %s fn%u(w2c_tin* instance", rty(t), idx + nimports);
  for (int k = 0; k < t->np; k++) put(out, ", %s%s l%d", vol, cty(t->p[k]), k);
  put(out, ") {\n  (void)instance;\n");
  if (cached) put(out, "  u8* tin_md; u64 tin_ms;\n  TIN_RELOAD;\n");
  for (uint32_t l = (uint32_t)t->np; l < nlocals; l++) put(out, "  %s%s l%u = 0;\n", vol, cty(locals[l]), l);
  for (int i = 0; i < ntries; i++) put(out, "  wasm_rt_jmp_buf tin_here%d;\n  wasm_rt_jmp_buf* volatile tin_prev%d = 0;\n", tries[i], tries[i]);
  for (int d = 0; d < MAXSTACK && d < maxslot + 16; d++) {
    if (used[d] & 1) put(out, "  u32 i%d = 0;\n", d);
    if (used[d] & 2) put(out, "  u64 j%d = 0;\n", d);
    if (used[d] & 4) put(out, "  f32 f%d = 0;\n", d);
    if (used[d] & 8) put(out, "  f64 d%d = 0;\n", d);
  }
  put(out, "%s}\n#undef TIN_MD\n#undef TIN_MS\n#undef TIN_RELOAD\n\n", body.s);
  free(locals);
}

/* ---- the prelude of the generated file: wasm's operators in C ---- */
static const char* PRELUDE =
  "#include <math.h>\n#include <stdint.h>\n#include <string.h>\n"
  "#if defined(__clang__)\n#pragma clang fp contract(off)\n#elif defined(__GNUC__)\n#pragma GCC optimize(\"fp-contract=off\")\n#endif\n"
  "#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__\n#error \"tin's bootstrap needs a little-endian machine\"\n#endif\n"
  "#define TIN_TRAP(x) wasm_rt_trap(WASM_RT_TRAP_##x)\n"
  "#define TIN_CHECK(m, a, n) if (__builtin_expect((u64)(a) + (n) > (m)->size, 0)) TIN_TRAP(OOB)\n"
  "#define TIN_CHECK_AT(size, a, n) if (__builtin_expect((u64)(a) + (n) > (size), 0)) TIN_TRAP(OOB)\n"
  "#define LOAD(name, mt, rt, via) static inline rt name(const u8* d, u64 size, u64 a) { mt v; TIN_CHECK_AT(size, a, sizeof v); memcpy(&v, d + a, sizeof v); return (rt)(via)v; }\n"
  "LOAD(i32_load, u32, u32, u32)\nLOAD(i64_load, u64, u64, u64)\nLOAD(f32_load, f32, f32, f32)\nLOAD(f64_load, f64, f64, f64)\n"
  "LOAD(i32_load8_s, s8, u32, s32)\nLOAD(i32_load8_u, u8, u32, u32)\nLOAD(i32_load16_s, s16, u32, s32)\nLOAD(i32_load16_u, u16, u32, u32)\n"
  "LOAD(i64_load8_s, s8, u64, s64)\nLOAD(i64_load8_u, u8, u64, u64)\nLOAD(i64_load16_s, s16, u64, s64)\nLOAD(i64_load16_u, u16, u64, u64)\nLOAD(i64_load32_s, s32, u64, s64)\nLOAD(i64_load32_u, u32, u64, u64)\n"
  "#define STORE(name, mt, vt) static inline void name(u8* d, u64 size, u64 a, vt x) { mt v = (mt)x; TIN_CHECK_AT(size, a, sizeof v); memcpy(d + a, &v, sizeof v); }\n"
  "STORE(i32_store, u32, u32)\nSTORE(i64_store, u64, u64)\nSTORE(f32_store, f32, f32)\nSTORE(f64_store, f64, f64)\nSTORE(i32_store8, u8, u32)\nSTORE(i32_store16, u16, u32)\nSTORE(i64_store8, u8, u64)\nSTORE(i64_store16, u16, u64)\nSTORE(i64_store32, u32, u64)\n"
  "static inline void tin_copy(wasm_rt_memory_t* m, u32 d, u32 s, u32 n) { TIN_CHECK(m, d, n); TIN_CHECK(m, s, n); if (n) memmove(m->data + d, m->data + s, n); }\n"
  "static inline void tin_fill(wasm_rt_memory_t* m, u32 d, u32 v, u32 n) { TIN_CHECK(m, d, n); if (n) memset(m->data + d, (int)(v & 255), n); }\n"
  "static inline u32 i32_clz(u32 x) { return x ? (u32)__builtin_clz(x) : 32; }\nstatic inline u32 i32_ctz(u32 x) { return x ? (u32)__builtin_ctz(x) : 32; }\n"
  "static inline u64 i64_clz(u64 x) { return x ? (u64)__builtin_clzll(x) : 64; }\nstatic inline u64 i64_ctz(u64 x) { return x ? (u64)__builtin_ctzll(x) : 64; }\n"
  "static inline u32 i32_rotl(u32 x, u32 n) { n &= 31; return n ? (x << n) | (x >> (32 - n)) : x; }\nstatic inline u32 i32_rotr(u32 x, u32 n) { n &= 31; return n ? (x >> n) | (x << (32 - n)) : x; }\n"
  "static inline u64 i64_rotl(u64 x, u64 n) { n &= 63; return n ? (x << n) | (x >> (64 - n)) : x; }\nstatic inline u64 i64_rotr(u64 x, u64 n) { n &= 63; return n ? (x >> n) | (x << (64 - n)) : x; }\n"
  "#define DIVS(name, ut, st, min) static inline ut name(ut x, ut y) { if (!y) TIN_TRAP(DIV_BY_ZERO); if ((st)x == min && (st)y == -1) TIN_TRAP(INT_OVERFLOW); return (ut)((st)x / (st)y); }\n"
  "DIVS(i32_div_s, u32, s32, INT32_MIN)\nDIVS(i64_div_s, u64, s64, INT64_MIN)\n"
  "#define REMS(name, ut, st) static inline ut name(ut x, ut y) { if (!y) TIN_TRAP(DIV_BY_ZERO); if ((st)y == -1) return 0; return (ut)((st)x % (st)y); }\n"
  "REMS(i32_rem_s, u32, s32)\nREMS(i64_rem_s, u64, s64)\n"
  "#define DIVU(name, ut, op) static inline ut name(ut x, ut y) { if (!y) TIN_TRAP(DIV_BY_ZERO); return x op y; }\n"
  "DIVU(i32_div_u, u32, /)\nDIVU(i64_div_u, u64, /)\nDIVU(i32_rem_u, u32, %)\nDIVU(i64_rem_u, u64, %)\n"
  "static inline u32 i32_bits(f32 x) { u32 v; memcpy(&v, &x, 4); return v; }\nstatic inline u64 i64_bits(f64 x) { u64 v; memcpy(&v, &x, 8); return v; }\n"
  "static inline f32 f32_from(u32 x) { f32 v; memcpy(&v, &x, 4); return v; }\nstatic inline f64 f64_from(u64 x) { f64 v; memcpy(&v, &x, 8); return v; }\n"
  /* arithmetic that makes a NaN makes the quiet one with the same payload: what wasm2c's builds do on these CPUs */
  "static inline f32 f32_q(f32 x) { return __builtin_expect(x != x, 0) ? f32_from(i32_bits(x) | 0x00400000u) : x; }\n"
  "static inline f64 f64_q(f64 x) { return __builtin_expect(x != x, 0) ? f64_from(i64_bits(x) | 0x0008000000000000ull) : x; }\n"
  "static inline f32 f32_abs(f32 x) { return f32_from(i32_bits(x) & 0x7fffffffu); }\nstatic inline f64 f64_abs(f64 x) { return f64_from(i64_bits(x) & 0x7fffffffffffffffull); }\n"
  "static inline f32 f32_neg(f32 x) { return f32_from(i32_bits(x) ^ 0x80000000u); }\nstatic inline f64 f64_neg(f64 x) { return f64_from(i64_bits(x) ^ 0x8000000000000000ull); }\n"
  "static inline f32 f32_copysign(f32 x, f32 y) { return f32_from((i32_bits(x) & 0x7fffffffu) | (i32_bits(y) & 0x80000000u)); }\n"
  "static inline f64 f64_copysign(f64 x, f64 y) { return f64_from((i64_bits(x) & 0x7fffffffffffffffull) | (i64_bits(y) & 0x8000000000000000ull)); }\n"
  "#define ROUND(name, t, q, fn) static inline t name(t x) { return x != x ? q(x) : fn(x); }\n"
  "ROUND(f32_ceil, f32, f32_q, ceilf)\nROUND(f32_floor, f32, f32_q, floorf)\nROUND(f32_trunc, f32, f32_q, truncf)\nROUND(f32_nearest, f32, f32_q, nearbyintf)\nROUND(f32_sqrt, f32, f32_q, sqrtf)\n"
  "ROUND(f64_ceil, f64, f64_q, ceil)\nROUND(f64_floor, f64, f64_q, floor)\nROUND(f64_trunc, f64, f64_q, trunc)\nROUND(f64_nearest, f64, f64_q, nearbyint)\nROUND(f64_sqrt, f64, f64_q, sqrt)\n"
  "#define MINMAX(name, t, q, op, zero) static inline t name(t x, t y) { if (x != x) return q(x); if (y != y) return q(y); if (x == 0 && y == 0) return zero; return x op y ? x : y; }\n"
  "MINMAX(f32_min, f32, f32_q, <, signbit(x) ? x : y)\nMINMAX(f32_max, f32, f32_q, >, signbit(x) ? y : x)\nMINMAX(f64_min, f64, f64_q, <, signbit(x) ? x : y)\nMINMAX(f64_max, f64, f64_q, >, signbit(x) ? y : x)\n"
  "static inline f32 f32_demote(f64 x) { return f32_q((f32)x); }\nstatic inline f64 f64_promote(f32 x) { return f64_q((f64)x); }\n"
  /* truncations: lo < x < hi (or lo <= x) is the range whose truncation fits */
  "#define TRUNC(name, ft, rt, ct, ok) static inline rt name(ft x) { if (x != x) TIN_TRAP(INVALID_CONVERSION); if (!(ok)) TIN_TRAP(INT_OVERFLOW); return (rt)(ct)x; }\n"
  "TRUNC(i32_trunc_f32_s, f32, u32, s32, x >= -2147483648.f && x < 2147483648.f)\n"
  "TRUNC(i32_trunc_f32_u, f32, u32, u32, x > -1.f && x < 4294967296.f)\n"
  "TRUNC(i32_trunc_f64_s, f64, u32, s32, x > -2147483649. && x < 2147483648.)\n"
  "TRUNC(i32_trunc_f64_u, f64, u32, u32, x > -1. && x < 4294967296.)\n"
  "TRUNC(i64_trunc_f32_s, f32, u64, s64, x >= -9223372036854775808.f && x < 9223372036854775808.f)\n"
  "TRUNC(i64_trunc_f32_u, f32, u64, u64, x > -1.f && x < 18446744073709551616.f)\n"
  "TRUNC(i64_trunc_f64_s, f64, u64, s64, x >= -9223372036854775808. && x < 9223372036854775808.)\n"
  "TRUNC(i64_trunc_f64_u, f64, u64, u64, x > -1. && x < 18446744073709551616.)\n"
  "#define SAT(name, ft, rt, ct, ok, low, lo, hi) static inline rt name(ft x) { if (x != x) return 0; if (ok) return (rt)(ct)x; return (rt)((low) ? (ct)(lo) : (ct)(hi)); }\n"
  "SAT(i32_sat_f32_s, f32, u32, s32, x >= -2147483648.f && x < 2147483648.f, x < 0, INT32_MIN, INT32_MAX)\n"
  "SAT(i32_sat_f32_u, f32, u32, u32, x > -1.f && x < 4294967296.f, x < 0, 0, UINT32_MAX)\n"
  "SAT(i32_sat_f64_s, f64, u32, s32, x > -2147483649. && x < 2147483648., x < 0, INT32_MIN, INT32_MAX)\n"
  "SAT(i32_sat_f64_u, f64, u32, u32, x > -1. && x < 4294967296., x < 0, 0, UINT32_MAX)\n"
  "SAT(i64_sat_f32_s, f32, u64, s64, x >= -9223372036854775808.f && x < 9223372036854775808.f, x < 0, INT64_MIN, INT64_MAX)\n"
  "SAT(i64_sat_f32_u, f32, u64, u64, x > -1.f && x < 18446744073709551616.f, x < 0, 0, UINT64_MAX)\n"
  "SAT(i64_sat_f64_s, f64, u64, s64, x >= -9223372036854775808. && x < 9223372036854775808., x < 0, INT64_MIN, INT64_MAX)\n"
  "SAT(i64_sat_f64_u, f64, u64, u64, x > -1. && x < 18446744073709551616., x < 0, 0, UINT64_MAX)\n"
  "static inline wasm_rt_function_ptr_t tin_indirect(const wasm_rt_funcref_table_t* t, u32 i, const char* type) {\n"
  "  if (i >= t->size || !t->data[i].func || t->data[i].func_type != type) TIN_TRAP(CALL_INDIRECT);\n  return t->data[i].func;\n}\n\n";

static void translate(Buf* h, Buf* c, const char* hname) {
  put(h, "/* generated by bootstrap/w2c.c: do not edit */\n#ifndef TIN_H_GENERATED_\n#define TIN_H_GENERATED_\n\n#include \"wasm-rt.h\"\n#include <stdint.h>\n\n");
  put(h, "#ifndef WASM_RT_CORE_TYPES_DEFINED\n#define WASM_RT_CORE_TYPES_DEFINED\ntypedef uint8_t u8;\ntypedef int8_t s8;\ntypedef uint16_t u16;\ntypedef int16_t s16;\ntypedef uint32_t u32;\ntypedef int32_t s32;\ntypedef uint64_t u64;\ntypedef int64_t s64;\ntypedef float f32;\ntypedef double f64;\n#endif\n\n");
  /* import modules, in order of first appearance */
  char** mods = xalloc((nimports + 1) * sizeof *mods); uint32_t nmods = 0;
  for (uint32_t i = 0; i < nimports; i++) {
    uint32_t k = 0; while (k < nmods && strcmp(mods[k], imports[i].mod)) k++;
    if (k == nmods) mods[nmods++] = imports[i].mod;
  }
  for (uint32_t k = 0; k < nmods; k++) put(h, "struct w2c_%s;\n", mangle(mods[k]));
  put(h, "\ntypedef struct w2c_%s {\n", M);
  for (uint32_t k = 0; k < nmods; k++) put(h, "  struct w2c_%s* w2c_%s_instance;\n", mangle(mods[k]), mangle(mods[k]));
  for (uint32_t g = 0; g < nglobals; g++) put(h, "  %s w2c_g%u;\n", cty(globals[g].type), g);
  if (has_memory) put(h, "  wasm_rt_memory_t w2c_memory;\n");
  for (uint32_t t = 0; t < ntables; t++) put(h, "  wasm_rt_funcref_table_t w2c_T%u;\n", t);
  put(h, "} w2c_%s;\n\n", M);
  put(h, "void wasm2c_%s_instantiate(w2c_%s*", M, M);
  for (uint32_t k = 0; k < nmods; k++) put(h, ", struct w2c_%s*", mangle(mods[k]));
  put(h, ");\nvoid wasm2c_%s_free(w2c_%s*);\n\n", M, M);
  for (uint32_t i = 0; i < nimports; i++) {
    const FType* t = func_type(i); char first[600]; snprintf(first, sizeof first, "struct w2c_%s*", mangle(imports[i].mod));
    put(h, "%s w2c_%s_%s", rty(t), mangle(imports[i].mod), mangle(imports[i].field)); params(h, t, first, 0); put(h, ";\n");
  }
  put(h, "\n");

  put(c, "/* generated by bootstrap/w2c.c: do not edit */\n#include \"%s\"\n", hname);
  put(c, "%s", PRELUDE);
  if (ntags) put(c, "#include \"wasm-rt-exceptions.h\"\n");
  for (uint32_t i = 0; i < ntags; i++) put(c, "static const char tin_tag%u = 0;\n", i);
  if (strcmp(M, "tin") != 0) die("the module name must be tin");
  for (uint32_t i = 0; i < ntypes; i++) if (types[i].canon == (int)i) put(c, "static const char tin_type%u = 0;\n", i);
  put(c, "\n");
  for (uint32_t i = 0; i < nfuncs; i++) { const FType* t = &types[ftype[i]]; put(c, "static %s fn%u", rty(t), i + nimports); params(c, t, "w2c_tin*", 0); put(c, ";\n"); }
  put(c, "\n");
  /* an imported function reached through a table takes the instance like any other */
  uint8_t* wrapped = xalloc(nimports + 1);
  for (uint32_t e = 0; e < nelems; e++)
    for (uint32_t k = 0; k < elems[e].n; k++) {
      uint32_t f = elems[e].funcs[k];
      if (f < nimports && !wrapped[f]) {
        const FType* t = func_type(f); wrapped[f] = 1;
        put(c, "static %s fn%u", rty(t), f); params(c, t, "w2c_tin* instance", 1);
        put(c, " { %sw2c_%s_%s(instance->w2c_%s_instance", t->nr ? "return " : "", mangle(imports[f].mod), mangle(imports[f].field), mangle(imports[f].mod));
        for (int p = 0; p < t->np; p++) put(c, ", l%d", p);
        put(c, "); }\n");
      }
    }
  for (uint32_t i = 0; i < nfuncs; i++) function(c, i);

  for (uint32_t d = 0; d < ndatas; d++) {
    if (!datas[d].active) die("passive data segments are not supported");
    if (!datas[d].n) continue;
    put(c, "static const u8 tin_data%u[%u] = {", d, datas[d].n);
    for (uint32_t i = 0; i < datas[d].n; i++) put(c, "%s%u,", i % 24 ? "" : "\n  ", datas[d].data[i]);
    put(c, "\n};\n");
  }
  put(c, "\nvoid wasm2c_%s_instantiate(w2c_%s* instance", M, M);
  for (uint32_t k = 0; k < nmods; k++) put(c, ", struct w2c_%s* m%u", mangle(mods[k]), k);
  put(c, ") {\n");
  for (uint32_t k = 0; k < nmods; k++) put(c, "  instance->w2c_%s_instance = m%u;\n", mangle(mods[k]), k);
  for (uint32_t g = 0; g < nglobals; g++) {
    const char* conv = globals[g].type == 0x7d ? "f32_from" : globals[g].type == 0x7c ? "f64_from" : "";
    put(c, "  instance->w2c_g%u = %s(%lluull);\n", g, conv, (unsigned long long)globals[g].bits);
  }
  for (uint32_t t = 0; t < ntables; t++) put(c, "  wasm_rt_allocate_funcref_table(&instance->w2c_T%u, %u, %uu);\n", t, tables[t].min, tables[t].has_max ? tables[t].max : 0xffffffffu);
  if (has_memory) put(c, "  wasm_rt_allocate_memory(&instance->w2c_memory, %u, %u, false, WASM_DEFAULT_PAGE_SIZE);\n", memory_.min, memory_.has_max ? memory_.max : 65536u);
  for (uint32_t e = 0; e < nelems; e++) {
    Elem* el = &elems[e];
    if (el->table >= ntables) die("element segment for a missing table");
    if ((uint64_t)el->offset + el->n > tables[el->table].min) die("element segment does not fit its table");
    for (uint32_t k = 0; k < el->n; k++) {
      uint32_t f = el->funcs[k];
      put(c, "  { wasm_rt_funcref_t* e = &instance->w2c_T%u.data[%u]; e->func_type = &tin_type%d; e->func = (wasm_rt_function_ptr_t)fn%u; e->module_instance = instance; }\n", el->table, el->offset + k, func_type(f)->canon, f);
    }
  }
  for (uint32_t d = 0; d < ndatas; d++) {
    put(c, "  TIN_CHECK(&instance->w2c_memory, %uull, %uu);\n", datas[d].offset, datas[d].n);
    if (datas[d].n) put(c, "  memcpy(instance->w2c_memory.data + %uull, tin_data%u, %u);\n", datas[d].offset, d, datas[d].n);
  }
  if (start_func >= 0) { if ((uint64_t)start_func < nimports) die("an imported start function"); put(c, "  fn%lld(instance);\n", (long long)start_func); }
  put(c, "}\n\nvoid wasm2c_%s_free(w2c_%s* instance) {\n  (void)instance;\n", M, M);
  for (uint32_t t = 0; t < ntables; t++) put(c, "  wasm_rt_free_funcref_table(&instance->w2c_T%u);\n", t);
  if (has_memory) put(c, "  wasm_rt_free_memory(&instance->w2c_memory);\n");
  put(c, "}\n");
  for (uint32_t i = 0; i < nexports; i++) {
    Export* x = &exports_[i];
    if (x->kind != 0 || x->index < nimports) continue;
    const FType* t = func_type(x->index); char first[64]; snprintf(first, sizeof first, "w2c_%s* instance", M);
    put(h, "%s w2c_%s_%s", rty(t), M, mangle(x->name)); params(h, t, first, 0); put(h, ";\n");
    put(c, "%s w2c_%s_%s", rty(t), M, mangle(x->name)); params(c, t, first, 1);
    put(c, " { %sfn%u(instance", t->nr ? "return " : "", x->index);
    for (int p = 0; p < t->np; p++) put(c, ", l%d", p);
    put(c, "); }\n");
  }
  put(h, "\n#endif\n");
}

static uint8_t* slurp(const char* path, size_t* len) {
  FILE* f = fopen(path, "rb"); if (!f) die("cannot read %s", path);
  size_t n = 0, cap = 1 << 20; uint8_t* b = xalloc(cap);
  for (;;) {
    n += fread(b + n, 1, cap - n, f);
    if (n < cap) break;
    cap *= 2; b = realloc(b, cap); if (!b) die("out of memory");
  }
  if (ferror(f)) die("cannot read %s", path);
  fclose(f); *len = n; return b;
}

static void spill(const char* path, const void* data, size_t n) {
  FILE* f = fopen(path, "wb");
  if (!f || fwrite(data, 1, n, f) != n || fclose(f) != 0) die("cannot write %s", path);
}

int main(int argc, char** argv) {
  const char *in = NULL, *out = NULL;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--version")) { puts(VERSION); return 0; }
    else if (!strcmp(argv[i], "-o") && i + 1 < argc) out = argv[++i];
    else if (!strcmp(argv[i], "-n") && i + 1 < argc) M = argv[++i];
    else if (!strncmp(argv[i], "--num-outputs=", 14)) {} /* tin run asks wabt to split the C; one file is written here */
    else if (argv[i][0] != '-' && !in) in = argv[i];
    else die("usage: w2c in.wasm -o out.c [-n tin]");
  }
  size_t ol = out ? strlen(out) : 0;
  if (!in || !out || ol < 3 || strcmp(out + ol - 2, ".c") != 0) die("usage: w2c in.wasm -o out.c [-n tin]");
  size_t len; uint8_t* wasm = slurp(in, &len);
  const char* keep = getenv("TIN_W2C_KEEP");
  if (keep && *keep) spill(keep, wasm, len);
  parse(wasm, len);
  char* hpath = xalloc(ol + 1); memcpy(hpath, out, ol); hpath[ol - 1] = 'h';
  const char* slash = strrchr(hpath, '/');
  Buf h = {0}, c = {0};
  translate(&h, &c, slash ? slash + 1 : hpath);
  spill(hpath, h.s, h.n);
  spill(out, c.s, c.n);
  return 0;
}
