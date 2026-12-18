// The Host ABI's digest call (tinhost.digest, th_digest in tinhost.h) for --native: SHA-1, SHA-256, SHA-512, HMAC-SHA-256,
// HMAC-SHA-512 and Keccak-256 of bytes in the module's memory, written where the module asks (abi.c has checked both
// ranges). The prelude's sha1, sha256, sha512, hmacSha256 and hmacSha512 and std/eth's keccak256 call it first; a host
// that answers 0 (a browser, WASI) leaves the work to their Tin code, which gives the same bytes.
//
// The point is the CPU's own hash instructions: scalar SHA-256 stops near 500 MB/s, and they do several times that.
// ARMv8 SHA1 and SHA2, ARMv8.2 SHA512 and x86 SHA-NI (SHA-1 and SHA-256) do the blocks where the CPU has them; the
// portable C below does them everywhere else (and SHA-512 on x86, and Keccak). Which runs is decided once, at the first
// call: on macOS arm64 the compiler already knows (__ARM_FEATURE_SHA2, __ARM_FEATURE_SHA512), Linux on arm64 says in
// getauxval(AT_HWCAP), x86 in cpuid. A --cross build (zig cc, a baseline CPU) asks at run time, the instructions compiled
// in functions of their own (target attributes). TIN_DIGEST_PORTABLE leaves them out: tests/hash-host.test.ts builds
// this file alone both ways and checks each against the same vectors.
//
// Included by tinhost.c, like hub.c; nothing here touches wasm memory or allocates.

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "tinhost.h"

#if !defined(TIN_DIGEST_PORTABLE) && defined(__aarch64__) && (defined(__clang__) || (defined(__GNUC__) && __GNUC__ >= 9))
#define TD_ARM 1
#include <arm_neon.h>
#if defined(__linux__)
#include <sys/auxv.h>
#endif
#elif !defined(TIN_DIGEST_PORTABLE) && defined(__x86_64__) && (defined(__clang__) || (defined(__GNUC__) && __GNUC__ >= 9))
#define TD_X86 1
#include <cpuid.h>
#include <immintrin.h>
#endif

// ── the portable code ────────────────────────────────────────────────────

static const uint32_t K256[64] = {
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
};

static const uint64_t K512[80] = {
  0x428a2f98d728ae22, 0x7137449123ef65cd, 0xb5c0fbcfec4d3b2f, 0xe9b5dba58189dbbc, 0x3956c25bf348b538,
  0x59f111f1b605d019, 0x923f82a4af194f9b, 0xab1c5ed5da6d8118, 0xd807aa98a3030242, 0x12835b0145706fbe,
  0x243185be4ee4b28c, 0x550c7dc3d5ffb4e2, 0x72be5d74f27b896f, 0x80deb1fe3b1696b1, 0x9bdc06a725c71235,
  0xc19bf174cf692694, 0xe49b69c19ef14ad2, 0xefbe4786384f25e3, 0x0fc19dc68b8cd5b5, 0x240ca1cc77ac9c65,
  0x2de92c6f592b0275, 0x4a7484aa6ea6e483, 0x5cb0a9dcbd41fbd4, 0x76f988da831153b5, 0x983e5152ee66dfab,
  0xa831c66d2db43210, 0xb00327c898fb213f, 0xbf597fc7beef0ee4, 0xc6e00bf33da88fc2, 0xd5a79147930aa725,
  0x06ca6351e003826f, 0x142929670a0e6e70, 0x27b70a8546d22ffc, 0x2e1b21385c26c926, 0x4d2c6dfc5ac42aed,
  0x53380d139d95b3df, 0x650a73548baf63de, 0x766a0abb3c77b2a8, 0x81c2c92e47edaee6, 0x92722c851482353b,
  0xa2bfe8a14cf10364, 0xa81a664bbc423001, 0xc24b8b70d0f89791, 0xc76c51a30654be30, 0xd192e819d6ef5218,
  0xd69906245565a910, 0xf40e35855771202a, 0x106aa07032bbd1b8, 0x19a4c116b8d2d0c8, 0x1e376c085141ab53,
  0x2748774cdf8eeb99, 0x34b0bcb5e19b48a8, 0x391c0cb3c5c95a63, 0x4ed8aa4ae3418acb, 0x5b9cca4f7763e373,
  0x682e6ff3d6b2b8a3, 0x748f82ee5defb2fc, 0x78a5636f43172f60, 0x84c87814a1f0ab72, 0x8cc702081a6439ec,
  0x90befffa23631e28, 0xa4506cebde82bde9, 0xbef9a3f7b2c67915, 0xc67178f2e372532b, 0xca273eceea26619c,
  0xd186b8c721c0c207, 0xeada7dd6cde0eb1e, 0xf57d4f7fee6ed178, 0x06f067aa72176fba, 0x0a637dc5a2c898a6,
  0x113f9804bef90dae, 0x1b710b35131c471b, 0x28db77f523047d84, 0x32caab7b40c72493, 0x3c9ebe0a15c9bebc,
  0x431d67c49c100d4c, 0x4cc5d4becb3e42b6, 0x597f299cfc657e2a, 0x5fcb6fab3ad6faec, 0x6c44198c4a475817,
};

