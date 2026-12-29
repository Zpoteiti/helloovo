# OvO (`helloovo`) — Agent Guidelines

Node `>=24` TypeScript ESM monorepo. Keep this file sharp and under ~120 lines; move long design docs to `docs/`.

- **LOC budget**: Keep production source (`apps/*/src`, `packages/*/src`) under 100K LOC (target 87–89K). Track tests separately; never delete or weaken assertions to hit a line-count target.

## 1. Monorepo Boundaries
- `packages/shared`: Pure schemas, enums, and event contracts. Never import from `apps/*`.
- `packages/mcp-ws-transport`: WebSocket transport shared by server and daemon.
- `apps/server`: Stateless multi-replica API, agent runtime, scheduler, and sandbox coordinator.
- `apps/web`: React + Vite PWA client (desktop & mobile `<640px`).
- `apps/desktop`: Electron shell with embedded daemon + isolated Co-Browser (Windows NSIS, macOS DMG, Linux AppImage/deb; no portable target).
- `apps/daemon`: Standalone/headless device daemon (bundled to `ovo.mjs` via `npm run build:bundle --workspace @helloovo/daemon`).

## 2. Verification Commands
Build workspace packages first whenever `packages/*` changes:
- Full gate (run before PRs): `npm run typecheck && npm test && npm run build`
- Targeted server test: `npm test --workspace=@helloovo/server -- test/<file>.test.ts`
- Targeted web test: `npm test --workspace=@helloovo/web`
- Desktop dev requires `npm run build:packages`, daemon build, then `npm run build:main --workspace @helloovo/desktop`; on Linux dev set `chrome-sandbox` SUID or use `dev:no-sandbox` (never in production builds).
- Branch flow: feature PRs target `dev`; promote to `main` via `release:` PRs only.

## 3. Settled Architecture Invariants (Do Not Break)
- **Redis & S3/R2 are mandatory**: `loadConfig()` rejects missing `S3_BUCKET`/keys or `REDIS_URL` whenever `NODE_ENV !== "test"` (despite README's optional-profile wording). Never add in-memory single-replica fallbacks for cross-replica state. Use `apps/server/src/infra/redis.ts` for locks, pub/sub, warm sandbox shared leases (`ovo:sandbox:leases:<id>` + exclusive `teardown`), free-model run slots (`ovo:free:slots:<userId>`), and live task tailing.
- **Tests are service-free**: Vitest runs with `NODE_ENV=test` and server setup swaps in `InMemoryRedis`, so unit tests need no Postgres/Redis/S3. Server startup auto-runs Drizzle migrations (`runMigrations()`), no separate migrate step needed.
- **Owner-only workspaces (Plan A)**: Every workspace has a non-null `owner_user_id` charged to that owner's `OVO_WORKSPACE_QUOTA_MB` (500 MB) pool. `workspaces.org_id` is permanently removed; org/team sharing goes exclusively through `resource_shares`. Account deletion must stay blocked while active devices or non-default workspaces remain owned.
- **Canonical sandbox mount layout**: Default workspace mounts at `/workspaces/default` (`SANDBOX_DEFAULT_MOUNT_PATH`), additional/shared workspaces at `/workspaces/<slug>`. Never reintroduce legacy `/workspace` paths or symlinks.
- **R2 single source of truth + delta cold pulls**: Keep workspace files canonical in R2 (no split-brain local Docker volumes). `invalidateWorkspaceArchive()` only increments `gen` and keeps the last tarball pointer as a baseline for ETag delta patching; idle/exit handles compaction.
- **Credential isolation**: Never inject long-lived API keys, OAuth tokens, or `gh` credentials into sandbox env vars or mounted volumes. MCP OAuth uses Server-Relayed OAuth (no local loopback), isolated per owner.
- **Prompt cache & time injection**: Keep the static system prompt deterministic. Inject UTC + invoker local time only in trailing `<dynamic_context>`.
- **Permissions & security**:
  - Modes are `plan` | `build` | `unrestricted`. In `build`, unattended runs (`heartbeat`/`automation`) may run isolated cloud sandbox `exec`, while paired devices and `.env` reads remain gated.
  - `call_tool` must resolve canonical `Device__tool` names before permission evaluation and shell scanning.
  - Approval resumes must guard against double execution and re-verify the approver.
  - IM channels are read-only mirrors for approvals; all HITL approvals resolve in Web UI (via VAPID Web Push deep-links).

## 4. Deliberate Product Cuts (Do Not Re-Add)
- No native DeskDive desktop control, `generate_image`/`generate_video`, or `ovo_skill_*` tools (users connect external MCPs; skills live as files in `/workspaces/default/skills/` managed via standard file tools).
- No `doc-parser` (pass PDFs natively when `supportsPdf` is true; otherwise use sandbox Python).
- No `smart_auto`, `fast_decision`, Discord OAuth, PAT UI, or monthly budgets.
- Custom model pricing must not silently fall back to LiteLLM estimates.

## 5. Explicit Bans (Anti-Shortcut Rules)
- Never weaken assertions, skip/delete tests, or add `as any` to make tests or typecheck pass.
- Never silently swallow errors with empty `catch {}` blocks; log with context or propagate.
- Never edit merged Drizzle migrations or hand-edit `apps/server/drizzle/meta/`; always add a new incremental migration on top of `0000_init.sql`.
- Any HTTP API or SSE contract change must update `packages/shared` and `docs/API_CONTRACT.md` in the same PR; after route edits regenerate the route inventory with `node scripts/gen-api-routes.mjs`.
- Any user-facing web copy change must maintain strict EN/ZH key parity in `apps/web/src/lib/i18n-{en,zh}-{core,app}.ts`.

## 6. Key Entry Points
- DB schema & migrations: `apps/server/src/db/schema.ts`, `apps/server/drizzle/`
- Agent runtime & tools: `apps/server/src/agent/runtime.ts`, `tools.ts`, `self-tools.ts`, `execution-helpers.ts`
- Sandbox & sync: `apps/server/src/agent/sandbox.ts`, `sandbox-registry.ts`, `sandbox-sync.ts`, `workspace-archive-cache.ts`
- Models & free fallback: `apps/server/src/models/registry.ts`, `catalog.ts`, `system-free.ts`
- Permissions & access: `apps/server/src/security/permission-engine.ts`, `access.ts`
- API contract: `docs/API_CONTRACT.md`