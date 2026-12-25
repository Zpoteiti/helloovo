#!/usr/bin/env bash
# Host-side DOCKER-USER firewall for the OpenSandbox egress bridge.
#
# Blocks sandbox containers from reaching:
# - Home routers, LAN devices, and private networks (192.168/16, 10/8, 172.16/12)
# - Loopback, CGNAT/Tailscale (100.64/10), cloud metadata/link-local (169.254/16)
# - IPv6 ULA / link-local (fc00::/7, fe80::/10)
# - Outbound SMTP mail ports (25, 465, 587) to avoid IP blacklisting
#
# Usage:
#   sudo ./lock-egress.sh            # apply rules (idempotent)
#   sudo ./lock-egress.sh --remove   # remove rules

set -euo pipefail

BRIDGE="${SANDBOX_BRIDGE_NAME:-br-ovosandbox}"
CHAIN="OVO_SANDBOX_EGRESS"
INPUT_CHAIN="OVO_SANDBOX_INPUT"
MODE="${1:-apply}"

IPV4_BLOCK_CIDRS=(
  "127.0.0.0/8"
  "10.0.0.0/8"
  "172.16.0.0/12"
  "192.168.0.0/16"
  "100.64.0.0/10"
  "169.254.0.0/16"
)

IPV6_BLOCK_CIDRS=(
  "::/128"
  "::1/128"
  "::ffff:0:0/96"
  "64:ff9b::/96"
  "2002::/16"
  "2001::/32"
  "fc00::/7"
  "fe80::/10"
)

SMTP_PORTS=(25 465 587)

remove_rules() {
  if iptables -C DOCKER-USER -i "$BRIDGE" -j "$CHAIN" 2>/dev/null; then
    iptables -D DOCKER-USER -i "$BRIDGE" -j "$CHAIN"
  fi
  if iptables -C INPUT -i "$BRIDGE" -j "$INPUT_CHAIN" 2>/dev/null; then
    iptables -D INPUT -i "$BRIDGE" -j "$INPUT_CHAIN"
  fi
  if iptables -L "$CHAIN" -n >/dev/null 2>&1; then
    iptables -F "$CHAIN"
    iptables -X "$CHAIN"
  fi
  if iptables -L "$INPUT_CHAIN" -n >/dev/null 2>&1; then
    iptables -F "$INPUT_CHAIN"
    iptables -X "$INPUT_CHAIN"
  fi
  if command -v ip6tables >/dev/null 2>&1; then
    if ip6tables -C DOCKER-USER -i "$BRIDGE" -j "$CHAIN" 2>/dev/null; then
      ip6tables -D DOCKER-USER -i "$BRIDGE" -j "$CHAIN"
    fi
    if ip6tables -C INPUT -i "$BRIDGE" -j "$INPUT_CHAIN" 2>/dev/null; then
      ip6tables -D INPUT -i "$BRIDGE" -j "$INPUT_CHAIN"
    fi
    if ip6tables -L "$CHAIN" -n >/dev/null 2>&1; then
      ip6tables -F "$CHAIN"
      ip6tables -X "$CHAIN"
    fi
    if ip6tables -L "$INPUT_CHAIN" -n >/dev/null 2>&1; then
      ip6tables -F "$INPUT_CHAIN"
      ip6tables -X "$INPUT_CHAIN"
    fi
  fi
}

if [[ "$MODE" == "--remove" ]]; then
  remove_rules
  echo "Removed $CHAIN rules for bridge $BRIDGE."
  exit 0
fi

# Ensure clean idempotent state.
remove_rules

iptables -N "$CHAIN"
# Allow replies to established connections first.
iptables -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
# Hard-block private networks, routers, Tailscale/CGNAT, and cloud metadata.
for cidr in "${IPV4_BLOCK_CIDRS[@]}"; do
  iptables -A "$CHAIN" -d "$cidr" -j DROP
done
# Hard-block outbound SMTP spam ports.
for port in "${SMTP_PORTS[@]}"; do
  iptables -A "$CHAIN" -p tcp --dport "$port" -j DROP
done
# Default return allows public HTTP/HTTPS/DNS/SSH(git).
iptables -A "$CHAIN" -j RETURN
iptables -I DOCKER-USER 1 -i "$BRIDGE" -j "$CHAIN"

# Block sandbox containers from initiating new connections to host-local services on the bridge IP.
iptables -N "$INPUT_CHAIN"
iptables -A "$INPUT_CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A "$INPUT_CHAIN" -j DROP
iptables -I INPUT 1 -i "$BRIDGE" -j "$INPUT_CHAIN"

if command -v ip6tables >/dev/null 2>&1; then
  ip6tables -N "$CHAIN"
  ip6tables -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  for cidr in "${IPV6_BLOCK_CIDRS[@]}"; do
    ip6tables -A "$CHAIN" -d "$cidr" -j DROP
  done
  for port in "${SMTP_PORTS[@]}"; do
    ip6tables -A "$CHAIN" -p tcp --dport "$port" -j DROP
  done
  ip6tables -A "$CHAIN" -j RETURN
  ip6tables -I DOCKER-USER 1 -i "$BRIDGE" -j "$CHAIN"

  ip6tables -N "$INPUT_CHAIN"
  ip6tables -A "$INPUT_CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  ip6tables -A "$INPUT_CHAIN" -j DROP
  ip6tables -I INPUT 1 -i "$BRIDGE" -j "$INPUT_CHAIN"
fi

echo "Applied $CHAIN egress isolation rules on bridge $BRIDGE."