static inline uint32_t td_be32(const unsigned char* p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static inline uint64_t td_be64(const unsigned char* p) { return (uint64_t)td_be32(p) << 32 | td_be32(p + 4); }
static inline uint64_t td_le64(const unsigned char* p) {
  uint64_t x = 0;
  for (int i = 7; i >= 0; i--) x = x << 8 | p[i];
  return x;
}
static inline uint32_t td_rotr32(uint32_t x, int n) { return x >> n | x << (32 - n); }
static inline uint64_t td_rotr64(uint64_t x, int n) { return x >> n | x << (64 - n); }
static inline uint64_t td_rotl64(uint64_t x, int n) { return n ? x << n | x >> (64 - n) : x; }

static void sha256_c(uint32_t* s, const unsigned char* p, size_t blocks) {
  uint32_t w[64];
  for (; blocks; blocks--, p += 64) {
    for (int t = 0; t < 16; t++) w[t] = td_be32(p + 4 * t);
    for (int t = 16; t < 64; t++) {
      uint32_t a = w[t - 15], b = w[t - 2];
      w[t] = w[t - 16] + (td_rotr32(a, 7) ^ td_rotr32(a, 18) ^ a >> 3) + w[t - 7] + (td_rotr32(b, 17) ^ td_rotr32(b, 19) ^ b >> 10);
    }
    uint32_t a = s[0], b = s[1], c = s[2], d = s[3], e = s[4], f = s[5], g = s[6], h = s[7];
    for (int t = 0; t < 64; t++) {
      uint32_t t1 = h + (td_rotr32(e, 6) ^ td_rotr32(e, 11) ^ td_rotr32(e, 25)) + ((e & f) ^ (~e & g)) + K256[t] + w[t];
      uint32_t t2 = (td_rotr32(a, 2) ^ td_rotr32(a, 13) ^ td_rotr32(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g, g = f, f = e, e = d + t1, d = c, c = b, b = a, a = t1 + t2;
    }
    s[0] += a, s[1] += b, s[2] += c, s[3] += d, s[4] += e, s[5] += f, s[6] += g, s[7] += h;
  }
}

static void sha512_c(uint64_t* s, const unsigned char* p, size_t blocks) {
  uint64_t w[80];
  for (; blocks; blocks--, p += 128) {
    for (int t = 0; t < 16; t++) w[t] = td_be64(p + 8 * t);
    for (int t = 16; t < 80; t++) {
      uint64_t a = w[t - 15], b = w[t - 2];
      w[t] = w[t - 16] + (td_rotr64(a, 1) ^ td_rotr64(a, 8) ^ a >> 7) + w[t - 7] + (td_rotr64(b, 19) ^ td_rotr64(b, 61) ^ b >> 6);
    }
    uint64_t a = s[0], b = s[1], c = s[2], d = s[3], e = s[4], f = s[5], g = s[6], h = s[7];
    for (int t = 0; t < 80; t++) {
      uint64_t t1 = h + (td_rotr64(e, 14) ^ td_rotr64(e, 18) ^ td_rotr64(e, 41)) + ((e & f) ^ (~e & g)) + K512[t] + w[t];
      uint64_t t2 = (td_rotr64(a, 28) ^ td_rotr64(a, 34) ^ td_rotr64(a, 39)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g, g = f, f = e, e = d + t1, d = c, c = b, b = a, a = t1 + t2;
    }
    s[0] += a, s[1] += b, s[2] += c, s[3] += d, s[4] += e, s[5] += f, s[6] += g, s[7] += h;
  }
}

static void sha1_c(uint32_t* s, const unsigned char* p, size_t blocks) {
  uint32_t w[80];
  for (; blocks; blocks--, p += 64) {
    for (int t = 0; t < 16; t++) w[t] = td_be32(p + 4 * t);
    for (int t = 16; t < 80; t++) w[t] = td_rotr32(w[t - 3] ^ w[t - 8] ^ w[t - 14] ^ w[t - 16], 31);
    uint32_t a = s[0], b = s[1], c = s[2], d = s[3], e = s[4];
    for (int t = 0; t < 80; t++) {
      uint32_t f, k;
      if (t < 20) f = (b & c) | (~b & d), k = 0x5a827999;
      else if (t < 40) f = b ^ c ^ d, k = 0x6ed9eba1;
      else if (t < 60) f = (b & c) | (b & d) | (c & d), k = 0x8f1bbcdc;
      else f = b ^ c ^ d, k = 0xca62c1d6;
      uint32_t x = td_rotr32(a, 27) + f + e + k + w[t];
      e = d, d = c, c = td_rotr32(b, 2), b = a, a = x;
    }
    s[0] += a, s[1] += b, s[2] += c, s[3] += d, s[4] += e;
  }
}

static const uint64_t KECCAK_RC[24] = {
  0x0000000000000001, 0x0000000000008082, 0x800000000000808a, 0x8000000080008000, 0x000000000000808b, 0x0000000080000001,
  0x8000000080008081, 0x8000000000008009, 0x000000000000008a, 0x0000000000000088, 0x0000000080008009, 0x000000008000000a,
  0x000000008000808b, 0x800000000000008b, 0x8000000000008089, 0x8000000000008003, 0x8000000000008002, 0x8000000000000080,
  0x000000000000800a, 0x800000008000000a, 0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
};
// lane x + 5y: its rotation, and where pi puts it (y + 5 ((2x + 3y) mod 5))
static const unsigned char KECCAK_ROT[25] = { 0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14 };
static const unsigned char KECCAK_PI[25] = { 0, 10, 20, 5, 15, 16, 1, 11, 21, 6, 7, 17, 2, 12, 22, 23, 8, 18, 3, 13, 14, 24, 9, 19, 4 };

static void keccak_f(uint64_t* s) {
  uint64_t c[5], b[25];
  for (int round = 0; round < 24; round++) {
    for (int x = 0; x < 5; x++) c[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20];
    for (int x = 0; x < 5; x++) {
      uint64_t d = c[(x + 4) % 5] ^ td_rotl64(c[(x + 1) % 5], 1);
      for (int y = 0; y < 25; y += 5) s[x + y] ^= d;
    }
    for (int i = 0; i < 25; i++) b[KECCAK_PI[i]] = td_rotl64(s[i], KECCAK_ROT[i]);
    for (int y = 0; y < 25; y += 5)
      for (int x = 0; x < 5; x++) s[x + y] = b[x + y] ^ (~b[(x + 1) % 5 + y] & b[(x + 2) % 5 + y]);
    s[0] ^= KECCAK_RC[round];
  }
}

// Ethereum's Keccak-256: the rate is 136 bytes, the padding 0x01 … 0x80 (NIST SHA3-256 pads with 0x06)
static void keccak256(const unsigned char* p, size_t n, unsigned char* out) {
  uint64_t s[25] = {0};
  for (; n >= 136; n -= 136, p += 136) {
    for (int i = 0; i < 17; i++) s[i] ^= td_le64(p + 8 * i);
    keccak_f(s);
  }
  unsigned char last[136] = {0};
  memcpy(last, p, n);
  last[n] ^= 0x01;
  last[135] ^= 0x80;
  for (int i = 0; i < 17; i++) s[i] ^= td_le64(last + 8 * i);
  keccak_f(s);
  for (int i = 0; i < 32; i++) out[i] = (unsigned char)(s[i / 8] >> (8 * (i % 8)));
}

// ── the CPU's instructions ───────────────────────────────────────────────

#if TD_ARM || TD_X86
enum { HW_SHA1 = 1, HW_SHA256 = 2, HW_SHA512 = 4 };
static int td_hw = -1;
#endif

#if TD_ARM
#if defined(__GNUC__) && !defined(__clang__)
// GCC's arm_neon.h declares these always_inline intrinsics with these targets.
// GCC 11 rejects the narrower +sha2 and +sha3 even when the CPU has both.
// Scope the targets to these functions only. td_features still gates each call.
#define TD_SHA2 __attribute__((target("+crypto")))
#define TD_SHA3 __attribute__((target("arch=armv8.2-a+sha3")))
#elif defined(__ARM_FEATURE_SHA2) && defined(__ARM_FEATURE_SHA512)
#define TD_SHA2 // every one of these functions can use them
#define TD_SHA3
#else
#define TD_SHA2 __attribute__((target("+sha2")))
#define TD_SHA3 __attribute__((target("+sha3")))
#endif

static int td_features(void) {
#if defined(__ARM_FEATURE_SHA2) && defined(__ARM_FEATURE_SHA512)
  return HW_SHA1 | HW_SHA256 | HW_SHA512;
#elif defined(__linux__)
  // Linux's HWCAP bits for arm64 (asm/hwcap.h): SHA1 5, SHA2 6, SHA512 21
  unsigned long cap = getauxval(AT_HWCAP);
  return (cap & (1ul << 5) ? HW_SHA1 : 0) | (cap & (1ul << 6) ? HW_SHA256 : 0) | (cap & (1ul << 21) ? HW_SHA512 : 0);
#elif defined(__ARM_FEATURE_SHA2)
  return HW_SHA1 | HW_SHA256;
#else
  return 0;
#endif
}

TD_SHA2 static void sha256_hw(uint32_t* s, const unsigned char* p, size_t blocks) {
  uint32x4_t abcd = vld1q_u32(s), efgh = vld1q_u32(s + 4);
  for (; blocks; blocks--, p += 64) {
    uint32x4_t abcd0 = abcd, efgh0 = efgh;
    uint32x4_t m0 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(p)));
    uint32x4_t m1 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(p + 16)));
    uint32x4_t m2 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(p + 32)));
    uint32x4_t m3 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(p + 48)));
    // four rounds on the words in m; then the words twelve rounds on: σ0 of the next, and σ1 of the two after
