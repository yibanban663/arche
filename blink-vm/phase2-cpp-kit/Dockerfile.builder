# Arche 3.0 Phase 2B — Reproducible Chromium C++ `Blink-NoPaint` Docker Builder
# Run on any Linux x86_64 CI/build host (>=32 vCPU, >=64 GB RAM, >=250 GB NVMe):
#   docker build -f phase2-cpp-kit/Dockerfile.builder -t arche-blink-builder .
#   docker run --rm -v /data/chromium-nopaint:/opt/chromium-nopaint arche-blink-builder

FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl ca-certificates python3 python3-pip lsb-release sudo xz-utils bzip2 \
    pkg-config ninja-build clang lld build-essential file locales \
    libnss3-dev libnspr4-dev libatk1.0-dev libatk-bridge2.0-dev libcups2-dev \
    libdrm-dev libxkbcommon-dev libxcomposite-dev libxdamage-dev libxfixes-dev \
    libxrandr-dev libgbm-dev libasound2-dev libpango1.0-dev libcairo2-dev \
    libdbus-1-dev libglib2.0-dev libexpat1-dev libfontconfig1-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /kit
COPY args.gn PATCH_SPEC.md build-blink-nopaint.sh ./
COPY patches ./patches
RUN chmod +x /kit/build-blink-nopaint.sh
ENV ARCHE_CHROMIUM_DIR=/opt/chromium-nopaint
ENTRYPOINT ["/kit/build-blink-nopaint.sh"]
