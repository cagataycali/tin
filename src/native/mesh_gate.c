// The admission rules of a served agent (see mesh_gate.h; the reference is src/mesh-host.ts ServeGate).
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mesh_gate.h"

#define SEEN_MAX 2000
#define SEEN_TTL_MS 120000.0
#define PEERS 1024
#define IN_FLIGHT 4
#define SKEW_S 30
#define FRESH_MAX 10000

typedef struct {
  double tokens, at, per_minute, burst;
} Bucket;
typedef struct {
  char key[2 * MG_ID_MAX + 2];
  double at;
} Seen;
typedef struct {
  char from[MG_ID_MAX + 1];
  Bucket bucket;
} From;
typedef struct {
  char key[3 * MG_ID_MAX + 3];
  double at;
} Signed;

struct MeshGate {
  // both are rings in the order things were first seen
  Seen seen[SEEN_MAX + 2];
  int seen_head, seen_n;
  From per[PEERS];
  int per_head, per_n;
  Bucket global;
  double unsigned_per_minute, unsigned_burst, per_minute, per_burst;
  int open;
  Signed* fresh;  // a ring too, made for the first signed request
  int fresh_head, fresh_n;
};

// ── JavaScript's Number() ───────────────────────────────────────────────────

/** Bytes of white space (as String.prototype.trim sees it) at s, 0 when none. */
static size_t blank(const unsigned char* s, size_t n) {
  if (n >= 1 && (s[0] == ' ' || (s[0] >= '\t' && s[0] <= '\r'))) return 1;
  if (n >= 2 && s[0] == 0xc2 && s[1] == 0xa0) return 2;
  if (n < 3) return 0;
  unsigned c = ((s[0] & 15u) << 12) | ((s[1] & 63u) << 6) | (s[2] & 63u);
  if ((s[0] & 0xf0) != 0xe0) return 0;
  return c == 0x1680 || (c >= 0x2000 && c <= 0x200a) || c == 0x2028 || c == 0x2029 || c == 0x202f || c == 0x205f || c == 0x3000 || c == 0xfeff ? 3 : 0;
}

double mg_number(const char* s, size_t n) {
  size_t from = 0, to = n, w;
  while ((w = blank((const unsigned char*)s + from, to - from))) from += w;
  for (;;) {
    size_t cut = 0;
    for (size_t k = 1; k <= 3 && k <= to - from && !cut; k++)
      if (blank((const unsigned char*)s + to - k, k) == k) cut = k;
    if (!cut) break;
    to -= cut;
  }
  const char* p = s + from;
  size_t len = to - from;
  if (!len) return 0;
  if (len > 2 && p[0] == '0' && (p[1] == 'x' || p[1] == 'X' || p[1] == 'o' || p[1] == 'O' || p[1] == 'b' || p[1] == 'B')) {
    int base = p[1] == 'x' || p[1] == 'X' ? 16 : p[1] == 'o' || p[1] == 'O' ? 8 : 2;
    double v = 0;
    for (size_t i = 2; i < len; i++) {
      char c = p[i];
      int d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : 99;
      if (d >= base) return NAN;
      v = v * base + d;
    }
    return v;
  }
  size_t i = 0;
  if (p[0] == '+' || p[0] == '-') i++;
  if (len - i == 8 && !memcmp(p + i, "Infinity", 8)) return p[0] == '-' ? -INFINITY : INFINITY;
  size_t digits = 0;
  while (i < len && p[i] >= '0' && p[i] <= '9') i++, digits++;
  if (i < len && p[i] == '.') {
    i++;
    while (i < len && p[i] >= '0' && p[i] <= '9') i++, digits++;
  }
  if (!digits) return NAN;
  if (i < len && (p[i] == 'e' || p[i] == 'E')) {
    i++;
    if (i < len && (p[i] == '+' || p[i] == '-')) i++;
    size_t exp = 0;
    while (i < len && p[i] >= '0' && p[i] <= '9') i++, exp++;
    if (!exp) return NAN;
  }
  if (i != len) return NAN;
  char* copy = malloc(len + 1);
  if (!copy) return NAN;
  memcpy(copy, p, len);
  copy[len] = 0;
  double v = strtod(copy, NULL);
  free(copy);
  return v;
}

