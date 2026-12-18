// Drives src/native/mesh_gate.c and the number printing of mesh_json.c for tests/mesh-native-json.test.ts. One
// command a line, fields separated by tabs:
//   N <16 hex: a double's bits>                       → String(x) TAB repr(x)
//   H <a JSON object>                                 → its hop
//   S <text>                                          → Number(text)
//   G <now>                                           → a new gate ("ok")
//   R <from> <turn> <now>                             → repeat? 0 / 1
//   A <from> <turn> <hop> <checked> <signed> <now>    → admit | drop | refuse TAB why
//   D                                                 → done ("ok")
//   F <key> <a JSON object with t> <now>              → ok | why it is not admitted (signed requests)
//   J <json>                                          → JSON.stringify(JSON.parse(json))
//   Y <json>                                          → ok TAB decoded | no TAB why (strands arrays)
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mesh_gate.h"
#include "mesh_nd.h"

int main(void) {
  static char line[1 << 16];
  MeshGate* g = NULL;
  while (fgets(line, sizeof line, stdin)) {
    line[strcspn(line, "\n")] = 0;
    char* f[8] = {0};
    int n = 0;
    for (char* p = line; p && n < 8; n++) {
      f[n] = p;
      p = strchr(p, '\t');
      if (p) *p++ = 0;
    }
    MjBuf out = {0};
    mj_put(&out, "", 0);
    if (!strcmp(f[0], "N")) {
      uint64_t bits = strtoull(f[1], NULL, 16);
      double x;
      memcpy(&x, &bits, sizeof x);
      mj_number(&out, x);
      mj_text(&out, "\t");
      if (isfinite(x)) mj_pyfloat(&out, x);
    } else if (!strcmp(f[0], "H")) {
      MjDoc d;
      if (mj_parse_json(&d, f[1], strlen(f[1]))) return 2;
      mj_number(&out, mg_hop(&d, mj_get(&d, 0, "hop")));
      mj_free(&d);
    } else if (!strcmp(f[0], "S")) mj_number(&out, mg_number(f[1] ? f[1] : "", f[1] ? strlen(f[1]) : 0));
    else if (!strcmp(f[0], "G")) {
      mg_free(g);
      g = mg_new(strtod(f[1], NULL));
      mj_text(&out, "ok");
    } else if (!strcmp(f[0], "R")) mj_text(&out, mg_repeat(g, f[1], f[2], strtod(f[3], NULL)) ? "1" : "0");
    else if (!strcmp(f[0], "A")) {
      MjBuf why = {0};
      int v = mg_admit(g, f[1], f[2], strtod(f[3], NULL), atoi(f[4]), atoi(f[5]), strtod(f[6], NULL), &why);
      mj_text(&out, v == MG_ADMIT ? "admit" : v == MG_DROP ? "drop" : "refuse\t");
      if (v == MG_REFUSE) mj_put(&out, why.p, why.n);
      mj_drop(&why);
    } else if (!strcmp(f[0], "F")) {
      MjDoc d;
      MjBuf why = {0};
      if (mj_parse_json(&d, f[2], strlen(f[2]))) return 2;
      if (mg_fresh(g, f[1], &d, mj_get(&d, 0, "t"), strtod(f[3], NULL), &why) == 0) mj_text(&out, "ok");
      else mj_put(&out, why.p, why.n);
      mj_drop(&why);
      mj_free(&d);
    } else if (!strcmp(f[0], "J") || !strcmp(f[0], "Y")) {
      MjDoc d;
      if (mj_parse_json(&d, f[1], strlen(f[1]))) return 2;
      if (*f[0] == 'J') {
        if (mj_stringify(&out, &d, 0)) return 2;
      } else {
        MjBuf v = {0}, why = {0};
        mj_put(&v, "", 0);
        int bad = mn_decode(&v, &d, 0, &why);
        mj_text(&out, bad ? "no\t" : "ok\t");
        mj_put(&out, bad ? why.p : v.p, bad ? why.n : v.n);
        mj_drop(&v);
        mj_drop(&why);
      }
      mj_free(&d);
    } else if (!strcmp(f[0], "D")) {
      mg_done(g);
      mj_text(&out, "ok");
    } else return 2;
    puts(out.p);
    mj_drop(&out);
  }
  mg_free(g);
  return 0;
}
