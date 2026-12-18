// strands' arrays off the wire (see mesh_nd.h). Everything here came off the network.
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mesh_gate.h"
#include "mesh_nd.h"

#define DIMS_MAX 32
#define LISTS_MAX (1 << 20)  // arrays one value may open into (a shape with a zero in it costs no bytes)

typedef struct {
  const char* name;
  int size;
} Kind;
static const Kind kinds[] = {{"<f8", 8}, {"<f4", 4}, {"<i8", 8}, {"<i4", 4}, {"<i2", 2}, {"|i1", 1}, {"<u8", 8}, {"<u4", 4}, {"<u2", 2}, {"|u1", 1}, {"|b1", 1}};

static void element(MjBuf* out, const char* kind, const unsigned char* p, int size) {
  if (kind[1] == 'b') { mj_text(out, p[0] ? "true" : "false"); return; }
  uint64_t u = 0;
  for (int i = size - 1; i >= 0; i--) u = (u << 8) | p[i];  // little endian
  double x;
  if (kind[1] == 'f') {
    if (size == 8) memcpy(&x, &u, 8);
    else { uint32_t w = (uint32_t)u; float f; memcpy(&f, &w, 4); x = f; }
  } else if (kind[1] == 'i') {
    int shift = 64 - 8 * size;
    x = (double)((int64_t)(u << shift) >> shift);
  } else x = (double)u;
  if (isfinite(x)) mj_number(out, x); else mj_text(out, "null");
}

/** Node's base64: both alphabets, anything else skipped, '=' ends it. */
static unsigned char* base64(const char* s, size_t n, size_t* len) {
  unsigned char* out = malloc(n / 4 * 3 + 4);
  if (!out) return NULL;
  uint32_t bits = 0;
  int have = 0;
  size_t k = 0;
  for (size_t i = 0; i < n && s[i] != '='; i++) {
    char c = s[i];
    int v = c >= 'A' && c <= 'Z' ? c - 'A' : c >= 'a' && c <= 'z' ? c - 'a' + 26 : c >= '0' && c <= '9' ? c - '0' + 52 : c == '+' || c == '-' ? 62 : c == '/' || c == '_' ? 63 : -1;
    if (v < 0) continue;
    bits = (bits << 6) | (uint32_t)v;
    have += 6;
    if (have >= 8) {
      have -= 8;
      out[k++] = (unsigned char)(bits >> have);
    }
  }
  *len = k;
  return out;
}

typedef struct {
  const char* kind;
  int size, dims;
  size_t shape[DIMS_MAX];
  const unsigned char* bytes;
  size_t at;
} Array;

static void nest(MjBuf* out, Array* a, int dim) {
  if (dim == a->dims) {
    element(out, a->kind, a->bytes + a->at * (size_t)a->size, a->size);
    a->at++;
    return;
  }
  mj_text(out, "[");
  for (size_t i = 0; i < a->shape[dim] && !out->bad; i++) {
    if (i) mj_text(out, ",");
    nest(out, a, dim + 1);
  }
  mj_text(out, "]");
}

static int nd(MjBuf* out, const MjDoc* d, int v, MjBuf* why) {
  int part[3] = {-1, -1, -1};
  for (int i = v + 1, k = 0; i < d->nodes[v].next && k < 3; i = d->nodes[i].next, k++) part[k] = i;
  const MjNode* type = part[0] < 0 ? NULL : &d->nodes[part[0]];
  const Kind* kind = NULL;
  if (type && type->kind == MJ_STRING)
    for (size_t i = 0; i < sizeof kinds / sizeof *kinds && !kind; i++)
      if (type->str_len == 3 && !memcmp(type->str, kinds[i].name, 3)) kind = &kinds[i];
  if (!kind || part[1] < 0 || d->nodes[part[1]].kind != MJ_ARRAY || part[2] < 0 || d->nodes[part[2]].kind != MJ_STRING) {
    mj_text(why, "mesh: an array of dtype ");
    if (part[0] < 0) mj_text(why, "undefined");
    else mj_stringify(why, d, part[0]);
    mj_text(why, " that Tin does not read");
    return -1;
  }
  Array a = {kind->name, kind->size, 0, {0}, NULL, 0};
  size_t len = 0;
  unsigned char* bytes = base64(d->nodes[part[2]].str, d->nodes[part[2]].str_len, &len);
  if (!bytes) { mj_text(why, "mesh: out of memory"); return -1; }
  a.bytes = bytes;
  // the shape: whole numbers whose product the bytes hold exactly
  double product = 1, lists = 0;
  int whole = 1;
  MjBuf shape = {0};
  mj_put(&shape, "", 0);
  for (int i = part[1] + 1; i < d->nodes[part[1]].next; i = d->nodes[i].next) {
    const MjNode* x = &d->nodes[i];
    double s = x->kind == MJ_NUMBER ? mg_number(x->str, x->str_len) : NAN;
    if (a.dims) mj_text(&shape, ",");
    if (x->kind == MJ_NUMBER) mj_number(&shape, s);
    else if (x->kind == MJ_STRING) mj_put(&shape, x->str, x->str_len);
    if (!(s >= 0 && s <= 4294967295.0 && s == floor(s)) || a.dims >= DIMS_MAX) { whole = 0; break; }
    a.shape[a.dims++] = (size_t)s;
    lists += product;
    product *= s;
  }
  int r = -1;
  if (!whole || product * kind->size != (double)len) {
    char t[96];
    mj_text(why, "mesh: an array of shape [");
    mj_put(why, shape.p, shape.n);
    snprintf(t, sizeof t, "] with %zu bytes, not ", len);
    mj_text(why, t);
    mj_number(why, whole ? product * kind->size : NAN);
  } else if (lists > LISTS_MAX) {
    mj_text(why, "mesh: an array of shape [");
    mj_put(why, shape.p, shape.n);
    mj_text(why, "] is too large");
  } else {
    nest(out, &a, 0);
    r = 0;
  }
  mj_drop(&shape);
  free(bytes);
  return r;
}

int mn_decode(MjBuf* out, const MjDoc* d, int at, MjBuf* why) {
  const MjNode* v = &d->nodes[at];
  if (v->kind == MJ_ARRAY) {
    mj_text(out, "[");
    for (int i = at + 1, n = 0; i < v->next; i = d->nodes[i].next, n++) {
      if (n) mj_text(out, ",");
      if (mn_decode(out, d, i, why)) return -1;
    }
    mj_text(out, "]");
  } else if (v->kind == MJ_OBJECT) {
    int count = 0;
    for (int i = at + 1; i < v->next; i = d->nodes[i].next) count++;
    int* m = malloc((size_t)(count ? count : 1) * sizeof *m);
    int n = m ? mj_members(d, at, m, count) : -1;
    if (n < 0) { free(m); mj_text(why, "mesh: out of memory"); return -1; }
    if (n == 1 && d->nodes[m[0]].key_len == 6 && !memcmp(d->nodes[m[0]].key, "__nd__", 6) && d->nodes[m[0]].kind == MJ_ARRAY) {
      int i = m[0];
      free(m);
      return nd(out, d, i, why);
    }
    mj_text(out, "{");
    for (int i = 0; i < n; i++) {
      if (i) mj_text(out, ",");
      mj_quote(out, d->nodes[m[i]].key, d->nodes[m[i]].key_len);
      mj_text(out, ":");
      if (mn_decode(out, d, m[i], why)) { free(m); return -1; }
    }
    mj_text(out, "}");
    free(m);
  } else if (mj_stringify(out, d, at)) { mj_text(why, "mesh: out of memory"); return -1; }
  return 0;
}