/** Number(value) of a parsed node; an array reads as its text does (a single element, or nothing). */
static double number_of(const MjDoc* d, int v, int in_array) {
  const MjNode* x = &d->nodes[v];
  switch (x->kind) {
    case MJ_NUMBER: return mg_number(x->str, x->str_len);
    case MJ_STRING: return mg_number(x->str, x->str_len);
    case MJ_TRUE: return in_array ? NAN : 1;
    case MJ_FALSE: return in_array ? NAN : 0;
    case MJ_NULL: return 0;
    case MJ_ARRAY: {
      int first = v + 1;
      if (first >= x->next) return 0;
      return d->nodes[first].next >= x->next ? number_of(d, first, 1) : NAN;
    }
    default: return NAN;
  }
}

double mg_hop(const MjDoc* d, int v) {
  double h = v < 0 ? 0 : number_of(d, v, 0);
  if (h != h || h == 0) h = 1;
  return h > 1 ? h : 1;
}

/** Number(process.env[k]) when it is a finite number above 0, else 0. */
static double positive_env(const char* k) {
  const char* v = getenv(k);
  double x = v ? mg_number(v, strlen(v)) : 0;
  return x > 0 && !isinf(x) ? x : 0;
}

static double max_hops(void) {
  const char* v = getenv("TIN_MESH_MAX_HOPS");
  if (!v) v = getenv("TINY_MESH_MAX_HOPS");
  double x = v ? mg_number(v, strlen(v)) : 1;
  if (x != x || x == 0) x = 1;
  return x > 1 ? x : 1;
}

double mg_answer_ms(void) {
  const char* v = getenv("TIN_MESH_ANSWER_MS");
  double x = v ? mg_number(v, strlen(v)) : 0;
  if (x != x || x == 0) x = 120000;
  return x > 1 ? x : 1;
}

// ── the gate ────────────────────────────────────────────────────────────────

static Bucket bucket(double per_minute, double burst, double now) {
  Bucket b = {burst, now, per_minute, burst};
  return b;
}
static int take(Bucket* b, double now) {
  double t = b->tokens + ((now - b->at) / 60000) * b->per_minute;
  b->tokens = t < b->burst ? t : b->burst;
  b->at = now;
  if (b->tokens < 1) return 0;
  b->tokens -= 1;
  return 1;
}

MeshGate* mg_new(double now) {
  MeshGate* g = calloc(1, sizeof *g);
  if (!g) return NULL;
  double un = positive_env("TIN_MESH_UNSIGNED_PER_MIN"), pp = positive_env("TIN_MESH_PER_PEER_PER_MIN");
  g->unsigned_per_minute = un ? un : 30;
  g->unsigned_burst = un && ceil(un / 12) > 5 ? ceil(un / 12) : 5;
  g->per_minute = pp ? pp : 20;
  g->per_burst = pp && ceil(pp / 12) > 5 ? ceil(pp / 12) : 5;
  g->global = bucket(g->unsigned_per_minute, g->unsigned_burst, now);
  return g;
}
void mg_free(MeshGate* g) {
  if (g) free(g->fresh);
  free(g);
}

/** x with one decimal, as toFixed(1): an exact half goes away from zero. */
static void fixed1(MjBuf* b, double x) {
  char s[48];
  double v = x * 10;
  if (fabs(v - trunc(v)) == 0.5) x = round(v) / 10;
  snprintf(s, sizeof s, "%.1f", x);
  mj_text(b, s);
}

