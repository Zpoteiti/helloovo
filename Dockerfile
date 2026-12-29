# syntax=docker/dockerfile:1.7

FROM node:24-slim AS base
WORKDIR /app
ENV NODE_ENV=production

FROM base AS deps
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/mcp-ws-transport/package.json packages/mcp-ws-transport/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/daemon/package.json apps/daemon/
ENV NODE_ENV=development
RUN npm ci

FROM deps AS build
COPY . .
RUN npm run build:packages && npm run build --workspace @helloovo/daemon --workspace @helloovo/server --workspace @helloovo/web && npm run build:bundle --workspace @helloovo/daemon

FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json /app/package-lock.json* ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/server/package.json ./apps/server/
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/server/drizzle ./apps/server/drizzle
COPY --from=build /app/apps/daemon/dist-bundle ./apps/daemon/dist-bundle
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/scripts/backup-pg-to-r2.mjs ./scripts/backup-pg-to-r2.mjs
RUN mkdir -p /data/storage && chown -R node:node /data/storage /app
USER node
EXPOSE 8080
CMD ["node", "apps/server/dist/index.js"]
