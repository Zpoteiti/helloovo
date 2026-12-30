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
- `POST /api/conversations/:id/messages` → `SendMessageInput` → `{ runId, messageId, queued }`. When queued, `runId` identifies the current run and `messageId` identifies the pending message. A read-only channel mirror returns `403 channel_mirror_readonly`. A new message can supersede a pending approval before dispatch.
- `POST /api/conversations/:id/commands` → `{ command: "/new" | "/compact" | "/undo" | "/help", args? }`
- `POST /api/runs/:runId/cancel` → `{ ok: true }`
- `GET /api/runs/:runId/stream?after_seq=<n>` → SSE stream of `RunStreamEvent` JSON payloads, in sequence order through the terminal `done` event.
- `POST /api/conversations/:id/questions/:questionId/answer` takes `{ answers: string[][] }`. The matching `/dismiss` endpoint takes `{ reason?: string }`. Both return success after the owner accepts the decision, `409 conflict` for an already resolved question, or `503 question_unavailable` if delivery cannot be confirmed. Retry the same decision after a 503.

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
- `GET /api/usage?days=30&orgId=&bucket=day` → `{ bucket, totals, dailyHeatmap, series, byModel, bySource, byUser }`. UTC dates use Monday as the start of each week. The daily heatmap includes request counts for each date. Only an explicit organization scope returns a member breakdown.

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

<!-- BEGIN GENERATED ROUTES -->
## Generated Route Inventory

> Auto-generated by `node scripts/gen-api-routes.mjs` from `apps/server/src/routes/*.ts`.

### `approvals.ts`
- `GET /api/approvals`
- `POST /api/approvals/:id/decision`
- `GET /api/approvals/saved`
- `DELETE /api/approvals/saved/:id`

### `ask-questions.ts`
- `POST /api/conversations/:id/questions/:questionId/answer`
- `POST /api/conversations/:id/questions/:questionId/dismiss`

### `automations.ts`
- `GET /api/automations`
- `POST /api/automations/crons`
- `DELETE /api/automations/crons/:id`
- `PATCH /api/automations/crons/:id`
- `PUT /api/automations/dream`
- `PUT /api/automations/heartbeat`
- `POST /api/automations/webhooks`
- `DELETE /api/automations/webhooks/:id`
- `PATCH /api/automations/webhooks/:id`
- `POST /api/webhooks/:id`

### `channels.ts`
- `GET /api/channels/bind`
- `POST /api/channels/bind`
- `GET /api/channels/personal`
- `POST /api/channels/personal`
- `DELETE /api/channels/personal/:id`
- `POST /api/channels/wechat/qr`
- `GET /api/channels/wechat/qr/:sessionId`
- `PATCH /api/orgs/:orgId/channel-bindings/:bindingId`
- `GET /api/orgs/:orgId/channels`
- `POST /api/orgs/:orgId/channels`
- `DELETE /api/orgs/:orgId/channels/:connectionId`
- `PATCH /api/orgs/:orgId/channels/:connectionId`
- `PATCH /api/orgs/:orgId/channels/:connectionId/bindings/:bindingId`

### `conversations.ts`
- `GET /api/conversations`
- `PATCH /api/conversations/:id`
- `POST /api/conversations/:id/commands`
- `GET /api/conversations/:id/messages`
- `POST /api/conversations/:id/messages`
- `POST /api/conversations/:id/onboarding`
- `GET /api/conversations/:id/pending-messages`
- `DELETE /api/conversations/:id/pending-messages/:pendingId`
- `PATCH /api/conversations/:id/pending-messages/:pendingId`
- `GET /api/conversations/:id/tasks`
- `POST /api/conversations/side-quest`
- `POST /api/runs/:runId/cancel`
- `GET /api/runs/:runId/stream`
- `POST /api/tasks/:taskId/kill`

### `desktop-auth.ts`
- `POST /api/desktop-auth/authorize`
- `POST /api/desktop-auth/exchange`

