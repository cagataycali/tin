// src/native/tinsql.c: the SQLite side of `import "std/sqlite"` for hosts without JavaScript, one file for both:
// - --native: compiled with the amalgamation (unix VFS, real files); src/native/tinhost.c calls tsq_*
// - --target wasi: compiled into the WASI shim (wasi-shim/build.rs) with TSQ_MEMVFS: SQLite with no OS layer and the
//   "tin" VFS below, which reads the whole file when a database opens and writes it back whole on every commit
//   (through the shim's file calls, so wasmtime --dir decides what is reachable)
// src/sqlite-host.ts is the same contract for node:sqlite; keep the three answering alike.
// The interface is text in, text out, so all three hosts (node:sqlite in src/runtime.ts) answer with the same bytes:
//   params: each value as <t><len>:<payload>, t = n (null), i (integer, decimal), f (float: its 8 bytes, little-endian),
//           s (text, UTF-8), b (blob, raw bytes)
//   answer: "+" then JSON (rows: an array of objects, column name → value; run: {"changes":n,"lastId":n}), or "-" + why
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "sqlite3.h"

#define TSQ_MAX 64
static sqlite3* dbs[TSQ_MAX];
static sqlite3_str* answer;
static char* answerText;
static int answerLen;

static void finish(void) {
  if (answerText) sqlite3_free(answerText);
  answerLen = sqlite3_str_length(answer);
  answerText = sqlite3_str_finish(answer);
  answer = 0;
}
static void fail(const char* why) {
  if (answer) sqlite3_str_reset(answer); else answer = sqlite3_str_new(0);
  sqlite3_str_appendall(answer, "-");
  sqlite3_str_appendall(answer, why);
  finish();
}

// JSON text of UTF-8 bytes; invalid sequences become U+FFFD, as a JavaScript string decoded from them does
static void jsonString(sqlite3_str* o, const unsigned char* s, int n) {
  sqlite3_str_appendchar(o, 1, '"');
  for (int i = 0; i < n;) {
    unsigned c = s[i];
    if (c == '"' || c == '\\') { sqlite3_str_appendchar(o, 1, '\\'); sqlite3_str_appendchar(o, 1, (char)c); i++; continue; }
    if (c < 0x20) {
      if (c == '\n') sqlite3_str_appendall(o, "\\n");
      else if (c == '\r') sqlite3_str_appendall(o, "\\r");
      else if (c == '\t') sqlite3_str_appendall(o, "\\t");
      else if (c == '\b') sqlite3_str_appendall(o, "\\b");
      else if (c == '\f') sqlite3_str_appendall(o, "\\f");
      else sqlite3_str_appendf(o, "\\u%04x", c);
      i++;
      continue;
    }
    if (c < 0x80) { sqlite3_str_appendchar(o, 1, (char)c); i++; continue; }
    // a well-formed UTF-8 sequence (no overlongs, no surrogates, at most U+10FFFF) is copied
    int len = c >= 0xC2 && c <= 0xDF ? 2 : c >= 0xE0 && c <= 0xEF ? 3 : c >= 0xF0 && c <= 0xF4 ? 4 : 0;
    int ok = len > 0 && i + len <= n;
    for (int k = 1; ok && k < len; k++) if ((s[i + k] & 0xC0) != 0x80) ok = 0;
    if (ok && len == 3 && ((c == 0xE0 && s[i + 1] < 0xA0) || (c == 0xED && s[i + 1] >= 0xA0))) ok = 0;
    if (ok && len == 4 && ((c == 0xF0 && s[i + 1] < 0x90) || (c == 0xF4 && s[i + 1] >= 0x90))) ok = 0;
    if (ok) { sqlite3_str_append(o, (const char*)s + i, len); i += len; }
    else {
      sqlite3_str_appendall(o, "\xEF\xBF\xBD");
      // skip what a decoder skips: the lead byte and its continuation bytes so far
      i++;
      while (i < n && (s[i] & 0xC0) == 0x80 && len-- > 1) i++;
    }
  }
  sqlite3_str_appendchar(o, 1, '"');
}

static const char hexd[] = "0123456789abcdef";

