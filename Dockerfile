# Arche：仓库自洽构建。镜像里带着 Chromium（引擎用）；同一个镜像跑收 DOM 的服务（缺省）或者边缘。
# 以非 root 运行；Chromium 沙箱需要用户命名空间，运行时挂 docker/seccomp-chromium.json（见 .github/workflows/ci.yml）。
# NPM_REGISTRY：装依赖用的源（缺省官方的；离官方源远的地方构建时换一个）。
FROM ghcr.io/puppeteer/puppeteer:25.16.0
ARG NPM_REGISTRY=https://registry.npmjs.org

USER root
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends fonts-noto-cjk fonts-noto-color-emoji fonts-symbola \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PUPPETEER_SKIP_DOWNLOAD=true

WORKDIR /app
COPY index.js index.d.ts package.json package-lock.json ./
COPY lib ./lib
COPY service ./service
COPY edge ./edge
COPY tools ./tools
COPY test ./test
COPY examples ./examples
COPY docs ./docs

# 装依赖以 root 跑（代码归 root，运行时的用户改不了它）；自检以运行时的那个用户跑：浏览器在它的缓存目录下
RUN npm ci --omit=dev --registry="$NPM_REGISTRY" --no-audit --no-fund \
 && su pptruser -s /bin/sh -c "node tools/deps-check.js"

# 18135 边缘；18136 收 DOM 的服务（只应挂在内部网络上）
EXPOSE 18135 18136
USER pptruser
CMD ["node", "service/collector.js"]
