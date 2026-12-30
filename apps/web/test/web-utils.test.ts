import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError, errorText, normalizeMessagesWithToolResults } from "../src/lib/api-core";
import { Markdown } from "../src/components/Markdown";
import { detectClientPlatform, formatDuration, formatTime } from "../src/lib/format";
import {
  composeMessageWithSkills,
  findActiveSlashToken,
  removeSlashToken,
  unpackChipToText,
} from "../src/components/chat/slashTokens";
import { approvalArgsOf } from "../src/components/chat/ApprovalCard";
import {
  applyLiveRunEvent,
  createInitialLiveRun,
  mergeLiveSegmentsOntoPersisted,
} from "../src/components/chat/messageSegments";
import { extractToolPreview } from "../src/components/chat/WorkSegmentGroup";
import { ChatMessageView } from "../src/components/chat/ChatMessage";
import { I18nProvider } from "../src/lib/i18n";
import { groupDisplayMessages, groupPersistedMessages } from "../src/components/chat/ChatThread";
import {
  buildAskQuestionAnswers,
  createInitialQuestionDrafts,
  filterVisibleOptions,
  parseRecommendedLabel,
  toggleOptionSelection,
  updateOtherText,
  validateAskQuestionDrafts,
} from "../src/components/chat/askQuestionHelpers";
import {
  formatWorkspaceLabel,
  sortWorkspaceEntries,
  toggleWorkspaceSort,
} from "../src/components/workspace/workspaceHelpers";
import { validatePasswordForm } from "../src/components/settings/AccountPasswordCard";
import { resolveReasoningTiersForModel } from "../src/lib/models";
import {
  buildVoiceModelSources,
  computeDesktopPopoverStyle,
  mergeCatalogModels,
} from "../src/lib/modelPicker";
import type { CatalogEntry, ChatMessage, ProviderCredential } from "../src/lib/types";
import type { LiveRun } from "../src/components/chat/useRunStream";

describe("api-core", () => {
  it("formats ApiError, Error, and unknown values via errorText", () => {
    expect(errorText(new ApiError(400, "bad_req", "Bad input"), "fallback")).toBe("Bad input");
    expect(errorText(new ApiError(500, "err", ""), "fallback")).toBe("fallback");
    expect(errorText(new Error("boom"), "fallback")).toBe("boom");
    expect(errorText("oops", "fallback")).toBe("fallback");
  });

  it("extracts voice-meta, merges tool-results, and strips SVG tool images", () => {
    const raw = [
      {
        id: "m1",
        role: "assistant",
        partsJson: [
          { type: "voice-meta", voiceCallId: "vc-1" },
          { type: "text", text: "Searching now" },
          {
            type: "tool-call",
            toolCallId: "tc-1",
            toolName: "web_search",
            input: { query: "helloovo" },
          },
          {
            type: "tool-call",
            toolCallId: "tc-2",
            toolName: "exec",
            input: { command: "false" },
          },
        ],
      },
      {
        id: "m2",
        role: "tool",
        partsJson: [
          {
            type: "tool-result",
            toolCallId: "tc-1",
            toolName: "web_search",
            output: {
              value: {
                ok: true,
                images: [
                  { url: "/api/workspaces/w1/files/raw?path=a.png", mime: "image/png", name: "ok" },
                  { url: "/api/workspaces/w1/files/raw?path=b.svg", mime: "image/svg+xml", name: "svg" },
                  { url: "https://evil.example/x.png", mime: "image/png", name: "ext" },
                  { url: "//evil.example/y.png", mime: "image/png", name: "proto" },
                ],
              },
            },
          },
          {
            type: "tool-result",
            toolCallId: "tc-2",
            toolName: "exec",
            output: { type: "error-text", value: "Command failed" },
          },
        ],
      },
    ];

    const normalized = normalizeMessagesWithToolResults(raw);
    expect(normalized).toHaveLength(2);
    const assistant = normalized[0]!;
    expect(assistant.source).toBe("voice");
    expect(assistant.voiceCallId).toBe("vc-1");
    expect(assistant.content).toBe("Searching now");
    expect(assistant.toolCalls).toHaveLength(2);
    expect(assistant.toolCalls![0]).toMatchObject({
      toolCallId: "tc-1",
      ok: true,
      status: "ok",
    });
    expect(assistant.toolCalls![0]!.images).toEqual([
      { url: "/api/workspaces/w1/files/raw?path=a.png", mime: "image/png", name: "ok" },
    ]);
    expect(assistant.toolCalls![1]).toMatchObject({
      toolCallId: "tc-2",
      ok: false,
      status: "error",
      summary: "Command failed",
    });
  });
});

describe("formatDuration", () => {
  it("formats numeric seconds in clock style by default and compact style on request", () => {
    expect(formatDuration(0)).toBe("00:00");
    expect(formatDuration(65.9)).toBe("01:05");
    expect(formatDuration(-5)).toBe("00:00");
    expect(formatDuration(Number.NaN)).toBe("");
    expect(formatDuration(42, "compact")).toBe("42s");
    expect(formatDuration(125, "compact")).toBe("2m 5s");
  });

  it("formats start/finish timestamp ranges in compact style by default and clock style on request", () => {
    expect(
      formatDuration({
        startedAt: "2026-12-27T10:00:00.000Z",
        finishedAt: "2026-12-27T10:00:45.400Z",
      }),
    ).toBe("45s");
    expect(
      formatDuration({
        startedAt: "2026-12-27T10:00:00.000Z",
        finishedAt: "2026-12-27T10:02:05.000Z",
      }),
    ).toBe("2m 5s");
    expect(
      formatDuration(
        {
          startedAt: "2026-12-27T10:00:00.000Z",
          finishedAt: "2026-12-27T10:02:05.000Z",
        },
        "clock",
      ),
    ).toBe("02:05");
    expect(formatDuration({ startedAt: "invalid", finishedAt: null })).toBe("");
  });
});

describe("approvalArgsOf", () => {
  it("prefers argsSummary and falls back to argumentsJson or empty object", () => {
    expect(
      approvalArgsOf({
        id: "a1",
        argsSummary: { path: "/safe" },
        argumentsJson: { path: "/fallback" },
      }),
    ).toEqual({ path: "/safe" });
    expect(
      approvalArgsOf({
        id: "a2",
        argumentsJson: { command: "ls" },
      }),
    ).toEqual({ command: "ls" });
    expect(approvalArgsOf({ id: "a3" })).toEqual({});
  });
});

