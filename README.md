# helloovo

An open-source personal agent and shared tools for small teams.

OvO is a personal assistant for individuals and small teams. Reach the same assistant from the web, desktop or a connected chat channel. Give it a task, follow its progress and take over when needed.

**[Product direction](docs/PRODUCT.md) · 1 Agent + 1 Cloud Computer + N Client Computers**

Each person has one long-lived OvO, a default on-demand cloud computer and as many authorized computers as they choose to connect. Teams can grant access to individual folders, devices, models and MCP services. Self-hosters can use paired computers alone.

## What stays with you

Open **My computer** to browse files, share a folder, follow a background task or take over an interactive terminal. Compatible private sessions can reuse the same running computer. Idle computers can pause. When a node is replaced, the next compatible node restores saved files and the private user environment. See [computer behavior and limits](docs/USER_COMPUTER.md).

- [Folder sharing](docs/FOLDER_SHARING.md) lets recipients choose where a folder appears. File storage is charged to its owner.
- [Channel delivery](docs/CHANNEL_DELIVERY.md) keeps private and group audiences separate. Approvals happen in the Web app.
- Shells, file tools and My computer share `/home/ovo`. Skill packages live in `~/.ovo/skills`. For an existing deployment, [prepare the home directory upgrade](docs/UPGRADING.md#cloud-home-directory) before restarting.
- Personal and organization model providers are available through settings and a virtual `~/.ovo/settings.json`. Keys are entered separately. A deployment can optionally offer limited onboarding models.
- [Architecture](docs/ARCHITECTURE.md) and [API contracts](docs/API_CONTRACT.md) cover the server, Web app, desktop and daemon.

## Self-hosting

**Upgrading an existing deployment?** Read [the upgrade guide](docs/UPGRADING.md) first. The default PostgreSQL major version for new installations is 19. Pin the previous image until you have restored and verified the data on a separate volume.

The [single-node stack](deploy/docker-compose.yml) runs the app, PostgreSQL with pgvector, Redis and RustFS. Every deployment needs Redis and S3-compatible storage. On a fresh checkout with Node 24+ and Docker Compose, generate a private configuration and build the current source.

```bash
node scripts/init-env.mjs
docker compose --env-file .env -f deploy/docker-compose.yml up -d --build --wait
```

Open [the local app](http://127.0.0.1:8080). The helper creates `.env` with random credentials and refuses to replace an existing file. Back it up privately, especially `OVO_ENCRYPTION_KEY`. To configure services manually, refer to [.env.example](.env.example). For a public deployment, set the public URL, trusted proxy and email delivery before enabling registration.

To enable SearXNG, copy [the example](deploy/searxng/settings.example.yml) to `searxng/settings.yml` in the repository root and generate a fresh `secret_key` with `openssl rand -hex 32`. The default stack uses the optional `search` profile. The [two-replica stack](deploy/docker-compose.ha.yml) includes SearXNG by default.

Cloud command execution uses a [separate OpenSandbox deployment](deploy/opensandbox/README.md) configured through `OVO_OPENSANDBOX_NODES`.

## Monorepo Layout

```text
apps/
  server/             Hono API, Better Auth, AI SDK 7 runtime, MCP Hub, pg-boss, Langfuse OTel
  web/                React 19 + Vite + Tailwind 4 client
  daemon/             Headless device connector (WSS + Ed25519 TOFU + Reverse MCP + safe fs/exec)
  desktop/            Desktop GUI shell (Co-Browser WebContentsView + Duplex Voice UI)
packages/
  shared/             Shared Zod schemas, enums, SSE contracts, error codes
  mcp-ws-transport/   Reverse MCP-over-WSS transport (shared by server & daemon)
deploy/
  docker-compose.yml  app, PostgreSQL, Redis, RustFS and optional search
docs/
  ARCHITECTURE.md     System architecture
  PRODUCT.md          Product model for individuals and teams
  USER_COMPUTER.md    Device routing, persistence, folder sharing and migration
```

## Verification

Build from source with Node 26 LTS or Node 24.15+ on the 24.x line. CI uses Node 26. The regular test suite requires no services.

```bash
npm ci
npm run typecheck && npm test && npm run build
```

On Linux with Python 3, Git, GNU tar, a local Docker engine and `redis-server` on PATH, run the guest scripts and the [cross-replica](docs/CHANNEL_DELIVERY.md), [file sharing](docs/FOLDER_SHARING.md) and skill package tests. The integration suite uses disposable services on loopback and Unix sockets. It needs no live model, channel or cloud credentials.

```bash
npm run test:computer --workspace @helloovo/server
docker pull pgvector/pgvector:1.0.0-pg19
docker pull rustfs/rustfs:1.1.0
npm run test:integration
```

With Google Chrome installed, run the local browser checks after building the app. They use synthetic users, a loopback server and simulated terminal sessions.

```bash
node e2e/web-latency.mjs
node e2e/computer-panel.mjs
```

## License

[MIT](./LICENSE)
