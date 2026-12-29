#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <sys/stat.h>
#include <sys/mman.h>

/*
 * Arche 4.0 Native C Snapshot Tool:
 *   1. fc_diff_tool punch <base.mem>
 *        Punches FALLOC_FL_PUNCH_HOLE on contiguous all-zero 4KB pages so a 512 MiB base.mem
 *        occupies only ~110-140 MiB of real tmpfs RAM while preserving the full 512 MiB ceiling!
 *   2. fc_diff_tool pack <base.mem> <diff.mem> <diff.vmstate> <out.raw> [prev_delta.raw]
 *        Fast mmap + 1 MiB buffered cumulative XOR packer using SEEK_DATA/SEEK_HOLE.
 */

static int write_all(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t*)buf;
    while (len > 0) {
        ssize_t w = write(fd, p, len);
        if (w < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        p += w;
        len -= (size_t)w;
    }
    return 0;
}

static int is_zero_page(const uint64_t *p) {
    for (int i = 0; i < 512; i++) {
        if (p[i] != 0) return 0;
    }
    return 1;
}

static int cmd_punch(const char *path) {
    int fd = open(path, O_RDWR);
    if (fd < 0) { perror("open punch"); return 1; }
    struct stat st;
    if (fstat(fd, &st) < 0 || st.st_size <= 0) { close(fd); return 1; }
    size_t sz = (size_t)st.st_size;
    size_t npages = sz / 4096;
    uint8_t *mem = mmap(NULL, sz, PROT_READ, MAP_SHARED, fd, 0);
    if (mem == MAP_FAILED) { perror("mmap punch"); close(fd); return 1; }

    size_t punched = 0;
    size_t i = 0;
    while (i < npages) {
        if (!is_zero_page((const uint64_t*)(mem + i * 4096))) {
            i++;
            continue;
        }
        size_t j = i + 1;
        while (j < npages && is_zero_page((const uint64_t*)(mem + j * 4096))) j++;
        off_t off = (off_t)(i * 4096);
        off_t len = (off_t)((j - i) * 4096);
        if (fallocate(fd, FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, off, len) == 0) {
            punched += (j - i);
        }
        i = j;
    }
    munmap(mem, sz);
    close(fd);
    printf("%zu\n", punched);
    return 0;
}

