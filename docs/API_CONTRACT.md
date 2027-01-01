# helloovo HTTP, SSE and WebSocket contracts

User HTTP endpoints accept a Better Auth session or a valid user API key. Device transfers require device credentials. The personal terminal requires a Web session and checks the browser origin.

## Health & Public Config
- `GET /health` → `{ ok: true }`
- `GET /ready` → `{ ok: boolean, db: boolean, redis: boolean, sandbox: "enabled" | "disabled", search: "enabled" | "disabled" }`
- `GET /api/auth/config` → `{ inviteRequired: boolean, turnstileSiteKey: string | null, oauthProviders: string[], publicBaseUrl: string }`
- `ALL /api/auth/*` → Better Auth handler (email+password, verification, forgot/reset password, magic link, optional Google OAuth, organization, apiKey). Enforces optional Turnstile fail-closed on sign-up/send-code/forgot-password and `OVO_SIGNUP_INVITE_CODE` on sign-up when configured.
- `GET /install.sh` → Headless Linux daemon installer script (Node >= 24, checks `OVO_PUBLIC_BASE_URL`).

## Profile & Setup (single-brain, no org switcher)
- `GET /api/me` → `{ user, timezone, lastUsedModel, hasAnyModel, hasAnyOrg, needsSetup, serverFingerprint }`
- `PATCH /api/me` → `{ timezone?, lastUsedModel?, name?, language? }`
- `GET /api/me/settings` returns the private, non-cacheable [SettingsDocument](../packages/shared/src/settings.ts) exposed to an interactive Agent as `~/.ovo/settings.json`. Organization, personal and shared providers carry separate IDs and management permissions. The read-only `managedOrganizations` list supplies valid organization IDs for new providers. Keys appear as `{secret:<providerId>}`.
- `PUT /api/me/settings` accepts `{ document, secrets?: { apiKey_0?: string, ... } }` and returns the saved document. Keep the original revision. New keys use `{prompt}` in the document and a separate input for that zero-based provider index. A new endpoint requires a new key. Ownership changes and implicit deletions are rejected. A stale revision returns 409, denied access returns 403, invalid data returns 400. Authorized Web edits and approved Agent edits use the same validation and transaction.
- `GET /api/me/memory` → `{ soul: { content, version }, memory: { content, version }, versions: [...] }`. Only Memory has history. Each version has `docKey: "MEMORY.md"`, a version number, author, creation time and preview.
- `PUT /api/me/memory/soul` → `{ content }` (user-only; agent tool always rejects)
- `PUT /api/me/memory/memory` → `{ content }` (creates version snapshot)
- `POST /api/me/memory/rollback` → `{ doc: "memory", version: number }`. A rollback creates a new Memory version. Requests for Soul or a missing document key return 400.

## Conversations & Decoupled Runs
- `GET /api/conversations` → `{ main, sideQuests, automations, channelMirrors, subagents, unreadAutomations }`. The private `subagents` list contains up to 100 owned conversation summaries, prioritizing active tasks. Each has `id`, `kind`, `title`, `parentConversationId`, `taskId`, `status` and `updatedAt`. Read messages using the usual conversation route. Direct user messages and modifications return `403`
- `POST /api/conversations/side-quest` → `{ parentConversationId?, title? }` (for `/btw`, independent lease)
- `GET /api/conversations/:id/messages` → `{ messages, pendingApprovals, activeRunId, lastUsedModel, permissionMode, allowOthersPersonalResources }`
- `PATCH /api/conversations/:id` → `{ permissionMode? }`. Group mirrors reject updates. The legacy read field always returns `false`
- `POST /api/conversations/:id/messages` → `SendMessageInput` → `{ runId, messageId, queued }`. When queued, `runId` identifies the current run and `messageId` identifies the pending message. Steering appends to the owned run. A queued batch is marked delivered in the same transaction as its user messages and follow-up run. Unclaimed non-channel runs are recoverable after a restart. Use the run cancellation endpoint to stop an active run. Legacy `interrupt: false` is accepted, `true` is rejected. A read-only channel mirror returns `403 channel_mirror_readonly`. A new message can supersede a pending approval before dispatch.
- `POST /api/conversations/:id/commands` → `{ command: "/new" | "/compact" | "/undo" | "/help", args? }`
- `POST /api/runs/:runId/cancel` → `{ ok: true }`
- `GET /api/runs/:runId/stream?after_seq=<n>` → SSE stream of `RunStreamEvent` JSON payloads, in sequence order through the terminal `done` event.
- `POST /api/conversations/:id/questions/:questionId/answer` takes `{ answers: string[][] }`. The matching `/dismiss` endpoint takes `{ reason?: string }`. Both return success after the owner accepts the decision, `409 conflict` for an already resolved question, or `503 question_unavailable` if delivery cannot be confirmed. Retry the same decision after a 503.

