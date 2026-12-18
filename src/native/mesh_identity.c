// Mesh identities (see mesh_identity.h; the reference is src/mesh-identity.ts). Everything verified here came off the
// network.
#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <mbedtls/asn1.h>
#include <mbedtls/base64.h>
#include <mbedtls/ctr_drbg.h>
#include <mbedtls/ecp.h>
#include <mbedtls/entropy.h>
#include <mbedtls/oid.h>
#include <mbedtls/pk.h>
#include <mbedtls/sha256.h>
#include <mbedtls/x509_crt.h>

#include "mesh_gate.h"
#include "mesh_identity.h"

#define FILE_MAX_BYTES (1u << 20)

struct MiIdentity {
  pthread_mutex_t lock;  // Mbed TLS contexts are not shared without it
  mbedtls_x509_crt ca, cert;
  mbedtls_pk_context key;
  mbedtls_entropy_context entropy;
  mbedtls_ctr_drbg_context random;
  char name[MI_NAME_MAX + 1];
  MjBuf der;  // this certificate, base64
};

static int mesh_name(const char* s, size_t n) {
  if (n < 1 || n > MI_NAME_MAX) return 0;
  for (size_t i = 0; i < n; i++) {
    char c = s[i];
    if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-')) return 0;
  }
  return 1;
}

/** The subject's first CN (NULL: none). */
static const mbedtls_x509_buf* common_name(const mbedtls_x509_crt* c) {
  for (const mbedtls_x509_name* n = &c->subject; n; n = n->next)
    if (MBEDTLS_OID_CMP(MBEDTLS_OID_AT_CN, &n->oid) == 0) return &n->val;
  return NULL;
}

static int p256(const mbedtls_pk_context* k) {
  return mbedtls_pk_can_do(k, MBEDTLS_PK_ECDSA) && mbedtls_pk_get_bitlen(k) == 256 && mbedtls_ecp_keypair_get_group_id(mbedtls_pk_ec(*k)) == MBEDTLS_ECP_DP_SECP256R1;
}

/** The file's bytes with a NUL after them (as Mbed TLS wants PEM), or -1. */
static int read_file(const char* dir, const char* name, MjBuf* out, MjBuf* why) {
  MjBuf path = {0};
  mj_text(&path, dir);
  mj_text(&path, "/");
  mj_text(&path, name);
  FILE* f = path.bad ? NULL : fopen(path.p, "rb");
  mj_drop(&path);
  if (!f) {
    mj_text(why, "mesh: no ");
    mj_text(why, name);
    mj_text(why, " in ");
    mj_text(why, dir);
    mj_text(why, " (make one with `tin mesh cert NAME` or `python -m strands_robots.mesh cert NAME`)");
    return -1;
  }
  char chunk[4096];
  size_t n;
  while ((n = fread(chunk, 1, sizeof chunk, f)) > 0 && out->n < FILE_MAX_BYTES) mj_put(out, chunk, n);
  fclose(f);
  mj_put(out, "", 0);
  return out->bad || !out->p ? -1 : 0;
}

static int complain(MjBuf* why, const char* dir, const char* file, const char* what) {
  mj_text(why, "mesh: ");
  mj_text(why, dir);
  mj_text(why, "/");
  mj_text(why, file);
  mj_text(why, what);
  return -1;
}

/** The first certificate of a PEM file (a file with more must not add to what is trusted). */
static int first_certificate(mbedtls_x509_crt* crt, MjBuf* pem) {
  static const char end[] = "-----END CERTIFICATE-----";
  char* at = strstr(pem->p, end);
  if (at) at[sizeof end - 1] = 0, pem->n = (size_t)(at - pem->p) + sizeof end - 1;
  return mbedtls_x509_crt_parse(crt, (const unsigned char*)pem->p, strlen(pem->p) + 1);
}

/** Is `crt` signed with the CA's key? */
static int signed_by(const mbedtls_x509_crt* crt, mbedtls_x509_crt* ca) {
  unsigned char hash[MBEDTLS_MD_MAX_SIZE];
  const mbedtls_md_info_t* md = mbedtls_md_info_from_type(crt->MBEDTLS_PRIVATE(sig_md));
  if (!md || mbedtls_md(md, crt->tbs.p, crt->tbs.len, hash)) return 0;
  return mbedtls_pk_verify_ext(crt->MBEDTLS_PRIVATE(sig_pk), crt->MBEDTLS_PRIVATE(sig_opts), &ca->pk, crt->MBEDTLS_PRIVATE(sig_md), hash, mbedtls_md_get_size(md), crt->MBEDTLS_PRIVATE(sig).p, crt->MBEDTLS_PRIVATE(sig).len) == 0;
}

