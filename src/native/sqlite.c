// SQLite for --native (std/sqlite; Host ABI v1 additive, SQLITE): tinhost.sqlite_* answered by src/native/tinsql.c
// over the SQLite amalgamation, linked statically when the program uses it (-DTIN_SQLITE, src/native.ts). Without it
// (a program that never opens a database) the calls say so; the shim imports them either way.
#include <string.h>
#include "tinhost.h"

#ifdef TIN_SQLITE
int tsq_open(const char* path, int n);
void tsq_run(int h, const char* sql, int sqln, const char* params, int pn, int mode);
const char* tsq_answer(int* len);
void tsq_close(int h);

static void answerResult(void) {
  int n = 0;
  const char* a = tsq_answer(&n);
  th_set_result(a, (size_t)n);
}
int th_sqlite_open(const char* path, size_t n) {
  int h = tsq_open(path, (int)n);
  if (!h) answerResult();
  return h;
}
int th_sqlite_run(int h, const char* sql, size_t sn, const char* vals, size_t vn, int mode) {
  tsq_run(h, sql, (int)sn, vals, (int)vn, mode);
  answerResult();
  return 0;
}
void th_sqlite_close(int h) { tsq_close(h); }
void tsq_reset(void);
void th_sqlite_reset(void) { tsq_reset(); }
#else
static const char missing[] = "-SQLite is not linked into this executable (internal: build it with tin build --native)";
int th_sqlite_open(const char* path, size_t n) { (void)path; (void)n; th_set_result(missing, sizeof missing - 1); return 0; }
int th_sqlite_run(int h, const char* sql, size_t sn, const char* vals, size_t vn, int mode) {
  (void)h; (void)sql; (void)sn; (void)vals; (void)vn; (void)mode;
  th_set_result(missing, sizeof missing - 1);
  return 0;
}
void th_sqlite_close(int h) { (void)h; }
void th_sqlite_reset(void) {}
#endif
