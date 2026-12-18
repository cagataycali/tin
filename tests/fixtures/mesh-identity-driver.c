// Drives src/native/mesh_identity.c for tests/mesh-native-identity.test.ts. One command a line, tab separated:
//   L <dir>      load an identity           → ok TAB name | no TAB why
//   C <json>     canonical form             → ok TAB bytes | no TAB why
//   S <json>     seal with the identity     → ok TAB json | no
//   V <json>     verify an envelope         → ok TAB name TAB pattern,pattern | no TAB why
//   M <json> <device>  verify, then: does the signer serve the device → 0 | 1 | no
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mesh_identity.h"

int main(void) {
  static char line[1 << 20];
  MiIdentity* id = NULL;
  while (fgets(line, sizeof line, stdin)) {
    line[strcspn(line, "\n")] = 0;
    char* a = strchr(line, '\t');
    if (!a) return 2;
    *a++ = 0;
    char* b = strchr(a, '\t');
    if (b) *b++ = 0;
    MjBuf out = {0}, why = {0};
    mj_put(&out, "", 0);
    mj_put(&why, "", 0);
    int ok = 0;
    if (*line == 'L') {
      mi_free(id);
      id = mi_load(a, &why);
      if ((ok = id != NULL)) mj_text(&out, mi_name(id));
    } else if (*line == 'S') ok = id && mi_seal(id, a, strlen(a), &out) == 0;
    else {
      // an exact copy, so that a read past the end is a sanitizer error
      size_t n = strlen(a);
      char* exact = malloc(n ? n : 1);
      if (!exact) return 2;
      memcpy(exact, a, n);
      MjDoc d;
      if (mj_parse_json(&d, exact, n)) mj_text(&why, "the envelope is not JSON");
      else {
        if (*line == 'C') ok = mi_canonical(&d, &out, &why) == 0;
        else {
          MiSigner s;
          if (id && (ok = mi_verify(id, &d, &s, &why) == 0)) {
            if (*line == 'M') mj_text(&out, mi_serves(&s, b) ? "1" : "0");
            else {
              mj_text(&out, s.name);
              mj_text(&out, "\t");
              for (size_t i = 0; i < s.serves.n; i += strlen(s.serves.p + i) + 1) {
                if (i) mj_text(&out, ",");
                mj_text(&out, s.serves.p + i);
              }
            }
            mi_signer_free(&s);
          }
        }
        mj_free(&d);
      }
      free(exact);
    }
    printf("%s\t%s\n", ok ? "ok" : "no", ok ? out.p : why.p);
    mj_drop(&out);
    mj_drop(&why);
  }
  mi_free(id);
  return 0;
}
