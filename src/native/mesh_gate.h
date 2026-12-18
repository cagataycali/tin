// What a served agent checks before an ask reaches the program: src/mesh-host.ts ServeGate in C, the same rules and
// the same refusals (tests/mesh-native-json.test.ts runs both on the same asks). Times are milliseconds from any
// monotonic clock. No other dependencies than mesh_json.
#pragma once
#include "mesh_json.h"

#define MG_ID_MAX 128

typedef struct MeshGate MeshGate;
/** With the limits the environment sets (TIN_MESH_UNSIGNED_PER_MIN, TIN_MESH_PER_PEER_PER_MIN); NULL: no memory. */
MeshGate* mg_new(double now);
void mg_free(MeshGate* g);
/** Has this (sender, turn) come before? Marks it. */
int mg_repeat(MeshGate* g, const char* from, const char* turn, double now);
enum { MG_ADMIT, MG_DROP, MG_REFUSE };
/** MG_ADMIT (call mg_done once it is answered), MG_DROP (a repeat; only when !checked), or MG_REFUSE with why. */
int mg_admit(MeshGate* g, const char* from, const char* turn, double hop, int checked, int is_signed, double now, MjBuf* why);
void mg_done(MeshGate* g);
/**
 * A signed request admitted once (src/mesh-identity.ts Freshness): `key` is signer|sender|turn, `t` the request's time
 * node in `d` (seconds), `now` the wall clock in ms. 0, or -1 with why: off the clock, a repeat, or too many.
 */
int mg_fresh(MeshGate* g, const char* key, const MjDoc* d, int t, double now, MjBuf* why);
/** Number(s) as JavaScript reads a string. */
double mg_number(const char* s, size_t n);
/** An ask's hop count from node `v` of its document (-1: absent): Math.max(1, Number(hop) || 1). */
double mg_hop(const MjDoc* d, int v);
/** How long a served agent has to answer, in ms (TIN_MESH_ANSWER_MS). */
double mg_answer_ms(void);