#define R4(m, k) do { uint32x4_t wk = vaddq_u32(m, vld1q_u32(K256 + (k))), a0 = abcd; abcd = vsha256hq_u32(abcd, efgh, wk); efgh = vsha256h2q_u32(efgh, a0, wk); } while (0)
#define W4(m0, m1, m2, m3) m0 = vsha256su1q_u32(vsha256su0q_u32(m0, m1), m2, m3)
    R4(m0, 0); W4(m0, m1, m2, m3);
    R4(m1, 4); W4(m1, m2, m3, m0);
    R4(m2, 8); W4(m2, m3, m0, m1);
    R4(m3, 12); W4(m3, m0, m1, m2);
    R4(m0, 16); W4(m0, m1, m2, m3);
    R4(m1, 20); W4(m1, m2, m3, m0);
    R4(m2, 24); W4(m2, m3, m0, m1);
    R4(m3, 28); W4(m3, m0, m1, m2);
    R4(m0, 32); W4(m0, m1, m2, m3);
    R4(m1, 36); W4(m1, m2, m3, m0);
    R4(m2, 40); W4(m2, m3, m0, m1);
    R4(m3, 44); W4(m3, m0, m1, m2);
    R4(m0, 48);
    R4(m1, 52);
    R4(m2, 56);
    R4(m3, 60);
