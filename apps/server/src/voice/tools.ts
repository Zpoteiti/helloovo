import { eq } from "drizzle-orm";
import {
  type ModelRef,
  type PermissionMode,
  type RunStreamEvent,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import { savedApprovals, userPreferences, type Conversation } from "../db/schema.js";
import { appendMessagesAtomic } from "../db/conversation-repo.js";
import { isGroupChannelConversation } from "../channels/formatting.js";
import { clampSubagentMode } from "../security/permission-engine.js";
import { workspaceStorage } from "../storage/index.js";
import { getOrCreateDefaultWorkspace } from "../workspaces/default.js";
import { createSandboxProvider } from "../agent/sandbox.js";
import {
  VOICE_TOOL_NAMES,
  createFrozenTools,
  executeFrozenTool,
  type ToolContext,
} from "../agent/tools.js";
import { createSharedToolCallbacks } from "../agent/tool-context.js";
import {
  createManageTasksHandler,
  createRunSubagentHandler,
} from "../agent/subagent-runner.js";
import { triggerBackgroundWakeupRun } from "../agent/runtime.js";
import type { VoiceToolCallResult, VoiceToolSpec } from "./types.js";

const END_CALL_TOOL_SPEC: VoiceToolSpec = {
  name: "end_call",
  description:
    "End the active voice call politely after saying goodbye when the user asks to hang up or finishes the conversation.",
  parameters: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        description: "Optional short reason for ending the call.",
      },
    },
  },
};

function stripUnsupportedKeywords(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} };
  }
  const clone = structuredClone(schema) as Record<string, unknown>;
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    delete obj.additionalProperties;
    delete obj.$schema;
    for (const value of Object.values(obj)) {
      visit(value);
    }
  };
  visit(clone);
  return clone;
}

function makeStubToolContext(): ToolContext {
  return {
    runId: "voice-spec",
    conversationId: "voice-spec",
    userId: "voice-spec",
    permissionMode: "read_only",
    unattended: false,
    triggerSource: "web",
    workspacePrefix: "voice-spec",
    storage: workspaceStorage,
    sandboxProvider: createSandboxProvider(),
    getSandbox: async () => {
      throw new Error("Sandbox unavailable during schema extraction");
    },
    emit: (payload) => ({ ...payload, seq: 0, runId: "voice-spec" }) as RunStreamEvent,
    requestApproval: async () => ({
      approved: false,
      reason: "Voice call cannot prompt for interactive approval directly.",
    }),
  };
}

/**
 * Derive OpenAI/Gemini Realtime tool specifications directly from the canonical
 * frozen tools in `agent/tools.ts`, plus the control-only `end_call` tool.
 */
export function buildVoiceToolSpecs(): VoiceToolSpec[] {
  const frozen = createFrozenTools(makeStubToolContext()) as Record<
    string,
    {
      description?: string;
      inputSchema?: { jsonSchema?: Record<string, unknown> };
    }
  >;
  const specs: VoiceToolSpec[] = [];
  for (const name of VOICE_TOOL_NAMES) {
    const def = frozen[name];
    if (!def) continue;
    const params = stripUnsupportedKeywords(def.inputSchema?.jsonSchema);
    let description = def.description ?? "";
    if (name === "delegate_subagent") {
      // Voice always forces background=true so audio turns never block.
      const props = params.properties as Record<string, unknown> | undefined;
      if (props) delete props.background;
      description = `${description} In voice calls, delegated subagents ALWAYS run asynchronously in the background and report back when done.`;
    } else if (name === "manage_task") {
      const props = params.properties as Record<string, unknown> | undefined;
      if (props) delete props.background;
      description = `${description} In voice calls, resumed or forked subagents ALWAYS run asynchronously in the background.`;
    }
    specs.push({
      name,
      description,
      parameters: params,
    });
  }
  specs.push(END_CALL_TOOL_SPEC);
  return specs;
}

function isAllowedVoiceTool(name: string): name is (typeof VOICE_TOOL_NAMES)[number] {
  return (VOICE_TOOL_NAMES as readonly string[]).includes(name);
}