static int load(MiIdentity* id, const char* dir, MjBuf* why) {
  MjBuf ca = {0}, cert = {0}, key = {0};
  int r = -1;
  if (read_file(dir, "ca.pem", &ca, why) == 0) {
    if (first_certificate(&id->ca, &ca)) complain(why, dir, "ca.pem", " is not a certificate");
    else if (read_file(dir, "cert.pem", &cert, why) == 0) {
      if (first_certificate(&id->cert, &cert)) complain(why, dir, "cert.pem", " is not a certificate");
      else if (read_file(dir, "key.pem", &key, why) == 0) {
        if (mbedtls_ctr_drbg_seed(&id->random, mbedtls_entropy_func, &id->entropy, (const unsigned char*)"tin mesh", 8)) mj_text(why, "mesh: the system gave no random bytes");
        else if (mbedtls_pk_parse_key(&id->key, (const unsigned char*)key.p, key.n + 1, NULL, 0, mbedtls_ctr_drbg_random, &id->random) || !p256(&id->key))
          complain(why, dir, "key.pem", " is not an ECDSA P-256 private key");
        else r = 0;
      }
    }
  }
  if (key.p) mbedtls_platform_zeroize(key.p, key.cap);
  mj_drop(&ca);
  mj_drop(&cert);
  mj_drop(&key);
  if (r) return -1;
  const mbedtls_x509_buf* cn = common_name(&id->cert);
  if (!cn || !mesh_name((const char*)cn->p, cn->len)) {
    complain(why, dir, "cert.pem", " has CN ");
    mj_quote(why, cn ? (const char*)cn->p : "", cn ? cn->len : 0);
    mj_text(why, ", not a mesh name");
    return -1;
  }
  memcpy(id->name, cn->p, cn->len);
  if (!signed_by(&id->cert, &id->ca)) {
    complain(why, dir, "cert.pem", " was not issued by ");
    mj_text(why, dir);
    mj_text(why, "/ca.pem");
    return -1;
  }
  size_t need = 0;
  mbedtls_base64_encode(NULL, 0, &need, id->cert.raw.p, id->cert.raw.len);
  unsigned char* b64 = malloc(need + 1);
  if (!b64 || mbedtls_base64_encode(b64, need + 1, &need, id->cert.raw.p, id->cert.raw.len)) { free(b64); mj_text(why, "mesh: out of memory"); return -1; }
  mj_put(&id->der, (const char*)b64, need);
  free(b64);
  return id->der.bad ? -1 : 0;
}

MiIdentity* mi_load(const char* dir, MjBuf* why) {
  MiIdentity* id = calloc(1, sizeof *id);
  if (!id) { mj_text(why, "mesh: out of memory"); return NULL; }
  pthread_mutex_init(&id->lock, NULL);
  mbedtls_x509_crt_init(&id->ca);
  mbedtls_x509_crt_init(&id->cert);
  mbedtls_pk_init(&id->key);
  mbedtls_entropy_init(&id->entropy);
  mbedtls_ctr_drbg_init(&id->random);
  if (load(id, dir, why)) {
    mi_free(id);
    return NULL;
  }
  return id;
}

void mi_free(MiIdentity* id) {
  if (!id) return;
  mbedtls_x509_crt_free(&id->ca);
  mbedtls_x509_crt_free(&id->cert);
  mbedtls_pk_free(&id->key);
  mbedtls_ctr_drbg_free(&id->random);
  mbedtls_entropy_free(&id->entropy);
  pthread_mutex_destroy(&id->lock);
  mj_drop(&id->der);
  free(id);
}

const char* mi_name(const MiIdentity* id) { return id->name; }

// ── canonical JSON ──────────────────────────────────────────────────────────

/** The next UTF-16 unit of well formed UTF-8; *low holds the second half of a pair in between. */
static int unit(const unsigned char** p, const unsigned char* end, unsigned* low) {
  if (*low) { unsigned u = *low; *low = 0; return (int)u; }
  if (*p >= end) return -1;
  unsigned c = *(*p)++;
  int more = c < 0x80 ? 0 : c < 0xe0 ? 1 : c < 0xf0 ? 2 : 3;
  if (more) c &= 0x3f >> more;
  while (more-- && *p < end) c = (c << 6) | (*(*p)++ & 0x3f);
  if (c < 0x10000) return (int)c;
  *low = 0xdc00 + ((c - 0x10000) & 0x3ff);
  return (int)(0xd800 + ((c - 0x10000) >> 10));
}