static int bindAll(sqlite3_stmt* st, const char* p, int n) {
  int idx = 1, at = 0;
  while (at < n) {
    char t = p[at++];
    int len = 0;
    while (at < n && p[at] != ':') len = len * 10 + (p[at++] - '0');
    at++;
    const char* v = p + at;
    at += len;
    int rc;
    if (t == 'n') rc = sqlite3_bind_null(st, idx);
    else if (t == 'i') {
      // decimal, with an optional minus (Tin wrote it)
      sqlite3_int64 x = 0;
      int neg = len > 0 && v[0] == '-';
      for (int k = neg; k < len; k++) x = x * 10 + (v[k] - '0');
      rc = sqlite3_bind_int64(st, idx, neg ? -x : x);
    } else if (t == 'f') {
      // the double's 8 bytes, little-endian
      union { uint64_t u; double d; } x = { 0 };
      for (int k = 0; k < 8 && k < len; k++) x.u |= (uint64_t)(unsigned char)v[k] << (8 * k);
      rc = sqlite3_bind_double(st, idx, x.d);
    } else if (t == 's') rc = sqlite3_bind_text(st, idx, v, len, SQLITE_TRANSIENT);
    else rc = sqlite3_bind_blob(st, idx, v, len, SQLITE_TRANSIENT);
    if (rc != SQLITE_OK) return rc;
    idx++;
  }
  return SQLITE_OK;
}


