import { describe, expect, it, vi } from "vitest";
import {
  SELF_CONFIG_TOOLS,
  callSelfConfigTool,
  canManageChannelConnection,
  getSelfConfigSecretFields,
  isSelfConfigTool,
  searchSelfConfigTools,
} from "../src/agent/self-tools.js";
import { executeFrozenTool, type ToolContext } from "../src/agent/tools.js";
import { PermissionEngine, SELF_CONFIG_READ_TOOLS } from "../src/security/permission-engine.js";
import { BUILTIN_SKILLS, filterSkillsForPrompt } from "../src/skills/registry.js";
import { buildTrailingDynamicContext } from "../src/agent/device-updates.js";
import * as access from "../src/security/access.js";
import { db } from "../src/db/index.js";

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

describe("self-config deferred toolset", () => {
  it.each(["upsert", "revoke"])("checks workspace management rights before recipient lookup for %s", async (action) => {
    const check = vi.spyOn(access, "canManageResourceShares").mockResolvedValue({
      ok: false, status: 403, message: "Workspace admin required",
    });
    const select = vi.spyOn(db, "select").mockImplementation(() => {
      throw new Error("unexpected lookup");
    });
    try {
      const result = await callSelfConfigTool("user-1", "ovo_workspace_share", {
        workspaceId: "shared-drive", action, targetType: "user", targetEmail: "someone@example.com",
      });
      expect(result).toMatchObject({ ok: false, error: { code: "forbidden" } });
      expect(check).toHaveBeenCalledWith("user-1", "workspace", "shared-drive");
      expect(select).not.toHaveBeenCalled();
    } finally {
      select.mockRestore();
      check.mockRestore();
    }
  });

  it("exposes discovery via searchSelfConfigTools and gates self-config skill out of group chats", () => {
    expect(SELF_CONFIG_TOOLS.length).toBeGreaterThanOrEqual(20);
    expect(isSelfConfigTool("ovo_mcp_add")).toBe(true);
    expect(isSelfConfigTool("ovo_model_add_credential")).toBe(true);
    expect(isSelfConfigTool("nonexistent_tool")).toBe(false);

    expect(searchSelfConfigTools("cron").map((t) => t.name)).toContain("ovo_cron_create");
    expect(searchSelfConfigTools("dream").map((t) => t.name)).toContain("ovo_dream_set");
    expect(searchSelfConfigTools("heartbeat").map((t) => t.name)).toContain("ovo_heartbeat_set");
    expect(searchSelfConfigTools("group").map((t) => t.name)).toContain("ovo_org_group_create");
    const channelToolNames = searchSelfConfigTools("channel").map((t) => t.name);
    expect(channelToolNames).toEqual(
      expect.arrayContaining([
        "ovo_channel_list",
        "ovo_channel_add",
        "ovo_channel_toggle",
        "ovo_channel_delete",
      ]),
    );
    expect(searchSelfConfigTools("workspace").map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "ovo_workspace_list",
        "ovo_workspace_shares_list",
        "ovo_workspace_create",
        "ovo_workspace_share",
        "ovo_workspace_delete",
      ]),
    );

    const baseSkills = BUILTIN_SKILLS.map((b) => ({
      id: b.id,
      name: b.name,
      description: b.description,
      path: `.ovo/skills/${b.id}/SKILL.md`,
      source: "builtin" as const,
      enabled: true,
    }));
    const dmSkills = filterSkillsForPrompt({ skills: baseSkills, hasCobrowser: false, isGroupChannel: false });
    const groupSkills = filterSkillsForPrompt({ skills: baseSkills, hasCobrowser: false, isGroupChannel: true });
    expect(dmSkills.some((s) => s.id === "self-config")).toBe(true);
    expect(groupSkills.some((s) => s.id === "self-config")).toBe(false);

    const dynamic = buildTrailingDynamicContext({ selfConfigToolCount: SELF_CONFIG_TOOLS.length });
    expect(dynamic).toContain(`Deferred self-config tools via tool_search: self_config (${SELF_CONFIG_TOOLS.length})`);
  });

  it("classifies read vs mutating self-config tools strictly in the permission engine", () => {
    const engine = new PermissionEngine();
    for (const toolName of SELF_CONFIG_READ_TOOLS) {
      expect(engine.evaluate({ mode: "plan", toolName }).verdict).toBe("allow");
      expect(engine.evaluate({ mode: "build", toolName }).verdict).toBe("allow");
    }
    for (const toolName of [
      "ovo_mcp_add",
      "ovo_mcp_delete",
      "ovo_model_add_credential",
      "ovo_models_update",
      "ovo_workspace_create",
      "ovo_workspace_share",
      "ovo_workspace_delete",
      "ovo_cron_create",
      "ovo_heartbeat_set",
      "ovo_dream_set",
      "ovo_org_create",
      "ovo_org_group_create",
      "ovo_channel_add",
      "ovo_channel_toggle",
      "ovo_channel_delete",
    ]) {
      expect(engine.evaluate({ mode: "build", toolName }).verdict).toBe("ask");
      expect(engine.evaluate({ mode: "plan", toolName }).verdict).toBe("deny");
      expect(engine.evaluate({ mode: "build", toolName, unattended: true }).verdict).toBe("deny");
    }
    // Verify removed/merged tools are gone from registry.
    for (const removed of [
      "ovo_skill_list",
      "ovo_skill_upsert",
      "ovo_skill_toggle",
      "ovo_skill_delete",
      "ovo_models_set_default",
      "ovo_models_set_subagent",
      "ovo_models_set_favorites",
      "generate_image",
      "generate_video",
    ]) {
      expect(isSelfConfigTool(removed)).toBe(false);
    }
    const wsCreate = searchSelfConfigTools("ovo_workspace_create").find(
      (t) => t.name === "ovo_workspace_create",
    );
    expect(
      Object.keys((wsCreate?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {}),
    ).toEqual(["name"]);
    // Verify workspace read tools are auto-allowed and ovo_workspace_create omits orgId.
    for (const readTool of ["ovo_workspace_list", "ovo_workspace_shares_list"]) {
      expect(isSelfConfigTool(readTool)).toBe(true);
      expect(engine.evaluate({ mode: "plan", toolName: readTool }).verdict).toBe("allow");
      expect(engine.evaluate({ mode: "build", toolName: readTool }).verdict).toBe("allow");
    }
  });

  it("collects BYOK/bearer secrets strictly via HITL modal even in unrestricted mode and blocks unattended", async () => {
    expect(getSelfConfigSecretFields("ovo_model_add_credential", {})).toEqual(["apiKey"]);
    expect(getSelfConfigSecretFields("ovo_mcp_add", { authType: "bearer" })).toEqual(["secret"]);
    expect(getSelfConfigSecretFields("ovo_mcp_add", { authType: "none" })).toEqual([]);

    const secret = "sk-super-secret-value";
    const requestApproval = vi.fn(async () => ({
      approved: true,
      secretValues: { apiKey: secret },
    }));
    const mcpCallTool = vi.fn(async () => ({ ok: true, id: "cred-1" }));
    const emit = vi.fn((payload) => payload as never);

    const res = await executeFrozenTool(
      baseCtx({
        permissionMode: "unrestricted",
        requestApproval,
        mcpCallTool,
        emit,
      }),
      "call_tool",
      {
        tool_name: "ovo_model_add_credential",
        arguments: { label: "Google", provider: "google" },
      },
      "call-secret-1",
    );
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "ovo_model_add_credential",
        requiresSecret: true,
        secretFields: ["apiKey"],
      }),
    );
    expect(mcpCallTool).toHaveBeenCalledWith(
      "ovo_model_add_credential",
      { label: "Google", provider: "google" },
      undefined,
      { apiKey: secret },
    );
    expect(JSON.stringify(res)).not.toContain(secret);
    expect(JSON.stringify(emit.mock.calls)).not.toContain(secret);

    const unattendedRes = await executeFrozenTool(
      baseCtx({
        permissionMode: "unrestricted",
        unattended: true,
        requestApproval: vi.fn(async () => ({ approved: true })),
        mcpCallTool: vi.fn(async () => ({ ok: true })),
      }),
      "call_tool",
      {
        tool_name: "ovo_model_add_credential",
        arguments: { label: "Google", provider: "google" },
      },
      "call-secret-2",
    );
    expect(unattendedRes).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it("returns HITL secret fields only for allowed org channel kinds and enforces strict scope separation", async () => {
    expect(getSelfConfigSecretFields("ovo_channel_add", { kind: "telegram" })).toEqual(["bot_token"]);
    expect(getSelfConfigSecretFields("ovo_channel_add", { kind: "discord" })).toEqual(["bot_token"]);
    expect(getSelfConfigSecretFields("ovo_channel_add", { kind: "slack" })).toEqual(["bot_token", "app_token"]);
    expect(getSelfConfigSecretFields("ovo_channel_add", { kind: "wecom" })).toEqual(["bot_id", "secret"]);
    expect(getSelfConfigSecretFields("ovo_channel_add", { kind: "wechat_ilink" })).toEqual([]);
    expect(getSelfConfigSecretFields("ovo_channel_add", { kind: "whatsapp" })).toEqual([]);
    expect(getSelfConfigSecretFields("ovo_channel_add", {})).toEqual([]);

    // Org channels require owner or admin role (deny member / non-member)
    const orgRow = { orgId: "org-1", userId: null };
    expect(canManageChannelConnection(orgRow, "user-1", "owner")).toBe(true);
    expect(canManageChannelConnection(orgRow, "user-1", "admin")).toBe(true);
    expect(canManageChannelConnection(orgRow, "user-1", "member")).toBe(false);
    expect(canManageChannelConnection(orgRow, "user-1", null)).toBe(false);

    // Personal channels allow only their owner (deny other users even with org admin/owner role)
    const personalRow = { orgId: null, userId: "user-owner" };
    expect(canManageChannelConnection(personalRow, "user-owner", null)).toBe(true);
    expect(canManageChannelConnection(personalRow, "user-other", null)).toBe(false);
    expect(canManageChannelConnection(personalRow, "user-admin", "owner")).toBe(false);
    expect(canManageChannelConnection(personalRow, "user-admin", "admin")).toBe(false);
    expect(canManageChannelConnection({ orgId: null, userId: null }, "user-owner", "owner")).toBe(false);

    // Personal/QR kinds and missing orgId are rejected cleanly before hitting DB
    const rejectedPersonal = await callSelfConfigTool("user-1", "ovo_channel_add", {
      orgId: "org-1",
      kind: "wechat_ilink",
      name: "My WeChat",
    });
    expect(rejectedPersonal).toMatchObject({ ok: false, error: { code: "validation_error" } });

    const rejectedMissingOrg = await callSelfConfigTool("user-1", "ovo_channel_add", {
      orgId: "",
      kind: "telegram",
      name: "Org Bot",
    });
    expect(rejectedMissingOrg).toMatchObject({ ok: false, error: { code: "validation_error" } });

    // Slack org channel triggers HITL secret modal for bot_token + app_token even in unrestricted mode
    const botToken = "xoxb-super-secret";
    const appToken = "xapp-super-secret";
    const requestApproval = vi.fn(async () => ({
      approved: true,
      secretValues: { bot_token: botToken, app_token: appToken },
    }));
    const mcpCallTool = vi.fn(async () => ({ ok: true, connection: { id: "chan-1" } }));
    const emit = vi.fn((payload) => payload as never);

    const res = await executeFrozenTool(
      baseCtx({ permissionMode: "unrestricted", requestApproval, mcpCallTool, emit }),
      "call_tool",
      {
        tool_name: "ovo_channel_add",
        arguments: { orgId: "org-1", kind: "slack", name: "Ops Slack" },
      },
      "call-channel-secret-1",
    );
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "ovo_channel_add",
        requiresSecret: true,
        secretFields: ["bot_token", "app_token"],
      }),
    );
    expect(mcpCallTool).toHaveBeenCalledWith(
      "ovo_channel_add",
      { orgId: "org-1", kind: "slack", name: "Ops Slack" },
      undefined,
      { bot_token: botToken, app_token: appToken },
    );
    expect(JSON.stringify(res)).not.toContain(botToken);
    expect(JSON.stringify(res)).not.toContain(appToken);
    expect(JSON.stringify(emit.mock.calls)).not.toContain(botToken);
    expect(JSON.stringify(emit.mock.calls)).not.toContain(appToken);

    const unattendedRes = await executeFrozenTool(
      baseCtx({
        permissionMode: "unrestricted",
        unattended: true,
        requestApproval: vi.fn(async () => ({ approved: true })),
        mcpCallTool: vi.fn(async () => ({ ok: true })),
      }),
      "call_tool",
      {
        tool_name: "ovo_channel_add",
        arguments: { orgId: "org-1", kind: "telegram", name: "Ops TG" },
      },
      "call-channel-secret-2",
    );
    expect(unattendedRes).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });
});
