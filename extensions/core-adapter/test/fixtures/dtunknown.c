// Preloaded library for fsroot-dtunknown.test.ts (macOS: DYLD_INSERT_LIBRARIES, Linux: LD_PRELOAD): every listed entry whose name starts with "dtu" comes back
// with d_type DT_UNKNOWN, as on a file system without entry types. Each rewrite appends "<function> <name>" to the file named by DTU_LOG, so the test can
// tell that the type really came in unknown. It hooks the C calls the runtimes list folders with: readdir and scandir (Node's libuv) and, on macOS,
// __getdirentries64 (Bun).
#define _GNU_SOURCE
#include <dirent.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

static void note(const char *fn, const char *name) {
  const char *log = getenv("DTU_LOG");
  if (!log) return;
  int fd = open(log, O_WRONLY | O_APPEND | O_CREAT, 0600);
  if (fd < 0) return;
  char line[600];
  size_t n = strlen(fn), m = strnlen(name, 500);
  memcpy(line, fn, n);
  line[n] = ' ';
  memcpy(line + n + 1, name, m);
  line[n + 1 + m] = '\n';
  ssize_t w = write(fd, line, n + m + 2);
  (void)w;
  close(fd);
}

static void mark(const char *fn, struct dirent *e) {
  if (e && strncmp(e->d_name, "dtu", 3) == 0) {
    e->d_type = DT_UNKNOWN;
    note(fn, e->d_name);
  }
}

#ifdef __APPLE__
struct interpose { const void *replacement; const void *original; };
#define INTERPOSE(mine, theirs) __attribute__((used, section("__DATA,__interpose"))) static const struct interpose interpose_##theirs = { (const void *)(mine), (const void *)(theirs) }

static struct dirent *dtu_readdir(DIR *d) {
  struct dirent *e = readdir(d);
  mark("readdir", e);
  return e;
}
INTERPOSE(dtu_readdir, readdir);

static int dtu_readdir_r(DIR *d, struct dirent *entry, struct dirent **result) {
  int rc = readdir_r(d, entry, result);
  if (rc == 0 && *result) mark("readdir_r", *result);
  return rc;
}
INTERPOSE(dtu_readdir_r, readdir_r);

static int dtu_scandir(const char *dir, struct dirent ***list, int (*select)(const struct dirent *), int (*compar)(const struct dirent **, const struct dirent **)) {
  int n = scandir(dir, list, select, compar);
  for (int i = 0; i < n; i++) mark("scandir", (*list)[i]);
  return n;
}
INTERPOSE(dtu_scandir, scandir);

// The raw call behind Bun's folder listing on macOS: packed struct dirent records, d_reclen apart.
extern ssize_t __getdirentries64(int fd, void *buf, size_t bufsize, off_t *basep);
static ssize_t dtu_getdirentries64(int fd, void *buf, size_t bufsize, off_t *basep) {
  ssize_t n = __getdirentries64(fd, buf, bufsize, basep);
  for (ssize_t at = 0; n > 0 && at < n;) {
    struct dirent *e = (struct dirent *)((char *)buf + at);
    if (e->d_reclen == 0) break;
    mark("getdirentries64", e);
    at += e->d_reclen;
  }
  return n;
}
INTERPOSE(dtu_getdirentries64, __getdirentries64);
#else
#include <dlfcn.h>

#define REAL(name) static __typeof__(name) *real; if (!real) real = (__typeof__(name) *)dlsym(RTLD_NEXT, #name)

struct dirent *readdir(DIR *d) {
  REAL(readdir);
  struct dirent *e = real(d);
  mark("readdir", e);
  return e;
}

struct dirent64 *readdir64(DIR *d) {
  REAL(readdir64);
  struct dirent64 *e = real(d);
  mark("readdir64", (struct dirent *)e);
  return e;
}

int scandir(const char *dir, struct dirent ***list, int (*select)(const struct dirent *), int (*compar)(const struct dirent **, const struct dirent **)) {
  REAL(scandir);
  int n = real(dir, list, select, compar);
  for (int i = 0; i < n; i++) mark("scandir", (*list)[i]);
  return n;
}

int scandir64(const char *dir, struct dirent64 ***list, int (*select)(const struct dirent64 *), int (*compar)(const struct dirent64 **, const struct dirent64 **)) {
  REAL(scandir64);
  int n = real(dir, list, select, compar);
  for (int i = 0; i < n; i++) mark("scandir64", (struct dirent *)(*list)[i]);
  return n;
}
#endif
