# helloovo Architecture & Product Specification

> Product / Repo: **helloovo** (`https://github.com/Zpoteiti/helloovo`, MIT) — Open-source Managed Agents platform  
> AI persona: **OvO** · Slogan: *"Merging all input boxes into one…"*  
> Managed Agents framing: decoupled **Session** (durable Postgres state) + **Harness** (stateless Node 24 loop) + **Sandbox** (optional pluggable OpenSandbox / remote device Hands) + **Events** (SSE cursor stream) + **Credential Vault** (secrets never enter sandboxes).  
> Naming rule: Zero version branding (`v2`/`v3`) in code, UI, env vars (`OVO_*`), or docs.  
> Status: Finalized baseline (2026-12-25) — legacy `OpenOctopus` archived, `app.helloovo.com` & `dev.helloovo.com` torn down.

---

## 1. Core Principles & Stack (Zero Reinvention)

- **100% Full-Stack TypeScript (ESM, Node 24 LTS "Krypton")**: single language across server, web, daemon, desktop shell, and shared Zod contracts.
- **Stateless `app` Control Plane**: all durable state lives in PostgreSQL 17 (`pgvector`) + S3-compatible object storage (Cloudflare R2 in prod/SaaS, optional local RustFS/MinIO profile, or local dir for dev).
- **Minimal Self-Hosted Compose = 2 Required Containers**: `postgres` + `app`. Heavy runtimes are optional Docker profiles:
  - `--profile sandbox`: **OpenSandbox** (`@alibaba-group/opensandbox`, v1.3.x) — pluggable via `SandboxProvider`; when `OVO_OPENSANDBOX_DOMAIN` is unset, cloud `execute` is gracefully disabled.
  - `--profile s3`: local RustFS/MinIO (skip when using Cloudflare R2 / S3).
  - `--profile redis`: `Redis Pub/Sub` + short-lived Stream ring buffer (only needed for multi-replica SaaS).
  - `--profile cobrowser`: optional cloud Steel Browser (behind proxy auth).
  - `--profile untrusted-mcp`: optional container isolation (e.g., ToolHive) for untrusted stdio MCP.
- **Horizontal Scaling (TS equivalent of Python workers)**: `app` runs as stateless Node 24 async I/O replicas behind a load balancer; background work (cron, heartbeat, dream, webhooks, approval resume, reaper) runs via **`pg-boss` v12** (`SKIP LOCKED`) workers sharing the same Postgres DB (no separate queue container). Large WSS payloads (> 1 MiB) bypass Redis via presigned S3/R2 URLs.

### Verified Package Baselines (2026-12)
| Concern | Choice | Notes |
| --- | --- | --- |
| Runtime | Node.js **24 LTS** | Required in Docker, `daemon`, and `install.sh` |
| HTTP / WS | **Hono** | Lightweight, Web Standard streams |
| Auth / Org / PAT | **`better-auth` `>= 1.7.32`** (pin stable `1.7.x`, NOT beta) | Includes critical 2026 security fixes (Magic Link/OAuth namespace isolation, Electron 2FA/secret fixes). Email+password, email verification code, forgot/reset password, Magic Link, Google/Discord OAuth, `organization`, `apiKey`. Enterprise SAML/SCIM deferred. |
| DB / ORM / Queue | PostgreSQL 17 + `pgvector` + **Drizzle ORM** + **`pg-boss` v12.x** | Single transactional DB for everything |
| Agent Runtime | **Vercel AI SDK 7** (`ToolLoopAgent` / `streamText`) | Explicit provider instantiation (`@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/google`, `@ai-sdk/openai-compatible`); NO hidden gateway |
| Observability | **`@langfuse/otel`** + **`@langfuse/vercel-ai-sdk`** + **`@langfuse/tracing`** | `LangfuseSpanProcessor` + `LangfuseVercelAiSdkIntegration` + `propagateAttributes` (user/session/environment). Single Langfuse Cloud JP project (`environment=dev\|prod`). Never expose `Open Langfuse` link to end users. |
| MCP Transport | `@modelcontextprotocol/sdk` + `packages/mcp-ws-transport` (~100 LOC) | Reverse MCP-over-WSS, standard JSON-RPC 2.0 |
| Doc Parsing | `packages/doc-parser` (`exceljs` streaming `WorkbookReader` >= 5 MiB + `unpdf` + `mammoth`) | Pure TS, bounded memory; optional OpenSandbox Python for complex PDF/charts |
| Model Catalog & Pricing | LiteLLM `model_prices_and_context_window.json` (bundled snapshot + 24h refresh) + `model_pricing_overrides` | Drives pricing in `usage_ledger` and context limits; avoids empty cost telemetry |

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
│   ├── mcp-ws-transport/# Reverse MCP-over-WSS transport (server + daemon)
│   └── doc-parser/      # Pure TS streaming Excel/PDF/DOCX parsing
└── deploy/
    └── docker-compose.yml  # 2 required containers (postgres + app) + optional profiles