int mg_fresh(MeshGate* g, const char* key, const MjDoc* d, int t, double now, MjBuf* why) {
  double at = t >= 0 && d->nodes[t].kind == MJ_NUMBER ? mg_number(d->nodes[t].str, d->nodes[t].str_len) : NAN;
  if (!isfinite(at)) { mj_text(why, "a signed request needs its time t"); return -1; }
  double off = now / 1000 - at;
  if (fabs(off) > SKEW_S) {
    mj_text(why, "the request is ");
    fixed1(why, off);
    mj_text(why, " s off this machine's clock; sync the clocks (NTP)");
    return -1;
  }
  if (!g->fresh) g->fresh = calloc(FRESH_MAX, sizeof *g->fresh);
  if (!g->fresh) { mj_text(why, "out of memory"); return -1; }
  while (g->fresh_n && now - g->fresh[g->fresh_head].at > 2 * SKEW_S * 1000) {
    g->fresh_head = (g->fresh_head + 1) % FRESH_MAX;
    g->fresh_n--;
  }
  for (int i = 0; i < g->fresh_n; i++)
    if (!strcmp(g->fresh[(g->fresh_head + i) % FRESH_MAX].key, key)) { mj_text(why, "this request was already answered; a repeat is refused"); return -1; }
  if (g->fresh_n >= FRESH_MAX) { mj_text(why, "busy: 10000 signed requests in the last 60 s"); return -1; }
  Signed* s = &g->fresh[(g->fresh_head + g->fresh_n++) % FRESH_MAX];
  snprintf(s->key, sizeof s->key, "%s", key);
  s->at = now;
  return 0;
}

int mg_repeat(MeshGate* g, const char* from, const char* turn, double now) {
  char key[sizeof g->seen[0].key];
  snprintf(key, sizeof key, "%s|%s", from, turn);
  const int cap = SEEN_MAX + 2;
  while (g->seen_n && (now - g->seen[g->seen_head].at > SEEN_TTL_MS || g->seen_n > SEEN_MAX)) {
    g->seen_head = (g->seen_head + 1) % cap;
    g->seen_n--;
  }
  for (int i = 0; i < g->seen_n; i++)
    if (!strcmp(g->seen[(g->seen_head + i) % cap].key, key)) return 1;
  Seen* s = &g->seen[(g->seen_head + g->seen_n++) % cap];
  memcpy(s->key, key, sizeof key);
  s->at = now;
  return 0;
}

int mg_admit(MeshGate* g, const char* from, const char* turn, double hop, int checked, int is_signed, double now, MjBuf* why) {
  if (!checked && mg_repeat(g, from, turn, now)) return MG_DROP;
  double max = max_hops();
  if (hop > max) {
    mj_text(why, "mesh hop limit reached (hop ");
    mj_number(why, hop);
    mj_text(why, " > TINY_MESH_MAX_HOPS ");
    mj_number(why, max);
    mj_text(why, ") — refusing to relay further");
    return MG_REFUSE;
  }
  // the shared bucket is for unsigned asks (ids are free to mint); a signed sender is limited by its own bucket
  if (!is_signed && !take(&g->global, now)) {
    mj_text(why, "rate limited: this agent takes at most ");
    mj_number(why, g->unsigned_per_minute);
    mj_text(why, " unsigned asks a minute");
    return MG_REFUSE;
  }
  From* f = NULL;
  for (int i = 0; i < g->per_n && !f; i++)
    if (!strcmp(g->per[(g->per_head + i) % PEERS].from, from)) f = &g->per[(g->per_head + i) % PEERS];
  if (!f) {
    if (g->per_n >= PEERS) g->per_head = (g->per_head + 1) % PEERS, g->per_n--;
    f = &g->per[(g->per_head + g->per_n++) % PEERS];
    snprintf(f->from, sizeof f->from, "%s", from);
    f->bucket = bucket(g->per_minute, g->per_burst, now);
  }
  if (!take(&f->bucket, now)) {
    mj_text(why, "rate limited: at most ");
    mj_number(why, g->per_minute);
    mj_text(why, " asks a minute from ");
    mj_text(why, from);
    return MG_REFUSE;
  }
  if (g->open >= IN_FLIGHT) {
    mj_text(why, "busy: 4 asks are already being answered");
    return MG_REFUSE;
  }
  g->open++;
  return MG_ADMIT;
}

void mg_done(MeshGate* g) {
  if (g->open > 0) g->open--;
}