## Approvals (HITL)
- `GET /api/approvals` → pending approvals visible to current user
- `GET /api/approvals/saved` → saved always-allow rules scoped to current user
- `DELETE /api/approvals/saved/:id` → revoke a saved always-allow rule scoped to current user
- `POST /api/approvals/:id/decision` → `{ decision: "approved" | "rejected", reason?, secretValues? }` (strictly checks `required_approver_user_id` + HMAC signature; durable `approval_resume` job when no in-memory waiter)

For a settings change, the approval binds the normalized patch, original revision, affected scopes and required secure input names. Only a pending request can be decided. The wrong user receives 403, a missing required key receives 400, and a repeated decision receives 409. Sensitive settings changes cannot create a reusable allow rule. IM clients only display a notice.

## Models, Catalog & Usage (capability-isolated, union of Me + all joined orgs)
- `GET /api/models/catalog?capability=chat|fast_decision|voice_realtime` → LiteLLM-synced catalog entries
- `GET /api/models/credentials` → `{ personal: [...], orgs: [{ orgId, orgName, credentials: [...] }], global: [...] }` (NEVER returns plaintext `apiKey`; for `isSystemFree` global rows, each entry in `endpoints[]` includes per-model `dailyTokenLimit` and `dailyTokensUsed`)
- `POST /api/models/credentials` → `CreateProviderCredentialInput`
- `PATCH /api/models/credentials/:id` → partial update (optional new `apiKey`). Custom model entries persist input, output and cache rates on the exact credential and model, including organization credentials. Omit all four `*CostPerMillion` fields to keep the current rates. Explicit nulls clear prices. The API includes `customPricingUpdatedAt` to distinguish a cleared price from a legacy entry. No public catalog fallback is applied to an unknown provider rate. The numeric ledger records zero estimated cost in that case.
- `DELETE /api/models/credentials/:id` → `{ ok: true }`
- `POST /api/models/test-connection` → `TestConnectionInput` → `{ ok: boolean, latencyMs, message }` (NEVER saves or mutates DB)
- `GET /api/models/pricing-overrides` → `{ overrides: [...] }` (personal overrides scoped by provider and model)
- `PUT /api/models/pricing-overrides` → upsert a personal override for one provider and model
- `DELETE /api/models/pricing-overrides/:id` → delete own override
- `GET /api/usage?days=30&orgId=&bucket=day` → `{ bucket, totals, dailyHeatmap, series, byModel, bySource, byUser }`. UTC dates use Monday as the start of each week. The daily heatmap includes request counts for each date. Only an explicit organization scope returns a member breakdown.

## Devices & Pairing (WSS auth via header/first-frame ONLY — no `?token=`)
- `GET /api/devices` → `{ devices: [...], serverUrl, serverFingerprint }`
- `POST /api/devices/pairing-codes` → `{ code, expiresAt, command }` (10-min one-time code)
- `PATCH /api/devices/:id` → `{ name?, sharedShares? }` (rejects `server`/`cloud`/`sandbox` with 422 `reserved_device_name`)
- `DELETE /api/devices/:id` → revokes credential & closes active WSS
- `WS /ws/device` → Reverse MCP-over-WSS tunnel (`PairDeviceHandshake` first frame → `ServerHandshakeAck` with Ed25519 signature)