export async function executeVoiceToolCall(input: {
  voiceCallId: string;
  voiceCallPermissionMode: PermissionMode;
  conversation: Conversation;
  userId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  spokenText?: string;
}): Promise<VoiceToolCallResult> {
  if (input.toolName === "end_call") {
    return {
      ok: true,
      result: { ending: true },
      endCall: true,
    };
  }

  if (!isAllowedVoiceTool(input.toolName)) {
    return {
      ok: false,
      result: {
        ok: false,
        error: {
          code: "tool_not_allowed",
          message: `Tool "${input.toolName}" is not available during voice calls.`,
        },
      },
    };
  }

  const effectivePermissionMode = clampSubagentMode(
    input.conversation.permissionMode,
    input.voiceCallPermissionMode,
  );
  const isGroupChannel = isGroupChannelConversation(input.conversation);
  const [preference] = await db
    .select()
    .from(userPreferences)
    .where(eq(userPreferences.userId, input.userId))
    .limit(1);
  const defaultWs = await getOrCreateDefaultWorkspace(input.userId);
  const savedApprovalRows = await db
    .select({
      toolPattern: savedApprovals.toolPattern,
      commandPattern: savedApprovals.commandPattern,
      targetDevice: savedApprovals.targetDevice,
    })
    .from(savedApprovals)
    .where(eq(savedApprovals.userId, input.userId));
  const sharedCallbacks = createSharedToolCallbacks({
    userId: input.userId,
    conversationId: input.conversation.id,
    isGroupChannel,
  });
  const fallbackModelRef: ModelRef | null =
    input.conversation.lastUsedModelJson ?? preference?.lastUsedModelJson ?? null;
  const sandboxProvider = createSandboxProvider();

  const effectiveArgs: Record<string, unknown> =
    input.toolName === "delegate_subagent"
      ? {
          ...input.args,
          background: true,
          mode:
            effectivePermissionMode === "read_only" || input.args.mode === "read_only"
              ? "read_only"
              : "inherit",
        }
      : input.args;

  const ctx: ToolContext = {
    runId: input.voiceCallId,
    conversationId: input.conversation.id,
    userId: input.userId,
    permissionMode: effectivePermissionMode,
    unattended: false,
    triggerSource: "web",
    workspaceId: defaultWs.id,
    workspacePrefix: defaultWs.storagePrefix,
    storage: workspaceStorage,
    sandboxProvider,
    savedApprovals: savedApprovalRows.map((row) => ({
      toolPattern: row.toolPattern,
      commandPattern: row.commandPattern ?? undefined,
      targetDevice: row.targetDevice,
    })),
    isGroupChannel,
    getSandbox: async () => {
      throw new Error("Voice tools do not directly allocate a sandbox");
    },
    emit: (payload) =>
      ({
        ...payload,
        seq: 0,
        runId: input.voiceCallId,
      }) as RunStreamEvent,
    requestApproval: async () => ({
      approved: false,
      reason:
        "Voice call cannot prompt for human approval directly; ask the user to confirm in text chat.",
    }),
    callDeviceBuiltin: sharedCallbacks.callDeviceBuiltin,
    runSubagent: createRunSubagentHandler({
      conversationId: input.conversation.id,
      userId: input.userId,
      runId: null,
      voiceCallId: input.voiceCallId,
      permissionMode: effectivePermissionMode,
      unattended: false,
      triggerSource: "web",
      workspaceId: defaultWs.id,
      workspacePrefix: defaultWs.storagePrefix,
      storage: workspaceStorage,
      sandboxProvider,
      savedApprovals: savedApprovalRows.map((row) => ({
        toolPattern: row.toolPattern,
        commandPattern: row.commandPattern ?? undefined,
        targetDevice: row.targetDevice,
      })),
      isGroupChannel,
      userDefaultSubagentModel: preference?.subagentModelJson ?? null,
      fallbackModelRef,
      parent: null,
      callDeviceBuiltin: sharedCallbacks.callDeviceBuiltin,
      forceBackground: true,
      onBackgroundWakeup: (convId) => triggerBackgroundWakeupRun(convId),
    }),
    manageTasks: createManageTasksHandler({
      conversationId: input.conversation.id,
      userId: input.userId,
      runId: null,
      voiceCallId: input.voiceCallId,
      permissionMode: effectivePermissionMode,
      unattended: false,
      triggerSource: "web",
      workspaceId: defaultWs.id,
      workspacePrefix: defaultWs.storagePrefix,
      storage: workspaceStorage,
      sandboxProvider,
      savedApprovals: savedApprovalRows.map((row) => ({
        toolPattern: row.toolPattern,
        commandPattern: row.commandPattern ?? undefined,
        targetDevice: row.targetDevice,
      })),
      isGroupChannel,
      userDefaultSubagentModel: preference?.subagentModelJson ?? null,
      fallbackModelRef,
      parent: null,
      callDeviceBuiltin: sharedCallbacks.callDeviceBuiltin,
      forceBackground: true,
      onBackgroundWakeup: (convId) => triggerBackgroundWakeupRun(convId),
    }),
  };

  let result: unknown;
  let ok = true;
  try {
    result = await executeFrozenTool(
      ctx,
      input.toolName,
      effectiveArgs,
      input.toolCallId,
    );
    if (result && typeof result === "object") {
      const rec = result as Record<string, unknown>;
      if (rec.ok === false || rec.error) ok = false;
    }
  } catch (error) {
    ok = false;
    result = {
      ok: false,
      error: {
        code:
          error &&
          typeof error === "object" &&
          "code" in error &&
          typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : "tool_error",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }

  // Persist assistant(voice-meta, optional spoken text, tool-call) + tool(tool-result)
  // atomically AFTER execution so crashes or interleaved system_dividers can never
  // leave an orphaned tool_use in conversation history.
  const assistantParts: unknown[] = [
    { type: "voice-meta", voiceCallId: input.voiceCallId },
  ];
  const spoken = input.spokenText?.trim();
  if (spoken) {
    assistantParts.push({ type: "text", text: spoken });
  }
  assistantParts.push({
    type: "tool-call",
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    input: effectiveArgs,
  });

  await appendMessagesAtomic(input.conversation.id, [
    {
      role: "assistant",
      partsJson: assistantParts,
      userId: input.userId,
    },
    {
      role: "tool",
      partsJson: [
        {
          type: "tool-result",
          toolCallId: input.toolCallId,
          toolName: input.toolName,
          output: { type: "json", value: result ?? null },
        },
      ],
      userId: input.userId,
    },
  ]);

  return { ok, result };
}
