import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import {
  buildTrailingDynamicContext,
  collapseDeviceStatusEvents,
  formatDeviceUpdates,
  formatTimestampInTimezone,
  type DeviceStatusEventLike,
} from "../src/agent/device-updates.js";
import { appendTrailingUserContext } from "../src/agent/message-mapping.js";

describe("device status event collapsing", () => {
  it("collapses consecutive flicker per device to the latest transition", () => {
    const events: DeviceStatusEventLike[] = [
      {
        deviceId: "dev-a",
        deviceName: "laptop-1",
        eventType: "online",
        occurredAt: new Date("2026-12-25T09:00:00Z"),
      },
      {
        deviceId: "dev-a",
        deviceName: "laptop-1",
        eventType: "offline",
        occurredAt: new Date("2026-12-25T09:05:00Z"),
      },
      {
        deviceId: "dev-b",
        deviceName: "desktop-2",
        eventType: "offline",
        occurredAt: new Date("2026-12-25T09:10:00Z"),
      },
      {
        deviceId: "dev-a",
        deviceName: "laptop-1",
        eventType: "online",
        occurredAt: new Date("2026-12-25T09:15:00Z"),
      },
    ];
    const collapsed = collapseDeviceStatusEvents(events);
    expect(collapsed).toHaveLength(2);
    expect(collapsed.map((event) => [event.deviceId, event.eventType])).toEqual([
      ["dev-b", "offline"],
      ["dev-a", "online"],
    ]);
    expect(collapsed[1]!.occurredAt.toISOString()).toBe(
      "2026-12-25T09:15:00.000Z",
    );
  });

  it("formats timestamps in the user timezone", () => {
    expect(
      formatTimestampInTimezone(new Date("2026-12-25T10:00:00Z"), "Asia/Shanghai"),
    ).toBe("2026-12-25 18:00");
    expect(
      formatTimestampInTimezone(new Date("2026-12-25T10:00:00Z"), "Invalid/Zone"),
    ).toBe("2026-12-25 10:00");
  });

  it("builds a concise <device_updates> block and dynamic context", () => {
    const updates = formatDeviceUpdates(
      [
        {
          deviceId: "dev-a",
          deviceName: "laptop-1",
          eventType: "online",
          occurredAt: new Date("2026-12-25T10:00:00Z"),
        },
      ],
      { timezone: "Asia/Shanghai" },
    );
    expect(updates).toContain("<device_updates>");
    expect(updates).toContain("- laptop-1: online at 2026-12-25 18:00 (Asia/Shanghai)");
    expect(updates).toContain("</device_updates>");

    const context = buildTrailingDynamicContext({
      deviceEvents: [
        {
          deviceId: "dev-a",
          deviceName: "laptop-1",
          eventType: "online",
          occurredAt: new Date("2026-12-25T10:00:00Z"),
        },
      ],
      timezone: "UTC",
      mcpNamespaces: [{ name: "github", toolCount: 26 }],
      devices: [
        { name: "laptop-1", online: true },
        { name: "desktop-2", online: false },
      ],
    });
    expect(context).toContain("Deferred MCP toolsets via tool_search: github (26)");
    expect(context).toContain(
      "Accessible devices: laptop-1 (online), desktop-2 (offline)",
    );
  });

  it("renders both UTC and invoker local time without duplicating UTC or failing on invalid zones", () => {
    const fixedNow = new Date("2026-12-29T04:08:00Z");
    expect(
      buildTrailingDynamicContext({ timezone: "Asia/Shanghai", now: fixedNow }),
    ).toBe(
      "<dynamic_context>\nCurrent time: 2026-12-29 04:08 UTC | invoker (Asia/Shanghai): 2026-12-29 12:08\n</dynamic_context>",
    );
    expect(
      buildTrailingDynamicContext({ timezone: "UTC", now: fixedNow }),
    ).toBe("<dynamic_context>\nCurrent time: 2026-12-29 04:08 UTC\n</dynamic_context>");
    expect(
      buildTrailingDynamicContext({ timezone: "Invalid/Zone", now: fixedNow }),
    ).toBe("<dynamic_context>\nCurrent time: 2026-12-29 04:08 UTC\n</dynamic_context>");
    expect(buildTrailingDynamicContext({ now: fixedNow })).toBe(
      "<dynamic_context>\nCurrent time: 2026-12-29 04:08 UTC\n</dynamic_context>",
    );
  });
});

describe("trailing user context piggybacking", () => {
  it("appends only to the trailing user message without mutating system prompt", () => {
    const messages: ModelMessage[] = [
      { role: "system", content: "static system prefix" },
      { role: "user", content: "earlier question" },
      { role: "assistant", content: "earlier answer" },
      { role: "user", content: "latest question" },
    ];
    const next = appendTrailingUserContext(
      messages,
      "<dynamic_context>\nAccessible devices: laptop-1 (online)\n</dynamic_context>",
    );
    expect(next).not.toBe(messages);
    expect(next[0]).toEqual(messages[0]);
    expect(next[1]).toEqual(messages[1]);
    expect(next[2]).toEqual(messages[2]);
    expect(next[3]).toEqual({
      role: "user",
      content:
        "latest question\n\n<dynamic_context>\nAccessible devices: laptop-1 (online)\n</dynamic_context>",
    });
    expect(messages[3]).toEqual({ role: "user", content: "latest question" });
  });

  it("appends to array-form user content as a trailing text part", () => {
    const messages: ModelMessage[] = [
      {
        role: "user",
        content: [{ type: "text", text: "look" }],
      },
    ];
    const next = appendTrailingUserContext(messages, "<device_updates>\n- a: online\n</device_updates>");
    const content = next[0]!.content as Array<{ type: string; text?: string }>;
    expect(content).toHaveLength(2);
    expect(content[1]).toEqual({
      type: "text",
      text: "<device_updates>\n- a: online\n</device_updates>",
    });
  });

  it("leaves messages untouched when there is no user message or empty context", () => {
    const toolOnly: ModelMessage[] = [
      { role: "assistant", content: "hi" },
    ];
    expect(appendTrailingUserContext(toolOnly, "<x/>")).toBe(toolOnly);
    const user: ModelMessage[] = [{ role: "user", content: "hi" }];
    expect(appendTrailingUserContext(user, "   ")).toBe(user);
  });
});