## Cloud computer and files

[Status and terminal schemas](../packages/shared/src/computer.ts) and [folder schemas](../packages/shared/src/folders.ts) are shared between clients and server. Paths in responses are relative to the selected file root. The [home path contract](../packages/shared/src/home.ts) defines `/home/ovo` as the default mount and initial terminal directory. Personal file and folder endpoints, `ovo_folder` and Agent file tools accept the same relative paths or paths prefixed by `~/` or `/home/ovo/`. Parent segments and unrelated absolute paths are rejected. A file name can contain two consecutive periods. A look-alike read returns the actual `path` and `useExactPath`. Editing the mistaken spelling in that run returns `path_mismatch`. New personal listings always contain `.ovo` and its child `skills`, including on deployments without compute. Private environment roots, service-managed settings and generated skill metadata are unavailable to ordinary file operations. Folder sharing accepts individual packages below `.ovo/skills`. The two containing directories are managed by the service. The API retains the term `workspaces` for backwards compatibility with existing clients.

### Computer status and terminal

- `GET /api/computer` returns `{ state, idleSeconds, terminals, tasks, compute? }` for the authenticated user. State is `disabled`, `sleeping`, `warm` or `running`. A sleeping computer may need a cold restore. Tasks include up to 40 user-owned background commands, prioritizing running commands. Each includes `id`, `kind: "exec"`, `conversationId`, `label`, `targetDevice`, `status`, `startedAt` and `finishedAt`. If enabled, `compute` includes `usedSeconds`, `limitSeconds` and `resetAt` for the UTC day. Concurrent tasks using one physical instance share that clock.
- `GET /api/computer?usage=1` adds `storage` with `usedBytes`, `limitBytes`, `environmentPersistent` and `savedAt` (last environment checkpoint or null). The single 2 GiB default allowance includes owned files, skills and the current saved environment. Generated archive caches, snapshots and prior checkpoint versions are excluded. Status checks never boot the computer.
- `GET /api/computer/commands/:id` returns `{status, output, error}` for an owned background command. The output uses the current tail while available and the stored summary afterwards. Missing, foreign or non-command IDs return 404.
- `WS /ws/computer/terminal?session=new` opens an interactive terminal. To reconnect, use `?session=<id>&since=<byteOffset>`. The Web client sends its session cookie and Origin. The query only carries a session ID and offset. An invalid Origin returns 403, a missing session returns 401, malformed queries return 400 and unsupported compute returns 503.
- Client JSON frames are `{type:"input",data}`, `{type:"resize",cols,rows}`, `{type:"control",controller}`, or `{type:"interrupt"|"save"|"close"}`. Controller values are `user` and `agent`. A viewer cannot send shell input. Server JSON events are `ready`, `control`, `saved`, `exit` and `error`. A ready event identifies the session and current controller.
- Binary output starts with an unsigned 64-bit big-endian byte offset followed by the terminal bytes. Drop overlap when reconnecting. Show a gap if the returned offset is greater than requested. Never replay input. A timed-out or disconnected command can already have executed.
- A private interactive `exec` can request `terminal_id: "new"` or an agent-controlled ID from this conversation. Computer tools always require an explicit `ovo_target_device`. Only `cloud` selects the cloud computer.
- `POST /api/tasks/:taskId/kill` requests cancellation of a task owned by the caller. Task summaries and terminal output are separate.

### File ownership and grants