it("renders the current time zone and locale after changing preferences", () => {
  const date = new Date("2026-01-01T03:15:00Z");
  for (const [locale, timeZone] of [["en", "UTC"], ["zh", "UTC"], ["zh", "Asia/Shanghai"]] as const) {
    const expected = new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
      timeZone, hour: "2-digit", minute: "2-digit",
    }).format(date);
    expect(formatTime(date, timeZone, locale)).toBe(expected);
    expect(formatTime(date, timeZone, locale)).toBe(expected);
  }
});

describe("groupDisplayMessages", () => {
  it("reuses settled rows without accumulating live text on the cached tail", () => {
    const rows = [
      { id: "u1", role: "user", content: "Hello" },
      { id: "a1", role: "assistant", content: "Step one" },
    ];
    const history = groupPersistedMessages(rows);
    const initial = structuredClone(history);
    for (const content of ["Step", "Step two"]) {
      const live = { ...createInitialLiveRun("r1"), content };
      const { items } = groupDisplayMessages(rows, live, { canMergeLive: true, streaming: true }, history);
      expect(items[0]).toBe(history[0]);
      expect(items[1]).not.toBe(history[1]);
      expect(items[1]?.content).toBe("Step one\n\n" + content);
      expect(history).toEqual(initial);
    }
  });

  it("merges consecutive assistant steps across invisible tool rows, merges trailing live, respects boundaries, and dedupes toolCallIds", () => {
    const persisted: ChatMessage[] = [
      { id: "u1", role: "user", content: "hi" },
      {
        id: "a1",
        role: "assistant",
        content: "Step 1",
        thinking: "Plan A",
        toolCalls: [
          { toolCallId: "tc-1", toolName: "read_file", status: "running" },
        ],
      },
      { id: "t1", role: "tool", content: "" },
      {
        id: "a2",
        role: "assistant",
        content: "Step 2",
        thinking: "Plan B",
        source: "voice",
        toolCalls: [
          { toolCallId: "tc-1", toolName: "read_file", status: "ok", summary: "done" },
          { toolCallId: "tc-2", toolName: "web_search", status: "ok" },
        ],
      },
      { id: "div1", role: "system_divider", content: "Compacted" },
      {
        id: "a3",
        role: "assistant",
        content: "After divider",
        toolCalls: [{ toolCallId: "tc-3", toolName: "exec", status: "running" }],
      },
    ];
    const live: LiveRun = {
      runId: "r1",
      startedAt: "2026-12-27T10:00:00.000Z",
      content: "Final text",
      thinking: "Final thought",
      thinkingActive: true,
      pendingStepBoundary: false,
      toolCalls: [
        { toolCallId: "tc-3", toolName: "exec", status: "ok", summary: "exit 0" },
      ],
      segments: [
        {
          kind: "work",
          key: "r1-step-0",
          steps: [
            {
              key: "r1-step-0",
              thinking: "Final thought",
              toolCalls: [
                { toolCallId: "tc-3", toolName: "exec", status: "ok", summary: "exit 0" },
              ],
            },
          ],
        },
        { kind: "text", key: "r1-text-1", content: "Final text" },
      ],
      error: null,
      failed: false,
      status: "running",
    };

    const merged = groupDisplayMessages(persisted, live, {
      canMergeLive: true,
      streaming: true,
    });
    expect(merged.liveMerged).toBe(true);
    expect(merged.items.map((item) => item.role)).toEqual([
      "user",
      "assistant",
      "system_divider",
      "assistant",
    ]);

    const firstAssistant = merged.items[1]!;
    expect(firstAssistant.content).toBe("Step 1\n\nStep 2");
    expect(firstAssistant.thinking).toBe("Plan A\n\nPlan B");
    expect(firstAssistant.source).toBe("voice");
    expect(firstAssistant.toolCalls).toHaveLength(2);
    expect(firstAssistant.toolCalls[0]).toMatchObject({
      toolCallId: "tc-1",
      status: "ok",
      summary: "done",
    });

    const lastAssistant = merged.items[3]!;
    expect(lastAssistant.content).toBe("After divider\n\nFinal text");
    expect(lastAssistant.thinking).toBe("Final thought");
    expect(lastAssistant.streaming).toBe(true);
    expect(lastAssistant.thinkingActive).toBe(true);
    expect(lastAssistant.toolCalls).toEqual([
      { toolCallId: "tc-3", toolName: "exec", status: "ok", summary: "exit 0" },
    ]);

    const unmerged = groupDisplayMessages(persisted, live, {
      canMergeLive: false,
      streaming: true,
    });
    expect(unmerged.liveMerged).toBe(false);
    expect(unmerged.items[3]!.content).toBe("After divider");
  });

  it("strips already-persisted pre-steer segments from the trailing live continuation bubble", () => {
    const persisted: ChatMessage[] = [
      { id: "u1", role: "user", content: "Start task", createdAt: "2026-12-29T07:47:00.000Z" },
      {
        id: "a1",
        role: "assistant",
        content: "收到，马上开工。先配置和工具脚本，再测试连接：",
        thinking: "先检查账户并创建定时任务",
        toolCalls: [
          { toolCallId: "tc-pre-1", toolName: "exec", status: "ok", summary: "ok" },
        ],
        createdAt: "2026-12-29T07:48:00.000Z",
      },
      { id: "u2", role: "user", content: "你自由发挥即可", createdAt: "2026-12-29T07:50:00.000Z" },
    ];
    const live: LiveRun = {
      runId: "r-steer",
      startedAt: "2026-12-29T07:47:00.000Z",
      content: "收到，马上开工。先配置和工具脚本，再测试连接：\n\n好，按你说的改成 build 模式。",
      thinking: "先检查账户并创建定时任务",
      thinkingActive: true,
      pendingStepBoundary: false,
      toolCalls: [
        { toolCallId: "tc-pre-1", toolName: "exec", status: "ok", summary: "ok" },
        { toolCallId: "tc-post-1", toolName: "ovo_cron_update", status: "running" },
      ],
      segments: [
        {
          kind: "work",
          key: "r-steer-step-0",
          steps: [
            {
              key: "r-steer-step-0",
              thinking: "先检查账户并创建定时任务",
              toolCalls: [
                { toolCallId: "tc-pre-1", toolName: "exec", status: "ok", summary: "ok" },
              ],
            },
          ],
        },
        { kind: "text", key: "r-steer-text-0", content: "收到，马上开工。先配置和工具脚本，再测试连接：" },
        {
          kind: "work",
          key: "r-steer-step-1",
          steps: [
            {
              key: "r-steer-step-1",
              thinking: "根据用户插队补充更新 cron",
              toolCalls: [
                { toolCallId: "tc-post-1", toolName: "ovo_cron_update", status: "running" },
              ],
            },
          ],
        },
        { kind: "text", key: "r-steer-text-1", content: "好，按你说的改成 build 模式。" },
      ],
      error: null,
      failed: false,
      status: "running",
    };

    // Case 1: steer user row is currently last (no post-steer assistant row persisted yet).
    const duringSteer = groupDisplayMessages(persisted, live, {
      canMergeLive: true,
      streaming: true,
    });
    expect(duringSteer.liveMerged).toBe(false);
    expect(duringSteer.liveRemainder).not.toBeNull();
    expect(duringSteer.liveRemainder!.timestamp).toBeUndefined();
    expect(duringSteer.liveRemainder!.content).toBe("好，按你说的改成 build 模式。");
    expect(duringSteer.liveRemainder!.segments.map((s) => s.key)).toEqual([
      "r-steer-step-1",
      "r-steer-text-1",
    ]);

    // Case 2: post-steer assistant row started persisting; pre-steer steps must not replay inside it.
    const afterPostStep = groupDisplayMessages(
      [
        ...persisted,
        {
          id: "a2",
          role: "assistant",
          content: "",
          toolCalls: [{ toolCallId: "tc-post-1", toolName: "ovo_cron_update", status: "ok" }],
          createdAt: "2026-12-29T07:51:00.000Z",
        },
      ],
      live,
      { canMergeLive: true, streaming: true },
    );
    expect(afterPostStep.liveMerged).toBe(true);
    expect(afterPostStep.liveRemainder).toBeNull();
    const postAssistant = afterPostStep.items[3]!;
    expect(postAssistant.content).toBe("好，按你说的改成 build 模式。");
    expect(postAssistant.toolCalls.map((tc) => tc.toolCallId)).toEqual(["tc-post-1"]);
    expect(postAssistant.segments.some((s) => s.kind === "text" && s.content.includes("收到，马上开工"))).toBe(false);

    // Case 3: brand-new unrelated short turn must NOT be stripped against an earlier turn.
    const freshTurn = groupDisplayMessages(
      [
        { id: "u1", role: "user", content: "hi", createdAt: "2026-12-29T07:40:00.000Z" },
        { id: "a1", role: "assistant", content: "好的", createdAt: "2026-12-29T07:40:05.000Z" },
        { id: "u2", role: "user", content: "again", createdAt: "2026-12-29T07:41:00.000Z" },
      ],
      {
        ...live,
        content: "好的",
        thinking: "",
        toolCalls: [],
        segments: [{ kind: "text", key: "fresh-t0", content: "好的" }],
      },
      { canMergeLive: true, streaming: true },
    );
    expect(freshTurn.liveRemainder).toBeNull();
  });

  it("splits compacted summary messages behind a visible Compacted divider instead of merging into prior assistant turns", () => {
    const grouped = groupDisplayMessages(
      [
        { id: "a1", role: "assistant", content: "Old reply", createdAt: "2026-12-29T12:00:00.000Z" },
        {
          id: "sum1",
          role: "assistant",
          content: "[Compacted summary of 17 messages]\n\n目标与约束\n- 保持配置",
          isCompactedSummary: true,
          createdAt: "2026-12-29T12:05:00.000Z",
        },
        { id: "u2", role: "user", content: "Next question", createdAt: "2026-12-29T12:06:00.000Z" },
      ],
      null,
      { canMergeLive: true, streaming: false },
    );

    expect(grouped.items.map((item) => item.role)).toEqual([
      "assistant",
      "system_divider",
      "assistant",
      "user",
    ]);
    expect(grouped.items[0]!.content).toBe("Old reply");
    expect(grouped.items[1]!.content).toBe("Compacted · 17 messages");
    expect(grouped.items[2]!.content).toBe("目标与约束\n- 保持配置");
  });

  it("places a finished unpersisted live reply before optimistic follow-ups without duplicating persisted runs", () => {
    const liveReply = {
      runId: "run-prev",
      startedAt: "2026-12-29T14:42:38.000Z",
      thinkingActive: false,
      pendingStepBoundary: false,
      content: "我检查了一下，Alpaca news 接口是通的。",
      thinking: "",
      toolCalls: [],
      segments: [
        {
          kind: "text" as const,
          key: "run-prev-text-0",
          content: "我检查了一下，Alpaca news 接口是通的。",
        },
      ],
      error: null,
      failed: false,
      status: "completed",
    };

    const unpersisted = groupDisplayMessages(
      [{ id: "u1", role: "user", content: "你上哪儿读新闻？", createdAt: "2026-12-29T14:42:38.000Z" }],
      liveReply,
      { canMergeLive: true, streaming: false },
    );
    expect(unpersisted.liveMerged).toBe(true);
    expect(unpersisted.items.map((item) => item.role)).toEqual(["user", "assistant"]);
    expect(unpersisted.items[1]!.content).toBe("我检查了一下，Alpaca news 接口是通的。");

    const alreadyPersisted = groupDisplayMessages(
      [
        { id: "u1", role: "user", content: "你上哪儿读新闻？", createdAt: "2026-12-29T14:42:38.000Z" },
        {
          id: "a1",
          role: "assistant",
          content: "我检查了一下，Alpaca news 接口是通的。",
          createdAt: "2026-12-29T14:43:08.000Z",
        },
        { id: "u2", role: "user", content: "下一句", createdAt: "2026-12-29T14:43:13.000Z" },
      ],
      liveReply,
      { canMergeLive: true, streaming: false },
    );
    expect(alreadyPersisted.liveMerged).toBe(true);
    expect(alreadyPersisted.items.map((item) => item.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);

    const shortAlreadyPersisted = groupDisplayMessages(
      [
        { id: "u1", role: "user", content: "hi", createdAt: "2026-12-29T14:42:38.000Z" },
        { id: "a1", role: "assistant", content: "好的", createdAt: "2026-12-29T14:42:40.000Z" },
        { id: "u2", role: "user", content: "next", createdAt: "2026-12-29T14:42:41.000Z" },
      ],
      {
        ...liveReply,
        content: "好的",
        segments: [{ kind: "text" as const, key: "short-t0", content: "好的" }],
      },
      { canMergeLive: true, streaming: false },
    );
    expect(shortAlreadyPersisted.liveMerged).toBe(true);
    expect(shortAlreadyPersisted.items.map((item) => item.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
  });
});

describe("ChatMessageView dividers", () => {
  const renderDivider = (content: string) =>
    renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ChatMessageView, {
          role: "system_divider",
          userName: "You",
          content,
        }),
      ),
    );

  it("uses prominent horizontal dividers only for /new and /compact and subtle notices for background task updates", () => {
    const newTopicHtml = renderDivider("New topic");
    expect(newTopicHtml).toContain('data-ovo-divider="1"');

    const compactHtml = renderDivider("Compacted · 17 messages");
    expect(compactHtml).toContain('data-ovo-divider="1"');

    const execNoticeHtml = renderDivider("exec (server) · completed — exit_code: 0 stdout: ok");
    expect(execNoticeHtml).toContain('data-ovo-notice="1"');
    expect(execNoticeHtml).not.toContain('data-ovo-divider="1"');
    expect(execNoticeHtml).not.toMatch(/\bmy-\d+/);

    const multilineHtml = renderDivider("Commands:\n/new\n/compact");
    expect(multilineHtml).toContain('data-ovo-notice="1"');
    expect(multilineHtml).not.toContain('data-ovo-divider="1"');
    expect(multilineHtml).not.toMatch(/\bmy-\d+/);
  });
});

