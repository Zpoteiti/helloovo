import { describe, expect, it, vi } from "vitest";
import { CloudMcpHub } from "../src/mcp/cloud-hub.js";
import { startMcpOAuth } from "../src/mcp/oauth.js";
import { AccessDeniedError } from "../src/security/access.js";
import { unwrapMcpPayload } from "../src/agent/runtime.js";
import { truncateDigestTail } from "../src/scheduler/tasks.js";

describe("regression fixes", () => {
  it("CloudMcpHub.invalidateUserServer only evicts the targeted user on a shared server", async () => {
    const hub = new CloudMcpHub();
    const closeA = vi.fn(async () => undefined);
    const closeB = vi.fn(async () => undefined);
    const closeOther = vi.fn(async () => undefined);

    const clients = (hub as unknown as { clients: Map<string, unknown> }).clients;
    clients.set("user-a:srv-1:http:https://mcp.example.com", {
      key: "user-a:srv-1:http:https://mcp.example.com",
      tokenFingerprint: "old",
      client: { close: closeA },
      transport: { close: vi.fn(async () => undefined) },
      tools: [],
      connectedAt: 1,
    });
    clients.set("user-b:srv-1:http:https://mcp.example.com", {
      key: "user-b:srv-1:http:https://mcp.example.com",
      tokenFingerprint: "keep",
      client: { close: closeB },
      transport: { close: vi.fn(async () => undefined) },
      tools: [],
      connectedAt: 2,
    });
    clients.set("user-a:srv-2:http:https://other.example.com", {
      key: "user-a:srv-2:http:https://other.example.com",
      tokenFingerprint: "keep",
      client: { close: closeOther },
      transport: { close: vi.fn(async () => undefined) },
      tools: [],
      connectedAt: 3,
    });

    await hub.invalidateUserServer("user-a", "srv-1");
    expect(closeA).toHaveBeenCalledTimes(1);
    expect(closeB).not.toHaveBeenCalled();
    expect(closeOther).not.toHaveBeenCalled();
    expect(hub.size()).toBe(2);
  });

  it("startMcpOAuth rejects metadata discovery/registration when viewer lacks permission", async () => {
    await expect(
      startMcpOAuth({
        userId: "viewer-1",
        server: {
          id: "srv-1",
          ownerUserId: "owner-1",
          orgId: "org-1",
          name: "Shared OAuth",
          url: "https://mcp.example.com",
          transport: "http",
          authType: "oauth",
          encryptedSecret: null,
          oauthMetadataJson: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        } as never,
        redirectUri: "https://dev.helloovo.com/api/mcp/oauth/callback",
        allowMetadataUpdate: false,
      }),
    ).rejects.toThrow(AccessDeniedError);
  });

  it("unwrapMcpPayload extracts JSON payloads from MCP CallToolResult text blocks", () => {
    const res = {
      content: [
        {
          type: "text",
          text: JSON.stringify({ status: "running", stdout: "hello", stderr: "warn" }),
        },
      ],
    };
    expect(unwrapMcpPayload(res)).toEqual({
      status: "running",
      stdout: "hello",
      stderr: "warn",
    });
    expect(unwrapMcpPayload({ stdout: "direct" })).toEqual({ stdout: "direct" });
  });

  it("truncateDigestTail keeps the most recent messages when digest exceeds limit", () => {
    const lines = ["OLD_MESSAGE", "MIDDLE_MESSAGE", "NEWEST_MESSAGE"];
    const out = truncateDigestTail(lines, 20);
    expect(out).toContain("NEWEST_MESSAGE");
    expect(out).not.toContain("OLD_MESSAGE");
  });
});
