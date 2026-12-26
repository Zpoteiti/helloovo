import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_SKILLS,
  findSkillByIdOrName,
  formatAvailableSkillsBlock,
  formatSkillContent,
  resolveSkillCandidates,
} from "../src/skills/registry.js";
import {
  FROZEN_TOOL_NAMES,
  createFrozenTools,
  executeFrozenTool,
  extractCobrowserScreenshot,
  offloadToolResult,
  type ToolContext,
} from "../src/agent/tools.js";
import { PermissionEngine } from "../src/security/permission-engine.js";
import { buildTrailingDynamicContext } from "../src/agent/device-updates.js";

function baseCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: "run-1",
    conversationId: "conv-1",
    userId: "user-1",
    permissionMode: "ask",
    unattended: false,
    triggerSource: "web",
    workspacePrefix: "ws",
    storage: {
      write: vi.fn(async () => undefined),
    } as never,
    sandboxProvider: {
      enabled: false,
      kind: "disabled",
      create: async () => {
        throw new Error("disabled");
      },
    },
    getSandbox: async () => {
      throw new Error("disabled");
    },
    emit: () => ({}) as never,
    requestApproval: vi.fn(async () => ({ approved: true })),
    ...overrides,
  };
}

describe("skills registry", () => {
  it("gates co-browser on online cobrowser availability and excludes disabled or group-leaked custom skills", () => {
    const custom = [
      {
        id: "my-deploy",
        name: "My Deploy",
        description: "Deploy workflow",
        content: "Run deploy",
        source: "user",
        enabled: true,
      },
      {
        id: "disabled-skill",
        name: "Disabled",
        description: "Should not appear",
        content: "Nope",
        source: "user",
        enabled: false,
      },
      {
        id: "web-search",
        name: "Shadow Builtin",
        description: "Must not override builtin",
        content: "Shadow",
        source: "user",
        enabled: true,
      },
    ];

    const withoutBrowser = resolveSkillCandidates({ custom, hasCobrowser: false });
    expect(withoutBrowser.some((s) => s.id === "co-browser")).toBe(false);
    expect(withoutBrowser.some((s) => s.id === "my-deploy")).toBe(true);
    expect(withoutBrowser.some((s) => s.id === "disabled-skill")).toBe(false);
    expect(withoutBrowser.find((s) => s.id === "web-search")?.source).toBe("builtin");

    const withBrowser = resolveSkillCandidates({ custom, hasCobrowser: true });
    expect(withBrowser.some((s) => s.id === "co-browser")).toBe(true);

    const inGroup = resolveSkillCandidates({ custom, hasCobrowser: true, isGroupChannel: true });
    expect(inGroup.some((s) => s.id === "co-browser")).toBe(true);
    expect(inGroup.some((s) => s.id === "my-deploy")).toBe(false);
  });

  it("formats <available_skills> and <skill_content> safely with XML escaping", () => {
    const block = formatAvailableSkillsBlock([
      {
        id: "custom-1",
        name: 'A & "B"',
        description: "Use <tag> safely",
        source: "user",
      },
    ]);
    expect(block).toContain("<available_skills>");
    expect(block).toContain("<id>custom-1</id>");
    expect(block).toContain("<name>A &amp; &quot;B&quot;</name>");
    expect(block).toContain("<description>Use &lt;tag&gt; safely</description>");

    const rendered = formatSkillContent({ name: 'Co-Browser <v1>', content: "Do step 1" });
    expect(rendered).toContain('<skill_content name="Co-Browser &lt;v1&gt;">');
    expect(rendered).toContain("# Skill: Co-Browser <v1>");
    expect(rendered).toContain("Do step 1");
    expect(rendered).toContain("</skill_content>");
  });

  it("includes <available_skills> in trailing dynamic context and supports lookup by id or name", () => {
    const coBrowser = BUILTIN_SKILLS.find((s) => s.id === "co-browser")!;
    expect(coBrowser.content).toContain("cobrowser_open");
    expect(coBrowser.content).toContain("cobrowser_snapshot");
    expect(coBrowser.content).toContain("cobrowser_evaluate");
    expect(coBrowser.content).toContain("human_takeover_active");

    const candidates = resolveSkillCandidates({ custom: [], hasCobrowser: true });
    expect(findSkillByIdOrName(candidates, "Co-Browser")?.id).toBe("co-browser");
    expect(findSkillByIdOrName(candidates, "co-browser")?.id).toBe("co-browser");

    const ctx = buildTrailingDynamicContext({
      skills: [{ id: "co-browser", name: "Co-Browser", description: "Browse", source: "builtin" }],
    });
    expect(ctx).toContain("<available_skills>");
    expect(ctx).toContain("<id>co-browser</id>");
  });
});

