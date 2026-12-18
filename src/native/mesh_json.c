// std/mesh natively: JSON off the network (see mesh_json.h). Tested against JSON.parse under AddressSanitizer and
// UndefinedBehaviorSanitizer (tests/mesh-native-json.test.ts).
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mesh_json.h"

void mj_put(MjBuf* b, const char* p, size_t n) {
  if (b->bad) return;
  if (n > (size_t)-1 / 4 - b->n) { b->bad = 1; return; }
  if (b->n + n + 1 > b->cap) {
    size_t cap = b->cap ? b->cap : 64;
    while (cap < b->n + n + 1) cap *= 2;
    char* q = realloc(b->p, cap);
    if (!q) { b->bad = 1; return; }
    b->p = q;
    b->cap = cap;
  }
  if (n) memcpy(b->p + b->n, p, n);
  b->n += n;
  b->p[b->n] = 0;
}
void mj_text(MjBuf* b, const char* s) { mj_put(b, s, strlen(s)); }
void mj_drop(MjBuf* b) {
  free(b->p);
  memset(b, 0, sizeof *b);
}

void mj_quote(MjBuf* b, const char* s, size_t n) {
  static const char hex[] = "0123456789abcdef";
  mj_put(b, "\"", 1);
  size_t from = 0;
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c >= 0x20 && c != '"' && c != '\\') continue;
    mj_put(b, s + from, i - from);
    from = i + 1;
    char e[6] = {'\\', 0, '0', '0', 0, 0};
    size_t en = 2;
    switch (c) {
      case '"': e[1] = '"'; break;
      case '\\': e[1] = '\\'; break;
      case '\b': e[1] = 'b'; break;
      case '\f': e[1] = 'f'; break;
      case '\n': e[1] = 'n'; break;
      case '\r': e[1] = 'r'; break;
      case '\t': e[1] = 't'; break;
      default: e[1] = 'u'; e[4] = hex[c >> 4]; e[5] = hex[c & 15]; en = 6;
    }
    mj_put(b, e, en);
  }
  mj_put(b, s + from, n - from);
  mj_put(b, "\"", 1);
}

/** The shortest digits that read back as x (x finite, not 0): d[0..k) and the power of ten of the first one. */
static int shortest(double x, char* d, int* e10) {
  char t[40];
  for (int p = 0; p < 17; p++) {
    snprintf(t, sizeof t, "%.*e", p, fabs(x));
    int ok = strtod(t, NULL) == fabs(x);
    if (!ok && p > 0) {
      // at a power of two the nearest p+1 digits can miss while a neighbour reads back: try one step either way
      char* at = strchr(t, 'e');
      for (int step = -1; step <= 1 && !ok; step += 2) {
        char u[40];
        memcpy(u, t, sizeof u);
        int i = (int)(at - t) - 1;
        for (; i >= 0; i--) {
          if (u[i] == '.') continue;
          if (step > 0 && u[i] == '9') u[i] = '0';
          else if (step < 0 && u[i] == '0') u[i] = '9';
          else { u[i] = (char)(u[i] + step); break; }
        }
        if (i >= 0 && u[0] != '0' && strtod(u, NULL) == fabs(x)) memcpy(t, u, sizeof t), ok = 1;
      }
    }
    if (ok || p == 16) {
      int k = 0;
      char* c = t;
      for (; *c && *c != 'e'; c++)
        if (*c != '.') d[k++] = *c;
      *e10 = atoi(c + 1);
      while (k > 1 && d[k - 1] == '0') k--;
      return k;
    }
  }
  return 0;
}

static void zeros(MjBuf* b, int n) {
  while (n-- > 0) mj_put(b, "0", 1);
}
static void power(MjBuf* b, int e, int width) {
  char t[16];
  snprintf(t, sizeof t, "e%c%0*d", e < 0 ? '-' : '+', width, e < 0 ? -e : e);
  mj_text(b, t);
}

void mj_number(MjBuf* b, double x) {
  if (x != x) { mj_text(b, "NaN"); return; }
  if (x == 0) { mj_text(b, "0"); return; }
  if (x < 0) mj_put(b, "-", 1);
  if (isinf(x)) { mj_text(b, "Infinity"); return; }
  char d[24];
  int e;
  int k = shortest(x, d, &e), n = e + 1;
  if (k <= n && n <= 21) { mj_put(b, d, (size_t)k); zeros(b, n - k); }
  else if (0 < n && n <= 21) { mj_put(b, d, (size_t)n); mj_put(b, ".", 1); mj_put(b, d + n, (size_t)(k - n)); }
  else if (-6 < n && n <= 0) { mj_text(b, "0."); zeros(b, -n); mj_put(b, d, (size_t)k); }
  else {
    mj_put(b, d, 1);
    if (k > 1) { mj_put(b, ".", 1); mj_put(b, d + 1, (size_t)(k - 1)); }
    power(b, e, 1);
  }
}