describe("Markdown", () => {
  it("renders headings without blank lines, nested inline code in bold, GFM tables, and neutralizes unsafe links", () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        content: [
          "### 硬件与配额",
          "- **各目录下的 `SKILL.md`**：说明文档",
          "",
          "| A | B |",
          "| --- | --- |",
          "| 1 | 2 |",
          "",
          "[bad](javascript:alert(1))",
          "[ok](https://example.com)",
          "[data](data:text/html,<script>alert(1)</script>)",
        ].join("\n"),
      }),
    );
    expect(html).toMatch(/<h3[^>]*>硬件与配额<\/h3>/);
    expect(html).toMatch(/data-streamdown="strong"[^>]*>各目录下的 <code[^>]*>SKILL\.md<\/code><\/span>/);
    expect(html).toMatch(/<table[^>]*>/);
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).toContain('href="https://example.com/"');
    expect(html).toContain('rel="noreferrer noopener"');
  });

  it("renders incomplete streaming markdown without throwing", () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        streaming: true,
        content: "Checking **bold text\n\n```ts\nconst x = 1;",
      }),
    );
    expect(html).toContain("bold text");
    expect(html).toContain("const x = 1;");
  });
});

describe("custom provider metadata isolation", () => {
  const litellmCatalog: CatalogEntry[] = [
    {
      provider: "openai",
      litellmProvider: "openai",
      modelId: "gpt-4.1",
      displayName: "GPT-4.1",
      contextWindow: 1_047_576,
      supportsReasoning: true,
      reasoningLevels: ["provider-default", "low", "medium", "high", "xhigh"],
    },
  ];

  it("never falls back to LiteLLM catalog for custom providers", () => {
    const customUnset: ProviderCredential = {
      id: "cred-custom-1",
      label: "Relay",
      provider: "openai_compatible",
      baseUrl: "https://relay.example/v1",
      capability: "chat",
      modelIds: ["gpt-4.1"],
      endpoints: [
        {
          modelId: "gpt-4.1",
          supportsVision: false,
          contextWindow: null,
          reasoningLevels: null,
        },
      ],
    };

    expect(
      resolveReasoningTiersForModel("gpt-4.1", customUnset, litellmCatalog),
    ).toEqual(["provider-default"]);
    expect(mergeCatalogModels(customUnset, litellmCatalog)).toEqual([
      { modelId: "gpt-4.1", name: "gpt-4.1" },
    ]);

    const customExplicit: ProviderCredential = {
      ...customUnset,
      endpoints: [
        {
          modelId: "gpt-4.1",
          supportsVision: true,
          contextWindow: 64_000,
          reasoningLevels: ["low", "high", "max"],
        },
      ],
    };

    expect(
      resolveReasoningTiersForModel("gpt-4.1", customExplicit, litellmCatalog),
    ).toEqual(["provider-default", "low", "high", "max"]);
    expect(mergeCatalogModels(customExplicit, litellmCatalog)).toEqual([
      { modelId: "gpt-4.1", name: "gpt-4.1", contextWindow: 64_000 },
    ]);
  });

  it("keeps LiteLLM catalog metadata for built-in official presets", () => {
    const official: ProviderCredential = {
      id: "cred-openai",
      label: "OpenAI",
      provider: "openai",
      baseUrl: null,
      capability: "chat",
      modelIds: ["gpt-4.1"],
      endpoints: [],
    };

    expect(
      resolveReasoningTiersForModel("gpt-4.1", official, litellmCatalog),
    ).toEqual(["provider-default", "low", "medium", "high", "xhigh"]);
    expect(mergeCatalogModels(official, litellmCatalog)).toEqual([
      { modelId: "gpt-4.1", name: "GPT-4.1", contextWindow: 1_047_576 },
    ]);
  });
});

