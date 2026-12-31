# Channel delivery and recovery

Each connected platform maps its conversation ID and connection ID to a specific OvO conversation. Web, personal DMs, group conversations and automations keep separate histories and reply addresses. The invoker determines which user is performing the operation. Receiving a message from a phone or desktop does not authorize that device as a computer.

## Processing an event

1. A replica holds the renewable [channel leadership lease](../apps/server/src/channels/leader-lease.ts) in Redis. It runs the adapters and subscribes to channel commands. A distinct token identifies each term. Loss of the token or local lease deadline stops the adapters. A standby can take over without a dedicated PostgreSQL session.
2. The [inbox](../apps/server/src/channels/inbox.ts) computes a stable identity from the connection, channel type, external chat and message or interaction ID. Duplicate receipts do not enqueue the operation again. The event and a snapshot of its authority are encrypted in PostgreSQL. Acknowledging receipt and finishing the task are separate steps.
3. PostgreSQL row locks and sequence checks keep one conversation ordered while other conversations run concurrently. The worker verifies the account, sender link, organization membership and conversation binding before dispatch. Redis wakeups reduce latency. A periodic scan picks up work after a missed wakeup.
4. A linked user's request can create a run. Unlinked group messages can provide untrusted context but cannot invoke private tools, read personal memory or decide approvals. The run keeps its originating receipt across approval continuation. Only the designated user can approve in Web. IM receives a notice without tool arguments, keys or approval controls.
5. A completed run stores its own sanitized reply. The worker checks the destination again before sending. A delivery timeout may mean the remote platform already accepted the message. The system records uncertain outcomes for review and avoids an automatic duplicate.

## Recovery rules

| State | After a worker stops |
| --- | --- |
| `queued` | A new worker can claim the event after earlier work in its conversation finishes |
| `dispatching` or `sending` | A side effect may already have happened. Stalled claims without a live run become `uncertain` |
| `running` | The run or its signed approval continuation owns execution. A detached restart must not blindly rerun the message |
| `reply` | An authorized worker may claim this prepared reply once |
| `done`, `cancelled`, `uncertain` | Stored payloads are cleared. Terminal receipts are retained for a limited deduplication period |

An invalid event or mismatched binding cannot block a later event indefinitely. A transient database failure rolls back the claim. Old credentials cannot overwrite a new adapter cursor. On a new outbound request, the caller, current chat and bot must match. A group target requires recent activity by that user in the same conversation as well as current organization membership. This check uses observed activity and account bindings. It does not query the platform for a live group roster.

## Verification

Run `npm run build:packages` then `node --import tsx e2e/channel-inbox.mjs`. The test uses a local Docker engine, a locally available `pgvector/pgvector:1.0.0-pg19` image and an isolated `redis-server` Unix socket. It simulates competing replicas, duplicate receipt, two independent chats, revoked membership, credential rotation, malformed messages and an interrupted handoff. No external IM message is sent.
