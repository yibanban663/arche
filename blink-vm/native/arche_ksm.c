// Arche 3.0 Linux Kernel KSM Auto-Merge Preload Hook (libarche_ksm.so)
//   Chromium V8 & PartitionAlloc reserve anonymous virtual cages with mmap(..., PROT_NONE)
//   and commit pages later via mprotect(..., PROT_READ|PROT_WRITE).
//   Hooking BOTH mmap/mmap64 AND mprotect ensures 100% of V8 heaps, compiled JS bytecode,
//   Blink CSSOM, and PartitionAlloc arenas are marked MADV_MERGEABLE for Linux KSM!
//
// Build: gcc -O2 -shared -fPIC -Wall -o libarche_ksm.so arche_ksm.c -ldl

#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdint.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef MADV_MERGEABLE
#define MADV_MERGEABLE 12
#endif

static void *(*real_mmap)(void *, size_t, int, int, int, off_t) = NULL;
static void *(*real_mmap64)(void *, size_t, int, int, int, off64_t) = NULL;
static int (*real_mprotect)(void *, size_t, int) = NULL;

static inline void mark_ksm(void *ptr, size_t len) {
    if (ptr == MAP_FAILED || ptr == NULL || len < 16384) return;
    syscall(SYS_madvise, ptr, len, MADV_MERGEABLE);
}

__attribute__((constructor))
static void arche_ksm_init(void) {
    if (!real_mmap) real_mmap = dlsym(RTLD_NEXT, "mmap");
    if (!real_mmap64) real_mmap64 = dlsym(RTLD_NEXT, "mmap64");
    if (!real_mprotect) real_mprotect = dlsym(RTLD_NEXT, "mprotect");
}

void *mmap(void *addr, size_t length, int prot, int flags, int fd, off_t offset) {
    if (!real_mmap) real_mmap = dlsym(RTLD_NEXT, "mmap");
    void *ret = real_mmap ? real_mmap(addr, length, prot, flags, fd, offset)
                          : (void *)syscall(SYS_mmap, addr, length, prot, flags, fd, offset);
    if (ret != MAP_FAILED && (flags & MAP_ANONYMOUS) && length >= 16384) {
        mark_ksm(ret, length);
    }
    return ret;
}

void *mmap64(void *addr, size_t length, int prot, int flags, int fd, off64_t offset) {
    if (!real_mmap64) real_mmap64 = dlsym(RTLD_NEXT, "mmap64");
    void *ret = real_mmap64 ? real_mmap64(addr, length, prot, flags, fd, offset)
                            : (void *)syscall(SYS_mmap, addr, length, prot, flags, fd, offset);
    if (ret != MAP_FAILED && (flags & MAP_ANONYMOUS) && length >= 16384) {
        mark_ksm(ret, length);
    }
    return ret;
}

int mprotect(void *addr, size_t len, int prot) {
    if (!real_mprotect) real_mprotect = dlsym(RTLD_NEXT, "mprotect");
    int ret = real_mprotect ? real_mprotect(addr, len, prot)
                            : (int)syscall(SYS_mprotect, addr, len, prot);
    if (ret == 0 && (prot & (PROT_READ | PROT_WRITE)) && len >= 16384) {
        mark_ksm(addr, len);
    }
    return ret;
}