describe("user attachment extraction and marker stripping", () => {
  it("strips synthetic image/file lines, builds raw attachment URLs, and handles legacy PDF text", () => {
    const raw = [
      {
        id: "u-img",
        role: "user",
        partsJson: [
          { type: "text", text: "帮我看看这张图" },
          {
            type: "text",
            text: "[Image attachment: /workspace/attachments/image.png (image/png, 131722 bytes) — attached inline when vision is enabled; do not call read_file on it unless you need the file on disk.]",
          },
          {
            type: "image-ref",
            storageKey: "users/u1/workspace/attachments/1798-image.png",
            filename: "image.png",
            mimeType: "image/png",
            sizeBytes: 131722,
          },
        ],
      },
      {
        id: "u-pdf-new",
        role: "user",
        partsJson: [
          { type: "text", text: "[File attachment: /workspace/attachments/report.pdf (application/pdf, 2048 bytes)]" },
          {
            type: "file-ref",
            storageKey: "users/u1/workspace/attachments/1798-report.pdf",
            filename: "report.pdf",
            mimeType: "application/pdf",
            sizeBytes: 2048,
          },
        ],
      },
      {
        id: "u-pdf-legacy",
        role: "user",
        partsJson: [
          { type: "text", text: "总结一下" },
          { type: "text", text: "[File attachment: /workspace/attachments/old.pdf (application/pdf, 4096 bytes)]" },
        ],
      },
      {
        id: "a-keep",
        role: "assistant",
        partsJson: [
          { type: "text", text: "[Image attachment: /workspace/attachments/example.png (image/png, 10 bytes)]" },
        ],
      },
    ];

    const normalized = normalizeMessagesWithToolResults(raw);
    expect(normalized[0]!.content).toBe("帮我看看这张图");
    expect(normalized[0]!.attachments).toEqual([
      {
        kind: "image",
        url: "/api/attachments/raw?key=users%2Fu1%2Fworkspace%2Fattachments%2F1798-image.png",
        filename: "image.png",
        mimeType: "image/png",
        sizeBytes: 131722,
        storageKey: "users/u1/workspace/attachments/1798-image.png",
      },
    ]);
    expect(normalized[1]!.content).toBe("");
    expect(normalized[1]!.attachments).toEqual([
      {
        kind: "file",
        url: "/api/attachments/raw?key=users%2Fu1%2Fworkspace%2Fattachments%2F1798-report.pdf",
        filename: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 2048,
        storageKey: "users/u1/workspace/attachments/1798-report.pdf",
      },
    ]);
    expect(normalized[2]!.content).toBe("总结一下");
    expect(normalized[2]!.attachments).toEqual([
      {
        kind: "file",
        url: "",
        filename: "old.pdf",
        mimeType: "application/pdf",
        sizeBytes: 4096,
      },
    ]);
    // Assistant text must not be stripped.
    expect(normalized[3]!.content).toContain("[Image attachment:");
  });
});

