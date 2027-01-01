import { describe, expect, it } from "vitest";
import {
  MAX_RESTART_RESUME_ATTEMPTS,
  countRestartResumesSinceLastUser,
  isRestartResumeEligible,
} from "../src/agent/reaper.js";
import { partsToModelMessages } from "../src/agent/message-mapping.js";
import { resolveMirrorFallbackReply } from "../src/agent/runtime.js";

describe("restart auto-resume guardrails", () => {
  it("only auto-resumes interactive runs that were not cancelled", () => {
    expect(isRestartResumeEligible({ triggerSource: "web", cancelRequested: false })).toBe(true);
    expect(isRestartResumeEligible({ triggerSource: "im", cancelRequested: false })).toBe(true);
    expect(isRestartResumeEligible({ triggerSource: "im", sourceRef: "channel:abc" })).toBe(false);
    expect(isRestartResumeEligible({ triggerSource: "approval_resume", sourceRef: "channel:abc" })).toBe(false);
    expect(isRestartResumeEligible({ triggerSource: "approval_resume", cancelRequested: false })).toBe(true);
    expect(isRestartResumeEligible({ triggerSource: "web", cancelRequested: true })).toBe(false);
    expect(isRestartResumeEligible({ triggerSource: "cron", cancelRequested: false })).toBe(false);
    expect(isRestartResumeEligible({ triggerSource: "heartbeat", cancelRequested: false })).toBe(false);
    expect(isRestartResumeEligible({ triggerSource: "webhook", cancelRequested: false })).toBe(false);
  });

  it("bounds restart resumes per user turn and resets on a new user message", () => {
    expect(MAX_RESTART_RESUME_ATTEMPTS).toBe(1);
    expect(
      countRestartResumesSinceLastUser([
        { role: "user", partsJson: [{ type: "text", text: "hi" }] },
        {
          role: "system_divider",
          partsJson: [{ type: "restart-resume-notice", text: "Resuming..." }],
        },
      ]),
    ).toBe(1);
    expect(
      countRestartResumesSinceLastUser([
        { role: "user", partsJson: [{ type: "text", text: "hi" }] },
        {
          role: "system_divider",
          partsJson: [{ type: "restart-resume-notice", text: "Resuming..." }],
        },
        { role: "user", partsJson: [{ type: "text", text: "next turn" }] },
      ]),
    ).toBe(0);
  });

  it("hydrates restart-resume-notice into a user continuation cue for the LLM", () => {
    const messages = partsToModelMessages([
      {
        id: "m1",
        conversationId: "c1",
        seq: 1,
        role: "user",
        partsJson: [{ type: "text", text: "Configure Discord" }],
        supersededBySeq: null,
        isCompactedSummary: false,
        userId: "u1",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: "m2",
        conversationId: "c1",
        seq: 2,
        role: "system_divider",
        partsJson: [{ type: "restart-resume-notice", text: "The server restarted; continue safely." }],
        supersededBySeq: null,
        isCompactedSummary: false,
        userId: "u1",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toEqual({
      role: "user",
      content: "The server restarted; continue safely.",
    });
  });

  it("delivers restart_resume replies back to channel_mirror even when triggerSource is im", () => {
    expect(
      resolveMirrorFallbackReply({
        conversationKind: "channel_mirror",
        triggerSource: "im",
        sourceRef: "restart_resume",
        status: "completed",
        lastAssistantText: "Continued after restart!",
      }),
    ).toBe("Continued after restart!");
    expect(
      resolveMirrorFallbackReply({
        conversationKind: "channel_mirror",
        triggerSource: "im",
        sourceRef: null,
        status: "completed",
        lastAssistantText: "Normal IM run handled by ingress.ts",
      }),
    ).toBeNull();
  });
});