#undef R4
#undef W4
    abcd = vaddq_u32(abcd, abcd0);
    efgh = vaddq_u32(efgh, efgh0);
  }
  vst1q_u32(s, abcd);
  vst1q_u32(s + 4, efgh);
}

TD_SHA2 static void sha1_hw(uint32_t* s, const unsigned char* p, size_t blocks) {
  uint32x4_t abcd = vld1q_u32(s);
  uint32_t e = s[4];
  const uint32x4_t k0 = vdupq_n_u32(0x5a827999), k1 = vdupq_n_u32(0x6ed9eba1), k2 = vdupq_n_u32(0x8f1bbcdc), k3 = vdupq_n_u32(0xca62c1d6);
  for (; blocks; blocks--, p += 64) {
    uint32x4_t abcd0 = abcd;
    uint32_t e0 = e;
    uint32x4_t m0 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(p)));
    uint32x4_t m1 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(p + 16)));
    uint32x4_t m2 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(p + 32)));
    uint32x4_t m3 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(p + 48)));
    // four rounds with choose (C), parity (P) or majority (M); e four rounds on is a rotated by 30 (vsha1h)
#define R4(op, m, k) do { uint32_t e4 = vsha1h_u32(vgetq_lane_u32(abcd, 0)); abcd = op(abcd, e, vaddq_u32(m, k)); e = e4; } while (0)
#define W4(m0, m1, m2, m3) m0 = vsha1su1q_u32(vsha1su0q_u32(m0, m1, m2), m3)
    R4(vsha1cq_u32, m0, k0); W4(m0, m1, m2, m3);
    R4(vsha1cq_u32, m1, k0); W4(m1, m2, m3, m0);
    R4(vsha1cq_u32, m2, k0); W4(m2, m3, m0, m1);
    R4(vsha1cq_u32, m3, k0); W4(m3, m0, m1, m2);
    R4(vsha1cq_u32, m0, k0); W4(m0, m1, m2, m3);
    R4(vsha1pq_u32, m1, k1); W4(m1, m2, m3, m0);
    R4(vsha1pq_u32, m2, k1); W4(m2, m3, m0, m1);
    R4(vsha1pq_u32, m3, k1); W4(m3, m0, m1, m2);
    R4(vsha1pq_u32, m0, k1); W4(m0, m1, m2, m3);
    R4(vsha1pq_u32, m1, k1); W4(m1, m2, m3, m0);
    R4(vsha1mq_u32, m2, k2); W4(m2, m3, m0, m1);
    R4(vsha1mq_u32, m3, k2); W4(m3, m0, m1, m2);
    R4(vsha1mq_u32, m0, k2); W4(m0, m1, m2, m3);
    R4(vsha1mq_u32, m1, k2); W4(m1, m2, m3, m0);
    R4(vsha1mq_u32, m2, k2); W4(m2, m3, m0, m1);
    R4(vsha1pq_u32, m3, k3); W4(m3, m0, m1, m2);
    R4(vsha1pq_u32, m0, k3);
    R4(vsha1pq_u32, m1, k3);
    R4(vsha1pq_u32, m2, k3);
    R4(vsha1pq_u32, m3, k3);
