// Drives src/native/mesh_json.c for tests/mesh-native-json.test.ts. stdin: records of a 4-byte little-endian length and
// that many bytes, as they would come off the network. stdout, a line per record: "-" refused, or "+" and the
// document written back (strings through mj_quote, numbers as they were written).
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mesh_json.h"

static void dump(MjBuf* out, const MjDoc* d, int i) {
  const MjNode* v = &d->nodes[i];
  switch (v->kind) {
    case MJ_NULL: mj_text(out, "null"); break;
    case MJ_FALSE: mj_text(out, "false"); break;
    case MJ_TRUE: mj_text(out, "true"); break;
    case MJ_NUMBER: mj_put(out, v->str, v->str_len); break;
    case MJ_STRING: mj_quote(out, v->str, v->str_len); break;
    default: {
      int object = v->kind == MJ_OBJECT;
      mj_text(out, object ? "{" : "[");
      for (int k = i + 1, n = 0; k < v->next; k = d->nodes[k].next, n++) {
        if (n) mj_text(out, ",");
        if (object) {
          mj_quote(out, d->nodes[k].key, d->nodes[k].key_len);
          mj_text(out, ":");
          // every member must be found by its name (the last of that name)
          char name[64];
          if (d->nodes[k].key_len < sizeof name && !memchr(d->nodes[k].key, 0, d->nodes[k].key_len)) {
            memcpy(name, d->nodes[k].key, d->nodes[k].key_len);
            name[d->nodes[k].key_len] = 0;
            if (mj_get(d, i, name) < k) abort();
          }
        }
        dump(out, d, k);
      }
      mj_text(out, object ? "}" : "]");
    }
  }
}

int main(void) {
  unsigned char head[4];
  while (fread(head, 1, 4, stdin) == 4) {
    size_t n = head[0] | head[1] << 8 | head[2] << 16 | (size_t)head[3] << 24;
    // exactly n bytes, so that a read past the end is a sanitizer error
    unsigned char* raw = malloc(n ? n : 1);
    if (!raw || fread(raw, 1, n, stdin) != n) return 2;
    MjBuf text = {0}, out = {0};
    mj_put(&text, "", 0);
    mj_utf8(&text, raw, n);
    free(raw);
    char* exact = malloc(text.n ? text.n : 1);
    if (!exact) return 2;
    if (text.n) memcpy(exact, text.p, text.n);
    MjDoc d;
    if (mj_parse_json(&d, exact, text.n) == 0) {
      mj_text(&out, "+");
      dump(&out, &d, 0);
      mj_free(&d);
    } else mj_text(&out, "-");
    fwrite(out.p, 1, out.n, stdout);
    fputc('\n', stdout);
    free(exact);
    mj_drop(&text);
    mj_drop(&out);
  }
  return 0;
}
