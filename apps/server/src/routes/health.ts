import { Hono } from "hono";
import { config } from "../config.js";
import { checkDbHealth } from "../db/index.js";
import { checkRedisHealth } from "../infra/redis.js";
import { listConfiguredOAuthProviders } from "../auth/index.js";
import { isSearchEnabled } from "../agent/search.js";
import {
  DAEMON_BUNDLE_FILENAME,
  DAEMON_BUNDLE_SHA256_FILENAME,
  readDaemonBundleAsset,
  renderInstallScript,
} from "../lib/install-script.js";
import { errorResponse } from "./helpers.js";

export interface HealthRoutesOptions {
  daemonBundleDir?: string;
}

export function createHealthRoutes(options: HealthRoutesOptions = {}): Hono {
  const routes = new Hono();

  routes.get("/health", (c) => c.json({ ok: true }));

  routes.get("/ready", async (c) => {
    const [db, redis] = await Promise.all([
      checkDbHealth(),
      checkRedisHealth(),
    ]);
    const ok = db && redis;
    return c.json(
      {
        ok,
        db,
        redis,
        sandbox: config.openSandbox ? "enabled" : "disabled",
        search: isSearchEnabled() ? "enabled" : "disabled",
      },
      ok ? 200 : 503,
    );
  });

  routes.get("/api/auth/config", (c) =>
    c.json({
      inviteRequired: Boolean(config.signupInviteCode),
      turnstileSiteKey: config.turnstileSiteKey ?? null,
      oauthProviders: listConfiguredOAuthProviders(),
      publicBaseUrl: config.publicBaseUrl,
    }),
  );

  routes.get("/install.sh", () => {
    const script = renderInstallScript(config.publicBaseUrl);
    return new Response(script, {
      headers: {
        "content-type": "text/x-shellscript; charset=utf-8",
        "content-disposition": 'inline; filename="install.sh"',
        "cache-control": "no-store",
      },
    });
  });

  routes.get("/install/ovo.mjs", async (c) => {
    const asset = await readDaemonBundleAsset(
      DAEMON_BUNDLE_FILENAME,
      options.daemonBundleDir,
    );
    if (!asset) {
      return errorResponse(
        c,
        404,
        "not_found",
        "Daemon bundle not found. Run `npm run build:bundle --workspace @helloovo/daemon`.",
      );
    }
    return new Response(asset.content, {
      headers: {
        "content-type": asset.contentType,
        "cache-control": "no-store",
      },
    });
  });

  routes.get("/install/ovo.mjs.sha256", async (c) => {
    const asset = await readDaemonBundleAsset(
      DAEMON_BUNDLE_SHA256_FILENAME,
      options.daemonBundleDir,
    );
    if (!asset) {
      return errorResponse(
        c,
        404,
        "not_found",
        "Daemon bundle checksum not found. Run `npm run build:bundle --workspace @helloovo/daemon`.",
      );
    }
    return new Response(asset.content, {
      headers: {
        "content-type": asset.contentType,
        "cache-control": "no-store",
      },
    });
  });

  routes.get("/privacy", (c) =>
    c.html(`<!doctype html><html><head><title>helloovo Privacy Policy</title></head><body>
<h1>Privacy Policy</h1>
<p>helloovo stores account data, conversations, and connected resource metadata solely to provide the service. Secrets are encrypted at rest. You may delete your data at any time.</p>
</body></html>`),
  );

  routes.get("/terms", (c) =>
    c.html(`<!doctype html><html><head><title>helloovo Terms of Service</title></head><body>
<h1>Terms of Service</h1>
<p>helloovo is provided as-is under the MIT license. You are responsible for the models, devices, and tools you connect.</p>
</body></html>`),
  );

  return routes;
}

export const healthRoutes = createHealthRoutes();
