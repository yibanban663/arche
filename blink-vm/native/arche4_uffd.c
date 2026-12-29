#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <poll.h>
#include <sys/stat.h>
#include <sys/mman.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <linux/userfaultfd.h>

/*
 * Arche 4.0 Native C Zero-Copy UFFD Page-Fault Handler for Firecracker v1.10+
 * Usage: arche4_uffd <uffd.sock> <base.mem> [unpacked_delta.raw]
 *   - Serves clean pages directly from read-only mmap(base.mem) (0 file copy!)
 *   - Serves dirty pages via O(1) lookup table: base_page XOR delta_page
 *   - Exits cleanly when Firecracker closes the uffd descriptor (0 leaks!)
 */

typedef struct {
    uint64_t base_host_virt_addr;
    uint64_t size;
    uint64_t offset;
} region_t;

static int parse_regions(const char *json, region_t *out, int max_r) {
    int n = 0;
    const char *p = json;
    while (n < max_r && (p = strstr(p, "base_host_virt_addr")) != NULL) {
        const char *c1 = strchr(p, ':');
        if (!c1) break;
        out[n].base_host_virt_addr = strtoull(c1 + 1, NULL, 10);
        const char *ps = strstr(c1, "\"size\"");
        const char *po = strstr(c1, "\"offset\"");
        if (!ps || !po) break;
        out[n].size = strtoull(strchr(ps, ':') + 1, NULL, 10);
        out[n].offset = strtoull(strchr(po, ':') + 1, NULL, 10);
        n++;
        p = po + 8;
    }
    return n;
}

