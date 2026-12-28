import { describe, expect, it } from "vitest";
import { canAccessModelCredential } from "../src/security/access.js";
import { approvalSignaturePayload } from "../src/agent/approvals.js";
import { signApprovalPayload, verifyApprovalSignature } from "../src/lib/crypto.js";

function makeFakeMemberDb(isMember: boolean) {
  return {
    select() {
      return {
        from() {
          return {
            where() {
              return {
                limit: async () => (isMember ? [{ role: "member" }] : []),
              };
            },
          };
        },
      };
    },
  } as never;
}

describe("P0/P2 security guards", () => {
  it("enforces org membership and fails closed for org/orphan model credentials", async () => {
    expect(
      await canAccessModelCredential("u1", { userId: "u1", orgId: null }, makeFakeMemberDb(false)),
    ).toBe(true);
    expect(
      await canAccessModelCredential("u1", { userId: "u2", orgId: null }, makeFakeMemberDb(false)),
    ).toBe(false);
    // Org credential with userId === null must check membership!
    expect(
      await canAccessModelCredential("u1", { userId: null, orgId: "org-1" }, makeFakeMemberDb(false)),
    ).toBe(false);
    expect(
      await canAccessModelCredential("u1", { userId: null, orgId: "org-1" }, makeFakeMemberDb(true)),
    ).toBe(true);
    // Global provider credential (userId === null && orgId === null) is readable by all users,
    // while disabled system:ovo-free fails closed.
    expect(
      await canAccessModelCredential("u1", { id: "global:corp", userId: null, orgId: null }, makeFakeMemberDb(false)),
    ).toBe(true);
    expect(
      await canAccessModelCredential("u1", { id: "system:ovo-free", userId: null, orgId: null }, makeFakeMemberDb(true)),
    ).toBe(false);
  });

  it("canonicalizes approval signatures and detects tampered toolName/args/targetDevice", () => {
    const base = {
      runId: "run-1",
      toolCallId: "call-1",
      toolName: "exec",
      targetDevice: "laptop-1",
      argumentsJson: { command: "ls", timeout: 10 },
      requiredApproverUserId: "u1",
      expiresAt: new Date("2026-12-26T12:00:00.000Z"),
    };
    const sig = signApprovalPayload(approvalSignaturePayload(base), "test-secret");
    // Key ordering change (e.g. Postgres jsonb round-trip) must remain valid.
    const reordered = {
      ...base,
      argumentsJson: { timeout: 10, command: "ls" },
    };
    expect(verifyApprovalSignature(approvalSignaturePayload(reordered), sig, "test-secret")).toBe(true);
    // Any mutation of toolName, targetDevice, or argumentsJson must invalidate the signature.
    expect(
      verifyApprovalSignature(
        approvalSignaturePayload({ ...base, toolName: "write_file" }),
        sig,
        "test-secret",
      ),
    ).toBe(false);
    expect(
      verifyApprovalSignature(
        approvalSignaturePayload({ ...base, targetDevice: "laptop-2" }),
        sig,
        "test-secret",
      ),
    ).toBe(false);
    expect(
      verifyApprovalSignature(
        approvalSignaturePayload({ ...base, argumentsJson: { command: "rm -rf /", timeout: 10 } }),
        sig,
        "test-secret",
      ),
    ).toBe(false);
  });
});