- `GET /api/workspaces` returns `{workspaces}` including the default personal root, additional accessible roots and received folders. Received folder entries include `folder: {entryPath, version}`. The owner's private parent path is withheld. Extra mount names combine a Unicode slug and a stable resource ID suffix. Consult the returned mount path when a folder is renamed.
- `POST /api/workspaces` accepts `{name}` and creates an additional user-owned root. `orgId` is rejected. The default root cannot be shared or transferred. Existing additional roots retain `POST /api/workspaces/:id/transfer` with `{targetUserId}` and `DELETE /api/workspaces/:id`.
- `GET /api/workspaces/:id/folders?path=...` returns `{folder: FolderInfo | null}` for an owner without registering a folder. To create the first grants safely, use `If-None-Match: *` on `PUT /api/shares/folder/:id`. Concurrent grants cause HTTP 412.
- `POST /api/workspaces/:id/folders` with `{path}` creates an empty directory or registers an existing directory. Returns `{id, workspaceId, path, name}`. An editor can create a subdirectory using the received folder ID as the root. Sharing remains owner-controlled.
- `PATCH /api/workspaces/:id/folders` with `{path,to}` moves an owned source and preserves its ID. `DELETE /api/workspaces/:id/folders?path=...` removes an empty registered source and its grants. Overlaps and unsafe moves return 409.
- `GET /api/shares/folder/:id` lists grants. `PUT /api/shares/folder/:id` replaces them with `{shares:[{targetType,targetId,role}]}`. Targets are `user`, `org` or `org_group`, with `viewer` or `editor` access. An empty list revokes sharing.
- `PUT /api/folders/:id/entry` with `{path}` places a received entry in the caller's personal tree. `{path:null}` removes only this entry. The response is `{ok:true,entryPath}`. The destination must be free.

### File operations

- `GET /api/workspaces/:id/files?path=&q=&after=` lists direct children in UTF-8 key order. The response contains `{path,entries,files,nextAfter}` with up to 500 children. Both lists are aliases. Use `compact=1` for up to 999 entries without duplicate fields or storage keys. Pass the URL-encoded `nextAfter` as `after` until it is null. Keep the same path and query between requests. A cursor is a visible child name with a trailing slash for a folder. Invalid cursors return 400. Incoming directories can include `folderId`. A search matches relative paths inside the authorized subtree and returns their first visible path component. Each page rechecks current access.
- `GET /api/workspaces/:id/files/content?path=...` returns a text preview or binary metadata with an ETag. Use `GET /api/workspaces/:id/files/raw?path=...&download=1` for attachment bytes.
- `PUT /api/workspaces/:id/files/content?path=...` accepts raw bytes up to 25 MiB. Use `If-None-Match: *` for creation or a single `If-Match` ETag for replacement. `DELETE /api/workspaces/:id/files?path=...` supports `If-Match`. A version conflict returns 412. A quota violation returns 413 and is charged against the original owner.
- `POST /api/workspaces/:id/files/presign` accepts `{path,confirmed:true}` for a user-confirmed five-minute GET link. Received folders reject this operation. A public URL for an internal S3 endpoint is not implied.
- `GET` and `PUT /api/internal/device-transfer/:ticket` require the designated device bearer token, a live grant, matching owner, direction and size, and a single-use ticket valid for five minutes. File objects are checked against the version at issuance. A batch is limited to 500 files, 10 MiB per file and 50 MiB total. A device-to-device relay uses temporary objects. A cloud-to-device move requires delivery receipts and matching final counts before conditional source removal.

The owner’s disk allowance includes files, skill packages and the published environment. Generated indexes, transient tool output, screenshots and checkpoint data are excluded. A large tool result includes a `readWith` hint for `read_file` on `cloud`. Paths under `.offload/` and `.screenshots/` are private, read-only artifact identifiers unavailable to shell commands.

### Skill directories

