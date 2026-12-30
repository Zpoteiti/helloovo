import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeviceMcpServers } from "../src/components/devices/DeviceMcpServers";
import { I18nProvider } from "../src/lib/i18n";

function row(client: QueryClient, name: string, manage = false, deviceId = "device-a", connected = false) {
  const server = {
    name,
    transport: "http" as const,
    oauth: true,
    status: connected ? "connected" as const : "auth_required" as const,
    tools: Array.from({ length: 7 }, (_, i) => ({ name: `tool${i}` })),
  };
  const content = createElement(DeviceMcpServers, {
    deviceId,
    servers: [server],
    manage,
    begin: () => () => undefined,
  });
  return renderToStaticMarkup(createElement(
    QueryClientProvider, { client }, createElement(I18nProvider, { children: content }),
  ));
}

describe("device MCP rows", () => {
  it("keeps authorization and removal distinct in browsing and management views", () => {
    const client = new QueryClient();
    const view = row(client, "alpha");
    expect(view).toContain("OAuth");
    expect(view).toContain("tool0, tool1, tool2, tool3, tool4, tool5…");
    expect(view).not.toContain("tool6");
    expect(view.match(/<button/g)).toHaveLength(1);
    expect(row(client, "alpha", true).match(/<button/g)).toHaveLength(2);
    expect(row(client, "alpha", false, "device-a", true)).not.toContain("<button");
    expect(row(client, "alpha", true, "device-a", true).match(/<button/g)).toHaveLength(1);
  });

  it("keeps a busy server disabled across views without blocking another device or server", async () => {
    const client = new QueryClient();
    const requests = ["alpha", "beta"].map((name) => {
      const pending = Promise.withResolvers<void>();
      const mutation = client.getMutationCache().build(client, {
        mutationKey: ["deviceLocalMcp", "device-a", name],
        mutationFn: () => pending.promise,
      });
      return { pending, done: mutation.execute(undefined) };
    });
    const [alpha, beta] = requests;
    expect(row(client, "alpha", true).match(/ disabled=/g)).toHaveLength(2);
    expect(row(client, "alpha", false)).toContain(" disabled=");
    expect(row(client, "alpha", true, "device-b")).not.toContain(" disabled=");
    beta!.pending.resolve();
    await beta!.done;
    expect(row(client, "beta", true)).not.toContain(" disabled=");
    expect(row(client, "alpha", true)).toContain(" disabled=");
    alpha!.pending.resolve();
    await alpha!.done;
    expect(row(client, "alpha", true)).not.toContain(" disabled=");
  });
});
