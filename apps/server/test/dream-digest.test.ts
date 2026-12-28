import { describe, expect, it } from "vitest";
import { buildChannelMirrorTitle } from "../src/channels/formatting.js";
import {
  DREAM_DIGEST_MAX_CHARS,
  formatDigestMessageText,
  isDreamEligibleConversation,
  truncateDigestTail,
} from "../src/scheduler/tasks.js";

describe("Dream digest collection rules", () => {
  it("preserves full prose beyond 280 chars and folds oversized fenced code blocks", () => {
    const longProse = "Decision background. ".repeat(30).trim();
    expect(longProse.length).toBeGreaterThan(500);
    expect(formatDigestMessageText(longProse)).toBe(longProse);

    const bigCode = "const x = 1;\n".repeat(80);
    const shortCode = "console.log('ok');";
    const text = `Before\n\`\`\`ts\n${bigCode}\`\`\`\nMiddle\n\`\`\`js\n${shortCode}\`\`\`\nAfter`;
    const formatted = formatDigestMessageText(text);
    expect(formatted).toContain("Before");
    expect(formatted).toContain("After");
    expect(formatted).toContain("[ts code block omitted:");
    expect(formatted).toContain(shortCode);
  });

  it("includes personal and 1:1 DM channel mirrors while excluding groups, legacy mirrors, and automations", () => {
    expect(isDreamEligibleConversation({ kind: "main", title: null })).toBe(true);
    expect(isDreamEligibleConversation({ kind: "side_quest", title: "Side" })).toBe(true);
    expect(
      isDreamEligibleConversation({
        kind: "channel_mirror",
        title: buildChannelMirrorTitle({
          connectionName: "WeChat",
          isGroup: false,
          externalChatId: "user-123",
        }),
      }),
    ).toBe(true);
    expect(
      isDreamEligibleConversation({
        kind: "channel_mirror",
        title: buildChannelMirrorTitle({
          connectionName: "Slack",
          isGroup: true,
          externalChatId: "C123",
        }),
      }),
    ).toBe(false);
    expect(
      isDreamEligibleConversation({
        kind: "channel_mirror",
        title: "Legacy mirror without prefix",
      }),
    ).toBe(false);
    expect(isDreamEligibleConversation({ kind: "automation", title: "Heartbeat" })).toBe(false);
  });

  it("uses a 100k-char tail cap by default", () => {
    expect(DREAM_DIGEST_MAX_CHARS).toBe(100_000);
    const oldLine = "OLD_" + "a".repeat(60_000);
    const newLine = "NEW_" + "b".repeat(50_000);
    const out = truncateDigestTail([oldLine, newLine]);
    expect(out.length).toBe(100_000);
    expect(out.endsWith(newLine)).toBe(true);
    expect(out.startsWith("OLD_")).toBe(false);
  });
});