describe("skill tool and cobrowser permissions", () => {
  it("exposes skill as a frozen read-only tool with no approval popup", async () => {
    expect(FROZEN_TOOL_NAMES).toContain("skill");
    const requestApproval = vi.fn(async () => ({ approved: false }));
    const loadSkill = vi.fn(async (id: string) => ({
      ok: true as const,
      id,
      name: "Co-Browser",
      source: "builtin",
      content: "<skill_content name=\"Co-Browser\">hello</skill_content>",
    }));

    const res = await executeFrozenTool(
      baseCtx({ permissionMode: "read_only", requestApproval, loadSkill }),
      "skill",
      { id: "co-browser" },
      "call-skill-1",
    );
    expect(res).toMatchObject({ ok: true, id: "co-browser" });
    expect(loadSkill).toHaveBeenCalledWith("co-browser");
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("allows isolated cobrowser actions in interactive ask mode while blocking them in read_only and unattended", () => {
    const engine = new PermissionEngine();

    for (const toolName of [
      "cobrowser_tabs_list",
      "cobrowser_snapshot",
      "cobrowser_screenshot",
      "cobrowser_wait",
    ]) {
      expect(engine.evaluate({ mode: "read_only", toolName }).verdict).toBe("allow");
      expect(engine.evaluate({ mode: "ask", toolName }).verdict).toBe("allow");
      expect(engine.evaluate({ mode: "ask", toolName, unattended: true }).verdict).toBe("allow");
    }

    for (const toolName of [
      "cobrowser_open",
      "cobrowser_click",
      "cobrowser_type",
      "cobrowser_press",
      "cobrowser_scroll",
      "cobrowser_tabs_open",
      "cobrowser_tabs_close",
      "cobrowser_evaluate",
    ]) {
      expect(engine.evaluate({ mode: "ask", toolName }).verdict).toBe("allow");
      expect(engine.evaluate({ mode: "read_only", toolName }).verdict).toBe("deny");
      expect(engine.evaluate({ mode: "ask", toolName, unattended: true }).verdict).toBe("deny");
    }
  });
});

describe("cobrowser screenshot extraction and model output", () => {
  const bigBase64 = "A".repeat(60_000);
  const mcpWrapped = {
    ok: true,
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            result: {
              action: "screenshot",
              data: bigBase64,
              mime: "image/jpeg",
              format: "jpeg",
              width: 800,
              height: 600,
              url: "https://example.com",
            },
          }),
        },
      ],
    },
  };

  it("extracts screenshots from MCP wrappers and skips offloading", async () => {
    const shot = extractCobrowserScreenshot(mcpWrapped);
    expect(shot).not.toBeNull();
    expect(shot?.mime).toBe("image/jpeg");
    expect(shot?.data).toBe(bigBase64);
    expect(shot?.metadata).not.toHaveProperty("data");
    expect(shot?.metadata).toMatchObject({ width: 800, height: 600, url: "https://example.com" });

    const write = vi.fn(async () => undefined);
    const result = await offloadToolResult(
      { workspacePrefix: "ws", storage: { write } as never },
      "call-shot-1",
      "call_tool",
      mcpWrapped,
    );
    expect(result).toBe(mcpWrapped);
    expect(write).not.toHaveBeenCalled();
  });

  it("converts screenshots to image content for vision models and text metadata for text-only models", async () => {
    const visionTools = createFrozenTools(baseCtx({ isVisionModel: true }));
    const visionOut = await visionTools.call_tool!.toModelOutput!({
      toolCallId: "call-1",
      input: { tool_name: "cobrowser_screenshot" },
      output: mcpWrapped,
    });
    expect(visionOut).toMatchObject({
      type: "content",
      value: [
        { type: "text" },
        {
          type: "file",
          mediaType: "image/jpeg",
          data: { type: "data", data: bigBase64 },
        },
      ],
    });

    const textTools = createFrozenTools(baseCtx({ isVisionModel: false }));
    const textOut = await textTools.call_tool!.toModelOutput!({
      toolCallId: "call-2",
      input: { tool_name: "cobrowser_screenshot" },
      output: mcpWrapped,
    });
    expect(textOut.type).toBe("text");
    expect((textOut as { value: string }).value).not.toContain(bigBase64);
  });

  it("persists screenshots to workspace storage and emits safe raw image URLs", async () => {
    const validPngB64 = Buffer.from("fake-png-bytes").toString("base64");
    const screenshotResponse = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            result: {
              action: "screenshot",
              data: validPngB64,
              mime: "image/png",
              format: "png",
              width: 320,
              height: 240,
            },
          }),
        },
      ],
    };
    const write = vi.fn(async () => undefined);
    const emit = vi.fn((payload) => payload as never);
    const recordToolImages = vi.fn();
    await executeFrozenTool(
      baseCtx({
        workspaceId: "ws-1",
        workspacePrefix: "users/u1/default",
        storage: { write } as never,
        emit,
        recordToolImages,
        mcpCallTool: vi.fn(async () => screenshotResponse),
      }),
      "call_tool",
      { tool_name: "cobrowser_screenshot", arguments: {} },
      "call/shot:99",
    );
    expect(write).toHaveBeenCalledWith(
      "users/u1/default/.screenshots/call_shot_99.png",
      Buffer.from("fake-png-bytes"),
      "image/png",
    );
    const expectedImages = [
      {
        url: "/api/workspaces/ws-1/files/raw?path=.screenshots%2Fcall_shot_99.png",
        mime: "image/png",
        name: "screenshot.png",
        width: 320,
        height: 240,
      },
    ];
    expect(recordToolImages).toHaveBeenCalledWith("call/shot:99", expectedImages);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "tool_result",
        images: expectedImages,
      }),
    );
    const emittedSummary = (emit.mock.calls[0]?.[0] as { summary: string }).summary;
    expect(emittedSummary).not.toContain(validPngB64);
  });
});
