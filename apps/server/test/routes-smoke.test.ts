import { beforeAll, describe, expect, it, vi } from "vitest";
import { TestConnectionSchema } from "@helloovo/shared";

vi.mock("../src/auth/context.js", () => ({
  resolveRequestUser: async () => ({
    id: "user-1",
    email: "test@example.com",
    name: "Test User",
    image: null,
  }),
}));

vi.mock("../src/db/conversation-repo.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/conversation-repo.js")>();
  return {
    ...actual,
    findConversationForUser: async (id: string, userId: string) => {
      if (id === "mirror-1") {
        return {
          id,
          ownerUserId: userId,
          kind: "channel_mirror",
          permissionMode: "read_only",
          allowOthersPersonalResources: false,
          lastUsedModelJson: null,
        };
      }
      return null;
    },
  };
});

let app: (typeof import("../src/app.js"))["app"];

beforeAll(async () => {
  const mod = await import("../src/app.js");
  app = mod.app;
});

describe("routes smoke", () => {
  it("GET /health returns ok and security headers", async () => {
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("strict-transport-security")).toContain("max-age=");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");
  });

  it("rejects writes to channel_mirror conversations with 403 channel_mirror_readonly", async () => {
    const response = await app.request("/api/conversations/mirror-1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "hello" }),
    });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("channel_mirror_readonly");
  });

  it("validates /api/models/test-connection schema without mutating DB", async () => {
    expect(
      TestConnectionSchema.safeParse({
        provider: "openai",
        apiKey: "sk-test",
      }).success,
    ).toBe(true);
    expect(TestConnectionSchema.safeParse({ provider: "openai" }).success).toBe(false);

    const response = await app.request("/api/models/test-connection", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai" }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("validation_error");
  });
});
