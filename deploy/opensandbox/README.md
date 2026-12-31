# OpenSandbox

The included Compose stack runs on a Linux host with Docker. Set `OVO_OPENSANDBOX_NODES` on the app server to point to the sandbox endpoint. Replace the example hosts with names you control.

## Fast Sandbox nodes

To use an existing [OpenSandbox Fast Sandbox cluster](https://github.com/opensandbox-group/OpenSandbox/tree/release-1.3.2/docs/architecture/fast-sandbox), publish a Firecracker template built from the OvO sandbox image. Wait for the template to succeed, then configure the app replicas with the same node ID and template ID.

```env
OVO_OPENSANDBOX_NODES='[{"id":"fast","domain":"https://api.example.com","templateId":"tpl-example","maxActive":1}]'
OVO_OPENSANDBOX_API_KEY=<server-key>
```

- The template determines the image, CPU, memory and disk. Omit those four node fields. The app uses execd runtime initialization for per-instance variables. A failed template launch never falls back to an unconstrained image on that node.
- Each app replica must be able to reach both the control API and the advertised ingress endpoint, including WebSocket upgrades. Use signed header routing, execd authentication and an egress-enabled pool. Keep `useServerProxy` false for template nodes. Keep control credentials on the server.
- Set `maxActive` to the capacity the pool can serve. OvO can evict idle computers under pressure. While a checkpoint is paused, the provider governs its retention. OvO sets a fresh runtime deadline on resume. Choose the sleep TTL within the provider's retention window.
- Size the artifact store for the root filesystem **including the base image**, guest memory and retained snapshots. Test a full pause until upload completes and wake it after its original runtime deadline. A locally resumable checkpoint can still fail to publish if the store rejects a large single PUT. Check the store's garbage collection policy for unreferenced artifacts and protect live templates and checkpoints.

## Docker nodes

When the sandbox host is powered off or unreachable, `helloovo` probes `/health` with a 2-second timeout, trips its 20-second circuit breaker, and degrades cloud `exec` cleanly to `sandbox_offline` before asking for HITL approval.

### Node boundaries

1. **Ingress**: Control plane binds strictly to `127.0.0.1:8090` (never `0.0.0.0`). Expose externally only via `cloudflared` (`--profile tunnel`) protected by `OPENSANDBOX_SERVER_API_KEY` and (recommended) **Cloudflare Zero Trust Access Service Token**.
2. **Egress (`dns+nft` sidecar + optional `lock-egress.sh`)**: `helloovo` passes a strict `networkPolicy` denying `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` (CGNAT/Tailscale), `169.254.0.0/16` (cloud metadata), `fc00::/7`, `fe80::/10`, and outbound SMTP ports `25/465/587`. OpenSandbox's `dns+nft` egress sidecar enforces these inside each sandbox's network namespace. For belt-and-suspenders host protection on a custom bridge, you can also run `sudo ./lock-egress.sh`.
3. **Container escape**: Sandbox containers drop `AUDIT_WRITE`, `MKNOD`, `NET_ADMIN`, `NET_RAW`, `SYS_ADMIN`, `SYS_MODULE`, `SYS_PTRACE`, `SYS_TIME`, and `SYS_TTY_CONFIG`, enforce `no_new_privileges = true`, disable arbitrary host bind mounts (`allowed_host_paths`), and never mount `docker.sock`.
4. The deployment includes per-node `cpu` (default `1`), `memory` (default `1Gi`), and `maxActive` in `OVO_OPENSANDBOX_NODES`, plus `pids_limit = 256`, `timeoutSeconds = 600`, and paired `kill()` + `close()`.

### Guest image and resource policy

Use the same `release-1.3.2` tags for server, execd and egress. The server application uses the matching OpenSandbox SDK. Deploy the [guest image](../sandbox/Dockerfile) on each compatible node. Linux guests need Python 3, GNU tar, gzip, curl and ordinary file utilities. The guest image supplies a user-level pip and npm prefix under `/home/ovo`. Keep platform credentials in the control plane.

For each Docker entry in `OVO_OPENSANDBOX_NODES`, configure `cpu`, `memory` and `maxActive` for available capacity. A node may also specify `"disk":"6Gi"` for a kernel-enforced per-container writable-layer quota. The limit includes staging and temporary downloads. Leave room for the private home, mounted files and checkpoint staging. It is independent of the user-visible file and home quotas. A small reserve helps the guest start cleanup commands after a full-disk error.

The [OpenSandbox Docker runtime](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.2/server/opensandbox_server/services/docker/container_ops.py) maps this option to Docker's [storage size limit](https://docs.docker.com/reference/cli/docker/container/run/#storage-driver-options-per-container---storage-opt). For overlay2 use XFS with project quota enforcement. Verify the driver and enforcement on a disposable container before enabling it. Unsupported drivers can reject creation. OvO never retries a configured node without its limit. Omitting `disk` leaves local writes subject to the node's storage policy. Configure every public-pool node accordingly. Do not reformat an existing Docker data directory to change the driver.

The default warm period is five minutes. Idle computers with verified saved state can pause for up to three days. [Docker pause](https://docs.docker.com/reference/cli/docker/container/pause/) freezes processes on the same host. Memory and a node slot remain occupied. Under pressure, paused instances are retired before other idle instances. A new node recovers the committed personal environment and current files. Set the sleep period to zero to reclaim resources immediately after the warm period.

Location, network and storage are deployment choices. Isolate untrusted workloads from the API, personal devices and other service networks. The default policy permits public internet access. Apply egress bandwidth and cost limits outside the guest. The app does not meter arbitrary downloads by byte. For high-risk public workloads choose a suitably isolated runtime and verify the installed network policy on the host.

## Replacing a node

Use stable, unique node IDs and the same node list across API replicas. For a planned cutover, let jobs finish and verify that files and environments have been saved. Remove the retired ID from all replicas. An idle binding for an explicitly removed node is discarded under the exclusive Redis teardown guard. The next task restores the latest saved state on an available compatible node. A remaining task lease prevents takeover. A temporary health probe failure alone preserves the binding. Unreachable processes cannot be migrated or terminated by the replacement node.

## Docker quick start

```bash
mkdir -p ~/.helloovo-opensandbox
cp deploy/opensandbox/docker-compose.yml deploy/opensandbox/config.toml.example deploy/opensandbox/.env.example ~/.helloovo-opensandbox/
cd ~/.helloovo-opensandbox
mv config.toml.example config.toml
mv .env.example .env
# Edit .env and set OPENSANDBOX_SERVER_API_KEY (and CLOUDFLARED_TOKEN for tunnel mode)
docker compose --profile tunnel up -d
```

Add the following settings to the app server’s `.env` file.

```env
OVO_OPENSANDBOX_NODES='[{"id":"default","domain":"https://sandbox.example.com","maxActive":2,"cpu":"1","memory":"1Gi","useServerProxy":true}]'
OVO_OPENSANDBOX_API_KEY=<same-key>
# Optional overrides (image defaults to ghcr.io/zpoteiti/helloovo-sandbox:latest):
# OVO_OPENSANDBOX_IMAGE=ghcr.io/zpoteiti/helloovo-sandbox:latest
# OVO_OPENSANDBOX_TIMEOUT_SECONDS=600
# OVO_OPENSANDBOX_WARM_TTL_SECONDS=300
# OVO_OPENSANDBOX_SLEEP_TTL_SECONDS=259200
# OVO_OPENSANDBOX_DAILY_SECONDS=0
# OVO_COMPUTER_DISK_MB=2048
# OVO_PERSIST_COMPUTER_HOME=true
# Optional (if protected by Cloudflare Access Service Token):
# OVO_OPENSANDBOX_CF_ACCESS_CLIENT_ID=<client-id>
# OVO_OPENSANDBOX_CF_ACCESS_CLIENT_SECRET=<client-secret>
```
