// Regex and strings: build a log, find every email and status code with the standard library's regex, count by status.
// POSIX <regex.h> (extended syntax) from libc; hosts are counted in a small array (there are 13).
#include <regex.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(void) {
  volatile int vn = 20000;
  int n = vn, status[] = {200, 201, 404, 500};
  size_t cap = (size_t)n * 128, len = 0;
  char *text = malloc(cap);
  for (int i = 0; i < n; i++)
    len += snprintf(text + len, cap - len, "%s2026-11-19 12:%d:%d user%d@host%d.example.com GET /api/v1/items/%d %d %dms", i ? "\n" : "", i % 60, i % 59, i % 97, i % 13, i * 31 % 10007, status[i % 4], i % 900);
  regex_t email, code;
  if (regcomp(&email, "[a-z0-9]+@[a-z0-9]+\\.example\\.com", REG_EXTENDED) || regcomp(&code, " ([0-9]{3}) [0-9]+ms", REG_EXTENDED)) return 1;
  char hosts[32][32]; int counts[32], nhosts = 0, emails = 0, errors = 0;
  regmatch_t m[2];
  for (const char *p = text; regexec(&email, p, 1, m, p == text ? 0 : REG_NOTBOL) == 0; p += m[0].rm_eo) {
    emails++;
    const char *at = memchr(p + m[0].rm_so, '@', m[0].rm_eo - m[0].rm_so) + 1;
    int hl = (int)(p + m[0].rm_eo - at), k = 0;
    while (k < nhosts && !(strlen(hosts[k]) == (size_t)hl && memcmp(hosts[k], at, hl) == 0)) k++;
    if (k == nhosts) { memcpy(hosts[k], at, hl); hosts[k][hl] = 0; counts[nhosts++] = 0; }
    counts[k]++;
  }
  char *copy = strdup(text);
  for (char *save, *line = strtok_r(copy, "\n", &save); line; line = strtok_r(NULL, "\n", &save))
    if (regexec(&code, line, 2, m, 0) == 0 && strncmp(line + m[1].rm_so, "400", 3) >= 0) errors++;
  printf("%zu chars, %d emails, %d hosts, %d error lines\n", len, emails, nhosts, errors);
  regfree(&email); regfree(&code); free(copy); free(text);
  return 0;
}
