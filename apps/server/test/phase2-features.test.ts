import { describe, expect, it, vi } from "vitest";
import {
  extractSearchTerms,
  getMemorySoftLimitWarning,
  scoreMemoryChunk,
  splitMemoryIntoChunks,
} from "../src/memory/service.js";
import {
  PermissionEngine,
  clampSubagentMode,
  isSensitiveDotEnvPath,
} from "../src/security/permission-engine.js";
import { executeFrozenTool, type ToolContext } from "../src/agent/tools.js";
import { buildSystemInstructions } from "../src/agent/message-mapping.js";

function baseCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: "run-1",
    conversationId: "conv-1",
    userId: "user-1",
    permissionMode: "build",
    unattended: false,
    triggerSource: "web",
    workspacePrefix: "ws",
    storage: { write: vi.fn(async () => undefined) } as never,
    sandboxProvider: {
      enabled: true,
      kind: "opensandbox",
      create: async () => {
        throw new Error("unused");
      },
    },
    getSandbox: async () => {
      throw new Error("unused");
    },
    emit: () => ({}) as never,
    requestApproval: vi.fn(async () => ({ approved: true })),
    ...overrides,
  };
}

describe("memory chunking, scoring, and soft limits", () => {
  it("splits markdown by headings and scores English + CJK queries", () => {
    const doc = [
      "# Profile",
      "Name is Casey. Works on HelloOvO.",
      "",
      "## Preferences",
      "Prefers npm over pnpm and concise Chinese replies.",
    ].join("\n");
    const chunks = splitMemoryIntoChunks(doc);
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.heading).toBe("Profile");
    expect(chunks[1]!.heading).toBe("Preferences");

    const enTerms = extractSearchTerms("preferences npm");
    expect(
      scoreMemoryChunk({ content: chunks[1]!.content, heading: chunks[1]!.heading }, enTerms),
    ).toBeGreaterThan(
      scoreMemoryChunk({ content: chunks[0]!.content, heading: chunks[0]!.heading }, enTerms),
    );

    const zhTerms = extractSearchTerms("简洁中文回复");
    expect(zhTerms.some((t) => t.includes("中文"))).toBe(true);
  });

  it("warns when memory exceeds 200 lines or 25 KB", () => {
    expect(getMemorySoftLimitWarning("short note")).toBeNull();
    expect(getMemorySoftLimitWarning("line\n".repeat(205))).toContain("200 lines");
    expect(getMemorySoftLimitWarning("a".repeat(26 * 1024))).toContain("25 KB");
  });
});

describe("permission alignment, .env guard, Dream, and subagent clamping", () => {
  const engine = new PermissionEngine();

  it("guards .env files while allowing safe example templates", () => {
    expect(isSensitiveDotEnvPath(".env")).toBe(true);
    expect(isSensitiveDotEnvPath("apps/server/.env.local")).toBe(true);
    expect(isSensitiveDotEnvPath(".env.example")).toBe(false);
    expect(isSensitiveDotEnvPath(".env.sample")).toBe(false);
    expect(isSensitiveDotEnvPath(".env.template")).toBe(false);

    expect(
      engine.evaluate({ mode: "plan", toolName: "read_file", args: { path: ".env" } }).verdict,
    ).toBe("ask");
    expect(
      engine.evaluate({ mode: "plan", toolName: "read_file", args: { path: ".env" }, unattended: true }).verdict,
    ).toBe("deny");
    expect(
      engine.evaluate({ mode: "build", toolName: "read_file", args: { path: ".env.production" } }).verdict,
    ).toBe("ask");
    expect(
      engine.evaluate({ mode: "build", toolName: "read_file", args: { path: ".env.example" } }).verdict,
    ).toBe("allow");
  });

  it("auto-allows external MCP in Build mode, prompts on ovo_* and auto-mode coding CLIs", () => {
    expect(
      engine.evaluate({ mode: "build", toolName: "github__create_issue" }).verdict,
    ).toBe("allow");
    expect(
      engine.evaluate({ mode: "build", toolName: "github__create_issue", unattended: true }).verdict,
    ).toBe("deny");
    expect(
      engine.evaluate({ mode: "build", toolName: "ovo_mcp_add" }).verdict,
    ).toBe("ask");
    for (const cmd of [
      "opencode run --auto refactor src",
      "claude -p --dangerously-skip-permissions fix",
      "codex --full-auto patch",
    ]) {
      expect(
        engine.evaluate({ mode: "build", toolName: "exec", args: { command: cmd } }).verdict,
        cmd,
      ).toBe("ask");
    }
  });

  it("permits Dream to update long-term Memory only (never Soul or exec)", () => {
    expect(
      engine.evaluate({
        mode: "plan",
        isDreamRun: true,
        toolName: "memory_update_doc",
        args: { doc: "memory", content: "# Profile\n- ok" },
      }).verdict,
    ).toBe("allow");
    expect(
      engine.evaluate({
        mode: "plan",
        isDreamRun: true,
        toolName: "memory_update_doc",
        args: { doc: "soul", content: "hacked" },
      }).verdict,
    ).toBe("deny");
    expect(
      engine.evaluate({
        mode: "plan",
        isDreamRun: true,
        toolName: "exec",
        args: { command: "ls" },
      }).verdict,
    ).toBe("deny");
  });

  it("clamps subagent permission mode monotonically without escalation", () => {
    expect(clampSubagentMode("plan", "inherit")).toBe("plan");
    expect(clampSubagentMode("plan", "build")).toBe("plan");
    expect(clampSubagentMode("plan", "unrestricted")).toBe("plan");
    expect(clampSubagentMode("build", "plan")).toBe("plan");
    expect(clampSubagentMode("build", "inherit")).toBe("build");
    expect(clampSubagentMode("build", "unrestricted")).toBe("build");
    expect(clampSubagentMode("unrestricted", "plan")).toBe("plan");
    expect(clampSubagentMode("unrestricted", "build")).toBe("build");
    expect(clampSubagentMode("unrestricted", "inherit")).toBe("unrestricted");
  });

  it("injects permission mode instructions into system prompt without .md file phrasing", () => {
    const prompt = buildSystemInstructions(
      { kind: "main" } as never,
      { permissionMode: "plan" },
    );
    expect(prompt).toContain("Plan (plan)");
    expect(prompt).not.toContain("MEMORY.md");
    expect(prompt).not.toContain("SOUL.md");
  });
});

describe("background exec tool routing", () => {
  it("passes background=true through policy and invokes runBackgroundExec", async () => {
    const runBackgroundExec = vi.fn(async () => ({
      ok: true,
      taskId: "exec-1",
      status: "running" as const,
      note: "launched",
    }));
    const res = await executeFrozenTool(
      baseCtx({ runBackgroundExec }),
      "exec",
      { command: "pytest -q", background: true, ovo_target_device: "lab-pc" },
      "tc-exec-1",
    );
    expect(runBackgroundExec).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "pytest -q",
        targetDevice: "lab-pc",
        toolCallId: "tc-exec-1",
      }),
    );
    expect(res).toMatchObject({ ok: true, taskId: "exec-1", status: "running" });

    // Blocked in plan mode!
    const denied = await executeFrozenTool(
      baseCtx({ permissionMode: "plan", runBackgroundExec }),
      "exec",
      { ovo_target_device: "cloud", command: "pytest -q", background: true },
      "tc-exec-2",
    );
    expect(denied).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });
});
