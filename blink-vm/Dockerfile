ARG BASE_IMAGE=arche:v1.0.0
FROM ${BASE_IMAGE}
USER root
WORKDIR /app-blink
COPY package.json ./
ARG NPM_REGISTRY=""
RUN if [ -n "${NPM_REGISTRY}" ]; then npm config set registry "${NPM_REGISTRY}"; fi \
    && npm install --omit=dev --no-audit --no-fund \
    && ln -sf /app/node_modules/puppeteer /app-blink/node_modules/puppeteer
COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY native ./native
COPY tests ./tests
RUN chown -R 10042:10042 /app-blink
USER 10042:10042
ENV PUPPETEER_CACHE_DIR=/home/pptruser/.cache/puppeteer
EXPOSE 18210
CMD ["node", "server.js"]
