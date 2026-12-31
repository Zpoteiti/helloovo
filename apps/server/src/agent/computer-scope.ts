import type { PermissionMode, TriggerSource } from "@helloovo/shared";
import { sha256Hex } from "../lib/crypto.js";
import { AccessDeniedError, listAccessibleWorkspacesForUser } from "../security/access.js";
import { getOrCreateDefaultWorkspace } from "../workspaces/default.js";
import { resolveSandboxMountPlans, type SandboxMountPlan } from "./sandbox-sync.js";

export interface ComputerScope {
  userId: string;
  audience: "personal" | "group" | "automation";
  permissionMode: PermissionMode;
  workspaceId: string;
  workspacePrefix: string;
  plans: SandboxMountPlan[];
}

export function mountSignature(plans: readonly SandboxMountPlan[]): string {
  return sha256Hex(JSON.stringify(plans.map((p) => [
    p.workspaceId, p.ownerUserId, p.storagePrefix, p.mountPath, p.writable, p.isDefault,
    p.folder?.version, p.folder?.entryPath,
  ]).sort(([a], [b]) => String(a).localeCompare(String(b)))));
}

/** Sharing a computer does not merge chat history, input queues or reply addresses. */
export function computerKey(scope: ComputerScope): string | undefined {
  if (scope.audience !== "personal") return undefined;
  return "pc:" + sha256Hex(JSON.stringify([scope.userId, scope.permissionMode, mountSignature(scope.plans)]));
}

export async function loadComputerScope(run: {
  userId: string; conversationId: string; permissionMode: PermissionMode; triggerSource: TriggerSource;
}, group: boolean, automation = false): Promise<ComputerScope> {
  const { userId, permissionMode } = run;
  // A group can run code in a fresh container. It has no grant to a private
  // home directory, personal workspace or any of the speaker's shared mounts.
  if (group) return {
    userId, permissionMode, audience: "group", plans: [],
    workspaceId: "group-" + run.conversationId, workspacePrefix: "transient/" + run.conversationId,
  };
  const workspace = await getOrCreateDefaultWorkspace(userId);
  const personal = !automation && ["web", "im", "approval_resume"].includes(run.triggerSource);
  return {
    userId, permissionMode, audience: personal ? "personal" : "automation",
    workspaceId: workspace.id, workspacePrefix: workspace.storagePrefix,
    plans: resolveSandboxMountPlans(await listAccessibleWorkspacesForUser(userId)),
  };
}

/** Re-evaluate permissions at the point of use, including after waiting for approval. */
export async function checkMountAccess(scope: ComputerScope): Promise<void> {
  if (scope.audience === "group") {
    if (scope.plans.length > 0) throw new AccessDeniedError("Group sandboxes cannot mount private files.");
    return;
  }
  for (const plan of scope.plans) {
    if (plan.isDefault && (plan.workspaceId !== scope.workspaceId || plan.storagePrefix !== scope.workspacePrefix ||
        plan.ownerUserId !== scope.userId || plan.folder)) throw new AccessDeniedError("Invalid private mount.");
  }
  if (!scope.plans.some((p) => !p.isDefault)) return;
  const rows = await listAccessibleWorkspacesForUser(scope.userId);
  const current = new Map(rows.map((r) => [r.id, r]));
  for (const plan of scope.plans) {
    const row = current.get(plan.workspaceId);
    if (!row || row.ownerUserId !== plan.ownerUserId || row.storagePrefix !== plan.storagePrefix ||
        row.folder?.version !== plan.folder?.version || row.folder?.entryPath !== plan.folder?.entryPath ||
        (plan.writable && !row.writable)) {
      throw new AccessDeniedError("File access changed during this task. Start a new task to refresh the mounts.");
    }
  }
}
