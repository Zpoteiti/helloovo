FROM node:26.15.1-trixie-slim AS base
WORKDIR /app
ENV NODE_ENV=production

FROM base AS manifests
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/mcp-ws-transport/package.json packages/mcp-ws-transport/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/daemon/package.json apps/daemon/
FROM manifests AS production-deps
RUN npm ci --omit=dev --ignore-scripts --workspace @helloovo/server \
  && mkdir -p apps/server/node_modules

FROM manifests AS deps
ENV NODE_ENV=development
RUN npm ci --ignore-scripts

FROM deps AS build
# Keep the installed build tools, but bundle the production React runtime.
ENV NODE_ENV=production
COPY . .
RUN npm run build:packages && npm run build --workspace @helloovo/daemon --workspace @helloovo/server --workspace @helloovo/web && npm run build:bundle --workspace @helloovo/daemon

FROM node:26.15.1-trixie-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json /app/package-lock.json* ./
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/server/package.json ./apps/server/
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=production-deps /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=build /app/apps/server/drizzle ./apps/server/drizzle
COPY --from=build /app/apps/daemon/dist-bundle ./apps/daemon/dist-bundle
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/scripts/backup-pg-to-r2.mjs ./scripts/backup-pg-to-r2.mjs
RUN mkdir -p /data/storage && chown node:node /data/storage
USER node
EXPOSE 8080
CMD ["node", "apps/server/dist/index.js"]
