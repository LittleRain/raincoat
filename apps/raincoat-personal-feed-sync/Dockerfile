# syntax=docker/dockerfile:1

FROM node:24-slim AS builder
WORKDIR /app
COPY package.json package-lock.json* tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:24-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    SYNC_HOST=0.0.0.0 \
    SYNC_PORT=3838 \
    SYNC_DB_PATH=/data/sync.sqlite

COPY package.json ./
COPY --from=builder /app/dist ./dist
RUN mkdir -p /data && chown -R node:node /app /data

USER node
EXPOSE 3838
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.SYNC_PORT || 3838) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/src/main.js"]
