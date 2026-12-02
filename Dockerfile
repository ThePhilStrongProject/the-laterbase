# The Laterbase. Node runs the TypeScript directly, so there is no build stage.
FROM node:26-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public

# The database lives in /data, mounted from the host. "node" is uid 1000.
RUN mkdir /data && chown node:node /data
USER node

ENV LATERBASE_DB_PATH=/data/laterbase.db \
    HOST=0.0.0.0 \
    PORT=8787 \
    LATERBASE_TRUST_PROXY=1

EXPOSE 8787
HEALTHCHECK --interval=1m --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

CMD ["node", "src/server.ts"]