```

---

## 2. Domain Model: Single Brain, Multi-Org Union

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

1. **Server-Owned Decoupled Run**: `POST /api/conversations/:id/messages` persists input and returns `{ run_id }`; background `ToolLoopAgent` writes step snapshots to Postgres and streams deltas over `EventBus` (in-memory RingBuffer on single node / Redis Stream on multi-replica). Clients subscribe via `GET /api/runs/:runId/stream?after_seq=<n>`.
2. **Concurrency & Crash Safety**:
   - 60s heartbeat lease lock per conversation (`agent_runs.lease_expires_at`).
   - `pending_messages`: queues inputs during active Run (merge consecutive inputs from the same user; **never** merge across different users in group chats); supports edit/revoke/Steer/Interrupt.
   - New message while `waiting_approval`: auto-cancel dangling `pending_approvals` and append synthetic `tool_result` to close the `tool_call` cleanly before starting the new Run.
   - Reaper: **never** blindly retries non-idempotent `exec`/write calls after restart — mark `interrupted`, append synthetic `tool_result` advising state check, and call `sandbox.kill()` (preserving `/workspace`) if a sandbox command was active.
3. **Prompt Cache Discipline**:
   - **Top-level `tools` array is 100% frozen** per session. All external/device MCP tools route through `tool_search` + `call_tool` (appending schemas into `messages` tail only).
   - **`call_tool` pre-unwrapping & no forced search**: unwrap real `tool_name`, `ovo_target_device`, and stripped `arguments` **before** `PermissionEngine`, schema validation, HITL cards, and audit logs. If the model already knows an authorized tool name, execute directly without forcing `tool_search`.
   - Service-scoped deduplication (`github__create_issue`, never per-device explosion); static `ovo_target_device: { type: "string" }` (never dynamic online-device `enum`); reserve `server` / `cloud` / `sandbox` (reject on device pairing/rename).
   - **Compaction**: **manual `/compact` ONLY** (NO idle warm-cache auto-compaction).
   - **Output offloading**: threshold **32–64 KiB** (NOT 8 KiB) to `/workspace/.offload/<tool_call_id>.txt`, exempting paginated `read_file`.
4. **Cross-Provider `MessageNormalizer` (~60–80 LOC, Phase 1 required!)**:
   - Verified AI SDK 7 gaps: `@ai-sdk/openai-compatible` stringifies multimodal tool results, and replaying foreign/unsigned `reasoning` blocks across providers triggers HTTP 400 errors.
   - Pure function run in `prepareStep`: (a) strip/convert foreign or unsigned `reasoning` blocks on provider switch; (b) normalize `toolCallId` format; (c) split `tool` image parts into `tool` text placeholder + trailing `user` image block on Chat Completions endpoints; (d) degrade images to `/workspace/attachments/` + text note on non-VLM models; (e) omit `reasoning_effort` when unspecified (e.g., IM channels) and never leak `<think>`/`reasoning_content` to IM.
5. **Observability & Billing**:
   - Record usage **solely in `onStepFinish`** to Postgres `usage_ledger` (never double-count with `onFinish`).
   - Propagate **real tool exit/error status** to Langfuse (never mask errors as `success`).
   - Sync LiteLLM pricing so `cost_usd` and Langfuse `totalCost` are accurate.
6. **Proactive `message` Tool**:
   - `NO_ACTION` / `no_reply` stops Heartbeat/Cron silently.
   - Sending to external IM returns success/failure tool result **and** appends the outbound message to the target IM conversation history (prevents proactive-message amnesia).
7. **Native Search**: SearXNG behind an on/off toggle + configurable URL + strict 4s/5s upstream timeouts (disable `yandex`, `brave`, `wikidata`) + 8s client timeout.
8. **Pluggable OpenSandbox Rules** (when enabled): ephemeral container — **only `/workspace` persists**; explicit `timeoutSeconds: 600` (never `null`); `renew(600)` per tool call; paired `kill() + close()`; single read-write lease per workspace (viewer = read-only, no `syncOut`); immediate `evict_workspace()` on share revoke; egress firewall allowing public internet while blocking RFC1918/loopback/link-local/`100.64.0.0/10`/`169.254.169.254`; SHA256-pinned images, CPU/RAM/PID/disk limits, LRU pool eviction.

---

## 4. Auth, Security & Onboarding

- **Auth flows** (Better Auth `>= 1.7.32`): Email+password + email verification code + forgot/reset password (via Resend `OpenOctopus <hello@mail.helloovo.com>`), Magic Link, Google/Discord OAuth, PAT.
- **Bot & beta protection**: optional fail-closed **Cloudflare Turnstile** on public `register/send-code`, `register`, `forgot-password`; **`OVO_SIGNUP_INVITE_CODE`** for `dev.helloovo.com`.
- **Compliance pages**: `/privacy` and `/terms` before public OAuth verification.
- **Onboarding**:
  - Post-signup 2-step `/setup` wizard: join an org or add a first model.
  - First-open OvO greeting + optional Soul HITL popup + prompt-like default empty `MEMORY.md` inviting OvO to ask about the user + builtin nudge for Gmail/Composio/Notion (both fake and real messages enter context).
- **Hard security invariants**:
  - `undici` Pinned-IP Agent (`isIPv4MappedAddress()` unwrap + `range() === 'unicast'` + single-IP lookup fix + `maxRedirections: 0`) on all outbound `web_fetch`, MCP, webhook, and saved model `base_url` calls.
  - **NO `?token=` on WebSocket URLs** — `Authorization` header or first-frame handshake only; Ed25519 TOFU server fingerprint pinning.
  - **Device `exec`**: strict `SAFE_ENV_WHITELIST` (`PATH`, `HOME`, `USER`, `LANG`, `TERM`, `TMPDIR`) + `realpath` workspace containment for `fs` + local high-risk confirmation floor. **No OS sandbox wrapper** (`bwrap`/`sandbox-exec`).
  - **NO unauthenticated local proxy** (`web-proxy.ts`) and **NO Chrome Cookie decryption** (`cookie-import.ts`).
  - 4-layer cloud `PermissionEngine` (`deny > ask > allow`; `Base → ManagedPolicy → SavedApprovals → Unattended`) + static shell subcommand scanner (`eval`, `$(...)`, `sh -c`) + persistent `pending_approvals` bound to `required_approver_user_id` + `ApprovalChannelAdapter`.
  - **Zero hardcoded domains**: `OVO_PUBLIC_BASE_URL` / `OVO_DESKTOP_SERVER_URL` injected everywhere (dynamic deep links).
  - **Coding CLI delegation**: plain `exec` + built-in `SKILL.md` (e.g., `opencode run`, `claude -p`, `codex`) — **NO `acp` adapter, NO default `--archived` flag**.

---

## 5. Models, IM Channels, Automations & UI/UX

- **Models & Capability Isolation**:
  - `provider_credentials` decoupled from `model_endpoints` with hard capability tags: `chat`, `fast_decision`, `voice_realtime` (**NO server STT-only Voice Step 1, NO server TTS** — OS dictation like `Win+H` covers voice-to-text).
  - Org admin key isolation: a `voice_realtime` key must never unlock `chat` LLMs.
  - Settings & Org Models show **separate collapsible sections per capability** (all collapsed by default, NO cryptic `Capabilities` pills, NO forced default model dropdown on non-chat sections, pure connectivity-only `Test Connection` that never clears/saves, custom models grouped by provider label).
  - **3-tier `ModelPicker`** (`Personal / Org → Provider → Model`, search + favorites + capability filter), reused across Chat, Automations, and Duplex Voice.
  - Cross-channel `last_used_model` persistence (Web → WeChat → Discord DM → Automation defaults).
- **MCP Separation**: Personal MCP on MCP page; Org Shared MCP inside Organizations page; device-local `mcp.json` (StreamableHTTP + loopback OAuth 2.1) discovered via the same frozen `tool_search` / `call_tool` pipeline.
- **IM Channels (5 platforms: WeChat iLink, WeCom, Slack Socket Mode, Telegram, Discord)**:
  - Unified `/` command parity across Web & IM; `/models` progressive drill-down (auto-skip tier when only 1 source or 1 provider); Telegram/Discord native buttons/dropdowns; per-invoker model scope in group chats.
  - Group chat security & UX: identical shared context across invokers (except tool access), `GroupPolicy` (`mention_only` default | `smart_auto` using `fast_decision`), `<untrusted_external_speaker>` wrapping, no auto-invite to strangers (static cooldown text on `@`, optional `/bind` one-time link in DM), session-level toggle for allowing others to trigger personal resources, quote-reply, emoji ack reaction, and visible prior images in group history.
- **Self-Management Tools** (progressive disclosure): configure MCP (device/server/org), configure models (**API key ONLY via HITL popup**, never pasted into chat LLM), join org, share workspace, set user timezone, dynamic deep links.
- **Web UI & Layout**:
  - Claude-style serif reading typography (Plan A, no font toggle), dark default + browser language auto-detect (EN default, language/theme in Settings).
  - Single-column zero-jump sidebar: Octopus logo → main chat; **日常** (`Devices`, `Workspace`, `Automations`; `Memory` inside Settings); **平台与链接** (`MCP & Skills`, `Organizations`, `Usage`); default-collapsed **渠道消息** and **支线问答 (`/btw`)**.
  - Composer bottom bar: Attach + 3-tier `ModelPicker` + per-message Permission Mode + context usage ring + Send↔Stop toggle; placeholder `Message OvO, / for more commands`; `/` autocomplete dropdown.
  - `WorkTraceCard` rendered **above** error banner on failed turns; intermediate text visible alongside collapsible Thinking (`已思考` / `思考中`), synced to IM.
  - User message timestamps + user/agent-settable timezone.
  - **Automations**: Heartbeat = single big prompt + interval picker (`off / 30m / 1h / 2h / 6h`, no name field); Dream = built-in daily toggle + time picker + model selector (no raw cron / prompt / permission mode).
  - **Workspace**: Google Drive-style explorer (drag/drop, right-click, preview, right-side Ask OvO Mini Chat).
  - **Usage**: token/cost heatmap (members can inspect usage).

---

## 6. Four Clients, Add Device & Phase 3 Duplex Control

- **Tailscale-style Add Device Page**:
  - **Linux Headless CLI** (`apps/daemon`): one-line `curl ... | bash` (`install.sh`, Node 24+) + 10-min one-time pairing code (refresh button) + copyable Server URL.
  - **Desktop GUI** (`apps/desktop`): OS-auto-detected download linking GitHub Releases (Windows `.exe`, Linux `.AppImage`/`.deb` with safe `executableName`, macOS `.dmg`).
- **Desktop GUI Role**: Device daemon connector + **Co-Browser** + **Duplex Voice / Skydive UI** (with clear hints/grey-out when no `voice_realtime` or `fast_decision` model is configured). Top-right `Devices` badge opens a popover.
- **Co-Browser (inside `apps/desktop`)**: Electron **`WebContentsView`** with isolated persistent partition **`persist:ovo-cobrowser`** (completely separate from the user's Chrome/YouTube window — zero mouse/focus hijacking). Driven in the main process via **`webContents.debugger` (CDP 1.3)** wrapped by a thin ~250–350 LOC MCP bridge: manual open/close/dock, click-element comment picker, user takeover for CAPTCHA/2FA/visa payment then handback. **Zero** global `--remote-debugging-port` exposure, **zero** `cookie-import.ts`. (Optional external Chrome attach via `chrome-devtools-mcp --autoConnect` can be added later.)
- **Phase 3 Duplex Voice + Native Desktop Control** (NO Voice Step 1, NO server TTS):
  - Optional independent Rust native plugin (`allow_screen` / `allow_input` default OFF), modes `Guide` (default) / `Drive` / `Dry-Run` / `Background`, Changed-Frame Only, password-manager blackout + explicit first-frame consent, `GameGuard`, `fast_decision` EN/ZH risky control hard confirmation floor, human-input instant yield, double-`Esc` kill switch, session duration/cost fuse.
  - Ephemeral Token direct client ↔ OpenAI Realtime / Gemini Live (no server media relay or raw AV storage), slow-brain callback `ask_ovo_brain` to cloud OvO.

---

## 7. Delivery Phases & Existing Infra Reuse

- **Reuse as-is**: `helloovo.com` zone (domain kept; old `app.`/`dev.` Workers, VPC services, placeholder AAAA & redirect/ratelimit rulesets removed; `cloudflared` tunnel `openoctopus-aliyun-ph` and Turnstile `openoctopus-prod` kept), Resend `mail.helloovo.com` DNS (5 records intact) + API key on VPS, Langfuse Cloud JP single project (`OpenOctopus-prod`), GitHub Secrets/GHCR/Docker Hub release patterns.
- **Note**: Cloudflare **R2** is not yet enabled in the Cloudflare Dashboard (returns 403 `[10042]`) — enable it before wiring R2 storage or encrypted `pg_dump` backups.
- **Ops baseline to add**: daily encrypted `pg_dump` → Cloudflare R2 + restore runbook, SHA256-pinned images, fail-fast migrations, security response headers (HSTS/CSP/X-Content-Type-Options/X-Frame-Options), hide `/docs` in prod, `/privacy` & `/terms`.
- **Phase 1 (Core Vertical Slice)**: TS Monorepo, 2-container compose (+ optional `sandbox`/`s3`), Drizzle + Better Auth `>= 1.7.32` + `resource_shares`, AI SDK 7 Decoupled Run + `MessageNormalizer` + frozen tools (`tool_search`/`call_tool`) + `PermissionEngine` + `pending_approvals` + `message` tool + Langfuse OTel + `usage_ledger` (LiteLLM pricing) + `packages/doc-parser` + SearXNG toggle + `apps/daemon` + core Web UI + auth/Turnstile/Resend/invite/onboarding/`/setup`.
- **Phase 2 (Ecosystem & Team Collaboration)**: 5 IM channels (WeChat iLink, WeCom, Slack, TG, Discord) + group rules + `/models` drill-down + `ApprovalChannelAdapter`, `pg-boss` Dream/Heartbeat/Cron/Webhooks, Co-Browser (`chrome-devtools-mcp` / chosen UX), `apps/desktop` GUI shell + Release pipeline, SaaS multi-replica Redis profile + R2/S3 `WorkspaceStorage`, progressive-disclosure self-management tools, optional Anthropic/OpenAI `defer_loading` (≤ 128 tools).
- **Phase 3 (Native Duplex)**: independent Rust Skydive desktop plugin + Ephemeral Token Realtime/Live duplex voice (`ask_ovo_brain`).
