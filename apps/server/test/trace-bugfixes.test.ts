import { describe, expect, it } from "vitest";
import { normalizeCloudWorkspacePath } from "../src/agent/tools.js";
import { sanitizeSandboxMetadataValue } from "../src/agent/sandbox.js";
import { scoreToolSearchMatch } from "../src/agent/tool-search.js";
import { searchSelfConfigTools } from "../src/agent/self-tools.js";
import { sanitizeApproval } from "../src/routes/helpers.js";
import { resolveMirrorFallbackReply } from "../src/agent/runtime.js";

describe("trace 11c5b629 bugfixes", () => {
  it("strips leading /workspaces/default/ mount prefix without touching relative workspace folders", () => {
    expect(normalizeCloudWorkspacePath("/workspaces/default/skills/composio/SKILL.md")).toBe(
      "skills/composio/SKILL.md",
    );
    expect(normalizeCloudWorkspacePath("/workspaces/default")).toBe("");
    expect(normalizeCloudWorkspacePath("/workspaces/default/")).toBe("");
    expect(normalizeCloudWorkspacePath("skills/composio/SKILL.md")).toBe(
      "skills/composio/SKILL.md",
    );
    expect(normalizeCloudWorkspacePath("./notes/todo.md")).toBe("notes/todo.md");
    expect(normalizeCloudWorkspacePath("workspace/notes.md")).toBe("workspace/notes.md");
    expect(normalizeCloudWorkspacePath("\\workspaces\\default\\a\\b.txt")).toBe("a/b.txt");
  });

  it("sanitizes OpenSandbox metadata labels to valid K8s label values", () => {
    const label = sanitizeSandboxMetadataValue(
      "users/EdpW5x3EYUSZ41kARa7nnbMfWDQVwgGC/workspace",
    );
    expect(label.length).toBeLessThanOrEqual(63);
    expect(label).toMatch(/^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/);
    expect(label).not.toContain("/");

    const long = sanitizeSandboxMetadataValue(`${"a".repeat(80)}---`);
    expect(long.length).toBeLessThanOrEqual(63);
    expect(long).toMatch(/^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/);

    expect(sanitizeSandboxMetadataValue("///")).toBe("workspace");
  });

  it("matches multi-word tool_search queries by tokenized terms and ranks stronger hits first", () => {
    expect(
      scoreToolSearchMatch(
        "ovo_mcp_add Add a cloud MCP server (supports authType='oauth')",
        "oauth authorize connect mcp server",
      ),
    ).toBeGreaterThan(
      scoreToolSearchMatch(
        "ovo_org_create Create an organization",
        "oauth authorize connect mcp server",
      ),
    );
    expect(
      scoreToolSearchMatch(
        "ovo_org_create Create an organization",
        "oauth authorize connect mcp server",
      ),
    ).toBe(0);

    const hits = searchSelfConfigTools("oauth authorize connect mcp server");
    expect(hits.some((tool) => tool.name === "ovo_mcp_add")).toBe(true);
    expect(hits[0]?.name).toMatch(/^ovo_mcp_/);
  });

  it("exposes argsSummary, requiresSecret, and secretFields when sanitizing persisted approvals", () => {
    const out = sanitizeApproval({
      id: "apr-1",
      hmacSignature: "sig",
      secretValuesEncrypted: "enc",
      argumentsJson: {
        label: "Ant MaaS",
        requiresSecret: true,
        secretFields: ["apiKey"],
      },
    });
    expect(out).not.toHaveProperty("hmacSignature");
    expect(out).not.toHaveProperty("secretValuesEncrypted");
    expect(out.requiresSecret).toBe(true);
    expect(out.secretFields).toEqual(["apiKey"]);
    expect(out.argsSummary).toEqual({
      label: "Ant MaaS",
      requiresSecret: true,
      secretFields: ["apiKey"],
    });
  });

  it("delivers approval_resume and wakeup replies back to channel_mirror without double-sending im runs", () => {
    expect(
      resolveMirrorFallbackReply({
        conversationKind: "channel_mirror",
        triggerSource: "approval_resume",
        status: "completed",
        lastAssistantText: "Done configuring Ant MaaS.",
      }),
    ).toBe("Done configuring Ant MaaS.");
    expect(
      resolveMirrorFallbackReply({
        conversationKind: "channel_mirror",
        triggerSource: "heartbeat",
        status: "completed",
        lastAssistantText: "Subagent finished!",
      }),
    ).toBe("Subagent finished!");
    expect(
      resolveMirrorFallbackReply({
        conversationKind: "channel_mirror",
        triggerSource: "im",
        status: "completed",
        lastAssistantText: "Handled by ingress.ts",
      }),
    ).toBeNull();
    expect(
      resolveMirrorFallbackReply({
        conversationKind: "main",
        triggerSource: "approval_resume",
        status: "completed",
        lastAssistantText: "Web chat only",
      }),
    ).toBeNull();
    expect(
      resolveMirrorFallbackReply({
        conversationKind: "channel_mirror",
        triggerSource: "approval_resume",
        status: "completed",
        lastAssistantText: "NO_ACTION",
      }),
    ).toBeNull();
    expect(
      resolveMirrorFallbackReply({
        conversationKind: "channel_mirror",
        triggerSource: "approval_resume",
        status: "failed",
        lastAssistantText: "",
        error: { code: "model_error", message: "Upstream 500" },
      }),
    ).toContain("Upstream 500");
  });
});
