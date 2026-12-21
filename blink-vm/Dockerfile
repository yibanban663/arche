FROM arche:v1.0.0
USER root
WORKDIR /app-blink
COPY package.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com --no-audit --no-fund \
    && ln -s /app/node_modules/puppeteer /app-blink/node_modules/puppeteer
COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY native ./native
RUN chown -R 10042:10042 /app-blink
USER 10042:10042
ENV PUPPETEER_CACHE_DIR=/home/pptruser/.cache/puppeteer
EXPOSE 18210
CMD ["node", "server.js"]