int main(int argc, char **argv) {
    if (argc < 3) {
        fprintf(stderr, "Usage: %s <uffd.sock> <base.mem> [delta.raw]\n", argv[0]);
        return 2;
    }
    const char *sock_path = argv[1];
    const char *base_path = argv[2];
    const char *delta_path = (argc >= 4 && argv[3][0] != '\0') ? argv[3] : NULL;

    /* 1. Read-only mmap shared base.mem (ZERO copy!) */
    int bfd = open(base_path, O_RDONLY);
    if (bfd < 0) { perror("open base.mem"); return 1; }
    struct stat bst;
    fstat(bfd, &bst);
    size_t base_size = (size_t)bst.st_size;
    size_t total_pages = base_size / 4096;
    uint8_t *base_mem = mmap(NULL, base_size, PROT_READ, MAP_SHARED, bfd, 0);
    if (base_mem == MAP_FAILED) { perror("mmap base.mem"); return 1; }
    madvise(base_mem, base_size, MADV_RANDOM);

    /* 2. Load sparse XOR delta into RAM with O(1) page_idx -> delta_slot lookup! */
    int32_t *page_to_slot = malloc(total_pages * sizeof(int32_t));
    for (size_t i = 0; i < total_pages; i++) page_to_slot[i] = -1;
    uint8_t *delta_pages = NULL;
    uint32_t dirty_count = 0;

    if (delta_path) {
        int dfd = open(delta_path, O_RDONLY);
        if (dfd < 0) { perror("open delta.raw"); return 1; }
        uint32_t hdr[2];
        if (read(dfd, hdr, sizeof(hdr)) != sizeof(hdr)) { perror("read hdr"); return 1; }
        uint32_t vms_len = hdr[0];
        dirty_count = hdr[1];
        if (dirty_count > total_pages || vms_len > 16 * 1024 * 1024) {
            fprintf(stderr, "Invalid delta header: dirty=%u total=%zu vms=%u\n", dirty_count, total_pages, vms_len);
            return 1;
        }
        uint32_t *idxs = malloc((size_t)dirty_count * sizeof(uint32_t));
        if (dirty_count > 0) {
            ssize_t need = (ssize_t)dirty_count * 4;
            if (read(dfd, idxs, (size_t)need) != need) { perror("read idxs"); return 1; }
        }
        /* Skip vmstate bytes (already written to out.vmstate by caller) */
        lseek(dfd, (off_t)vms_len, SEEK_CUR);
        delta_pages = malloc((size_t)dirty_count * 4096);
        size_t total_d = (size_t)dirty_count * 4096, got = 0;
        while (got < total_d) {
            ssize_t r = read(dfd, delta_pages + got, total_d - got);
            if (r <= 0) break;
            got += (size_t)r;
        }
        for (uint32_t i = 0; i < dirty_count; i++) {
            if (idxs[i] < total_pages) page_to_slot[idxs[i]] = (int32_t)i;
        }
        free(idxs);
        close(dfd);
    }

    /* 3. Create UDS listener for Firecracker UFFD handshake */
    unlink(sock_path);
    int lfd = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un sa = {0};
    sa.sun_family = AF_UNIX;
    strncpy(sa.sun_path, sock_path, sizeof(sa.sun_path) - 1);
    if (bind(lfd, (struct sockaddr*)&sa, sizeof(sa)) < 0) { perror("bind uffd.sock"); return 1; }
    listen(lfd, 4);

    /* Signal readiness on stdout (line-buffered) so Node parent starts Firecracker immediately! */
    setvbuf(stdout, NULL, _IOLBF, 0);
    printf("READY dirty=%u\n", dirty_count);

    int cfd = accept(lfd, NULL, NULL);
    if (cfd < 0) { perror("accept"); return 1; }

    /* 4. Receive JSON regions + SCM_RIGHTS uffd fd from Firecracker */
    char jbuf[8192] = {0};
    struct iovec iov = { .iov_base = jbuf, .iov_len = sizeof(jbuf) - 1 };
    char cbuf[CMSG_SPACE(sizeof(int))];
    struct msghdr msg = {0};
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = cbuf;
    msg.msg_controllen = sizeof(cbuf);

    ssize_t n = recvmsg(cfd, &msg, 0);
    if (n <= 0) { perror("recvmsg"); return 1; }
    int uffd = -1;
    for (struct cmsghdr *cm = CMSG_FIRSTHDR(&msg); cm; cm = CMSG_NXTHDR(&msg, cm)) {
        if (cm->cmsg_level == SOL_SOCKET && cm->cmsg_type == SCM_RIGHTS) {
            memcpy(&uffd, CMSG_DATA(cm), sizeof(int));
        }
    }
    if (uffd < 0) { fprintf(stderr, "No uffd fd received! json=%s\n", jbuf); return 1; }

    region_t regions[16];
    int nreg = parse_regions(jbuf, regions, 16);
    if (nreg <= 0) { fprintf(stderr, "Failed to parse regions: %s\n", jbuf); return 1; }
    close(cfd);
    close(lfd);
    unlink(sock_path);

    /* 5. Serve UFFD page faults with 0-copy clean pages + O(1) AVX2 XOR dirty pages! */
    uint8_t page_buf[4096] __attribute__((aligned(64)));
    struct pollfd pfd = { .fd = uffd, .events = POLLIN };
    uint64_t faults = 0;

    for (;;) {
        int pr = poll(&pfd, 1, -1);
        if (pr <= 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pfd.revents & (POLLHUP | POLLERR | POLLNVAL)) break;
        struct uffd_msg umsg;
        ssize_t r = read(uffd, &umsg, sizeof(umsg));
        if (r <= 0) {
            if (errno == EAGAIN || errno == EINTR) continue;
            break;
        }
        if (umsg.event == UFFD_EVENT_REMOVE || umsg.event == UFFD_EVENT_UNMAP) continue;
        if (umsg.event != UFFD_EVENT_PAGEFAULT) continue;

        uint64_t addr = umsg.arg.pagefault.address & ~(uint64_t)4095ULL;
        uint64_t file_off = UINT64_MAX;
        for (int i = 0; i < nreg; i++) {
            if (addr >= regions[i].base_host_virt_addr && addr < regions[i].base_host_virt_addr + regions[i].size) {
                file_off = regions[i].offset + (addr - regions[i].base_host_virt_addr);
                break;
            }
        }
        if (file_off == UINT64_MAX || file_off + 4096 > base_size) {
            struct uffdio_zeropage zp = { .range = { .start = addr, .len = 4096 }, .mode = 0 };
            ioctl(uffd, UFFDIO_ZEROPAGE, &zp);
            continue;
        }
        size_t page_idx = (size_t)(file_off / 4096);
        int32_t slot = page_to_slot[page_idx];
        const void *src_ptr;
        if (slot < 0) {
            src_ptr = base_mem + file_off;
        } else {
            const uint64_t *b64 = (const uint64_t*)(base_mem + file_off);
            const uint64_t *d64 = (const uint64_t*)(delta_pages + (size_t)slot * 4096);
            uint64_t *o64 = (uint64_t*)page_buf;
            for (int w = 0; w < 512; w++) o64[w] = b64[w] ^ d64[w];
            src_ptr = page_buf;
        }
        struct uffdio_copy cp = { .dst = addr, .src = (uint64_t)(uintptr_t)src_ptr, .len = 4096, .mode = 0 };
        if (ioctl(uffd, UFFDIO_COPY, &cp) < 0 && errno != EEXIST) {
            if (errno == ESRCH || errno == ENOENT) break;
        }
        faults++;
    }

    close(uffd);
    munmap(base_mem, base_size);
    close(bfd);
    free(page_to_slot);
    if (delta_pages) free(delta_pages);
    return 0;
}