describe("ask_question helpers and message normalization", () => {
  it("parses (Recommended) suffixes, filters reserved Other options, and builds/validates single + multi answers", () => {
    expect(parseRecommendedLabel("PostgreSQL (Recommended)")).toEqual({
      text: "PostgreSQL",
      recommended: true,
    });
    expect(parseRecommendedLabel("SQLite（推荐）")).toEqual({
      text: "SQLite",
      recommended: true,
    });
    expect(parseRecommendedLabel("MySQL")).toEqual({
      text: "MySQL",
      recommended: false,
    });

    expect(
      filterVisibleOptions([
        { label: "Fast (Recommended)" },
        { label: "Other" },
        { label: "其他" },
        { label: "Safe" },
      ]),
    ).toEqual([{ label: "Fast (Recommended)" }, { label: "Safe" }]);

    const questions = [
      {
        header: "Database",
        question: "Which DB should we use?",
        options: [{ label: "PostgreSQL (Recommended)" }, { label: "SQLite" }],
        multiple: false,
      },
      {
        header: "Features",
        question: "Which features do you want?",
        options: [{ label: "Auth" }, { label: "Cron" }],
        multiple: true,
      },
    ];

    let drafts = createInitialQuestionDrafts(questions);
    const missing = validateAskQuestionDrafts(questions, drafts);
    expect(missing).toEqual({ ok: false, missingIndices: [0, 1] });

    // Single-select keeps radio and custom text mutually exclusive.
    drafts[0] = toggleOptionSelection(drafts[0]!, "PostgreSQL (Recommended)", false);
    drafts[0] = updateOtherText(drafts[0]!, "DuckDB", false);
    expect(drafts[0]).toEqual({ selected: [], otherText: "DuckDB" });
    drafts[0] = toggleOptionSelection(drafts[0]!, "SQLite", false);
    expect(drafts[0]).toEqual({ selected: ["SQLite"], otherText: "" });

    // Multi-select combines checkboxes and custom text.
    drafts[1] = toggleOptionSelection(drafts[1]!, "Auth", true);
    drafts[1] = updateOtherText(drafts[1]!, "Audit log", true);
    expect(buildAskQuestionAnswers(drafts)).toEqual([
      ["SQLite"],
      ["Auth", "Audit log"],
    ]);
    expect(validateAskQuestionDrafts(questions, drafts)).toEqual({
      ok: true,
      answers: [["SQLite"], ["Auth", "Audit log"]],
    });
  });

  it("extracts answered, dismissed, and unattended ask_question tool-results into structured summaries", () => {
    const raw = [
      {
        id: "a1",
        role: "assistant",
        partsJson: [
          {
            type: "tool-call",
            toolCallId: "q-1",
            toolName: "ask_question",
            input: {
              questions: [
                {
                  header: "DB",
                  question: "Which DB?",
                  options: [{ label: "Postgres (Recommended)" }],
                  multiple: false,
                },
              ],
            },
          },
          {
            type: "tool-call",
            toolCallId: "q-2",
            toolName: "ask_question",
            input: { questions: [] },
          },
          {
            type: "tool-call",
            toolCallId: "q-3",
            toolName: "ask_question",
            input: {
              questions: [
                {
                  header: "Env",
                  question: "Deploy target?",
                  options: [{ label: "Prod" }],
                  multiple: false,
                },
              ],
            },
          },
        ],
      },
      {
        id: "t1",
        role: "tool",
        partsJson: [
          {
            type: "tool-result",
            toolCallId: "q-1",
            toolName: "ask_question",
            output: {
              value: {
                ok: true,
                status: "answered",
                questionId: "qid-1",
                answers: [["Postgres (Recommended)"]],
              },
            },
          },
          {
            type: "tool-result",
            toolCallId: "q-2",
            toolName: "ask_question",
            output: {
              value: {
                ok: false,
                status: "dismissed",
                questionId: "qid-2",
                questions: [
                  {
                    header: "Scope",
                    question: "Include tests?",
                    options: [{ label: "Yes" }],
                  },
                ],
                reason: "Decide later",
                error: { code: "question_dismissed", message: "User dismissed" },
              },
            },
          },
          {
            type: "tool-result",
            toolCallId: "q-3",
            toolName: "ask_question",
            output: {
              value: {
                ok: false,
                error: {
                  code: "question_unavailable_unattended",
                  message: "Unavailable in cron runs",
                },
              },
            },
          },
        ],
      },
    ];

    const normalized = normalizeMessagesWithToolResults(raw);
    const calls = normalized[0]!.toolCalls!;
    expect(calls[0]!.askQuestion).toEqual({
      questionId: "qid-1",
      status: "answered",
      questions: [
        {
          header: "DB",
          question: "Which DB?",
          options: [{ label: "Postgres (Recommended)" }],
          multiple: false,
        },
      ],
      answers: [["Postgres (Recommended)"]],
    });
    expect(calls[1]!.askQuestion).toMatchObject({
      questionId: "qid-2",
      status: "dismissed",
      reason: "Decide later",
      message: "User dismissed",
    });
    expect(calls[2]!.askQuestion).toMatchObject({
      status: "unavailable",
      message: "Unavailable in cron runs",
    });
    expect(calls[2]!.askQuestion!.questions).toHaveLength(1);
  });
});