// The statement's shape, read the same way on every host (src/runtime.ts sqlShape does it for node:sqlite): the number
// of ? placeholders, and where the first statement ends. Quotes ('…', "…", `…`, […]) and comments (-- …, /* … */) are
// skipped. Only bare ? placeholders: ?1, :name, @name and $name are refused, so the values are always in order.
// Returns the count, or -1 with why set: a second statement after the first, or a named placeholder.
static int shape(const char* s, int n, const char** why) {
  int count = 0, i = 0;
  while (i < n) {
    char c = s[i];
    if (c == '\'' || c == '"' || c == '`' || c == '[') {
      char close = c == '[' ? ']' : c;
      i++;
      while (i < n && s[i] != close) i++;
      i++;
      continue;
    }
    if (c == '-' && i + 1 < n && s[i + 1] == '-') { while (i < n && s[i] != '\n') i++; continue; }
    if (c == '/' && i + 1 < n && s[i + 1] == '*') {
      i += 2;
      while (i + 1 < n && !(s[i] == '*' && s[i + 1] == '/')) i++;
      i += 2;
      continue;
    }
    if (c == '?') {
      if (i + 1 < n && s[i + 1] >= '0' && s[i + 1] <= '9') { *why = "numbered placeholders (?1) are not supported: write ? and pass the values in order"; return -1; }
      count++;
    } else if ((c == ':' || c == '@' || c == '$') && i + 1 < n && (s[i + 1] == '_' || (s[i + 1] | 32) >= 'a' && (s[i + 1] | 32) <= 'z')) {
      *why = "named placeholders (:name, @name, $name) are not supported: write ? and pass the values in order";
      return -1;
    } else if (c == ';') {
      // only blanks, comments and more semicolons may follow
      i++;
      while (i < n) {
        if (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r' || s[i] == ';') { i++; continue; }
        if (s[i] == '-' && i + 1 < n && s[i + 1] == '-') { while (i < n && s[i] != '\n') i++; continue; }
        if (s[i] == '/' && i + 1 < n && s[i + 1] == '*') { i += 2; while (i + 1 < n && !(s[i] == '*' && s[i + 1] == '/')) i++; i += 2; continue; }
        *why = "one statement at a time: use db.exec for a script";
        return -1;
      }
      break;
    }
    i++;
  }
  return count;
}

static int valueCount(const char* p, int n) {
  int k = 0, at = 0;
  while (at < n) {
    at++;
    int len = 0;
    while (at < n && p[at] != ':') len = len * 10 + (p[at++] - '0');
    at += 1 + len;
    k++;
  }
  return k;
}

// Open path (":memory:" for a database in memory): a handle > 0, or 0 with the reason in tsq_answer.
int tsq_open(const char* path, int n) {
  int h = 1;
  while (h < TSQ_MAX && dbs[h]) h++;
  if (h == TSQ_MAX) { fail("too many open databases (63)"); return 0; }
  char* p = sqlite3_mprintf("%.*s", n, path);
  sqlite3* db = 0;
  int rc = sqlite3_open_v2(p, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, 0);
  sqlite3_free(p);
  if (rc != SQLITE_OK) {
    fail(db ? sqlite3_errmsg(db) : sqlite3_errstr(rc));
    sqlite3_close(db);
    return 0;
  }
#ifdef TSQ_MEMVFS
  // no journal files: the tin VFS keeps the database in memory and writes it whole at each commit
  sqlite3_exec(db, "PRAGMA journal_mode=MEMORY", 0, 0, 0);
#endif
  // a native server's workers are processes, each with its own connection: one that finds the file locked by another
  // waits for it (up to 5 s) instead of failing at once with "database is locked" (src/sqlite-node.ts waits the same)
  sqlite3_busy_timeout(db, 5000);
  dbs[h] = db;
  return h;
}

// a server worker between two requests: close every database the request opened, as its process exit did
void tsq_close(int h);
void tsq_reset(void) { for (int h = 1; h < TSQ_MAX; h++) tsq_close(h); }

void tsq_close(int h) {
  if (h > 0 && h < TSQ_MAX && dbs[h]) {
    sqlite3_close_v2(dbs[h]);
    dbs[h] = 0;
  }
}

// One statement with its parameters. mode 0: the rows as JSON; 1: {"changes","lastId"}; 2: every statement in sql,
// no parameters (exec). The answer is in tsq_answer.
void tsq_run(int h, const char* sql, int sqln, const char* params, int pn, int mode) {
  if (h <= 0 || h >= TSQ_MAX || !dbs[h]) { fail("the database is closed"); return; }
  sqlite3* db = dbs[h];
  if (mode == 2) {
    char* text = sqlite3_mprintf("%.*s", sqln, sql);
    char* err = 0;
    int rc = sqlite3_exec(db, text, 0, 0, &err);
    sqlite3_free(text);
    if (rc != SQLITE_OK) { fail(err ? err : sqlite3_errmsg(db)); sqlite3_free(err); return; }
    answer = sqlite3_str_new(0);
    sqlite3_str_appendall(answer, "+null");
    finish();
    return;
  }
  const char* why = 0;
  int holes = shape(sql, sqln, &why);
  if (holes < 0) { fail(why); return; }
  int values = valueCount(params, pn);
  if (holes != values) {
    char* m = sqlite3_mprintf("the statement has %d ? placeholder%s and %d value%s were given", holes, holes == 1 ? "" : "s", values, values == 1 ? "" : "s");
    fail(m);
    sqlite3_free(m);
    return;
  }
  sqlite3_stmt* st = 0;
  if (sqlite3_prepare_v2(db, sql, sqln, &st, 0) != SQLITE_OK) { fail(sqlite3_errmsg(db)); return; }
  if (!st) { fail("no SQL statement in the text"); return; }
  int rc = bindAll(st, params, pn);
  if (rc != SQLITE_OK) { sqlite3_finalize(st); fail(sqlite3_errmsg(db)); return; }
  answer = sqlite3_str_new(0);
  sqlite3_str_appendall(answer, mode == 0 ? "+[" : "+");
  int row = 0;
  while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
    if (mode != 0) continue;
    if (row++) sqlite3_str_appendchar(answer, 1, ',');
    sqlite3_str_appendchar(answer, 1, '{');
    int cols = sqlite3_column_count(st);
    for (int c = 0; c < cols; c++) {
      if (c) sqlite3_str_appendchar(answer, 1, ',');
      const char* name = sqlite3_column_name(st, c);
      jsonString(answer, (const unsigned char*)name, (int)strlen(name));
      sqlite3_str_appendchar(answer, 1, ':');
      int t = sqlite3_column_type(st, c);
      if (t == SQLITE_INTEGER) {
        sqlite3_int64 v = sqlite3_column_int64(st, c);
        if (v > 9007199254740991LL || v < -9007199254740991LL) {
          char* why = sqlite3_mprintf("column %s holds %lld, beyond 2^53 (Tin reads SQL integers through a float)", name, v);
          sqlite3_finalize(st);
          sqlite3_str_free(answer);
          answer = 0;
          fail(why);
          sqlite3_free(why);
          return;
        }
        sqlite3_str_appendf(answer, "%lld", v);
      } else if (t == SQLITE_FLOAT) {
        double v = sqlite3_column_double(st, c);
        // as src/sqlite-host.ts floatJson: an integral value below 1e16 with .0, a large one in exponent form, else 17
        // digits (both read back to the same double)
        if (v != v || v - v != 0) sqlite3_str_appendall(answer, "null");
        else if (v == (double)(long long)v && v < 1e16 && v > -1e16) sqlite3_str_appendf(answer, "%lld.0", (long long)v);
        else if (v >= 1e16 || v <= -1e16) sqlite3_str_appendf(answer, "%.16e", v);
        else sqlite3_str_appendf(answer, "%.17g", v);
      } else if (t == SQLITE_TEXT) jsonString(answer, sqlite3_column_text(st, c), sqlite3_column_bytes(st, c));
      else if (t == SQLITE_BLOB) {
        // a blob as lower-case hex text (Tin: hexBytes(s))
        const unsigned char* b = sqlite3_column_blob(st, c);
        int n = sqlite3_column_bytes(st, c);
        sqlite3_str_appendchar(answer, 1, '"');
        for (int k = 0; k < n; k++) { sqlite3_str_appendchar(answer, 1, hexd[b[k] >> 4]); sqlite3_str_appendchar(answer, 1, hexd[b[k] & 15]); }
        sqlite3_str_appendchar(answer, 1, '"');
      } else sqlite3_str_appendall(answer, "null");
    }
    sqlite3_str_appendchar(answer, 1, '}');
  }
  if (rc != SQLITE_DONE) { sqlite3_finalize(st); sqlite3_str_free(answer); answer = 0; fail(sqlite3_errmsg(db)); return; }
  sqlite3_finalize(st);
  if (mode == 0) sqlite3_str_appendchar(answer, 1, ']');
  else sqlite3_str_appendf(answer, "{\"changes\":%d,\"lastId\":%lld}", sqlite3_changes(db), (long long)sqlite3_last_insert_rowid(db));
  finish();
}