#undef R4
#undef W4
    abcd = vaddq_u32(abcd, abcd0);
    e += e0;
  }
  vst1q_u32(s, abcd);
  s[4] = e;
}

TD_SHA3 static void sha512_hw(uint64_t* s, const unsigned char* p, size_t blocks) {
  uint64x2_t ab = vld1q_u64(s), cd = vld1q_u64(s + 2), ef = vld1q_u64(s + 4), gh = vld1q_u64(s + 6);
  for (; blocks; blocks--, p += 128) {
    uint64x2_t ab0 = ab, cd0 = cd, ef0 = ef, gh0 = gh, m[8];
    for (int i = 0; i < 8; i++) m[i] = vreinterpretq_u64_u8(vrev64q_u8(vld1q_u8(p + 16 * i)));
    // two rounds on the words in m. vsha512hq gives T1 of both, vsha512h2q the two new a; after them (ab, cd, ef, gh)
    // are (cd, gh, ab, ef) of the new state: the next two rounds name them so
#define R2(ab, cd, ef, gh, i) do { \
      uint64x2_t wk = vaddq_u64(m[i], vld1q_u64(K512 + 2 * (j + i))); \
      wk = vaddq_u64(vextq_u64(wk, wk, 1), gh); \
      uint64x2_t t1 = vsha512hq_u64(wk, vextq_u64(ef, gh, 1), vextq_u64(cd, ef, 1)); \
      gh = vsha512h2q_u64(t1, cd, ab); \
      cd = vaddq_u64(cd, t1); \
      if (j < 32) m[i] = vsha512su1q_u64(vsha512su0q_u64(m[i], m[(i + 1) & 7]), m[(i + 7) & 7], vextq_u64(m[(i + 4) & 7], m[(i + 5) & 7], 1)); \
    } while (0)
    for (int j = 0; j < 40; j += 8) {
      R2(ab, cd, ef, gh, 0);
      R2(gh, ab, cd, ef, 1);
      R2(ef, gh, ab, cd, 2);
      R2(cd, ef, gh, ab, 3);
      R2(ab, cd, ef, gh, 4);
      R2(gh, ab, cd, ef, 5);
      R2(ef, gh, ab, cd, 6);
      R2(cd, ef, gh, ab, 7);
    }
#undef R2
    ab = vaddq_u64(ab, ab0), cd = vaddq_u64(cd, cd0), ef = vaddq_u64(ef, ef0), gh = vaddq_u64(gh, gh0);
  }
  vst1q_u64(s, ab), vst1q_u64(s + 2, cd), vst1q_u64(s + 4, ef), vst1q_u64(s + 6, gh);
}
#endif // TD_ARM