describe("validatePasswordForm", () => {
  it("validates Google-only set-password mode and existing-password change mode", () => {
    // Google-only user (!hasPassword) does not need currentPassword.
    expect(
      validatePasswordForm({
        hasPassword: false,
        currentPassword: "",
        newPassword: "strong-password-123",
        confirmPassword: "strong-password-123",
        minLength: 8,
        maxLength: 128,
      }),
    ).toBeNull();

    // Existing password user requires currentPassword.
    expect(
      validatePasswordForm({
        hasPassword: true,
        currentPassword: "",
        newPassword: "strong-password-123",
        confirmPassword: "strong-password-123",
        minLength: 8,
        maxLength: 128,
      }),
    ).toEqual({ field: "currentPassword", code: "required" });

    // Min/max bounds and mismatch.
    expect(
      validatePasswordForm({
        hasPassword: false,
        currentPassword: "",
        newPassword: "short",
        confirmPassword: "short",
        minLength: 8,
        maxLength: 128,
      }),
    ).toEqual({ field: "newPassword", code: "too_short" });
    expect(
      validatePasswordForm({
        hasPassword: false,
        currentPassword: "",
        newPassword: "x".repeat(129),
        confirmPassword: "x".repeat(129),
        minLength: 8,
        maxLength: 128,
      }),
    ).toEqual({ field: "newPassword", code: "too_long" });
    expect(
      validatePasswordForm({
        hasPassword: true,
        currentPassword: "old-password",
        newPassword: "new-password-1",
        confirmPassword: "new-password-2",
        minLength: 8,
        maxLength: 128,
      }),
    ).toEqual({ field: "confirmPassword", code: "mismatch" });
  });
});

describe("workspaceHelpers", () => {
  it("hides .keep, keeps folders above files, filters, sorts by name/modified/size, and formats labels", () => {
    const entries = [
      { name: ".keep", path: ".keep", type: "file", size: 0, updatedAt: "2026-12-20T00:00:00Z" },
      { name: "notes.md", path: "notes.md", type: "file", size: 120, updatedAt: "2026-12-21T00:00:00Z" },
      { name: "archive.zip", path: "archive.zip", type: "file", size: 9000, updatedAt: "2026-12-23T00:00:00Z" },
      { name: "zeta", path: "zeta", type: "folder", updatedAt: "2026-12-19T00:00:00Z" },
      { name: "alpha", path: "alpha", type: "folder", updatedAt: "2026-12-22T00:00:00Z" },
    ];

    expect(
      sortWorkspaceEntries(entries, "", { field: "name", dir: "asc" }).map((e) => e.name),
    ).toEqual(["alpha", "zeta", "archive.zip", "notes.md"]);

    expect(
      sortWorkspaceEntries(entries, "", { field: "modified", dir: "desc" }).map((e) => e.name),
    ).toEqual(["alpha", "zeta", "archive.zip", "notes.md"]);

    expect(
      sortWorkspaceEntries(entries, "", { field: "size", dir: "desc" }).map((e) => e.name),
    ).toEqual(["alpha", "zeta", "archive.zip", "notes.md"]);

    expect(
      sortWorkspaceEntries(entries, "note", { field: "name", dir: "asc" }).map((e) => e.name),
    ).toEqual(["notes.md"]);

    expect(toggleWorkspaceSort({ field: "name", dir: "asc" }, "name")).toEqual({
      field: "name",
      dir: "desc",
    });
    expect(toggleWorkspaceSort({ field: "name", dir: "asc" }, "modified")).toEqual({
      field: "modified",
      dir: "desc",
    });

    const labels = {
      defaultLabel: "Default",
      privateLabel: "Private",
      shared: "Shared",
      personal: "Personal",
    };
    expect(formatWorkspaceLabel({ id: "w1", name: "Main", isDefault: true }, labels)).toBe(
      "Default · Private",
    );
    expect(
      formatWorkspaceLabel(
        { id: "w2", name: "Docs", ownerUserId: "u-other" },
        labels,
        "u-viewer",
      ),
    ).toBe("Shared · Docs");
    expect(
      formatWorkspaceLabel(
        { id: "w3", name: "Team", ownerUserId: "u-owner", ownerName: "Alice" },
        labels,
        "u-viewer",
      ),
    ).toBe("Alice · Team");
    expect(
      formatWorkspaceLabel(
        { id: "w4", name: "Mine", ownerUserId: "u-viewer", ownerName: "Me" },
        labels,
        "u-viewer",
      ),
    ).toBe("Personal · Mine");
  });
});