void mj_pyfloat(MjBuf* b, double x) {
  if (x == 0) { mj_text(b, signbit(x) ? "-0.0" : "0.0"); return; }
  if (x < 0) mj_put(b, "-", 1);
  char d[24];
  int e;
  int k = shortest(x, d, &e);
  if (e < -4 || e >= 16) {
    mj_put(b, d, 1);
    if (k > 1) { mj_put(b, ".", 1); mj_put(b, d + 1, (size_t)(k - 1)); }
    power(b, e, 2);
  } else if (e < 0) { mj_text(b, "0."); zeros(b, -e - 1); mj_put(b, d, (size_t)k); }
  else if (k <= e + 1) { mj_put(b, d, (size_t)k); zeros(b, e + 1 - k); mj_text(b, ".0"); }
  else { mj_put(b, d, (size_t)e + 1); mj_put(b, ".", 1); mj_put(b, d + e + 1, (size_t)(k - e - 1)); }
}

/** The array index a name is (0 … 2^32 - 2, written plainly), or -1. */
static double array_index(const char* k, size_t n) {
  if (!n || n > 10 || (n > 1 && k[0] == '0')) return -1;
  double v = 0;
  for (size_t i = 0; i < n; i++) {
    if (k[i] < '0' || k[i] > '9') return -1;
    v = v * 10 + (k[i] - '0');
  }
  return v < 4294967295.0 ? v : -1;
}

typedef struct {
  const MjNode* node;
  int at, first, last;
  double index;
} Name;

static int same_names(const void* x, const void* y) {
  const Name *a = x, *b = y;
  size_t n = a->node->key_len < b->node->key_len ? a->node->key_len : b->node->key_len;
  int c = memcmp(a->node->key, b->node->key, n);
  if (c) return c;
  if (a->node->key_len != b->node->key_len) return a->node->key_len < b->node->key_len ? -1 : 1;
  return a->at - b->at;
}
static int property_order(const void* x, const void* y) {
  const Name *a = x, *b = y;
  if ((a->index >= 0) != (b->index >= 0)) return a->index >= 0 ? -1 : 1;
  if (a->index >= 0 && a->index != b->index) return a->index < b->index ? -1 : 1;
  return a->first - b->first;
}

int mj_members(const MjDoc* d, int at, int* m, int count) {
  Name* names = malloc((size_t)(count ? count : 1) * sizeof *names);
  if (!names) return -1;
  int n = 0;
  for (int i = at + 1; i < d->nodes[at].next && n < count; i = d->nodes[i].next, n++) {
    Name x = {&d->nodes[i], i, i, i, array_index(d->nodes[i].key, d->nodes[i].key_len)};
    names[n] = x;
  }
  // a name said again keeps its first place and takes its last value
  qsort(names, (size_t)n, sizeof *names, same_names);
  int kept = 0;
  for (int i = 0; i < n; i++) {
    if (kept && names[kept - 1].node->key_len == names[i].node->key_len && !memcmp(names[kept - 1].node->key, names[i].node->key, names[i].node->key_len)) names[kept - 1].last = names[i].at;
    else names[kept++] = names[i];
  }
  qsort(names, (size_t)kept, sizeof *names, property_order);
  for (int i = 0; i < kept; i++) m[i] = names[i].last;
  free(names);
  return kept;
}

int mj_stringify(MjBuf* out, const MjDoc* d, int at) {
  const MjNode* v = &d->nodes[at];
  switch (v->kind) {
    case MJ_NULL: mj_text(out, "null"); break;
    case MJ_FALSE: mj_text(out, "false"); break;
    case MJ_TRUE: mj_text(out, "true"); break;
    case MJ_STRING: mj_quote(out, v->str, v->str_len); break;
    case MJ_NUMBER: {
      char* t = malloc(v->str_len + 1);
      if (!t) return -1;
      memcpy(t, v->str, v->str_len);
      t[v->str_len] = 0;
      double x = strtod(t, NULL);
      free(t);
      if (isfinite(x)) mj_number(out, x); else mj_text(out, "null");
      break;
    }
    case MJ_ARRAY:
      mj_text(out, "[");
      for (int i = at + 1, n = 0; i < v->next; i = d->nodes[i].next, n++) {
        if (n) mj_text(out, ",");
        if (mj_stringify(out, d, i)) return -1;
      }
      mj_text(out, "]");
      break;
    default: {
      int count = 0;
      for (int i = at + 1; i < v->next; i = d->nodes[i].next) count++;
      int* m = malloc((size_t)(count ? count : 1) * sizeof *m);
      int n = m ? mj_members(d, at, m, count) : -1;
      mj_text(out, "{");
      for (int i = 0; i < n; i++) {
        if (i) mj_text(out, ",");
        mj_quote(out, d->nodes[m[i]].key, d->nodes[m[i]].key_len);
        mj_text(out, ":");
        if (mj_stringify(out, d, m[i])) { free(m); return -1; }
      }
      mj_text(out, "}");
      free(m);
      if (n < 0) return -1;
    }
  }
  return out->bad ? -1 : 0;
}

