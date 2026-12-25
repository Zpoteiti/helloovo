# helloovo REST & SSE API Contract

All authenticated endpoints use Better Auth cookies (or `Authorization: Bearer <pat>`). No version prefix (`v2`/`v3`) in URLs.

## Health & Public Config
- `GET /health` → `{ ok: true }`
- `GET /ready` → `{ ok: boolean, db: boolean, sandbox: "enabled" | "disabled", search: "enabled" | "disabled" }`
- `GET /api/auth/config` → `{ inviteRequired: boolean, turnstileSiteKey: string | null, oauthProviders: string[], publicBaseUrl: string }`
- `ALL /api/auth/*` → Better Auth handler (email+password, verification, forgot/reset password, magic link, Google/Discord OAuth, organization, apiKey). Enforces optional Turnstile fail-closed on sign-up/send-code/forgot-password and `OVO_SIGNUP_INVITE_CODE` on sign-up when configured.
- `GET /install.sh` → Headless Linux daemon installer script (Node >= 24, checks `OVO_PUBLIC_BASE_URL`).

## Profile & Setup (single-brain, no org switcher)
- `GET /api/me` → `{ user, timezone, lastUsedModel, hasAnyModel, hasAnyOrg, needsSetup, serverFingerprint }`
- `PATCH /api/me` → `{ timezone?, lastUsedModel?, name?, language? }`
- `GET /api/me/memory` → `{ soul: { content, version }, memory: { content, version }, versions: [...] }`
- `PUT /api/me/memory/soul` → `{ content }` (user-only; agent tool always rejects)
- `PUT /api/me/memory/memory` → `{ content }` (creates version snapshot)
- `POST /api/me/memory/rollback` → `{ doc: "memory", version: number }`

## Conversations & Decoupled Runs
- `GET /api/conversations` → `{ main, sideQuests, automations, channelMirrors, unreadAutomations }`
- `POST /api/conversations/side-quest` → `{ parentConversationId?, title? }` (for `/btw`, independent lease)
- `GET /api/conversations/:id/messages` → `{ messages, pendingApprovals, activeRunId, lastUsedModel, permissionMode, allowOthersPersonalResources }`
- `PATCH /api/conversations/:id` → `{ permissionMode?, allowOthersPersonalResources? }`
- `POST /api/conversations/:id/messages` → `SendMessageInput` → `{ runId, messageId }` (rejects `channel_mirror` with `403 channel_mirror_readonly`; if `waiting_approval`, auto-cancels pending approval with synthetic `tool_result`)
- `POST /api/conversations/:id/commands` → `{ command: "/new" | "/compact" | "/undo" | "/help", args? }`
- `POST /api/runs/:runId/cancel` → `{ ok: true }`
- `GET /api/runs/:runId/stream?after_seq=<n>` → SSE stream of `RunStreamEvent` JSON payloads

## Approvals (HITL)
- `GET /api/approvals` → pending approvals visible to current user
- `GET /api/approvals/saved` → saved always-allow rules scoped to current user
- `DELETE /api/approvals/saved/:id` → revoke a saved always-allow rule scoped to current user
- `POST /api/approvals/:id/decision` → `{ decision: "approved" | "rejected", reason?, secretValues? }` (strictly checks `required_approver_user_id` + HMAC signature; durable `approval_resume` job when no in-memory waiter)

## Models, Catalog & Usage (capability-isolated, union of Me + all joined orgs)
- `GET /api/models/catalog?capability=chat|fast_decision|voice_realtime` → LiteLLM-synced catalog entries
- `GET /api/models/credentials` → `{ personal: [...], orgs: [{ orgId, orgName, credentials: [...] }] }` (NEVER returns plaintext `apiKey`)
- `POST /api/models/credentials` → `CreateProviderCredentialInput`
- `PATCH /api/models/credentials/:id` → partial update (optional new `apiKey`)
- `DELETE /api/models/credentials/:id` → `{ ok: true }`
- `POST /api/models/test-connection` → `TestConnectionInput` → `{ ok: boolean, latencyMs, message }` (NEVER saves or mutates DB)
- `GET /api/models/pricing-overrides` → `{ overrides: [...] }` (global catalog pricing overrides)
- `PUT /api/models/pricing-overrides` → upsert override scoped to last editor
- `DELETE /api/models/pricing-overrides/:id` → delete own override
- `GET /api/usage?days=30&orgId=` → `{ totals, dailyHeatmap, byModel, byUser }`

## Devices & Pairing (WSS auth via header/first-frame ONLY — no `?token=`)
- `GET /api/devices` → `{ devices: [...], serverUrl, serverFingerprint, capabilitiesAvailable: { voiceRealtime, fastDecision } }`
- `POST /api/devices/pairing-codes` → `{ code, expiresAt, command }` (10-min one-time code)
- `PATCH /api/devices/:id` → `{ name?, sharedShares? }` (rejects `server`/`cloud`/`sandbox` with 422 `reserved_device_name`)
- `DELETE /api/devices/:id` → revokes credential & closes active WSS
- `WS /ws/device` → Reverse MCP-over-WSS tunnel (`PairDeviceHandshake` first frame → `ServerHandshakeAck` with Ed25519 signature)

## Workspace (S3/R2 or local disk)
- `GET /api/workspaces` → union of personal + shared org workspaces
- `POST /api/workspaces` → `{ name, orgId? }`
- `GET /api/workspaces/:id/files?path=&q=` → directory listing
- `GET /api/workspaces/:id/files/content?path=` → raw/parsed preview
- `PUT /api/workspaces/:id/files/content?path=` → upload/save
- `POST /api/workspaces/:id/files/presign` → `{ path, confirmed: true }` → `{ url, path, storageKey, expiresInSeconds: 300, expiresAt }` (authenticated workspace access + explicit confirmation + prefix containment; short-lived presigned GET for remote MCPs)
- `DELETE /api/workspaces/:id/files?path=` → delete

## MCP Servers (Personal vs Org Shared separated in UI)
- `GET /api/mcp/servers?scope=personal|<orgId>` → list (never leaks other users' OAuth tokens)
- `POST /api/mcp/servers` → `{ name, url, transport: "http" | "sse", authType: "none" | "bearer" | "oauth", secret?, orgId? }` (runs Pinned-IP SSRF guard!)
- `DELETE /api/mcp/servers/:id` → `{ ok: true }`

## Automations (Personal only — NO org cron)
- `GET /api/automations` → `{ heartbeat, dream, crons, webhooks, runs }`
- `PUT /api/automations/heartbeat` → `HeartbeatConfig`
- `PUT /api/automations/dream` → `DreamConfig`
- `POST /api/automations/crons` / `DELETE /api/automations/crons/:id`
- `POST /api/automations/webhooks` / `PATCH /api/automations/webhooks/:id` / `DELETE /api/automations/webhooks/:id`
