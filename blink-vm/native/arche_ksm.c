// Arche 3.0 Phase 2A — Linux Kernel THP-Breaker + Full-VMA KSM Merger (libarche_ksm.so v3)
//   Proven via /proc/<pid>/smaps profiling on Kylin V10 / Linux 4.19+:
//   1. Breaks Transparent Huge Pages (MADV_NOHUGEPAGE) BEFORE MADV_MERGEABLE so Linux KSM
//      deduplicates 2MB+ V8 cages and PartitionAlloc superpages.
//   2. Hooks mmap, mmap64, mprotect, mremap, AND madvise (catches PartitionAlloc/V8 internal
//      allocations that bypass libc mmap!).
//   3. Installs an async-signal-safe SIGUSR2 + constructor /proc/self/maps VMA sweeper that marks
//      EVERY private anonymous rw-p/r--p VMA (including ELF .data/.bss and raw-syscall V8 cages!)
//      with MADV_NOHUGEPAGE + MADV_MERGEABLE.
//
// Build: gcc -O2 -shared -fPIC -Wall -o libarche_ksm.so arche_ksm.c -ldl

#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef MADV_MERGEABLE
#define MADV_MERGEABLE 12
#endif
#ifndef MADV_NOHUGEPAGE
#define MADV_NOHUGEPAGE 15
#endif

static void *(*real_mmap)(void *, size_t, int, int, int, off_t) = NULL;
static void *(*real_mmap64)(void *, size_t, int, int, int, off64_t) = NULL;
static int (*real_mprotect)(void *, size_t, int) = NULL;
static void *(*real_mremap)(void *, size_t, size_t, int, ...) = NULL;
static int (*real_madvise)(void *, size_t, int) = NULL;

static inline void mark_ksm(void *ptr, size_t len) {
    if (ptr == MAP_FAILED || ptr == NULL || len < 8192) return;
    int saved_errno = errno;
    syscall(SYS_madvise, ptr, len, MADV_NOHUGEPAGE);
    syscall(SYS_madvise, ptr, len, MADV_MERGEABLE);
    errno = saved_errno;
}

static uintptr_t parse_hex(const char *s, const char **endp) {
    uintptr_t v = 0;
    while (*s) {
        char c = *s;
        if (c >= '0' && c <= '9') v = (v << 4) | (uintptr_t)(c - '0');
        else if (c >= 'a' && c <= 'f') v = (v << 4) | (uintptr_t)(c - 'a' + 10);
        else if (c >= 'A' && c <= 'F') v = (v << 4) | (uintptr_t)(c - 'A' + 10);
        else break;
        s++;
    }
    if (endp) *endp = s;
    return v;
}

static void sweep_self_maps_ksm(void) {
    int fd = (int)syscall(SYS_openat, AT_FDCWD, "/proc/self/maps", O_RDONLY | O_CLOEXEC, 0);
    if (fd < 0) return;
    char buf[8192];
    char line[512];
    size_t lpos = 0;
    ssize_t n;
    while ((n = syscall(SYS_read, fd, buf, sizeof(buf))) > 0) {
        for (ssize_t i = 0; i < n; i++) {
            char c = buf[i];
            if (c == '\n' || lpos >= sizeof(line) - 1) {
                line[lpos] = '\0';
                lpos = 0;
                const char *p = line;
                uintptr_t start = parse_hex(p, &p);
                if (*p != '-') continue;
                p++;
                uintptr_t end = parse_hex(p, &p);
                if (*p != ' ' || end <= start) continue;
                p++;
                if (p[0] != 'r' || p[2] == 'x' || p[3] != 'p') continue;
                if (strstr(p, "[stack") || strstr(p, "[vvar]") || strstr(p, "[vdso]") || strstr(p, "[vsyscall]")) continue;
                int is_anon = (strstr(p, " 00:00 0") != NULL);
                int is_priv_rw = (p[1] == 'w');
                if (is_anon || is_priv_rw) {
                    size_t len = (size_t)(end - start);
                    if (len >= 8192 && len <= (size_t)512 * 1024 * 1024) {
                        mark_ksm((void *)start, len);
                    }
                }
            } else {
                line[lpos++] = c;
            }
        }
    }
    syscall(SYS_close, fd);
}

