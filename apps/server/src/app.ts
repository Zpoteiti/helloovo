import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { auth } from "./auth/index.js";
import { config } from "./config.js";
import { authSecurityMiddleware } from "./auth/middleware.js";
import {
  deviceWebSocketHandler,
  rejectDeviceQueryToken,
} from "./mcp/device-gateway.js";
import { healthRoutes } from "./routes/health.js";
import { meRoutes } from "./routes/me.js";
import { conversationRoutes } from "./routes/conversations.js";
import { approvalRoutes } from "./routes/approvals.js";
import { modelRoutes } from "./routes/models.js";
import { deviceRoutes } from "./routes/devices.js";
import { workspaceRoutes } from "./routes/workspaces.js";
import { mcpRoutes } from "./routes/mcp.js";
import { automationRoutes } from "./routes/automations.js";
import { organizationRoutes } from "./routes/organizations.js";
import { channelRoutes } from "./routes/channels.js";
import { skillRoutes } from "./routes/skills.js";
import { desktopAuthRoutes } from "./routes/desktop-auth.js";
import { shareRoutes } from "./routes/shares.js";
import { pushRoutes } from "./routes/push.js";
import { voiceRoutes } from "./routes/voice.js";
import { deviceTransferRoutes } from "./mcp/transfer-tickets.js";
import { errorResponse } from "./routes/helpers.js";

const SECURITY_HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com",
    "frame-src https://challenges.cloudflare.com",
    "connect-src 'self' ws: wss: https://challenges.cloudflare.com https://api.openai.com https://generativelanguage.googleapis.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; "),
  "permissions-policy": "camera=(), microphone=(self), geolocation=()",
};

function resolveWebDistDir(): string {
  return fileURLToPath(new URL("../../web/dist", import.meta.url));
}

export function createApp(): Hono {
  const app = new Hono();

  app.use("*", async (c, next) => {
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      c.header(key, value);
    }
    await next();
  });

  app.route("/", healthRoutes);

  app.use("/api/auth/*", authSecurityMiddleware);
  app.all("/api/auth/*", async (c) => auth.handler(c.req.raw));

  app.use("/ws/device", rejectDeviceQueryToken);
  app.get("/ws/device", deviceWebSocketHandler);

  app.route("/", meRoutes);
  app.route("/", conversationRoutes);
  app.route("/", approvalRoutes);
  app.route("/", modelRoutes);
  app.route("/", deviceRoutes);
  app.route("/", workspaceRoutes);
  app.route("/", mcpRoutes);
  app.route("/", automationRoutes);
  app.route("/", organizationRoutes);
  app.route("/", channelRoutes);
  app.route("/", skillRoutes);
  app.route("/", desktopAuthRoutes);
  app.route("/", shareRoutes);
  app.route("/", pushRoutes);
  app.route("/", voiceRoutes);
  app.route("/", deviceTransferRoutes);

  const webDistDir = resolveWebDistDir();
  if (existsSync(path.join(webDistDir, "index.html"))) {
    app.use(
      "*",
      serveStatic({
        root: webDistDir,
      }),
    );
    app.get("*", async (c, next) => {
      if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/ws/")) {
        return next();
      }
      return serveStatic({ root: webDistDir, path: "index.html" })(c, next);
    });
  }

  app.notFound((c) =>
    errorResponse(c, 404, "not_found", `Route not found: ${c.req.method} ${c.req.path}`),
  );

  app.onError((error, c) => {
    console.error("[app] unhandled error", error);
    return errorResponse(
      c,
      500,
      "internal_error",
      !config.isProduction && error instanceof Error ? error.message : "Internal server error",
    );
  });

  return app;
}

export const app = createApp();
export default app;
