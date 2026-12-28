import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  JobManager,
  LocalMcpManager,
  buildMcpServer,
  defaultConfig,
} from "@helloovo/daemon";
import { createCobrowserToolDefinitions } from "../src/main/cobrowser/mcp-tools";

describe("Co-Browser MCP tools", () => {
  let dir: string;
  let manager: LocalMcpManager;
  let client: Client | null = null;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "helloovo-cobrowser-tools-"));
    manager = new LocalMcpManager({ configPath: path.join(dir, "mcp.json") });
  });

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    client = null;
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("every definition declares a non-empty input schema", () => {
    const calls: Array<{ action: string; payload: Record<string, unknown> }> = [];
    const definitions = createCobrowserToolDefinitions({
      action: async (action, payload = {}) => {
        calls.push({ action, payload });
        return { ok: true, result: { action } };
      },
    });
    expect(definitions.length).toBeGreaterThanOrEqual(12);
    expect(new Set(definitions.map((tool) => tool.name)).size).toBe(definitions.length);
    for (const tool of definitions) {
      expect(tool.name).toMatch(/^cobrowser_/);
      expect(tool.description.length).toBeGreaterThan(10);
      expect(Object.keys(tool.inputSchema).length).toBeGreaterThan(0);
    }
    const open = definitions.find((tool) => tool.name === "cobrowser_open");
    expect(open?.inputSchema.url).toBeTruthy();
  });

  it("registers on the daemon MCP server with full JSON Schemas discoverable via listTools", async () => {
    const calls: Array<{ action: string; payload: Record<string, unknown> }> = [];
    const definitions = createCobrowserToolDefinitions({
      action: async (action, payload = {}) => {
        calls.push({ action, payload });
        return { ok: true, result: { action, payload } };
      },
    });
    const server = buildMcpServer(
      defaultConfig(),
      new JobManager(),
      manager,
      definitions,
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "helloovo-test", version: "0.1.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const toolNames = listed.tools.map((tool) => tool.name);
    for (const definition of definitions) {
      expect(toolNames).toContain(definition.name);
    }
    const cobrowserTools = listed.tools.filter((tool) => tool.name.startsWith("cobrowser_"));
    expect(cobrowserTools.length).toBe(definitions.length);
    for (const tool of cobrowserTools) {
      const schema = tool.inputSchema as {
        type?: unknown;
        properties?: Record<string, unknown>;
      };
      expect(schema, tool.name).toBeTruthy();
      expect(schema.type, tool.name).toBe("object");
      expect(schema.properties, tool.name).toBeTruthy();
      expect(Object.keys(schema.properties ?? {}).length, tool.name).toBeGreaterThan(0);
    }
    const clickTool = cobrowserTools.find((tool) => tool.name === "cobrowser_click");
    expect(clickTool?.inputSchema.properties).toHaveProperty("ref");
    expect(clickTool?.inputSchema.properties).toHaveProperty("x");
    expect(clickTool?.inputSchema.properties).toHaveProperty("y");

    const response = await client.callTool({
      name: "cobrowser_open",
      arguments: { url: "https://example.com" },
    });
    expect(calls.at(-1)).toEqual({ action: "open", payload: { url: "https://example.com" } });
    expect(JSON.stringify(response)).toContain("https://example.com");

    const clickResponse = await client.callTool({
      name: "cobrowser_click",
      arguments: { ref: "e12" },
    });
    expect(calls.at(-1)).toEqual({
      action: "click",
      payload: { ref: "e12", text: "ref:e12" },
    });
    expect(JSON.stringify(clickResponse)).toContain("ref:e12");

    await server.close().catch(() => undefined);
  });
});