#if TD_X86
#define TD_SHA2 __attribute__((target("sha,sse4.1,ssse3")))

static int td_features(void) {
  unsigned a, b, c, d;
  if (__get_cpuid_max(0, 0) < 7) return 0;
  __cpuid(1, a, b, c, d);
  if (!(c & (1u << 19)) || !(c & (1u << 9))) return 0;  // SSE4.1, SSSE3
  __cpuid_count(7, 0, a, b, c, d);
  return b & (1u << 29) ? HW_SHA1 | HW_SHA256 : 0;  // SHA
}

// Intel's SHA extensions keep the state as ABEF and CDGH
TD_SHA2 static void sha256_hw(uint32_t* s, const unsigned char* p, size_t blocks) {
  const __m128i swap = _mm_set_epi64x(0x0c0d0e0f08090a0bULL, 0x0405060700010203ULL);
  __m128i t = _mm_shuffle_epi32(_mm_loadu_si128((const __m128i*)s), 0xB1);        // CDAB
  __m128i st1 = _mm_shuffle_epi32(_mm_loadu_si128((const __m128i*)(s + 4)), 0x1B);  // EFGH
  __m128i st0 = _mm_alignr_epi8(t, st1, 8);                                         // ABEF
  st1 = _mm_blend_epi16(st1, t, 0xF0);                                              // CDGH
  for (; blocks; blocks--, p += 64) {
    __m128i st00 = st0, st10 = st1;
    __m128i m0 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)p), swap);
    __m128i m1 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(p + 16)), swap);
    __m128i m2 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(p + 32)), swap);
    __m128i m3 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(p + 48)), swap);
#define R4(m, k) do { __m128i wk = _mm_add_epi32(m, _mm_loadu_si128((const __m128i*)(K256 + (k)))); \
      st1 = _mm_sha256rnds2_epu32(st1, st0, wk); st0 = _mm_sha256rnds2_epu32(st0, st1, _mm_shuffle_epi32(wk, 0x0E)); } while (0)
#define W4(m0, m1, m2, m3) m0 = _mm_sha256msg2_epu32(_mm_add_epi32(_mm_sha256msg1_epu32(m0, m1), _mm_alignr_epi8(m3, m2, 4)), m3)
    R4(m0, 0); W4(m0, m1, m2, m3);
    R4(m1, 4); W4(m1, m2, m3, m0);
    R4(m2, 8); W4(m2, m3, m0, m1);
    R4(m3, 12); W4(m3, m0, m1, m2);
    R4(m0, 16); W4(m0, m1, m2, m3);
    R4(m1, 20); W4(m1, m2, m3, m0);
    R4(m2, 24); W4(m2, m3, m0, m1);
    R4(m3, 28); W4(m3, m0, m1, m2);
    R4(m0, 32); W4(m0, m1, m2, m3);
    R4(m1, 36); W4(m1, m2, m3, m0);
    R4(m2, 40); W4(m2, m3, m0, m1);
    R4(m3, 44); W4(m3, m0, m1, m2);
    R4(m0, 48);
    R4(m1, 52);
    R4(m2, 56);
    R4(m3, 60);
#undef R4
#undef W4
    st0 = _mm_add_epi32(st0, st00);
    st1 = _mm_add_epi32(st1, st10);
  }
  t = _mm_shuffle_epi32(st0, 0x1B);                   // FEBA
  st1 = _mm_shuffle_epi32(st1, 0xB1);                 // DCHG
  _mm_storeu_si128((__m128i*)s, _mm_blend_epi16(t, st1, 0xF0));           // DCBA
  _mm_storeu_si128((__m128i*)(s + 4), _mm_alignr_epi8(st1, t, 8));        // HGFE
}