// The WHATWG UTF-8 decoder (what Buffer.toString('utf8') does): one U+FFFD per maximal ill-formed subpart.
void mj_utf8(MjBuf* out, const unsigned char* in, size_t n) {
  size_t from = 0, i = 0;
  while (i < n) {
    unsigned char c = in[i];
    if (c < 0x80) { i++; continue; }
    int need = 0;
    unsigned char lo = 0x80, hi = 0xbf;
    if (c >= 0xc2 && c <= 0xdf) need = 1;
    else if (c >= 0xe0 && c <= 0xef) { need = 2; if (c == 0xe0) lo = 0xa0; if (c == 0xed) hi = 0x9f; }
    else if (c >= 0xf0 && c <= 0xf4) { need = 3; if (c == 0xf0) lo = 0x90; if (c == 0xf4) hi = 0x8f; }
    size_t k = 1;
    int ok = need > 0;
    for (int j = 0; j < need; j++, k++) {
      if (i + k >= n || in[i + k] < lo || in[i + k] > hi) { ok = 0; break; }
      lo = 0x80, hi = 0xbf;
    }
    if (ok) { i += k; continue; }
    mj_put(out, (const char*)in + from, i - from);
    mj_put(out, "\xef\xbf\xbd", 3);
    i += need ? k : 1;
    from = i;
  }
  mj_put(out, (const char*)in + from, n - from);
}

typedef struct {
  MjDoc* d;
  const char* p;
  size_t n, i;
} Parser;

static void space(Parser* s) {
  while (s->i < s->n && (s->p[s->i] == ' ' || s->p[s->i] == '\t' || s->p[s->i] == '\n' || s->p[s->i] == '\r')) s->i++;
}

static int hex4(Parser* s, size_t at, unsigned* out) {
  if (at + 4 > s->n) return -1;
  unsigned v = 0;
  for (size_t k = at; k < at + 4; k++) {
    char c = s->p[k];
    int d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
    if (d < 0) return -1;
    v = v * 16 + (unsigned)d;
  }
  *out = v;
  return 0;
}

// decoded text never takes more bytes than its source, so the pool (the document's size) holds every string and number
static int string(Parser* s, const char** out, size_t* len) {
  if (s->i >= s->n || s->p[s->i] != '"') return -1;
  s->i++;
  char* w = s->d->pool + s->d->used;
  char* start = w;
  for (;;) {
    if (s->i >= s->n) return -1;
    unsigned char c = (unsigned char)s->p[s->i++];
    if (c == '"') break;
    if (c < 0x20) return -1;
    if (c != '\\') { *w++ = (char)c; continue; }
    if (s->i >= s->n) return -1;
    char e = s->p[s->i++];
    switch (e) {
      case '"': *w++ = '"'; break;
      case '\\': *w++ = '\\'; break;
      case '/': *w++ = '/'; break;
      case 'b': *w++ = '\b'; break;
      case 'f': *w++ = '\f'; break;
      case 'n': *w++ = '\n'; break;
      case 'r': *w++ = '\r'; break;
      case 't': *w++ = '\t'; break;
      case 'u': {
        unsigned u, lo;
        if (hex4(s, s->i, &u)) return -1;
        s->i += 4;
        if (u >= 0xd800 && u <= 0xdbff && s->i + 1 < s->n && s->p[s->i] == '\\' && s->p[s->i + 1] == 'u' && !hex4(s, s->i + 2, &lo) && lo >= 0xdc00 && lo <= 0xdfff) {
          u = 0x10000 + ((u - 0xd800) << 10) + (lo - 0xdc00);
          s->i += 6;
        } else if (u >= 0xd800 && u <= 0xdfff) u = 0xfffd, s->d->lone = 1;  // a lone surrogate: what UTF-8 makes of it
        if (u < 0x80) *w++ = (char)u;
        else if (u < 0x800) { *w++ = (char)(0xc0 | (u >> 6)); *w++ = (char)(0x80 | (u & 63)); }
        else if (u < 0x10000) { *w++ = (char)(0xe0 | (u >> 12)); *w++ = (char)(0x80 | ((u >> 6) & 63)); *w++ = (char)(0x80 | (u & 63)); }
        else { *w++ = (char)(0xf0 | (u >> 18)); *w++ = (char)(0x80 | ((u >> 12) & 63)); *w++ = (char)(0x80 | ((u >> 6) & 63)); *w++ = (char)(0x80 | (u & 63)); }
        break;
      }
      default: return -1;
    }
  }
  *out = start;
  *len = (size_t)(w - start);
  s->d->used += *len;
  return 0;
}

