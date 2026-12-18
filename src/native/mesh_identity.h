// Mesh identities for native executables: src/mesh-identity.ts in C with Mbed TLS. An identity directory holds ca.pem,
// cert.pem and key.pem (strands-robots' format); an envelope is signed with ECDSA P-256 over its canonical JSON
// (Python json.dumps(sort_keys=True, separators=(',', ':')), `sig` left out). What the TypeScript host refuses is
// refused here, and a little more: a key that is not P-256, a lone surrogate or a "__proto__" key in a signed envelope
// (tests/mesh-native-identity.test.ts holds the two to each other). Thread safe.
#pragma once
#include "mesh_json.h"

#define MI_NAME_MAX 64

typedef struct MiIdentity MiIdentity;

typedef struct {
  char name[MI_NAME_MAX + 1];
  MjBuf serves;  // the strands-serves patterns, each ended by a NUL
} MiSigner;

/** The identity in `dir`, or NULL with why. */
MiIdentity* mi_load(const char* dir, MjBuf* why);
void mi_free(MiIdentity* id);
const char* mi_name(const MiIdentity* id);
/** The bytes a signature of document `d` covers, appended to `out`. 0, or -1 with why. */
int mi_canonical(const MjDoc* d, MjBuf* out, MjBuf* why);
/** The JSON object `json` with its "sig" member added, appended to `out`. 0, or -1. */
int mi_seal(MiIdentity* id, const char* json, size_t n, MjBuf* out);
/** Who signed the envelope `d`, proven by a certificate of this identity's CA: 0, or -1 with why. */
int mi_verify(MiIdentity* id, const MjDoc* d, MiSigner* signer, MjBuf* why);
/** Does one of the signer's patterns (* and ?) match the device id? */
int mi_serves(const MiSigner* s, const char* device);
void mi_signer_free(MiSigner* s);