static int cmd_pack(int argc, char **argv) {
    int bfd = open(argv[2], O_RDONLY);
    int dfd = open(argv[3], O_RDONLY);
    int vfd = open(argv[4], O_RDONLY);
    int ofd = open(argv[5], O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (bfd < 0 || dfd < 0 || vfd < 0 || ofd < 0) { perror("open"); return 1; }

    struct stat bst, dst, vst;
    fstat(bfd, &bst); fstat(dfd, &dst); fstat(vfd, &vst);
    size_t bsz = (size_t)bst.st_size;
    size_t dsz = (size_t)dst.st_size;
    size_t total_pages = bsz / 4096;

    const uint8_t *bmem = mmap(NULL, bsz, PROT_READ, MAP_SHARED, bfd, 0);
    const uint8_t *dmem = dsz > 0 ? mmap(NULL, dsz, PROT_READ, MAP_SHARED, dfd, 0) : NULL;
    if (bmem == MAP_FAILED || (dsz > 0 && dmem == MAP_FAILED)) { perror("mmap"); return 1; }

    int32_t *prev_slot = malloc(total_pages * sizeof(int32_t));
    uint8_t *new_dirty = calloc(total_pages, 1);
    for (size_t i = 0; i < total_pages; i++) prev_slot[i] = -1;

    uint8_t *prev_pages = NULL;
    if (argc >= 7 && argv[6][0] != '\0') {
        int pfd = open(argv[6], O_RDONLY);
        if (pfd >= 0) {
            uint32_t phdr[2];
            if (read(pfd, phdr, sizeof(phdr)) == sizeof(phdr)) {
                uint32_t pvms = phdr[0], pcnt = phdr[1];
                if (pcnt <= total_pages) {
                    uint32_t *pidxs = malloc((size_t)pcnt * sizeof(uint32_t));
                    if (pcnt > 0 && read(pfd, pidxs, (size_t)pcnt * 4) == (ssize_t)pcnt * 4) {
                        lseek(pfd, (off_t)pvms, SEEK_CUR);
                        prev_pages = malloc((size_t)pcnt * 4096);
                        size_t need = (size_t)pcnt * 4096, got = 0;
                        while (got < need) {
                            ssize_t r = read(pfd, prev_pages + got, need - got);
                            if (r <= 0) break;
                            got += (size_t)r;
                        }
                        for (uint32_t i = 0; i < pcnt; i++) {
                            if (pidxs[i] < total_pages) prev_slot[pidxs[i]] = (int32_t)i;
                        }
                    }
                    free(pidxs);
                }
            }
            close(pfd);
        }
    }

    off_t cur = 0;
    while (cur < dst.st_size) {
        off_t d_start = lseek(dfd, cur, SEEK_DATA);
        if (d_start < 0) break;
        off_t d_end = lseek(dfd, d_start, SEEK_HOLE);
        if (d_end < 0 || d_end > dst.st_size) d_end = dst.st_size;
        off_t p_start = (d_start / 4096) * 4096;
        off_t p_end = ((d_end + 4095) / 4096) * 4096;
        if (p_end > dst.st_size) p_end = dst.st_size;
        for (off_t p = p_start; p < p_end; p += 4096) {
            size_t idx = (size_t)(p / 4096);
            if (idx < total_pages) new_dirty[idx] = 1;
        }
        cur = p_end;
    }

    uint32_t *out_idxs = malloc(total_pages * sizeof(uint32_t));
    uint32_t count = 0;
    for (size_t i = 0; i < total_pages; i++) {
        if (new_dirty[i] || prev_slot[i] >= 0) out_idxs[count++] = (uint32_t)i;
    }

    uint32_t hdr[2] = { (uint32_t)vst.st_size, count };
    if (write_all(ofd, hdr, sizeof(hdr)) < 0) return 1;
    if (count > 0 && write_all(ofd, out_idxs, (size_t)count * sizeof(uint32_t)) < 0) return 1;

    uint8_t *vbuf = malloc((size_t)vst.st_size);
    if (pread(vfd, vbuf, (size_t)vst.st_size, 0) != vst.st_size) return 1;
    if (write_all(ofd, vbuf, (size_t)vst.st_size) < 0) return 1;
    free(vbuf);

    /* 1 MiB output buffer cuts syscall overhead ~256x */
    const size_t BUF_CAP = 1024 * 1024;
    uint8_t *obuf = malloc(BUF_CAP);
    size_t obuf_len = 0;

    for (uint32_t i = 0; i < count; i++) {
        if (obuf_len + 4096 > BUF_CAP) {
            if (write_all(ofd, obuf, obuf_len) < 0) return 1;
            obuf_len = 0;
        }
        uint32_t idx = out_idxs[i];
        uint8_t *dst_pg = obuf + obuf_len;
        if (new_dirty[idx] && (size_t)idx * 4096 + 4096 <= dsz) {
            const uint64_t *b64 = (const uint64_t*)(bmem + (size_t)idx * 4096);
            const uint64_t *d64 = (const uint64_t*)(dmem + (size_t)idx * 4096);
            uint64_t *x64 = (uint64_t*)dst_pg;
            for (int w = 0; w < 512; w++) x64[w] = b64[w] ^ d64[w];
        } else {
            memcpy(dst_pg, prev_pages + (size_t)prev_slot[idx] * 4096, 4096);
        }
        obuf_len += 4096;
    }
    if (obuf_len > 0 && write_all(ofd, obuf, obuf_len) < 0) return 1;

    printf("%u\n", count);
    free(obuf);
    free(out_idxs); free(prev_slot); free(new_dirty);
    if (prev_pages) free(prev_pages);
    munmap((void*)bmem, bsz);
    if (dmem) munmap((void*)dmem, dsz);
    close(bfd); close(dfd); close(vfd); close(ofd);
    return 0;
}

int main(int argc, char **argv) {
    if (argc >= 3 && strcmp(argv[1], "punch") == 0) return cmd_punch(argv[2]);
    if (argc >= 6 && strcmp(argv[1], "pack") == 0) return cmd_pack(argc, argv);
    fprintf(stderr, "Usage:\n  %s punch <base.mem>\n  %s pack <base.mem> <diff.mem> <diff.vmstate> <out.raw> [prev_delta.raw]\n", argv[0], argv[0]);
    return 2;
}