static int digits(Parser* s) {
  size_t from = s->i;
  while (s->i < s->n && s->p[s->i] >= '0' && s->p[s->i] <= '9') s->i++;
  return s->i > from ? 0 : -1;
}

static int node(MjDoc* d) {
  if (d->n >= MJ_MAX_NODES) return -1;
  if (d->n == d->cap) {
    int cap = d->cap ? d->cap * 2 : 32;
    MjNode* q = realloc(d->nodes, (size_t)cap * sizeof(MjNode));
    if (!q) return -1;
    d->nodes = q;
    d->cap = cap;
  }
  memset(&d->nodes[d->n], 0, sizeof(MjNode));
  return d->n++;
}

static int value(Parser* s, int depth, const char* key, size_t key_len) {
  if (depth > MJ_MAX_DEPTH) return -1;
  space(s);
  if (s->i >= s->n) return -1;
  int at = node(s->d);
  if (at < 0) return -1;
  s->d->nodes[at].key = key;
  s->d->nodes[at].key_len = key_len;
  char c = s->p[s->i];
  uint8_t kind;
  if (c == '{' || c == '[') {
    char close = c == '{' ? '}' : ']';
    kind = c == '{' ? MJ_OBJECT : MJ_ARRAY;
    s->i++;
    space(s);
    if (s->i < s->n && s->p[s->i] == close) s->i++;
    else
      for (;;) {
        const char* k = NULL;
        size_t kn = 0;
        if (kind == MJ_OBJECT) {
          space(s);
          if (string(s, &k, &kn)) return -1;
          space(s);
          if (s->i >= s->n || s->p[s->i++] != ':') return -1;
        }
        if (value(s, depth + 1, k, kn) < 0) return -1;
        space(s);
        if (s->i >= s->n) return -1;
        char x = s->p[s->i++];
        if (x == close) break;
        if (x != ',') return -1;
      }
  } else if (c == '"') {
    const char* v;
    size_t vn;
    if (string(s, &v, &vn)) return -1;
    kind = MJ_STRING;
    s->d->nodes[at].str = v;
    s->d->nodes[at].str_len = vn;
  } else if (c == '-' || (c >= '0' && c <= '9')) {
    size_t from = s->i;
    if (c == '-') s->i++;
    if (s->i < s->n && s->p[s->i] == '0') s->i++;
    else if (digits(s)) return -1;
    if (s->i < s->n && s->p[s->i] == '.') { s->i++; if (digits(s)) return -1; }
    if (s->i < s->n && (s->p[s->i] == 'e' || s->p[s->i] == 'E')) {
      s->i++;
      if (s->i < s->n && (s->p[s->i] == '+' || s->p[s->i] == '-')) s->i++;
      if (digits(s)) return -1;
    }
    kind = MJ_NUMBER;
    char* w = s->d->pool + s->d->used;
    memcpy(w, s->p + from, s->i - from);
    s->d->nodes[at].str = w;
    s->d->nodes[at].str_len = s->i - from;
    s->d->used += s->i - from;
  } else {
    static const char* words[] = {"null", "false", "true"};
    int w = 0;
    for (; w < 3; w++) {
      size_t wn = strlen(words[w]);
      if (s->n - s->i >= wn && !memcmp(s->p + s->i, words[w], wn)) { s->i += wn; break; }
    }
    if (w == 3) return -1;
    kind = w == 0 ? MJ_NULL : w == 1 ? MJ_FALSE : MJ_TRUE;
  }
  s->d->nodes[at].kind = kind;
  s->d->nodes[at].next = s->d->n;
  return at;
}

int mj_parse_json(MjDoc* d, const char* text, size_t len) {
  memset(d, 0, sizeof *d);
  d->pool = malloc(len + 1);
  if (!d->pool) return -1;
  Parser s = {d, text, len, 0};
  if (value(&s, 0, NULL, 0) == 0) {
    space(&s);
    if (s.i == len) return 0;
  }
  mj_free(d);
  return -1;
}

void mj_free(MjDoc* d) {
  free(d->nodes);
  free(d->pool);
  memset(d, 0, sizeof *d);
}

int mj_get(const MjDoc* d, int obj, const char* key) {
  if (obj < 0 || obj >= d->n || d->nodes[obj].kind != MJ_OBJECT) return -1;
  size_t kn = strlen(key);
  int found = -1;
  for (int i = obj + 1; i < d->nodes[obj].next; i = d->nodes[i].next)
    if (d->nodes[i].key_len == kn && !memcmp(d->nodes[i].key, key, kn)) found = i;
  return found;
}
