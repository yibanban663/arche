#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <pthread.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <arpa/inet.h>
#include <linux/vm_sockets.h>

typedef struct { int a; int b; } pair_t;

static void *pump(void *arg) {
    pair_t *p = (pair_t*)arg;
    int src = p->a, dst = p->b;
    free(p);
    char buf[16384];
    ssize_t n;
    while ((n = read(src, buf, sizeof(buf))) > 0) {
        ssize_t off = 0;
        while (off < n) {
            ssize_t w = write(dst, buf + off, (size_t)(n - off));
            if (w <= 0) goto out;
            off += w;
        }
    }
out:
    shutdown(dst, SHUT_WR);
    return NULL;
}

static void bridge_pair(int s1, int s2) {
    pthread_t t1, t2;
    pair_t *p1 = malloc(sizeof(pair_t)); p1->a = s1; p1->b = s2;
    pair_t *p2 = malloc(sizeof(pair_t)); p2->a = s2; p2->b = s1;
    pthread_create(&t1, NULL, pump, p1);
    pthread_create(&t2, NULL, pump, p2);
    pthread_join(t1, NULL);
    pthread_join(t2, NULL);
    close(s1);
    close(s2);
}

static void *handle_vsock_to_cdp(void *arg) {
    int vfd = (int)(intptr_t)arg;
    int tfd = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1; setsockopt(tfd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    struct sockaddr_in sa = {0};
    sa.sin_family = AF_INET;
    sa.sin_port = htons(19222);
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(tfd, (struct sockaddr*)&sa, sizeof(sa)) < 0) {
        close(tfd); close(vfd); return NULL;
    }
    bridge_pair(vfd, tfd);
    return NULL;
}

static void *vsock_accept_loop(void *arg) {
    (void)arg;
    int lfd = socket(AF_VSOCK, SOCK_STREAM, 0);
    if (lfd < 0) { perror("vsock socket"); return NULL; }
    struct sockaddr_vm svm = {0};
    svm.svm_family = AF_VSOCK;
    svm.svm_cid = VMADDR_CID_ANY;
    svm.svm_port = 5000;
    if (bind(lfd, (struct sockaddr*)&svm, sizeof(svm)) < 0) { perror("vsock bind"); return NULL; }
    listen(lfd, 64);
    for (;;) {
        int cfd = accept(lfd, NULL, NULL);
        if (cfd < 0) continue;
        pthread_t th;
        pthread_create(&th, NULL, handle_vsock_to_cdp, (void*)(intptr_t)cfd);
        pthread_detach(th);
    }
}

static void *handle_tcp_to_host_vsock(void *arg) {
    int tfd = (int)(intptr_t)arg;
    int vfd = socket(AF_VSOCK, SOCK_STREAM, 0);
    struct sockaddr_vm svm = {0};
    svm.svm_family = AF_VSOCK;
    svm.svm_cid = VMADDR_CID_HOST; /* CID 2 = Host */
    svm.svm_port = 5001;
    if (connect(vfd, (struct sockaddr*)&svm, sizeof(svm)) < 0) {
        close(vfd); close(tfd); return NULL;
    }
    bridge_pair(tfd, vfd);
    return NULL;
}

static void *tcp_proxy_loop(void *arg) {
    (void)arg;
    int lfd = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1; setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in sa = {0};
    sa.sin_family = AF_INET;
    sa.sin_port = htons(18080);
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(lfd, (struct sockaddr*)&sa, sizeof(sa)) < 0) { perror("tcp bind"); return NULL; }
    listen(lfd, 128);
    for (;;) {
        int cfd = accept(lfd, NULL, NULL);
        if (cfd < 0) continue;
        setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
        pthread_t th;
        pthread_create(&th, NULL, handle_tcp_to_host_vsock, (void*)(intptr_t)cfd);
        pthread_detach(th);
    }
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "--check") == 0) { puts("VSOCK_BRIDGE_ABI_OK"); return 0; }
    pthread_t t1, t2;
    pthread_create(&t1, NULL, vsock_accept_loop, NULL);
    pthread_create(&t2, NULL, tcp_proxy_loop, NULL);
    pthread_join(t1, NULL);
    pthread_join(t2, NULL);
    return 0;
}
