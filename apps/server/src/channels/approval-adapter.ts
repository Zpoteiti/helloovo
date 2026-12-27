import { buildApprovalDeepLink } from "../notifications/web-push.js";
import type { ApprovalCardInput } from "./types.js";

/**
 * Build a concise IM approval notice pointing solely to the authenticated web/PWA
 * confirmation page so every approval (plain confirmation and secret collection)
 * flows through a single audited UI without exposing raw arguments or allowing
 * accidental button/text decisions inside group chats.
 */
export function buildApprovalCardText(input: ApprovalCardInput): string {
  const { approval } = input;
  const rawArgs =
    approval.argumentsJson && typeof approval.argumentsJson === "object"
      ? (approval.argumentsJson as Record<string, unknown>)
      : {};
  const requiresSecret = rawArgs.requiresSecret === true;
  const lines = [
    "🔐 Approval required",
    `Tool: ${approval.toolName}`,
  ];
  if (approval.targetDevice) {
    lines.push(`Device: ${approval.targetDevice}`);
  }
  lines.push(`Expires: ${approval.expiresAt.toISOString()}`);
  const confirmLink = buildApprovalDeepLink(approval.conversationId, approval.id);
  if (requiresSecret) {
    lines.push(
      "Open helloovo to review this request and enter the required secret (do NOT paste secrets in chat):",
      confirmLink,
    );
  } else {
    lines.push(
      "Review and approve or reject this request in helloovo:",
      confirmLink,
    );
  }
  return lines.join("\n");
}