// The last answer: its bytes (valid until the next tsq_* call) and length.
const char* tsq_answer(int* len) {
  *len = answerLen;
  return answerText ? answerText : "";
}

#ifdef TSQ_MEMVFS
// ── the tin VFS: a database file held in memory, read whole at open and written whole at sync ─────────────
// the shim answers these (wasi-shim/src/sqlite.rs) with its file calls
extern int tin_sqlfs_load(const char* path, int n, char** data, int* len); // 1 = read, 0 = no such file, -1 = error
extern int tin_sqlfs_save(const char* path, int n, const char* data, int len); // 0 = written
extern void tin_sqlfs_random(char* out, int n);
extern double tin_sqlfs_now_ms(void);

typedef struct {
  sqlite3_file base;
  char* path;
  char* data;
  sqlite3_int64 len, cap;
  int main, dirty;
} MemFile;

static int growTo(MemFile* f, sqlite3_int64 n) {
  if (n <= f->cap) return SQLITE_OK;
  sqlite3_int64 cap = f->cap ? f->cap : 4096;
  while (cap < n) cap *= 2;
  char* d = sqlite3_realloc64(f->data, cap);
  if (!d) return SQLITE_NOMEM;
  f->data = d;
  f->cap = cap;
  return SQLITE_OK;
}
static int mClose(sqlite3_file* p) {
  MemFile* f = (MemFile*)p;
  sqlite3_free(f->data);
  sqlite3_free(f->path);
  return SQLITE_OK;
}
static int mRead(sqlite3_file* p, void* buf, int n, sqlite3_int64 off) {
  MemFile* f = (MemFile*)p;
  if (off >= f->len) { memset(buf, 0, n); return SQLITE_IOERR_SHORT_READ; }
  sqlite3_int64 have = f->len - off;
  if (have >= n) { memcpy(buf, f->data + off, n); return SQLITE_OK; }
  memcpy(buf, f->data + off, (size_t)have);
  memset((char*)buf + have, 0, (size_t)(n - have));
  return SQLITE_IOERR_SHORT_READ;
}
static int mWrite(sqlite3_file* p, const void* buf, int n, sqlite3_int64 off) {
  MemFile* f = (MemFile*)p;
  if (growTo(f, off + n) != SQLITE_OK) return SQLITE_IOERR_WRITE;
  if (off > f->len) memset(f->data + f->len, 0, (size_t)(off - f->len));
  memcpy(f->data + off, buf, n);
  if (off + n > f->len) f->len = off + n;
  f->dirty = 1;
  return SQLITE_OK;
}
static int mTruncate(sqlite3_file* p, sqlite3_int64 size) {
  MemFile* f = (MemFile*)p;
  if (size < f->len) { f->len = size; f->dirty = 1; }
  return SQLITE_OK;
}
static int mSync(sqlite3_file* p, int flags) {
  MemFile* f = (MemFile*)p;
  (void)flags;
  if (!f->main || !f->dirty || !f->path) return SQLITE_OK;
  if (tin_sqlfs_save(f->path, (int)strlen(f->path), f->data, (int)f->len) != 0) return SQLITE_IOERR_FSYNC;
  f->dirty = 0;
  return SQLITE_OK;
}
static int mSize(sqlite3_file* p, sqlite3_int64* size) { *size = ((MemFile*)p)->len; return SQLITE_OK; }
static int mLock(sqlite3_file* p, int l) { (void)p; (void)l; return SQLITE_OK; }
static int mReserved(sqlite3_file* p, int* out) { (void)p; *out = 0; return SQLITE_OK; }
static int mControl(sqlite3_file* p, int op, void* arg) { (void)p; (void)op; (void)arg; return SQLITE_NOTFOUND; }
static int mSector(sqlite3_file* p) { (void)p; return 4096; }
static int mDevice(sqlite3_file* p) { (void)p; return 0; }