describe("chronological 3-level message segments", () => {
  it("splits persisted turns as [work(step1+step2)] -> [text] -> [work(step3)] -> [text] and keeps open artifacts inline", () => {
    const persisted: ChatMessage[] = [
      {
        id: "s1",
        role: "assistant",
        thinking: "First check logs",
        toolCalls: [
          { toolCallId: "tc-1", toolName: "read_file", args: { path: "a.ts" }, status: "ok", durationMs: 40 },
          { toolCallId: "todo-ok", toolName: "todowrite", ok: true, status: "ok" },
        ],
      },
      { id: "t-1", role: "tool", content: "" },
      {
        id: "s2",
        role: "assistant",
        // No reasoning on step 2: must flow directly after step 1 without empty reasoning.
        toolCalls: [
          { toolCallId: "tc-2", toolName: "exec", args: { command: "npm test" }, ok: false, status: "error" },
          { toolCallId: "todo-err", toolName: "todowrite", ok: false, status: "error" },
          {
            toolCallId: "shot-1",
            toolName: "browser_screenshot",
            status: "ok",
            images: [{ url: "/api/workspaces/w1/files/raw?path=s.png", mime: "image/png", name: "Shot" }],
          },
          {
            toolCallId: "ask-1",
            toolName: "ask_question",
            status: "ok",
            askQuestion: {
              status: "answered",
              questions: [{ header: "DB", question: "Which?", options: [{ label: "PG" }] }],
              answers: [["PG"]],
            },
          },
        ],
        content: "Found the issue.",
      },
      {
        id: "s3",
        role: "assistant",
        thinking: "Now apply fix",
        toolCalls: [
          { toolCallId: "tc-3", toolName: "edit_file", args: { file_path: "fix.ts" }, status: "ok", durationMs: 25 },
        ],
      },
      {
        id: "s4",
        role: "assistant",
        content: "All fixed.",
      },
    ];

    const { items } = groupDisplayMessages(persisted, null, {
      canMergeLive: false,
      streaming: false,
    });
    expect(items).toHaveLength(1);
    const segs = items[0]!.segments;
    expect(segs.map((s) => s.kind)).toEqual([
      "work",
      "images",
      "ask_question",
      "text",
      "work",
      "text",
    ]);

    const work1 = segs[0]!;
    expect(work1.kind).toBe("work");
    if (work1.kind === "work") {
      expect(work1.steps).toHaveLength(2);
      expect(work1.steps[0]!.thinking).toBe("First check logs");
      expect(work1.steps[0]!.toolCalls.map((c) => c.toolCallId)).toEqual(["tc-1"]);
      expect(work1.steps[1]!.thinking).toBe("");
      expect(work1.steps[1]!.toolCalls.map((c) => c.toolCallId)).toEqual([
        "tc-2",
        "todo-err",
        "shot-1",
      ]);
    }
    expect(segs[3]).toMatchObject({ kind: "text", content: "Found the issue." });
    expect(segs[4]?.kind).toBe("work");
    expect(segs[5]).toMatchObject({ kind: "text", content: "All fixed." });

    expect(extractToolPreview({ toolCallId: "x", toolName: "exec", args: { command: "ls -la" } })).toBe("ls -la");
    expect(extractToolPreview({ toolCallId: "y", toolName: "edit_file", args: { file_path: "src/a.ts" } })).toBe("src/a.ts");
  });

  it("builds ordered live segments across step_start, reasoning, tools, and interleaved text", () => {
    let state = createInitialLiveRun("run-9", "2026-12-29T10:00:00.000Z");
    state = applyLiveRunEvent(state, { type: "step_start" });
    state = applyLiveRunEvent(state, { type: "reasoning_delta", text: "Checking " });
    state = applyLiveRunEvent(state, { type: "reasoning_delta", text: "logs" });
    state = applyLiveRunEvent(state, {
      type: "tool_call",
      toolCallId: "c1",
      toolName: "read_file",
      args: { path: "app.ts" },
    });
    state = applyLiveRunEvent(state, {
      type: "tool_result",
      toolCallId: "c1",
      toolName: "read_file",
      ok: true,
      durationMs: 18,
      summary: "ok",
    });
    state = applyLiveRunEvent(state, { type: "text_delta", text: "Halfway " });
    state = applyLiveRunEvent(state, { type: "text_delta", text: "there." });
    state = applyLiveRunEvent(state, { type: "step_start" });
    state = applyLiveRunEvent(state, {
      type: "tool_call",
      toolCallId: "c2",
      toolName: "exec",
      args: { command: "npm test" },
    });
    state = applyLiveRunEvent(state, { type: "text_delta", text: "Done!" });

    expect(state.segments.map((s) => s.kind)).toEqual(["work", "text", "work", "text"]);
    expect(state.content).toBe("Halfway there.Done!");
    expect(state.thinking).toBe("Checking logs");
    expect(state.toolCalls.map((c) => c.toolCallId)).toEqual(["c1", "c2"]);
    if (state.segments[0]?.kind === "work") {
      expect(state.segments[0].steps[0]!.thinking).toBe("Checking logs");
      expect(state.segments[0].steps[0]!.toolCalls[0]).toMatchObject({
        toolCallId: "c1",
        status: "ok",
        durationMs: 18,
      });
    }
    if (state.segments[2]?.kind === "work") {
      expect(state.segments[2].steps[0]!.thinking).toBe("");
      expect(state.segments[2].steps[0]!.toolCalls[0]!.toolCallId).toBe("c2");
    }
  });

  it("deduplicates prefix/suffix/extension overlaps when merging live segments onto partially persisted turns", () => {
    const extendedText = mergeLiveSegmentsOntoPersisted(
      [{ kind: "text", key: "t-p", content: "Let me check..." }],
      [{ kind: "text", key: "t-l", content: "Let me check... Done!" }],
    );
    expect(extendedText).toEqual([
      { kind: "text", key: "t-p", content: "Let me check... Done!" },
    ]);

    const subsetText = mergeLiveSegmentsOntoPersisted(
      [{ kind: "text", key: "t-p", content: "Let me check... Done!" }],
      [{ kind: "text", key: "t-l", content: "Done!" }],
    );
    expect(subsetText).toHaveLength(1);

    const nonTrailingPrefix = mergeLiveSegmentsOntoPersisted(
      [
        { kind: "text", key: "t-1", content: "Checking files." },
        {
          kind: "work",
          key: "w-1",
          steps: [{ key: "s-1", thinking: "Inspecting app", toolCalls: [] }],
        },
      ],
      [
        {
          kind: "work",
          key: "w-live",
          steps: [
            {
              key: "s-live",
              thinking: "Inspecting app and tests",
              toolCalls: [{ toolCallId: "tc-2", toolName: "exec", status: "ok" }],
            },
          ],
        },
        { kind: "text", key: "t-live", content: "Checking files. Finished!" },
      ],
    );
    expect(nonTrailingPrefix).toHaveLength(3);
    expect(nonTrailingPrefix[1]).toMatchObject({
      kind: "work",
      steps: [
        {
          key: "s-1",
          thinking: "Inspecting app and tests",
          toolCalls: [{ toolCallId: "tc-2", toolName: "exec", status: "ok" }],
        },
      ],
    });
    expect(nonTrailingPrefix[2]).toMatchObject({
      kind: "text",
      content: "Finished!",
    });
  });
});

