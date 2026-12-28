# OpenSandbox (`sandbox.helloovo.com`)

Generic, pluggable OpenSandbox deployment bundle usable on either a home Linux PC (zero router port-forwards) or a dedicated cloud VPS. Moving to a new VPS later requires only running this exact bundle there and updating the Tunnel/DNS or `OVO_OPENSANDBOX_DOMAIN` — no `helloovo` code changes needed.

When the sandbox host is powered off or unreachable, `helloovo` probes `/health` with a 2-second timeout, trips its 20-second circuit breaker, and degrades cloud `exec` cleanly to `sandbox_offline` before asking for HITL approval.

## 4-Layer Protection Summary

1. **Ingress**: Control plane binds strictly to `127.0.0.1:8090` (never `0.0.0.0`). Expose externally only via `cloudflared` (`--profile tunnel`) protected by `OPENSANDBOX_SERVER_API_KEY` and (recommended) **Cloudflare Zero Trust Access Service Token**.
2. **Egress (`dns+nft` sidecar + optional `lock-egress.sh`)**: `helloovo` passes a strict `networkPolicy` denying `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` (CGNAT/Tailscale), `169.254.0.0/16` (cloud metadata), `fc00::/7`, `fe80::/10`, and outbound SMTP ports `25/465/587`. OpenSandbox's `dns+nft` egress sidecar enforces these inside each sandbox's network namespace. For belt-and-suspenders host protection on a custom bridge, you can also run `sudo ./lock-egress.sh`.
3. **Container escape**: Sandbox containers drop `AUDIT_WRITE`, `MKNOD`, `NET_ADMIN`, `NET_RAW`, `SYS_ADMIN`, `SYS_MODULE`, `SYS_PTRACE`, `SYS_TIME`, and `SYS_TTY_CONFIG`, enforce `no_new_privileges = true`, disable arbitrary host bind mounts (`allowed_host_paths`), and never mount `docker.sock`.
4. **Resource caps**: Configurable `OVO_OPENSANDBOX_CPU` (default `1`), `OVO_OPENSANDBOX_MEMORY` (default `1Gi`), `pids_limit = 256`, `timeoutSeconds = 600`, paired `kill()` + `close()`, and low `OVO_OPENSANDBOX_MAX_ACTIVE`.

## Quick Start

```bash
mkdir -p ~/.helloovo-opensandbox
cp deploy/opensandbox/docker-compose.yml deploy/opensandbox/config.toml.example deploy/opensandbox/.env.example ~/.helloovo-opensandbox/
cd ~/.helloovo-opensandbox
mv config.toml.example config.toml
mv .env.example .env
# Edit .env and set OPENSANDBOX_SERVER_API_KEY (and CLOUDFLARED_TOKEN for tunnel mode)
docker compose --profile tunnel up -d
```

On the `helloovo` server (`/opt/helloovo/.env`):

```env
OVO_OPENSANDBOX_DOMAIN=https://sandbox.helloovo.com
OVO_OPENSANDBOX_API_KEY=<same-key>
OVO_OPENSANDBOX_IMAGE=ghcr.io/zpoteiti/helloovo-sandbox:latest
OVO_OPENSANDBOX_USE_SERVER_PROXY=true
OVO_OPENSANDBOX_CPU=1
OVO_OPENSANDBOX_MEMORY=1Gi
OVO_OPENSANDBOX_MAX_ACTIVE=2
OVO_OPENSANDBOX_TIMEOUT_SECONDS=600
# Optional (if protected by Cloudflare Access Service Token):
# OVO_OPENSANDBOX_CF_ACCESS_CLIENT_ID=<client-id>
# OVO_OPENSANDBOX_CF_ACCESS_CLIENT_SECRET=<client-secret>
```