TD_SHA2 static void sha1_hw(uint32_t* s, const unsigned char* p, size_t blocks) {
  const __m128i swap = _mm_set_epi64x(0x0001020304050607ULL, 0x08090a0b0c0d0e0fULL);
  __m128i abcd = _mm_shuffle_epi32(_mm_loadu_si128((const __m128i*)s), 0x1B);
  __m128i e = _mm_set_epi32((int)s[4], 0, 0, 0);
  for (; blocks; blocks--, p += 64) {
    __m128i abcd0 = abcd, e0 = e, prev;
    __m128i m0 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)p), swap);
    __m128i m1 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(p + 16)), swap);
    __m128i m2 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(p + 32)), swap);
    __m128i m3 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i*)(p + 48)), swap);
    // four rounds (f: 0 choose, 1 parity, 2 majority, 3 parity): e is a of four rounds before, rotated by 30, plus
    // the words (vsha1nexte); the first four take the state's e
#define R4(m, f) do { e = _mm_sha1nexte_epu32(prev, m); prev = abcd; abcd = _mm_sha1rnds4_epu32(abcd, e, f); } while (0)
#define W4(m0, m1, m2, m3) m0 = _mm_sha1msg2_epu32(_mm_xor_si128(_mm_sha1msg1_epu32(m0, m1), m2), m3)
    e = _mm_add_epi32(e, m0);
    prev = abcd;
    abcd = _mm_sha1rnds4_epu32(abcd, e, 0);
    W4(m0, m1, m2, m3);
    R4(m1, 0); W4(m1, m2, m3, m0);
    R4(m2, 0); W4(m2, m3, m0, m1);
    R4(m3, 0); W4(m3, m0, m1, m2);
    R4(m0, 0); W4(m0, m1, m2, m3);
    R4(m1, 1); W4(m1, m2, m3, m0);
    R4(m2, 1); W4(m2, m3, m0, m1);
    R4(m3, 1); W4(m3, m0, m1, m2);
    R4(m0, 1); W4(m0, m1, m2, m3);
    R4(m1, 1); W4(m1, m2, m3, m0);
    R4(m2, 2); W4(m2, m3, m0, m1);
    R4(m3, 2); W4(m3, m0, m1, m2);
    R4(m0, 2); W4(m0, m1, m2, m3);
    R4(m1, 2); W4(m1, m2, m3, m0);
    R4(m2, 2); W4(m2, m3, m0, m1);
    R4(m3, 3); W4(m3, m0, m1, m2);
    R4(m0, 3);
    R4(m1, 3);
    R4(m2, 3);
    R4(m3, 3);
#undef R4
#undef W4
    e = _mm_sha1nexte_epu32(prev, e0);
    abcd = _mm_add_epi32(abcd, abcd0);
  }
  _mm_storeu_si128((__m128i*)s, _mm_shuffle_epi32(abcd, 0x1B));
  s[4] = (uint32_t)_mm_extract_epi32(e, 3);
}
#endif // TD_X86

#if TD_ARM || TD_X86
static int td_has(int what) {
  if (td_hw < 0) td_hw = td_features();
  return td_hw & what;
}
#endif

static void sha256_blocks(uint32_t* s, const unsigned char* p, size_t blocks) {
#if TD_ARM || TD_X86
  if (td_has(HW_SHA256)) return sha256_hw(s, p, blocks);
#endif
  sha256_c(s, p, blocks);
}
static void sha1_blocks(uint32_t* s, const unsigned char* p, size_t blocks) {
#if TD_ARM || TD_X86
  if (td_has(HW_SHA1)) return sha1_hw(s, p, blocks);
#endif
  sha1_c(s, p, blocks);
}
static void sha512_blocks(uint64_t* s, const unsigned char* p, size_t blocks) {
#if TD_ARM
  if (td_has(HW_SHA512)) return sha512_hw(s, p, blocks);
#endif
  sha512_c(s, p, blocks);
}

// ── whole messages ───────────────────────────────────────────────────────

typedef union {
  uint32_t w[16];
  uint64_t q[8];
} td_state;

typedef struct {
  size_t block, size, lenbytes;  // block, digest and length-field bytes
  void (*blocks)(td_state*, const unsigned char*, size_t);
  void (*init)(td_state*);
  int wide;  // 64-bit words
} td_algo;