describe("voice model sources and desktop popover clamping", () => {
  it("groups voice models by personal / org / shared preserving provider credentials", () => {
    const sources = buildVoiceModelSources(
      [
        {
          credentialId: "c-shared",
          label: "Team Voice",
          provider: "openai",
          protocol: "openai_webrtc",
          modelId: "gpt-4o-realtime-preview",
          scope: "shared",
          orgId: null,
          orgName: null,
          defaultVoice: "alloy",
          voices: ["alloy"],
        },
        {
          credentialId: "c-org",
          label: "Acme Gemini",
          provider: "google",
          protocol: "gemini_live_ws",
          modelId: "gemini-2.5-flash-live",
          scope: "org",
          orgId: "org-1",
          orgName: "Acme",
          defaultVoice: "Puck",
          voices: ["Puck"],
        },
        {
          credentialId: "c-me",
          label: "My OpenAI",
          provider: "openai",
          protocol: "openai_webrtc",
          modelId: "gpt-realtime",
          scope: "personal",
          orgId: null,
          orgName: null,
          defaultVoice: "verse",
          voices: ["verse"],
        },
        {
          credentialId: "c-me",
          label: "My OpenAI",
          provider: "openai",
          protocol: "openai_webrtc",
          modelId: "gpt-realtime-mini",
          scope: "personal",
          orgId: null,
          orgName: null,
          defaultVoice: "verse",
          voices: ["verse"],
        },
      ],
      { personal: "Personal", shared: "Shared" },
    );

    expect(sources.map((s) => s.id)).toEqual(["personal", "org-1", "shared"]);
    expect(sources[0]!.credentials[0]!.modelIds).toEqual([
      "gpt-realtime",
      "gpt-realtime-mini",
    ]);
    expect(sources[1]!.name).toBe("Acme");
    expect(sources[2]!.credentials[0]!.isShared).toBe(true);
  });

  it("clamps desktop popover horizontally and flips vertically when space is tight", () => {
    const clamped = computeDesktopPopoverStyle({
      trigger: { top: 680, bottom: 712, left: 900, right: 1120 },
      desiredWidth: 760,
      placement: "bottom",
      align: "right",
      viewportWidth: 1280,
      viewportHeight: 740,
    });
    expect(clamped.width).toBe(760);
    expect(clamped.left).toBe(360);
    expect(clamped.bottom).toBe(68);
    expect(clamped.top).toBeUndefined();

    const narrow = computeDesktopPopoverStyle({
      trigger: { top: 100, bottom: 132, left: 20, right: 200 },
      desiredWidth: 760,
      placement: "bottom",
      align: "left",
      viewportWidth: 700,
      viewportHeight: 800,
    });
    expect(narrow.width).toBe(676);
    expect(narrow.left).toBe(12);
    expect(narrow.top).toBe(140);
  });

  it("hides fallback reasoning tiers for unmatched voice_realtime models while honoring explicit catalog tiers", () => {
    expect(
      resolveReasoningTiersForModel(
        "gpt-4o-realtime-preview",
        { provider: "openai", capability: "voice_realtime" },
        [],
      ),
    ).toEqual(["provider-default"]);

    expect(
      resolveReasoningTiersForModel(
        "gemini-2.5-flash-native-audio-preview",
        { provider: "google", capability: "voice_realtime" },
        [
          {
            modelId: "gemini-2.5-flash-native-audio-preview",
            provider: "google",
            litellmProvider: "gemini",
            reasoningLevels: ["provider-default", "low", "high"],
          },
        ],
      ),
    ).toEqual(["provider-default", "low", "high"]);

    expect(
      resolveReasoningTiersForModel(
        "gpt-4o-realtime-preview",
        { provider: "openai", capability: "chat" },
        [],
      ),
    ).toEqual(["provider-default", "low", "medium", "high"]);
  });
});

describe("detectClientPlatform", () => {
  it("distinguishes Android/iOS mobile UAs from desktop Linux, macOS, and Windows", () => {
    expect(
      detectClientPlatform(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/130.0.0.0 Mobile Safari/537.36",
        "Linux armv8l",
      ),
    ).toBe("mobile");
    expect(
      detectClientPlatform(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
        "iPhone",
      ),
    ).toBe("mobile");
    expect(
      detectClientPlatform(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0",
        "Linux x86_64",
      ),
    ).toBe("linux");
    expect(
      detectClientPlatform(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
        "MacIntel",
      ),
    ).toBe("darwin");
    expect(
      detectClientPlatform(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Win32",
      ),
    ).toBe("win32");
  });
});

describe("slashTokens", () => {
  it("triggers at start or after whitespace, never when glued to text or URLs", () => {
    expect(findActiveSlashToken("/compact")).toEqual({ start: 0, end: 8, query: "compact" });
    expect(findActiveSlashToken("你好啊 /comp")).toEqual({ start: 4, end: 9, query: "comp" });
    expect(findActiveSlashToken("你好啊 /")).toEqual({ start: 4, end: 5, query: "" });
    expect(findActiveSlashToken("你好啊/compact")).toBeNull();
    expect(findActiveSlashToken("https://example.com/compact")).toBeNull();
    expect(findActiveSlashToken("/workspaces/default")).toBeNull();
    expect(findActiveSlashToken("你好 /compact 后文", 11)).toEqual({
      start: 3,
      end: 11,
      query: "compact",
    });
  });

  it("removes matched token cleanly, unpacks chips minus trailing char, and composes skills", () => {
    const token = findActiveSlashToken("你好啊 /compact 后文", 12)!;
    expect(removeSlashToken("你好啊 /compact 后文", token)).toEqual({
      text: "你好啊 后文",
      caret: 3,
    });
    expect(unpackChipToText("/compact", "")).toEqual({ text: "/compac", caret: 7 });
    expect(unpackChipToText("/new", "第一句话")).toEqual({ text: "/ne 第一句话", caret: 3 });
    expect(composeMessageWithSkills(["/ibkr"], "查持仓")).toBe("/ibkr 查持仓");
    expect(composeMessageWithSkills([], "  hello  ")).toBe("hello");
  });
});
