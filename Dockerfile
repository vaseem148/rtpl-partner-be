# FixGo Partner API server: REST API, live updates (Socket.IO) and the dispatch engine, on port 4000.
#
#   docker build -t fixgo-partner-api .
#   docker run -p 4000:4000 --env-file .env -v fixgo-data:/data fixgo-partner-api
#
# Settings are environment variables, all explained in .env.example. In production set at least
# JWT_SECRET, CORS_ORIGIN, PUBLIC_WEB_URL and DATABASE_URL. Mount a persistent volume at /data: uploaded
# photos live there (and the embedded database when DATABASE_URL is not set).

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# "install" rather than "ci": the lockfile was written on Windows, and install adds the Linux build of a
# native tool (TypeScript) if the lockfile lacks it.
RUN npm install --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=4000 \
    HOST=0.0.0.0 \
    UPLOAD_DIR=/data/uploads \
    PGLITE_DIR=/data/pglite
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /data/uploads && chown -R node:node /data
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/server.js"]