typedef struct {
  const MjDoc* d;
  int at;
} Member;

/** By name in UTF-16 order (JavaScript's sort), then by place, so the last of a name comes last. */
static int by_name(const void* x, const void* y) {
  const Member *a = x, *b = y;
  const MjNode *m = &a->d->nodes[a->at], *n = &b->d->nodes[b->at];
  const unsigned char *p = (const unsigned char*)m->key, *pe = p + m->key_len, *q = (const unsigned char*)n->key, *qe = q + n->key_len;
  unsigned pl = 0, ql = 0;
  for (;;) {
    int u = unit(&p, pe, &pl), v = unit(&q, qe, &ql);
    if (u != v) return u < v ? -1 : 1;
    if (u < 0) return a->at - b->at;
  }
}

/** Python's json.dumps(ensure_ascii=True) string: every non-ASCII character as \uXXXX. */
static void ascii_string(MjBuf* out, const char* s, size_t n) {
  MjBuf q = {0};
  mj_quote(&q, s, n);
  const unsigned char *p = (const unsigned char*)q.p, *end = p + q.n, *from = p;
  unsigned low = 0;
  while (p < end) {
    if (*p < 0x80) { p++; continue; }
    mj_put(out, (const char*)from, (size_t)(p - from));
    do {
      char e[8];
      snprintf(e, sizeof e, "\\u%04x", unit(&p, end, &low));
      mj_put(out, e, 6);
    } while (low);
    from = p;
  }
  if (end) mj_put(out, (const char*)from, (size_t)(end - from));
  if (q.bad) out->bad = 1;
  mj_drop(&q);
}

static int encode(const MjDoc* d, int at, int top, MjBuf* out, MjBuf* why) {
  const MjNode* v = &d->nodes[at];
  switch (v->kind) {
    case MJ_NULL: mj_text(out, "null"); return 0;
    case MJ_FALSE: mj_text(out, "false"); return 0;
    case MJ_TRUE: mj_text(out, "true"); return 0;
    case MJ_STRING: ascii_string(out, v->str, v->str_len); return 0;
    case MJ_NUMBER: {
      if (memchr(v->str, '.', v->str_len) || memchr(v->str, 'e', v->str_len) || memchr(v->str, 'E', v->str_len)) {
        double x = mg_number(v->str, v->str_len);
        if (!isfinite(x)) { mj_text(why, "mesh: NaN or infinity cannot be signed (not JSON)"); return -1; }
        mj_pyfloat(out, x);
      } else if (v->str_len == 2 && !memcmp(v->str, "-0", 2)) mj_text(out, "0");
      else mj_put(out, v->str, v->str_len);  // an int as written, however long
      return 0;
    }
    case MJ_ARRAY: {
      mj_text(out, "[");
      for (int i = at + 1, n = 0; i < v->next; i = d->nodes[i].next, n++) {
        if (n) mj_text(out, ",");
        if (encode(d, i, 0, out, why)) return -1;
      }
      mj_text(out, "]");
      return 0;
    }
    default: {
      int n = 0;
      for (int i = at + 1; i < v->next; i = d->nodes[i].next) n++;
      Member* m = malloc((size_t)(n ? n : 1) * sizeof *m);
      if (!m) { mj_text(why, "mesh: out of memory"); return -1; }
      n = 0;
      for (int i = at + 1; i < v->next; i = d->nodes[i].next) {
        // JavaScript treats this name specially: what a reader would see is not what was signed
        if (d->nodes[i].key_len == 9 && !memcmp(d->nodes[i].key, "__proto__", 9)) { free(m); mj_text(why, "the envelope has a \"__proto__\" member"); return -1; }
        m[n].d = d, m[n].at = i, n++;
      }
      qsort(m, (size_t)n, sizeof *m, by_name);
      mj_text(out, "{");
      int written = 0, r = 0;
      for (int i = 0; i < n && !r; i++) {
        const MjNode* k = &d->nodes[m[i].at];
        if (i + 1 < n) {  // a name said twice: the last one counts
          const MjNode* l = &d->nodes[m[i + 1].at];
          if (k->key_len == l->key_len && !memcmp(k->key, l->key, k->key_len)) continue;
        }
        if (top && k->key_len == 3 && !memcmp(k->key, "sig", 3)) continue;
        if (written++) mj_text(out, ",");
        ascii_string(out, k->key, k->key_len);
        mj_text(out, ":");
        r = encode(d, m[i].at, 0, out, why);
      }
      mj_text(out, "}");
      free(m);
      return r;
    }
  }
}

