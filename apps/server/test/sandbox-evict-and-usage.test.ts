import { describe, expect, it, vi } from "vitest";
import {
  activeSandboxCount,
  evictSandboxesForUser,
  evictSandboxesForWorkspace,
  registerActiveSandbox,
  unregisterActiveSandbox,
} from "../src/agent/sandbox-registry.js";
import { bucketDateKey } from "../src/routes/models.js";

describe("active sandbox eviction & usage aggregation buckets", () => {
  it("evicts sandboxes mounting a revoked workspace while preserving owner and unrelated sessions", async () => {
    const evictOwner = vi.fn(async () => undefined);
    const evictMember = vi.fn(async () => undefined);
    const evictOther = vi.fn(async () => undefined);

    registerActiveSandbox({
      runId: "r-owner",
      userId: "u-owner",
      mountedWorkspaceIds: new Set(["ws-1"]),
      evict: evictOwner,
    });
    registerActiveSandbox({
      runId: "r-member",
      userId: "u-member",
      mountedWorkspaceIds: new Set(["ws-1", "ws-2"]),
      evict: evictMember,
    });
    registerActiveSandbox({
      runId: "r-other",
      userId: "u-other",
      mountedWorkspaceIds: new Set(["ws-2"]),
      evict: evictOther,
    });

    const count = await evictSandboxesForWorkspace("ws-1", {
      excludeUserIds: new Set(["u-owner"]),
    });
    expect(count).toBe(1);
    expect(evictMember).toHaveBeenCalledTimes(1);
    expect(evictOwner).not.toHaveBeenCalled();
    expect(evictOther).not.toHaveBeenCalled();

    expect(await evictSandboxesForUser("u-other")).toBe(1);
    expect(evictOther).toHaveBeenCalledTimes(1);

    unregisterActiveSandbox("r-owner");
    expect(activeSandboxCount()).toBe(0);
  });

  it("buckets usage dates by day, ISO week (Monday), and month", () => {
    // 2026-12-26 is a Saturday; its ISO week starts Monday 2026-12-21.
    const sat = new Date("2026-12-26T10:00:00.000Z");
    expect(bucketDateKey(sat, "day")).toBe("2026-12-26");
    expect(bucketDateKey(sat, "week")).toBe("2026-12-21");
    expect(bucketDateKey(sat, "month")).toBe("2026-12");

    // 2026-12-27 is a Sunday; still belongs to Monday 2026-12-21 week.
    const sun = new Date("2026-12-27T01:00:00.000Z");
    expect(bucketDateKey(sun, "week")).toBe("2026-12-21");
  });
});