static void sha1_init(td_state* s) {
  static const uint32_t iv[5] = {0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0};
  memcpy(s->w, iv, sizeof iv);
}
static void sha256_init(td_state* s) {
  static const uint32_t iv[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
  memcpy(s->w, iv, sizeof iv);
}
static void sha512_init(td_state* s) {
  static const uint64_t iv[8] = {0x6a09e667f3bcc908, 0xbb67ae8584caa73b, 0x3c6ef372fe94f82b, 0xa54ff53a5f1d36f1,
                                 0x510e527fade682d1, 0x9b05688c2b3e6c1f, 0x1f83d9abfb41bd6b, 0x5be0cd19137e2179};
  memcpy(s->q, iv, sizeof iv);
}
static void sha1_run(td_state* s, const unsigned char* p, size_t n) { sha1_blocks(s->w, p, n); }
static void sha256_run(td_state* s, const unsigned char* p, size_t n) { sha256_blocks(s->w, p, n); }
static void sha512_run(td_state* s, const unsigned char* p, size_t n) { sha512_blocks(s->q, p, n); }

static const td_algo SHA1 = {64, 20, 8, sha1_run, sha1_init, 0};
static const td_algo SHA256 = {64, 32, 8, sha256_run, sha256_init, 0};
static const td_algo SHA512 = {128, 64, 16, sha512_run, sha512_init, 1};

// the digest of one block `pre` (an HMAC pad; none when NULL) followed by the n bytes at p: the whole blocks of p where
// they lie, then its tail, the 0x80, zeros and the big-endian bit length from two blocks on the stack
static void td_hash(const td_algo* a, const unsigned char* pre, const unsigned char* p, size_t n, unsigned char* out) {
  td_state s;
  a->init(&s);
  uint64_t total = n;
  if (pre) a->blocks(&s, pre, 1), total += a->block;
  size_t whole = n / a->block;
  if (whole) a->blocks(&s, p, whole);
  unsigned char tail[256];
  size_t r = n - whole * a->block;
  size_t end = r + 1 + a->lenbytes > a->block ? 2 * a->block : a->block;
  memset(tail, 0, end);
  memcpy(tail, p + whole * a->block, r);
  tail[r] = 0x80;
  for (int i = 0; i < 8; i++) tail[end - 1 - i] = (unsigned char)((total * 8) >> (8 * i));
  a->blocks(&s, tail, end / a->block);
  if (a->wide)
    for (size_t i = 0; i < a->size / 8; i++)
      for (int j = 0; j < 8; j++) out[8 * i + j] = (unsigned char)(s.q[i] >> (56 - 8 * j));
  else
    for (size_t i = 0; i < a->size / 4; i++)
      for (int j = 0; j < 4; j++) out[4 * i + j] = (unsigned char)(s.w[i] >> (24 - 8 * j));
}

// RFC 2104: a key longer than a block is hashed first; the pads are hashed as the first block of each pass
static void td_hmac(const td_algo* a, const unsigned char* key, size_t kn, const unsigned char* p, size_t n, unsigned char* out) {
  unsigned char k[128], pad[128], inner[64];
  memset(k, 0, sizeof k);
  if (kn > a->block) td_hash(a, NULL, key, kn, k);
  else if (kn) memcpy(k, key, kn);
  for (size_t i = 0; i < a->block; i++) pad[i] = k[i] ^ 0x36;
  td_hash(a, pad, p, n, inner);
  for (size_t i = 0; i < a->block; i++) pad[i] = k[i] ^ 0x5c;
  td_hash(a, pad, inner, a->size, out);
  // the key's bytes do not stay on the stack (the empty asm keeps the compiler from dropping the stores)
  memset(k, 0, sizeof k);
  memset(pad, 0, sizeof pad);
  __asm__ __volatile__("" : : "r"(k), "r"(pad) : "memory");
}

int th_digest_size(int kind) {
  switch (kind) {
    case TH_SHA1: return 20;
    case TH_SHA256: case TH_HMAC_SHA256: case TH_KECCAK256: return 32;
    case TH_SHA512: case TH_HMAC_SHA512: return 64;
  }
  return 0;
}

int th_digest(int kind, const unsigned char* key, size_t kn, const unsigned char* p, size_t n, unsigned char* out) {
  switch (kind) {
    case TH_SHA1: td_hash(&SHA1, NULL, p, n, out); return 1;
    case TH_SHA256: td_hash(&SHA256, NULL, p, n, out); return 1;
    case TH_SHA512: td_hash(&SHA512, NULL, p, n, out); return 1;
    case TH_HMAC_SHA256: td_hmac(&SHA256, key, kn, p, n, out); return 1;
    case TH_HMAC_SHA512: td_hmac(&SHA512, key, kn, p, n, out); return 1;
    case TH_KECCAK256: keccak256(p, n, out); return 1;
  }
  return 0;
}
