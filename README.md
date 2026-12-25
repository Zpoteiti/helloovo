# helloovo

Open-source **Managed Agents** platform — *Merging all input boxes into one…*

`helloovo` runs a durable, stateless cloud agent brain (**OvO**) that separates:

- **Session** — append-only conversation history, leases, approvals, and usage ledger in PostgreSQL 17 (`pgvector`).
- **Harness** — stateless Node 24 + Vercel AI SDK 7 runtime with frozen tool prefixes, cross-provider message normalization, and 4-layer permission checks.
- **Sandbox / Hands** — optional pluggable OpenSandbox container runtime, plus your own machines connected outbound over Reverse MCP-over-WSS (`apps/daemon` & `apps/desktop`).
- **Events** — decoupled runs streamed via cursor-resumable SSE (`?after_seq=<n>`).
- **Credential Vault** — AES-256-GCM encrypted provider keys and per-user OAuth 2.1 tokens that never enter untrusted sandboxes or client shells.

## Quick Start (2 Required Containers)

Default self-hosted setup only requires **PostgreSQL** and the stateless **`app`** server:

```bash
cp .env.example .env
# Fill DATABASE_URL password, BETTER_AUTH_SECRET, OVO_ENCRYPTION_KEY
docker compose -f deploy/docker-compose.yml up -d
```

Optional Docker profiles:

| Profile | Purpose |
| --- | --- |
| `--profile s3` | Local S3-compatible RustFS (skip when using Cloudflare R2 / AWS S3) |
| `--profile sandbox` | Optional OpenSandbox runtime for cloud `execute` |
| `--profile redis` | Redis Pub/Sub & Streams for multi-replica SaaS deployments |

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
  doc-parser/         Pure TS streaming Excel / PDF / DOCX parser
deploy/
  docker-compose.yml  2-container default + optional profiles
docs/
  ARCHITECTURE.md     Full architecture & product baseline
```

## License

[MIT](./LICENSE)
