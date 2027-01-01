# helloovo Architecture

The [product model](PRODUCT.md) defines the direction for Cloud and self-hosting. **1 Agent + 1 Cloud Computer + N Client Computers** describes one person's assistant, its default managed computer and any authorized machines. Self-hosters can omit cloud compute. The [computer guide](USER_COMPUTER.md) covers device selection, concurrent tasks, folder sharing and recovery.

**Accepted design.** One user owns one home directory. The file browser, cloud file tools and new shells start at `/home/ovo`. Projects are ordinary folders. A folder grant follows its source independently of the recipient's path. The [home migration](USER_COMPUTER.md#主目录迁移约定) preserves ownership, files and existing grants. Workspace IDs still identify storage and authorization boundaries.

The [deployment guide](../README.md#self-hosting) covers a new installation. Read [upgrading](UPGRADING.md) before changing database images. The [repository guidelines](../AGENTS.md) list code boundaries and deliberate product cuts.

## 1. Services and dependencies

- A stateless Node.js API runs the agent loop and coordinates background work. Add replicas behind a load balancer with shared PostgreSQL, Redis, object storage and encryption keys. The browser reconnects by event cursor or terminal byte offset.
- PostgreSQL stores user and organization records, messages, inbox state, jobs, file permissions and environment versions. Redis coordinates short leases, cross-replica events, input ownership and usage counters. S3-compatible storage holds files, archive caches and encrypted user-environment blocks.
- The default [Compose stack](../deploy/docker-compose.yml) includes RustFS. An external object store works through the same storage interface. The optional [OpenSandbox deployment](../deploy/opensandbox/README.md) is a separate node pool. A self-hosted installation can omit cloud execution and use paired devices.

### Package baselines

| Concern | Choice | Notes |
| --- | --- | --- |
| Runtime | Node.js 26 LTS, TypeScript 7 | Source builds also support Node 24.15+ on the 24.x line. The bundled daemon runs on Node 24+. The Docker build installs server runtime dependencies separately |
| HTTP and sockets | Hono 5, Node server adapter, ws | REST, resumable SSE, device and terminal WebSockets |
| Authentication | Better Auth 1.7 | Email, optional Google sign-in, organization membership and API authentication |
| Database and queue | PostgreSQL 19, pgvector, Drizzle ORM, pg-boss 12 | Application replicas serialize incremental migrations |
| Agent runtime | AI SDK 7 | Explicit Anthropic, OpenAI, Google and OpenAI-compatible providers |
| Observability | Langfuse 6 and OpenTelemetry | User consent, per-run context and key redaction. Keep peer versions compatible |
| Execution | OpenSandbox 1.3.2 | CPU, memory, optional writable disk quotas, paused instances and execd PTYs |
| Desktop | Electron 45 | The daemon is bundled with the shell. The OS keyring uses the asynchronous safeStorage API |
| Document handling | Native model PDF support or guest Python | The standard guest includes pandas, openpyxl, python-docx and pypdf |
| Model catalog | LiteLLM catalog and explicit overrides | Custom endpoints require their own pricing |

### Monorepo Layout
```text
helloovo/
├── apps/
│   ├── server/          # Hono API, Better Auth, AI SDK 7 engine, MCP Hub, Reverse MCP-over-WSS, pg-boss, Langfuse OTel
│   ├── web/             # React 19 + Vite + Tailwind 4
│   ├── daemon/          # Thin TS device connector (WSS + TOFU + Reverse MCP + safe fs/exec + mcp.json + plugin slots)
│   └── desktop/         # Thin GUI shell (Win .exe / Linux .AppImage,.deb / macOS .dmg): wraps daemon + Co-Browser + Duplex Voice UI
├── packages/
│   ├── shared/          # Shared Zod schemas, enums, error codes
│   └── mcp-ws-transport/# Reverse MCP-over-WSS transport (server + daemon)
└── deploy/
    └── docker-compose.yml  # app, postgres, redis, s3 and optional search
```

---

## 2. Identity, channels and execution

### Responsibility and ownership

| Concept | Responsibility |
| --- | --- |
| Agent | Keeps the user's identity, tasks and preferences independent of machine availability. |
| Channel | Identifies the caller, audience, conversation and reply destination. A desktop app can separately pair its machine as a device. |
| Cloud Computer | A built-in execution target with a stable user identity and replaceable runtime. Compatible private tasks can share a running instance. Group and restricted tasks stay isolated. |
| Client Computer | A machine registered by its owner through the desktop app or daemon. Selection depends on the caller's grants, the requested capability and availability. Never redirect an approved command silently. |
| Shared folder | The owner grants access to a directory. Recipients choose their own location for it. Source ownership, storage charges and permissions follow the directory independently of local names. |

### Session boundaries

- A user owns a single assistant identity. The main conversation is the default entry point. `/new` moves the topic boundary and guided `/compact` summarizes earlier messages. Channel, approval and task records preserve their individual audiences and permissions.
- Each file is charged to its owner. Today the default drive is private, and `resource_shares` can grant access to individual folders or additional drives. Grants exclude the owner's personal environment. Compatible private sessions reuse a computer by user, permission mode and authorized mounts.
- **NO "Switch Organization" dropdown**: a user has **one persistent OvO main brain** (`conversations.kind = 'main'`). Resources (`devices`, `provider_credentials`, `workspaces`, `mcp_servers`) are **automatically unioned** across `Me` + **all joined organizations** via `resource_shares`.
- Only **IM group chats / org bots** (`channel_conversation_bindings`) bind to a fixed `org_id`.
- `conversations.kind`:
  - `main`: single unified personal thread (no multi-session list, no auto session title, no chat heatmap).
  - `side_quest`: `/btw` thread with independent lease lock, read-only copy of last N turns, **never writes back** to `main`.
  - `automation`: ephemeral run threads for Heartbeat / Cron / Dream — **collapsed under Automations** (with unread green dot and independent permission mode); only reaches `main` or IM when the agent calls the `message` tool.
  - `channel_mirror`: external IM DM/group thread; **read-only in Web** (only approval buttons allowed). Group chats forbid personal `MEMORY.md` injection.
- **Removed legacy concepts**: `share_org_models` toggle (all org models shared by default, restricted via Org Groups only), org-level scheduled tasks (personal only), Audit Log UI tab (keep backend `audit_logs` table only), `"主人/Owner"` UI label (show username), `is_platform_admin` / trial pool.

---

## 3. Agent Runtime, Caching, & AI SDK 7 Gotchas

1. The server persists each input and returns the run ID. The background `ToolLoopAgent` records steps in PostgreSQL. The [event bus](../apps/server/src/agent/event-bus.ts) uses a local buffer plus Redis Streams and Pub/Sub. Clients can resume via `GET /api/runs/:runId/stream?after_seq=<n>`.
2. **Concurrency & Crash Safety**:
   - 60s heartbeat lease lock per conversation (`agent_runs.lease_expires_at`).
   - `pending_messages`: queues inputs during active Run (merge consecutive inputs from the same user; **never** merge across different users in group chats); supports edit/revoke/Steer/Interrupt.
   - New message while `waiting_approval`: auto-cancel dangling `pending_approvals` and append synthetic `tool_result` to close the `tool_call` cleanly before starting the new Run.
   - The reaper marks expired runs as interrupted and records uncertain outcomes for verification. Already committed workspace files survive instance loss. Never blindly replay non-idempotent commands or writes.
3. **Prompt Cache Discipline**:
   - **Top-level `tools` array is 100% frozen** per session. All external/device MCP tools route through `tool_search` + `call_tool` (appending schemas into `messages` tail only).
   - **`call_tool` pre-unwrapping & no forced search**: unwrap real `tool_name`, `ovo_target_device`, and stripped `arguments` **before** `PermissionEngine`, schema validation, HITL cards, and audit logs. If the model already knows an authorized tool name, execute directly without forcing `tool_search`.
   - Service-scoped deduplication (`github__create_issue`) keeps the tool schema static. Computer commands and file tools require `ovo_target_device`. Only `"cloud"` selects cloud execution. Transfers require both `src_device` and `dst_device`. Pairing and renaming still reserve `server`, `cloud` and `sandbox`. MCP discovery and qualified calls may omit a device filter.
   - **Compaction**: **manual `/compact` ONLY** (NO idle warm-cache auto-compaction).
   - Large tool outputs are offloaded under `/home/ovo/.offload/` in object storage. Paginated `read_file` is exempt.
4. **Cross-Provider `MessageNormalizer` (~60–80 LOC, Phase 1 required!)**:
   - Verified AI SDK 7 gaps: `@ai-sdk/openai-compatible` stringifies multimodal tool results, and replaying foreign/unsigned `reasoning` blocks across providers triggers HTTP 400 errors.
   - In `prepareStep`, normalize reasoning blocks and tool call IDs across providers. For Chat Completions, move tool images to a trailing user block. For text-only models, reference `/home/ovo/attachments/`. Omit unspecified `reasoning_effort` and keep reasoning content out of IM replies.
5. **Observability & Billing**:
   - Record usage **solely in `onStepFinish`** to Postgres `usage_ledger` (never double-count with `onFinish`).
   - Propagate **real tool exit/error status** to Langfuse (never mask errors as `success`).
   - Sync LiteLLM pricing so `cost_usd` and Langfuse `totalCost` are accurate.
6. **Proactive `message` Tool**:
   - `NO_ACTION` / `no_reply` stops Heartbeat/Cron silently.
   - Sending to external IM returns success/failure tool result **and** appends the outbound message to the target IM conversation history (prevents proactive-message amnesia).
7. **Native Search**: SearXNG enabled by a configured URL + strict 4s/5s upstream timeouts (disable `yandex`, `brave`, `wikidata`) + 8s client timeout.
8. **Computer lifecycle.** [Managed computers](../apps/server/src/agent/managed-sandbox.ts) share leases across compatible private conversations. Redis coordinates boot, per-node reservations, idle checks and exclusive teardown. [Environment checkpoints](../apps/server/src/agent/computer-home.ts) survive loss of a compute node. A paused Docker instance retains memory and counts against capacity. [Operational details](USER_COMPUTER.md) cover quota, recovery and credential boundaries.
9. **Tool routing.** Computer tools require an explicit target. Only `cloud` selects the built-in computer. Owner and device IDs are bound before policy checks and checked again during dispatch. Approval continuations and normal turns share the [background executor](../apps/server/src/agent/background-exec.ts).
10. **Settings.** The virtual file and Web editor share [one settings service](../apps/server/src/settings/service.ts). Version mismatches produce a conflict. Provider keys are separate secure inputs. Approved changes are bound to the validated patch, provider scope and revision.


---

## 4. Auth, Security & Onboarding

- **Authentication** uses Better Auth with email and password, email verification codes, password resets, magic links and optional Google OAuth. Set `OVO_EMAIL_FROM` to a verified sender address.
- **Registration controls** include optional Cloudflare Turnstile checks on [selected authentication routes](../apps/server/src/auth/middleware.ts) and `OVO_SIGNUP_INVITE_CODE` for invite-only registration.
- **Compliance pages**: `/privacy` and `/terms` before public OAuth verification.
- **Onboarding**:
  - Post-signup 2-step `/setup` wizard: join an org or add a first model.
  - First-open OvO greeting + optional Soul HITL popup + prompt-like default empty `MEMORY.md` inviting OvO to ask about the user + builtin nudge for Gmail/Composio/Notion (both fake and real messages enter context).
- **Hard security invariants**:
  - `undici` Pinned-IP Agent (`isIPv4MappedAddress()` unwrap + `range() === 'unicast'` + single-IP lookup fix + `maxRedirections: 0`) on all outbound `web_fetch`, MCP, webhook, and saved model `base_url` calls.
  - **NO `?token=` on WebSocket URLs** — `Authorization` header or first-frame handshake only; Ed25519 TOFU server fingerprint pinning.
  - **Device `exec`**: strict `SAFE_ENV_WHITELIST` (`PATH`, `HOME`, `USER`, `LANG`, `TERM`, `TMPDIR`) + `realpath` workspace containment for `fs` + local high-risk confirmation floor. **No OS sandbox wrapper** (`bwrap`/`sandbox-exec`).
  - **NO unauthenticated local proxy** (`web-proxy.ts`) and **NO Chrome Cookie decryption** (`cookie-import.ts`).
  - 4-layer cloud `PermissionEngine` (`deny > ask > allow`; `Base → ManagedPolicy → SavedApprovals → Unattended`) + static shell subcommand scanner (`eval`, `$(...)`, `sh -c`) + persistent `pending_approvals` bound to `required_approver_user_id` + IM approval cards.
  - **Zero hardcoded domains**: `OVO_PUBLIC_BASE_URL` / `OVO_DESKTOP_SERVER_URL` injected everywhere (dynamic deep links).
  - **Coding CLI delegation**: plain `exec` + built-in `SKILL.md` (e.g., `opencode run`, `claude -p`, `codex`) — **NO `acp` adapter, NO default `--archived` flag**.

---

## 5. Models, IM Channels, Automations & UI/UX

- **Models & Capability Isolation**:
  - `provider_credentials` and `model_endpoints` use separate `chat` and `voice_realtime` capabilities.
  - Org admin key isolation: a `voice_realtime` key must never unlock `chat` LLMs.
  - Settings & Org Models show **separate collapsible sections per capability** (all collapsed by default, NO cryptic `Capabilities` pills, NO forced default model dropdown on non-chat sections, pure connectivity-only `Test Connection` that never clears/saves, custom models grouped by provider label).
  - **3-tier `ModelPicker`** (`Personal / Org → Provider → Model`, search + favorites + capability filter), reused across Chat, Automations, and Duplex Voice.
  - Cross-channel `last_used_model` persistence (Web → WeChat → Discord DM → Automation defaults).
- **MCP Separation**: Personal MCP on MCP page; Org Shared MCP inside Organizations page; device-local `mcp.json` (Streamable HTTP with server-relayed OAuth) discovered via the same frozen `tool_search` / `call_tool` pipeline.
- **IM Channels (5 platforms: WeChat iLink, WeCom, Slack Socket Mode, Telegram, Discord)**:
  - Unified `/` command parity across Web & IM; `/models` progressive drill-down (auto-skip tier when only 1 source or 1 provider); Telegram/Discord native buttons/dropdowns; per-invoker model scope in group chats.
  - Group messages share group history. The [channel ingress](../apps/server/src/channels/ingress.ts) checks mentions and linked identities. Unlinked speakers may contribute context without starting a run. Resource permissions depend on the actual invoker. IM approval notices point to the Web UI.
- **Self-management** uses the virtual settings file for preferences and provider changes. Separate operations handle MCP authorization, organization membership and directory grants. Secrets use private Web inputs. Approval requests identify the affected owner or organization.
- **Web UI & Layout**:
  - Claude-style serif reading typography (Plan A, no font toggle), dark default + browser language auto-detect (EN default, language/theme in Settings).
  - Single-column zero-jump sidebar: Octopus logo → main chat; **日常** (`Devices`, `My computer`, `Automations`; `Memory` inside Settings); **平台与链接** (`MCP & Skills`, `Organizations`, `Usage`); default-collapsed **渠道消息**, **支线问答 (`/btw`)** and **子智能体**.
  - Composer bottom bar: Attach + 3-tier `ModelPicker` + per-message Permission Mode + context usage ring + Send↔Stop toggle; placeholder `Message OvO, / for more commands`; `/` autocomplete dropdown.
  - `WorkTraceCard` rendered **above** error banner on failed turns; intermediate text visible alongside collapsible Thinking (`已思考` / `思考中`), synced to IM.
  - User message timestamps + user/agent-settable timezone.
  - **Automations**: Heartbeat = single big prompt + interval picker (`off / 30m / 1h / 2h / 6h`, no name field); Dream = built-in daily toggle + time picker + model selector (no raw cron / prompt / permission mode).
  - **My computer** opens at `~`. Its [personal directory view](../apps/web/src/components/workspace/homePaths.ts) presents the managed skills at `~/.ovo/skills` and opens the settings editor from `~/.ovo/settings.json`. The shell uses the same relative paths under `/home/ovo`. The settings editor remains a protected virtual file. **MCP & Skills** opens on the skill catalog. Each installed package links to its own folder.
  - The file manager provides directory navigation, [folder sharing](FOLDER_SHARING.md), file preview, editing and one disk meter. Files, skills and the latest saved private environment share the same 2 GiB default limit.
  - **Chat** hosts a resizable [side panel](../apps/web/src/components/computer/ComputerPanel.tsx) for multiple independent terminal sessions, files, skill details, background tasks and the desktop Co-Browser. Overview also shows the current conversation’s working plan.
  - **Automations** separates heartbeat, schedules and webhook management from links to past run conversations. See `/automations?tab=history`.
  - **Usage**: token/cost heatmap (members can inspect usage).

---

## 6. Device pairing and desktop collaboration

- **Tailscale-style Add Device Page**:
  - **Linux Headless CLI** (`apps/daemon`): one-line `curl ... | bash` (`install.sh`, Node 24+) + 10-min one-time pairing code (refresh button) + copyable Server URL.
  - **Desktop GUI** (`apps/desktop`): OS-auto-detected download linking GitHub Releases (Windows `.exe`, Linux `.AppImage`/`.deb` with safe `executableName`, macOS `.dmg`).
- The desktop app connects a paired daemon and provides an isolated Co-Browser for collaboration. Device access remains subject to the device owner's grants and approval rules.
- **Co-Browser (inside `apps/desktop`)**: Electron **`WebContentsView`** with isolated persistent partition **`persist:ovo-cobrowser`** (completely separate from the user's Chrome/YouTube window — zero mouse/focus hijacking). Driven in the main process via **`webContents.debugger` (CDP 1.3)** wrapped by a thin ~250–350 LOC MCP bridge: manual open/close/dock, click-element comment picker, user takeover for CAPTCHA/2FA/visa payment then handback. **Zero** global `--remote-debugging-port` exposure, **zero** `cookie-import.ts`. (Optional external Chrome attach via `chrome-devtools-mcp --autoConnect` can be added later.)
- Duplex voice uses ephemeral tokens for direct client connections to realtime providers. Pairing a device grants no general-purpose native desktop control.

---

## 7. Operation and verification

[Channel delivery](CHANNEL_DELIVERY.md) describes inbox retention, reauthorization and leadership. A leader holds a renewable Redis lease. PostgreSQL transactions claim messages independently of the number of replicas. Stalled operations with an uncertain external effect are not automatically replayed.

The [CI workflow](../.github/workflows/ci.yml) runs the service-free gate, guest script checks and `npm run test:integration`. Integration tests for [channel handoff](../e2e/channel-inbox.mjs), [computer leases](../e2e/computer-leases.mjs), [file sharing](../e2e/folder-sharing.mjs) and [agent settings](../e2e/agent-settings.mjs) use private test services. Keep live credentials and deployment inventories outside the repository.
