import { describe, expect, it } from "vitest";
import {
  adaptDeskDiveArgsForVision,
  extractCobrowserScreenshot,
} from "../src/agent/tools.js";
import {
  PermissionEngine,
  classifyTool,
  isRiskyDesktopAction,
  normalizeDeskDiveToolName,
} from "../src/security/permission-engine.js";
import {
  BUILTIN_SKILLS,
  DESKTOP_CONTROL_SKILL_ID,
  filterSkillsForPrompt,
  type SkillSummary,
} from "../src/skills/registry.js";

describe("DeskDive desktop-control permission gating", () => {
  const engine = new PermissionEngine();

  it("normalizes deskdive tool names with or without server prefix", () => {
    expect(normalizeDeskDiveToolName("deskdive__desktop_observe")).toBe("desktop_observe");
    expect(normalizeDeskDiveToolName("desktop_act")).toBe("desktop_act");
    expect(normalizeDeskDiveToolName("DESKDIVE__SESSION_STOP")).toBe("session_stop");
  });

  it("classifies observe/status/stop/annotate as read and allows them in Plan mode", () => {
    for (const toolName of [
      "desktop_observe",
      "deskdive__desktop_observe",
      "deskdive__session_status",
      "deskdive__session_stop",
      "deskdive__overlay_annotate",
    ]) {
      expect(classifyTool(toolName)).toBe("read");
      expect(engine.evaluate({ mode: "read_only", toolName }).verdict).toBe("allow");
      expect(engine.evaluate({ mode: "ask", toolName }).verdict).toBe("allow");
    }
  });

  it("denies mutating desktop_act and session_resume in Plan (read_only) mode", () => {
    expect(engine.evaluate({ mode: "read_only", toolName: "deskdive__desktop_act" }).verdict).toBe(
      "deny",
    );
    expect(engine.evaluate({ mode: "read_only", toolName: "session_resume" }).verdict).toBe("deny");
  });

  it("allows routine interactive desktop clicks/typing in Build mode", () => {
    const decision = engine.evaluate({
      mode: "ask",
      toolName: "deskdive__desktop_act",
      args: { action: "click", node_id: "n42", label: "Add Layer Mask" },
    });
    expect(decision.verdict).toBe("allow");
  });

  it("requires approval for high-risk EN/ZH desktop actions and destructive hotkeys in Build mode", () => {
    const riskySamples = [
      { action: "click", label: "Delete Project" },
      { action: "click", target: "Confirm Payment" },
      { action: "click", label: "Send Email" },
      { action: "click", label: "删除旧工程" },
      { action: "click", label: "确认付款" },
      { action: "hotkey", keys: "Shift+Delete" },
      { action: "hotkey", keys: "Cmd+Backspace" },
    ];
    for (const args of riskySamples) {
      expect(isRiskyDesktopAction(args)).toBe(true);
      const decision = engine.evaluate({
        mode: "ask",
        toolName: "deskdive__desktop_act",
        args,
      });
      expect(decision.verdict).toBe("ask");
    }
  });

  it("denies unattended desktop_act runs even on routine clicks", () => {
    const decision = engine.evaluate({
      mode: "ask",
      toolName: "deskdive__desktop_act",
      unattended: true,
      args: { action: "click", node_id: "n12" },
    });
    expect(decision.verdict).toBe("deny");
    expect(decision.layer).toBe("unattended");
  });

  it("allows desktop_act in Turbo mode", () => {
    const decision = engine.evaluate({
      mode: "turbo",
      toolName: "deskdive__desktop_act",
      args: { action: "click", label: "Delete" },
    });
    expect(decision.verdict).toBe("allow");
  });
});

describe("desktop-control built-in skill gating", () => {
  const summaries: SkillSummary[] = BUILTIN_SKILLS.map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    category: s.category,
    path: `skills/${s.id}/SKILL.md`,
    source: s.source,
    enabled: true,
  }));

  it("registers desktop-control as a built-in skill", () => {
    const skill = BUILTIN_SKILLS.find((s) => s.id === DESKTOP_CONTROL_SKILL_ID);
    expect(skill).toBeDefined();
    expect(skill?.content).toContain("include_image: false");
    expect(skill?.content).toContain("session_stop");
  });

  it("hides desktop-control when no online device exposes deskdive and shows it when available", () => {
    const hidden = filterSkillsForPrompt({
      skills: summaries,
      hasCobrowser: true,
      hasDesktopControl: false,
    });
    expect(hidden.some((s) => s.id === DESKTOP_CONTROL_SKILL_ID)).toBe(false);

    const visible = filterSkillsForPrompt({
      skills: summaries,
      hasCobrowser: true,
      hasDesktopControl: true,
    });
    expect(visible.some((s) => s.id === DESKTOP_CONTROL_SKILL_ID)).toBe(true);
  });
});

describe("DeskDive non-VLM graceful fallback & MCP image extraction", () => {
  it("forces include_image: false on desktop_observe when model is non-VLM", () => {
    const forcedTrue = adaptDeskDiveArgsForVision(
      "deskdive__desktop_observe",
      { include_image: true, app: "Photoshop" },
      false,
    );
    expect(forcedTrue.downgraded).toBe(true);
    expect(forcedTrue.args).toEqual({ include_image: false, app: "Photoshop" });

    const forcedOmitted = adaptDeskDiveArgsForVision("desktop_observe", {}, false);
    expect(forcedOmitted.downgraded).toBe(true);
    expect(forcedOmitted.args).toEqual({ include_image: false });

    const alreadyFalse = adaptDeskDiveArgsForVision(
      "deskdive__desktop_observe",
      { include_image: false },
      false,
    );
    expect(alreadyFalse.downgraded).toBe(false);
    expect(alreadyFalse.args).toEqual({ include_image: false });
  });

  it("leaves args untouched for VLM models or non-observe tools", () => {
    const vlm = adaptDeskDiveArgsForVision(
      "deskdive__desktop_observe",
      { include_image: true },
      true,
    );
    expect(vlm.downgraded).toBe(false);
    expect(vlm.args).toEqual({ include_image: true });

    const otherTool = adaptDeskDiveArgsForVision(
      "deskdive__desktop_act",
      { action: "click", node_id: "n1" },
      false,
    );
    expect(otherTool.downgraded).toBe(false);
    expect(otherTool.args).toEqual({ action: "click", node_id: "n1" });
  });

  it("extracts standard MCP image blocks alongside accessibility tree metadata", () => {
    const sample = {
      ok: true,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({ window: "Photoshop", nodes: [{ id: "n1", role: "button" }] }),
          },
          {
            type: "image",
            mimeType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
          },
        ],
      },
    };
    const shot = extractCobrowserScreenshot(sample);
    expect(shot).not.toBeNull();
    expect(shot?.mime).toBe("image/png");
    expect(shot?.format).toBe("png");
    expect(shot?.data).toBe("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB");
    expect(shot?.metadata.source).toBe("mcp");
    expect(shot?.metadata.window).toBe("Photoshop");
    expect(shot?.metadata.nodes).toEqual([{ id: "n1", role: "button" }]);
  });
});