static const sqlite3_io_methods memIo = {
  1, mClose, mRead, mWrite, mTruncate, mSync, mSize, mLock, mLock, mReserved, mControl, mSector, mDevice,
};

static int vOpen(sqlite3_vfs* vfs, const char* name, sqlite3_file* file, int flags, int* outFlags) {
  (void)vfs;
  MemFile* f = (MemFile*)file;
  memset(f, 0, sizeof *f);
  f->base.pMethods = &memIo;
  f->main = (flags & SQLITE_OPEN_MAIN_DB) != 0 && name != 0;
  if (f->main) {
    f->path = sqlite3_mprintf("%s", name);
    char* data = 0;
    int len = 0;
    int got = tin_sqlfs_load(name, (int)strlen(name), &data, &len);
    if (got < 0) { f->base.pMethods = 0; sqlite3_free(f->path); return SQLITE_CANTOPEN; }
    if (got > 0) {
      // a new file and an empty one are the same to SQLite
      f->data = data;
      f->len = f->cap = len;
    } else if (!(flags & SQLITE_OPEN_CREATE) || tin_sqlfs_save(name, (int)strlen(name), "", 0) != 0) {
      // no file, and none can be made there (as the unix VFS makes an empty one at open)
      f->base.pMethods = 0;
      sqlite3_free(f->path);
      return SQLITE_CANTOPEN;
    }
  }
  if (outFlags) *outFlags = flags;
  return SQLITE_OK;
}
static int vDelete(sqlite3_vfs* v, const char* n, int s) { (void)v; (void)n; (void)s; return SQLITE_OK; }
static int vAccess(sqlite3_vfs* v, const char* n, int flags, int* out) { (void)v; (void)n; (void)flags; *out = 0; return SQLITE_OK; }
static int vFull(sqlite3_vfs* v, const char* n, int size, char* out) {
  (void)v;
  sqlite3_snprintf(size, out, "%s", n);
  return SQLITE_OK;
}
static int vRandom(sqlite3_vfs* v, int n, char* out) { (void)v; tin_sqlfs_random(out, n); return n; }
static int vSleep(sqlite3_vfs* v, int us) { (void)v; return us; }
static int vTime64(sqlite3_vfs* v, sqlite3_int64* out) {
  (void)v;
  // Julian day number in milliseconds
  *out = (sqlite3_int64)(tin_sqlfs_now_ms() + 210866760000000.0);
  return SQLITE_OK;
}
static int vTime(sqlite3_vfs* v, double* out) {
  sqlite3_int64 ms;
  vTime64(v, &ms);
  *out = ms / 86400000.0;
  return SQLITE_OK;
}
static int vLastError(sqlite3_vfs* v, int n, char* out) { (void)v; (void)n; (void)out; return 0; }

static sqlite3_vfs tinVfs = {
  2, sizeof(MemFile), 1024, 0, "tin", 0,
  vOpen, vDelete, vAccess, vFull, 0, 0, 0, 0, vRandom, vSleep, vTime, vLastError, vTime64,
};

int sqlite3_os_init(void) { return sqlite3_vfs_register(&tinVfs, 1); }
int sqlite3_os_end(void) { return SQLITE_OK; }
#endif