int mi_canonical(const MjDoc* d, MjBuf* out, MjBuf* why) {
  if (d->lone) { mj_text(why, "the envelope has a lone surrogate"); return -1; }
  if (!d->n || d->nodes[0].kind != MJ_OBJECT) { mj_text(why, "the envelope is not a JSON object"); return -1; }
  if (encode(d, 0, 1, out, why)) return -1;
  if (out->bad) { mj_text(why, "mesh: out of memory"); return -1; }
  return 0;
}

static int hash_canonical(const MjDoc* d, unsigned char hash[32], MjBuf* why) {
  MjBuf c = {0};
  int r = mi_canonical(d, &c, why);
  if (!r) r = mbedtls_sha256((const unsigned char*)c.p, c.n, hash, 0) ? -1 : 0;
  mj_drop(&c);
  return r;
}

// ── seal and verify ─────────────────────────────────────────────────────────

int mi_seal(MiIdentity* id, const char* json, size_t n, MjBuf* out) {
  MjDoc d;
  if (n < 3 || json[n - 1] != '}' || mj_parse_json(&d, json, n)) return -1;
  unsigned char hash[32], sig[MBEDTLS_PK_SIGNATURE_MAX_SIZE], b64[2 * MBEDTLS_PK_SIGNATURE_MAX_SIZE];
  MjBuf why = {0};
  int r = hash_canonical(&d, hash, &why);
  mj_drop(&why);
  mj_free(&d);
  if (r) return -1;
  size_t sn = 0, bn = 0;
  pthread_mutex_lock(&id->lock);
  r = mbedtls_pk_sign(&id->key, MBEDTLS_MD_SHA256, hash, sizeof hash, sig, sizeof sig, &sn, mbedtls_ctr_drbg_random, &id->random);
  pthread_mutex_unlock(&id->lock);
  if (r || mbedtls_base64_encode(b64, sizeof b64, &bn, sig, sn)) return -1;
  mj_put(out, json, n - 1);
  mj_text(out, ",\"sig\":{\"cert\":\"");
  mj_put(out, id->der.p, id->der.n);
  mj_text(out, "\",\"sig\":\"");
  mj_put(out, (const char*)b64, bn);
  mj_text(out, "\"}}");
  return out->bad ? -1 : 0;
}

static unsigned char* decode(const char* s, size_t n, size_t* out) {
  unsigned char* p = malloc(n ? n : 1);
  if (p && mbedtls_base64_decode(p, n ? n : 1, out, (const unsigned char*)s, n)) { free(p); p = NULL; }
  return p;
}

/** A certificate time as Node prints it: "Jan  5 13:00:00 2027 GMT". */
static void when(MjBuf* b, const mbedtls_x509_time* t) {
  static const char* months[] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
  char s[64];
  snprintf(s, sizeof s, "%s %2d %02d:%02d:%02d %d GMT", t->mon >= 1 && t->mon <= 12 ? months[t->mon - 1] : "?", t->day, t->hour, t->min, t->sec, t->year);
  mj_text(b, s);
}

static void serves_of(const mbedtls_x509_crt* c, MjBuf* out) {
  static const char scheme[] = "strands-serves:";
  const size_t k = sizeof scheme - 1;
  for (const mbedtls_x509_sequence* s = &c->subject_alt_names; s && s->buf.p; s = s->next) {
    mbedtls_x509_subject_alternative_name san;
    memset(&san, 0, sizeof san);
    if (mbedtls_x509_parse_subject_alt_name(&s->buf, &san)) continue;
    const mbedtls_x509_buf* u = &san.san.unstructured_name;
    if (san.type == MBEDTLS_X509_SAN_UNIFORM_RESOURCE_IDENTIFIER && u->len >= k && !memcmp(u->p, scheme, k) && !memchr(u->p, 0, u->len)) {
      mj_put(out, (const char*)u->p + k, u->len - k);
      mj_put(out, "", 1);
    }
    mbedtls_x509_free_subject_alt_name(&san);
  }
}

