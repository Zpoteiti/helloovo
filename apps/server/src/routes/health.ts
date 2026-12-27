import { Hono } from "hono";
import { config } from "../config.js";
import { checkDbHealth } from "../db/index.js";
import { checkRedisHealth } from "../infra/redis.js";
import { listConfiguredOAuthProviders } from "../auth/index.js";
import { isSearchEnabled } from "../agent/search.js";

export const healthRoutes = new Hono();

healthRoutes.get("/health", (c) => c.json({ ok: true }));

healthRoutes.get("/ready", async (c) => {
  const [db, redisHealth] = await Promise.all([
    checkDbHealth(),
    checkRedisHealth(),
  ]);
  const ok = db && redisHealth !== false;
  return c.json(
    {
      ok,
      db,
      redis: redisHealth === null ? "disabled" : redisHealth,
      sandbox: config.openSandbox ? "enabled" : "disabled",
      search: isSearchEnabled() ? "enabled" : "disabled",
    },
    ok ? 200 : 503,
  );
});

healthRoutes.get("/api/auth/config", (c) =>
  c.json({
    inviteRequired: Boolean(config.signupInviteCode),
    turnstileSiteKey: config.turnstileSiteKey ?? null,
    oauthProviders: listConfiguredOAuthProviders(),
    publicBaseUrl: config.publicBaseUrl,
  }),
);

healthRoutes.get("/install.sh", (c) => {
  const serverUrl = config.desktopServerUrl.replace(/'/g, "");
  const script = `#!/usr/bin/env bash
set -euo pipefail

# helloovo headless Linux daemon installer
# Requires Node.js >= 24 (LTS "Krypton").
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js >= 24 is required but was not found in PATH." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "\${NODE_MAJOR}" -lt 24 ]; then
  echo "Node.js >= 24 is required (found $(node -v))." >&2
  exit 1
fi

OVO_SERVER_URL="\${OVO_PUBLIC_BASE_URL:-${serverUrl}}"
if [ -z "\${OVO_SERVER_URL}" ]; then
  echo "OVO_PUBLIC_BASE_URL is not set and no server URL was baked in." >&2
  exit 1
fi

PAIRING_CODE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --code)
      PAIRING_CODE="\${2:-}"
      shift 2
      ;;
    --server)
      OVO_SERVER_URL="\${2:-}"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

echo "helloovo daemon installer"
echo "Node.js: $(node -v)"
echo "Server:  \${OVO_SERVER_URL}"
if [ -n "\${PAIRING_CODE}" ]; then
  echo "Pairing code: \${PAIRING_CODE}"
else
  echo "Generate a 10-minute one-time pairing code in the Web UI (Devices -> Add Device)."
fi
echo ""
echo "Run the daemon from apps/daemon with:"
echo "  node apps/daemon/dist/cli.js pair --server \${OVO_SERVER_URL} --code \${PAIRING_CODE}"
`;
  return new Response(script, {
    headers: {
      "content-type": "text/x-shellscript; charset=utf-8",
      "content-disposition": 'inline; filename="install.sh"',
    },
  });
});

healthRoutes.get("/privacy", (c) =>
  c.html(`<!doctype html><html><head><title>helloovo Privacy Policy</title></head><body>
<h1>Privacy Policy</h1>
<p>helloovo stores account data, conversations, and connected resource metadata solely to provide the service. Secrets are encrypted at rest. You may delete your data at any time.</p>
</body></html>`),
);

healthRoutes.get("/terms", (c) =>
  c.html(`<!doctype html><html><head><title>helloovo Terms of Service</title></head><body>
<h1>Terms of Service</h1>
<p>helloovo is provided as-is under the MIT license. You are responsible for the models, devices, and tools you connect.</p>
</body></html>`),
);
