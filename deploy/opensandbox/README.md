# OpenSandbox (`sandbox.helloovo.com`)

Hardened, pluggable OpenSandbox deployment bundle usable on either a home Linux PC (with zero router port-forwards) or a dedicated cloud VPS. When this machine is powered off or booted into another OS, `helloovo` automatically probes with a 2-second timeout, trips its 20-second circuit breaker, and degrades cloud `exec` cleanly to `sandbox_offline` before asking for HITL approval.

## 4-Layer Protection Summary

1. **Ingress**: Control plane binds strictly to `127.0.0.1:8090` (never `0.0.0.0`). Expose outward **only** via `cloudflared` outbound Tunnel (`sandbox.helloovo.com`) protected by **Cloudflare Zero Trust Access Service Token** + `OVO_OPENSANDBOX_API_KEY`. Zero router ports opened.
2. **Egress (protects home routers & LAN)**: Run `sudo ./lock-egress.sh` after `docker compose up -d`. It installs idempotent `DOCKER-USER` iptables/ip6tables rules on `br-ovosandbox` blocking `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` (home router admin UI & LAN devices), `100.64.0.0/10` (Tailscale/CGNAT), `169.254.0.0/16` (cloud metadata), `fc00::/7`, `fe80::/10`, and outbound SMTP ports `25/465/587`.
3. **Container escape**: Sandbox containers created by OpenSandbox run non-root with `no-new-privileges`, dropped capabilities, and no `docker.sock`. For public multi-tenant SaaS, switch the Docker runtime to **gVisor (`runsc`)** (or Firecracker on KVM hosts).
4. **Resource caps**: Mandatory `timeoutSeconds: 600` (never `null`), paired `kill()` + `close()`, `pids_limit: 128`, CPU/RAM limits, and low `OVO_OPENSANDBOX_MAX_ACTIVE`.

## Quick Start

```bash
cd deploy/opensandbox
cp .env.example .env
# Edit .env and set OVO_OPENSANDBOX_API_KEY (openssl rand -hex 32)
chmod +x lock-egress.sh
docker compose up -d
sudo ./lock-egress.sh
```

Then configure `cloudflared` using `cloudflared-config.example.yml` so `sandbox.helloovo.com` points to `http://127.0.0.1:8090`, lock the hostname behind Cloudflare Access (Service Token), and set these on your `helloovo` server (`aliyun-ph` `/opt/helloovo/.env`):

```env
OVO_OPENSANDBOX_DOMAIN=https://sandbox.helloovo.com
OVO_OPENSANDBOX_API_KEY=<same-key>
OVO_OPENSANDBOX_MAX_ACTIVE=2
OVO_OPENSANDBOX_TIMEOUT_SECONDS=600
```

When moving OpenSandbox from your home PC to a dedicated VPS later, run the exact same folder there and repoint the Tunnel/DNS — no `helloovo` code changes needed.

## Teardown / Persist Firewall

- Remove firewall rules: `sudo ./lock-egress.sh --remove`
- Persist `DOCKER-USER` across reboots with `netfilter-persistent save` (or run `lock-egress.sh` from a systemd unit `After=docker.service`).
- Verify `lock-egress.sh` blocks LAN access by running a temporary container attached to `helloovo-sandbox-egress` and confirming `curl --max-time 2 http://192.168.1.1` times out while public HTTPS works.