static int verify_locked(MiIdentity* id, const MjDoc* d, mbedtls_x509_crt* leaf, MiSigner* signer, MjBuf* why) {
  int sig = mj_get(d, 0, "sig");
  int cert = mj_get(d, sig, "cert"), s = mj_get(d, sig, "sig");
  if (sig < 0 || cert < 0 || s < 0 || d->nodes[cert].kind != MJ_STRING || d->nodes[s].kind != MJ_STRING) {
    mj_text(why, "the envelope is not signed; every peer on this mesh signs with its mesh certificate");
    return -1;
  }
  size_t der_n = 0;
  unsigned char* der = decode(d->nodes[cert].str, d->nodes[cert].str_len, &der_n);
  // parse_der copies; the certificate must be all there is
  int bad = !der || mbedtls_x509_crt_parse_der(leaf, der, der_n) || leaf->raw.len != der_n;
  free(der);
  if (bad) { mj_text(why, "the envelope carries a certificate that does not parse"); return -1; }
  const mbedtls_x509_buf* cn = common_name(leaf);
  uint32_t flags = 0;
  const uint32_t time_flags = MBEDTLS_X509_BADCERT_EXPIRED | MBEDTLS_X509_BADCERT_FUTURE;
  int v = mbedtls_x509_crt_verify(leaf, &id->ca, NULL, NULL, &flags, NULL, NULL);
  if (v && (v != MBEDTLS_ERR_X509_CERT_VERIFY_FAILED || (flags & ~time_flags) || !signed_by(leaf, &id->ca))) {
    if (cn && cn->len) mj_put(why, (const char*)cn->p, cn->len);
    else mj_text(why, "a certificate");
    mj_text(why, " was not issued by this mesh's CA");
    return -1;
  }
  if (!cn || !mesh_name((const char*)cn->p, cn->len)) {
    mj_text(why, "a certificate with CN ");
    mj_quote(why, cn ? (const char*)cn->p : "", cn ? cn->len : 0);
    mj_text(why, " is not a mesh identity");
    return -1;
  }
  memcpy(signer->name, cn->p, cn->len);
  signer->name[cn->len] = 0;
  if (v || mbedtls_x509_time_is_future(&leaf->valid_from) || mbedtls_x509_time_is_past(&leaf->valid_to)) {
    mj_text(why, signer->name);
    mj_text(why, "'s certificate is not valid now (");
    when(why, &leaf->valid_from);
    mj_text(why, " – ");
    when(why, &leaf->valid_to);
    mj_text(why, ")");
    return -1;
  }
  unsigned char hash[32];
  if (hash_canonical(d, hash, why)) return -1;
  size_t sn = 0;
  unsigned char* sb = decode(d->nodes[s].str, d->nodes[s].str_len, &sn);
  bad = !sb || !p256(&leaf->pk) || mbedtls_pk_verify(&leaf->pk, MBEDTLS_MD_SHA256, hash, sizeof hash, sb, sn);
  free(sb);
  if (bad) {
    mj_text(why, "the envelope's signature by ");
    mj_quote(why, signer->name, strlen(signer->name));
    mj_text(why, " does not hold");
    return -1;
  }
  serves_of(leaf, &signer->serves);
  return signer->serves.bad ? -1 : 0;
}

int mi_verify(MiIdentity* id, const MjDoc* d, MiSigner* signer, MjBuf* why) {
  memset(signer, 0, sizeof *signer);
  mbedtls_x509_crt leaf;
  mbedtls_x509_crt_init(&leaf);
  pthread_mutex_lock(&id->lock);
  int r = verify_locked(id, d, &leaf, signer, why);
  pthread_mutex_unlock(&id->lock);
  mbedtls_x509_crt_free(&leaf);
  if (r) mi_signer_free(signer), memset(signer, 0, sizeof *signer);
  return r;
}

/** fnmatch's * and ? (strands' serves patterns), the whole id. */
static int glob(const char* p, const char* s) {
  const char *star = NULL, *back = NULL;
  while (*s) {
    if (*p == '*') star = ++p, back = s;
    else if (*p == '?' || *p == *s) p++, s++;
    else if (star) p = star, s = ++back;
    else return 0;
  }
  while (*p == '*') p++;
  return !*p;
}

int mi_serves(const MiSigner* s, const char* device) {
  for (size_t i = 0; i < s->serves.n; i += strlen(s->serves.p + i) + 1)
    if (glob(s->serves.p + i, device)) return 1;
  return 0;
}

void mi_signer_free(MiSigner* s) { mj_drop(&s->serves); }