### `devices.ts`
- `GET /api/devices`
- `DELETE /api/devices/:id`
- `PATCH /api/devices/:id`
- `GET /api/devices/:id/local-mcp`
- `PUT /api/devices/:id/local-mcp`
- `DELETE /api/devices/:id/local-mcp/:name`
- `POST /api/devices/:id/local-mcp/:name/oauth/start`
- `POST /api/devices/:id/transfer`
- `POST /api/devices/pairing-codes`

### `health.ts`
- `GET /api/auth/config`
- `GET /health`
- `GET /install.sh`
- `GET /install/ovo.mjs`
- `GET /install/ovo.mjs.sha256`
- `GET /privacy`
- `GET /ready`
- `GET /terms`

### `mcp.ts`
- `POST /api/mcp/:id/oauth/start`
- `GET /api/mcp/oauth/callback`
- `GET /api/mcp/servers`
- `POST /api/mcp/servers`
- `DELETE /api/mcp/servers/:id`

### `me.ts`
- `POST /api/account/password`
- `GET /api/account/password-status`
- `GET /api/avatars/:userId/:filename`
- `DELETE /api/me`
- `GET /api/me`
- `PATCH /api/me`
- `DELETE /api/me/avatar`
- `PUT /api/me/avatar`
- `GET /api/me/memory`
- `PUT /api/me/memory/memory`
- `POST /api/me/memory/rollback`
- `PUT /api/me/memory/soul`

### `models.ts`
- `GET /api/models/catalog`
- `GET /api/models/credentials`
- `POST /api/models/credentials`
- `DELETE /api/models/credentials/:id`
- `PATCH /api/models/credentials/:id`
- `GET /api/models/openrouter/callback`
- `POST /api/models/openrouter/start`
- `GET /api/models/pricing-overrides`
- `PUT /api/models/pricing-overrides`
- `DELETE /api/models/pricing-overrides/:id`
- `POST /api/models/test-connection`
- `GET /api/usage`

### `organizations.ts`
- `GET /api/organizations`
- `POST /api/organizations`
- `DELETE /api/organizations/:id`
- `PATCH /api/organizations/:id`
- `GET /api/organizations/:id/channels`
- `GET /api/organizations/:id/groups`
- `POST /api/organizations/:id/groups`
- `DELETE /api/organizations/:id/groups/:groupId`
- `GET /api/organizations/:id/groups/:groupId/members`
- `POST /api/organizations/:id/groups/:groupId/members`
- `DELETE /api/organizations/:id/groups/:groupId/members/:userId`
- `POST /api/organizations/:id/invites`
- `POST /api/organizations/:id/leave`
- `GET /api/organizations/:id/members`
- `DELETE /api/organizations/:id/members/:userId`
- `PATCH /api/organizations/:id/members/:userId`
- `POST /api/organizations/join`

### `push.ts`
- `GET /api/push/config`
- `DELETE /api/push/subscribe`
- `POST /api/push/subscribe`
- `POST /api/push/test`

### `shares.ts`
- `GET /api/shares/:resourceType/:resourceId`
- `PUT /api/shares/:resourceType/:resourceId`
- `GET /api/shares/targets`

### `skills.ts`
- `GET /api/skills`
- `POST /api/skills`
- `DELETE /api/skills/:id`
- `GET /api/skills/:id`
- `PATCH /api/skills/:id`
- `POST /api/skills/builtin/:id/reset`
- `POST /api/skills/builtin/reset-all`

### `voice.ts`
- `POST /api/voice/calls`
- `POST /api/voice/calls/:id/end`
- `GET /api/voice/calls/:id/notices`
- `POST /api/voice/calls/:id/tool-call`
- `POST /api/voice/calls/:id/turns`
- `GET /api/voice/models`

### `workspaces.ts`
- `GET /api/attachments/raw`
- `GET /api/workspaces`
- `POST /api/workspaces`
- `DELETE /api/workspaces/:id`
- `DELETE /api/workspaces/:id/files`
- `GET /api/workspaces/:id/files`
- `GET /api/workspaces/:id/files/content`
- `PUT /api/workspaces/:id/files/content`
- `POST /api/workspaces/:id/files/presign`
- `GET /api/workspaces/:id/files/raw`
- `POST /api/workspaces/:id/transfer`

<!-- END GENERATED ROUTES -->