static void on_sigusr2(int sig) {
    (void)sig;
    sweep_self_maps_ksm();
}

__attribute__((constructor))
static void arche_ksm_init(void) {
    if (!real_mmap) real_mmap = dlsym(RTLD_NEXT, "mmap");
    if (!real_mmap64) real_mmap64 = dlsym(RTLD_NEXT, "mmap64");
    if (!real_mprotect) real_mprotect = dlsym(RTLD_NEXT, "mprotect");
    if (!real_mremap) real_mremap = dlsym(RTLD_NEXT, "mremap");
    if (!real_madvise) real_madvise = dlsym(RTLD_NEXT, "madvise");
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sigusr2;
    sa.sa_flags = SA_RESTART;
    sigaction(SIGUSR2, &sa, NULL);
    sweep_self_maps_ksm();
}

void *mmap(void *addr, size_t length, int prot, int flags, int fd, off_t offset) {
    if (!real_mmap) real_mmap = dlsym(RTLD_NEXT, "mmap");
    void *ret = real_mmap ? real_mmap(addr, length, prot, flags, fd, offset)
                          : (void *)syscall(SYS_mmap, addr, length, prot, flags, fd, offset);
    if (ret != MAP_FAILED && (flags & MAP_ANONYMOUS) && length >= 8192) {
        mark_ksm(ret, length);
    }
    return ret;
}

void *mmap64(void *addr, size_t length, int prot, int flags, int fd, off64_t offset) {
    if (!real_mmap64) real_mmap64 = dlsym(RTLD_NEXT, "mmap64");
    void *ret = real_mmap64 ? real_mmap64(addr, length, prot, flags, fd, offset)
                            : (void *)syscall(SYS_mmap, addr, length, prot, flags, fd, offset);
    if (ret != MAP_FAILED && (flags & MAP_ANONYMOUS) && length >= 8192) {
        mark_ksm(ret, length);
    }
    return ret;
}

int mprotect(void *addr, size_t len, int prot) {
    if (!real_mprotect) real_mprotect = dlsym(RTLD_NEXT, "mprotect");
    int ret = real_mprotect ? real_mprotect(addr, len, prot)
                            : (int)syscall(SYS_mprotect, addr, len, prot);
    if (ret == 0 && (prot & (PROT_READ | PROT_WRITE)) && len >= 8192) {
        mark_ksm(addr, len);
    }
    return ret;
}

int madvise(void *addr, size_t length, int advice) {
    if (!real_madvise) real_madvise = dlsym(RTLD_NEXT, "madvise");
    int ret = real_madvise ? real_madvise(addr, length, advice)
                           : (int)syscall(SYS_madvise, addr, length, advice);
    if (ret == 0 && length >= 8192 && advice != MADV_MERGEABLE && advice != MADV_NOHUGEPAGE && advice != MADV_UNMERGEABLE) {
        mark_ksm(addr, length);
    }
    return ret;
}

void *mremap(void *old_address, size_t old_size, size_t new_size, int flags, ...) {
    if (!real_mremap) real_mremap = dlsym(RTLD_NEXT, "mremap");
    void *new_addr = NULL;
    if (flags & MREMAP_FIXED) {
        va_list ap;
        va_start(ap, flags);
        new_addr = va_arg(ap, void *);
        va_end(ap);
    }
    void *ret = real_mremap
        ? ((flags & MREMAP_FIXED) ? real_mremap(old_address, old_size, new_size, flags, new_addr)
                                  : real_mremap(old_address, old_size, new_size, flags))
        : (void *)syscall(SYS_mremap, old_address, old_size, new_size, flags, new_addr);
    if (ret != MAP_FAILED && new_size >= 8192) {
        mark_ksm(ret, new_size);
    }
    return ret;
}
