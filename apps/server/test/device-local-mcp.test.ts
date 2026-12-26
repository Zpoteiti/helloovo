import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getDeviceConnections,
  getDeviceLocalMcpRoute,
  listDeviceTools,
  refreshDeviceLocalMcpTools,
} from "../src/mcp/device-gateway.js";
import { getSelfConfigSecretFields } from "../src/agent/self-tools.js";

afterEach(() => {
  getDeviceConnections().clear();
});

describe("device local MCP gateway integration", () => {
  it("indexes local MCP tools into listDeviceTools and hides internal RPCs", async () => {
    const callTool = vi.fn(async ({ name }: { name: string }) => {
      if (name === "local_mcp_list") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                servers: [
                  {
                    name: "blender",
                    transport: "stdio",
                    status: "connected",
                    tools: [
                      {
                        name: "create_cube",
                        description: "Add a cube in Blender",
                        inputSchema: { type: "object", properties: { size: { type: "number" } } },
                      },
                    ],
                  },
                  {
                    name: "composio",
                    transport: "http",
                    oauth: true,
                    status: "connected",
                    tools: [
                      {
                        name: "gmail_list",
                        description: "List owner Gmail messages",
                        inputSchema: { type: "object", properties: {} },
                      },
                    ],
                  },
                ],
              }),
            },
          ],
        };
      }
      return {};
    });

    getDeviceConnections().set("dev-1", {
      deviceId: "dev-1",
      userId: "user-1",
      ownerName: "alice",
      name: "xiaoshu",
      client: { callTool } as never,
      transport: {} as never,
      tools: [
        { name: "read_file", description: "internal" },
        { name: "local_mcp_upsert", description: "internal" },
        { name: "local_mcp_remove", description: "internal" },
        { name: "local_mcp_oauth_start", description: "internal" },
        { name: "local_mcp_oauth_callback", description: "internal" },
        { name: "cobrowser_open", description: "Open page" },
      ],
      localMcpTools: new Map(),
      abort: new AbortController(),
      close: () => undefined,
    });

    await refreshDeviceLocalMcpTools("dev-1");
    expect(getDeviceLocalMcpRoute("dev-1", "blender__create_cube")).toMatchObject({
      serverName: "blender",
      toolName: "create_cube",
    });

    // Owner sees both Blender and OAuth-backed Composio; other org members MUST NOT see or route Composio.
    expect(getDeviceLocalMcpRoute("dev-1", "composio__gmail_list", "user-1")).toMatchObject({
      serverName: "composio",
      toolName: "gmail_list",
      oauth: true,
    });
    expect(getDeviceLocalMcpRoute("dev-1", "composio__gmail_list", "user-2")).toBeNull();
    expect(getDeviceLocalMcpRoute("dev-1", "blender__create_cube", "user-2")).toMatchObject({
      serverName: "blender",
    });

    const found = await listDeviceTools("cube", undefined, new Set(["dev-1"]), "user-1");
    expect(found).toHaveLength(1);
    expect(found[0]!.qualifiedName).toBe("blender__create_cube");

    const ownerAll = await listDeviceTools("", undefined, new Set(["dev-1"]), "user-1");
    const ownerNames = ownerAll.map((t) => t.name);
    expect(ownerNames).toContain("cobrowser_open");
    expect(ownerNames).toContain("blender__create_cube");
    expect(ownerNames).toContain("composio__gmail_list");
    expect(ownerNames).not.toContain("local_mcp_upsert");
    expect(ownerNames).not.toContain("local_mcp_remove");
    expect(ownerNames).not.toContain("local_mcp_oauth_start");
    expect(ownerNames).not.toContain("local_mcp_oauth_callback");
    expect(ownerNames).not.toContain("read_file");

    const memberAll = await listDeviceTools("", undefined, new Set(["dev-1"]), "user-2");
    const memberNames = memberAll.map((t) => t.name);
    expect(memberNames).toContain("blender__create_cube");
    expect(memberNames).not.toContain("composio__gmail_list");
  });

  it("extracts HITL secretKeys for device-local ovo_mcp_add/update", () => {
    expect(
      getSelfConfigSecretFields("ovo_mcp_add", {
        targetDevice: "xiaoshu",
        name: "github",
        transport: "stdio",
        secretKeys: ["GITHUB_TOKEN", "bad key!", "API_KEY"],
      }),
    ).toEqual(["GITHUB_TOKEN", "API_KEY"]);
    expect(
      getSelfConfigSecretFields("ovo_mcp_add", {
        name: "github",
        transport: "http",
        authType: "bearer",
      }),
    ).toEqual(["secret"]);
  });
});