- `POST /api/skills/builtin/initialize` returns `{changed}`. The signed-in client calls this idempotent endpoint at startup. It provisions missing first-install packages and upgrades pristine copies. A previously installed package deleted through any file interface stays removed until reset.
- `GET /api/skills` returns `{skills, builtin, custom}`. Each [SkillSummary](../packages/shared/src/skills.ts) points to `.ovo/skills/<id>/SKILL.md` under the caller's default file root. When present, `supportingFileCount` counts all other files in that directory tree. `supportingFiles` previews up to 100 relative paths. The list and detail reads never install or update skills. The registry covers all packages. Only prompt injection is capped at 200 enabled skills.
- `GET /api/skills/:id`, `POST /api/skills` and `PATCH /api/skills/:id` read, create or edit the entry point. Unicode IDs are URL-encoded. The detail includes `etag` and an optional `frontmatterError`. PATCH accepts `If-Match`. The Web editor sends the last ETag and preserves its draft on HTTP 412. Invalid UTF-8 and malformed YAML cannot be overwritten by a structured edit. A write that expands usage beyond the disk allowance returns HTTP 413 and `quota_exceeded`. Use the workspace file endpoints for supporting files, including binary assets.
- `DELETE /api/skills/:id` removes the skill and its supporting files. The editor includes `If-Match` for the entry point. A stale tag returns 412 before removing supporting files. A directory without a root `SKILL.md` returns 404. A failed supporting-file deletion leaves the entry point in place for retry. Earlier deletions may have completed.

## MCP Servers (Personal vs Org Shared separated in UI)
- `GET /api/mcp/servers?scope=personal|<orgId>` → list (never leaks other users' OAuth tokens)
- `POST /api/mcp/servers` → `{ name, url, transport: "http" | "sse", authType: "none" | "bearer" | "oauth", secret?, orgId? }` (runs Pinned-IP SSRF guard!)
- `DELETE /api/mcp/servers/:id` → `{ ok: true }`

## Automations (Personal only — NO org cron)
- `GET /api/automations` → `{ now, heartbeat, dream, crons, webhooks, runs }`. The latest 50 owned automation runs include only `id`, `conversationId`, `title`, `triggerSource`, `status`, `createdAt` and `updatedAt`. Open the linked conversation to read messages.
- `PUT /api/automations/heartbeat` → `HeartbeatConfig`
- `PUT /api/automations/dream` → `DreamConfig`. Use `HH:mm` in the account timezone. Both Dream and heartbeat save schedule changes in the preference transaction.
- `POST /api/automations/crons`, `PATCH /api/automations/crons/:id` and `DELETE /api/automations/crons/:id` change a five-field schedule and its application row atomically. `cancelOnTaskId` matches a personal background task ID or `any`, including completed, failed and cancelled tasks. Disabled jobs have no next run. Renames preserve the thread and different jobs have separate histories.
- Schedule changes and `POST /api/webhooks/:id` return HTTP 503 with `scheduler_unavailable` if the scheduler cannot accept a required write. A successful webhook response includes the persisted `jobId`.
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

### `computer.ts`
- `GET /api/computer`
- `GET /api/computer/commands/:id`
- `GET /ws/computer/terminal`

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
- `GET /api/me/settings`
- `PUT /api/me/settings`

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
- `POST /api/skills/builtin/initialize`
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
- `PUT /api/folders/:id/entry`
- `GET /api/workspaces`
- `POST /api/workspaces`
- `DELETE /api/workspaces/:id`
- `DELETE /api/workspaces/:id/files`
- `GET /api/workspaces/:id/files`
- `GET /api/workspaces/:id/files/content`
- `PUT /api/workspaces/:id/files/content`
- `POST /api/workspaces/:id/files/presign`
- `GET /api/workspaces/:id/files/raw`
- `DELETE /api/workspaces/:id/folders`
- `GET /api/workspaces/:id/folders`
- `PATCH /api/workspaces/:id/folders`
- `POST /api/workspaces/:id/folders`
- `POST /api/workspaces/:id/transfer`

<!-- END GENERATED ROUTES -->
