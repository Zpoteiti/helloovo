import { afterEach, describe, expect, it } from "vitest";
import { buildTrailingDynamicContext } from "../src/agent/device-updates.js";
import {
  createAmbiguousDeviceError,
  findConnectedDevice,
  getDeviceConnections,
  listDeviceTools,
  resolveConnectedDevice,
} from "../src/mcp/device-gateway.js";

function seedConnection(params: {
  deviceId: string;
  userId: string;
  ownerName: string;
  name: string;
  tools?: Array<{ name: string; description?: string }>;
}) {
  const map = getDeviceConnections() as Map<string, Record<string, unknown>>;
  map.set(params.deviceId, {
    deviceId: params.deviceId,
    userId: params.userId,
    ownerName: params.ownerName,
    name: params.name,
    client: {},
    transport: {},
    tools: params.tools ?? [{ name: "browser_open", description: "Open page" }],
    abort: new AbortController(),
    close: () => undefined,
  });
}

afterEach(() => {
  getDeviceConnections().clear();
});

describe("device name disambiguation", () => {
  it("fails closed on bare colliding shared device names and resolves owner/name or deviceId", () => {
    seedConnection({
      deviceId: "dev-alice",
      userId: "user-alice",
      ownerName: "Alice",
      name: "xiaoshu",
    });
    seedConnection({
      deviceId: "dev-bob",
      userId: "user-bob",
      ownerName: "Bob",
      name: "xiaoshu",
    });
    const allowed = new Set(["dev-alice", "dev-bob"]);

    // Third-party viewer gets explicit ambiguity (fail-closed)
    const amb = resolveConnectedDevice("xiaoshu", allowed, "user-charlie");
    expect(amb.status).toBe("ambiguous");
    if (amb.status === "ambiguous") {
      expect(amb.candidates.map((c) => c.deviceId)).toEqual(["dev-alice", "dev-bob"]);
      const err = createAmbiguousDeviceError("xiaoshu", amb.candidates);
      expect((err as { code?: string }).code).toBe("device_ambiguous");
      expect(err.message).toContain("Alice/xiaoshu");
      expect(err.message).toContain("Bob/xiaoshu");
    }
    expect(findConnectedDevice("xiaoshu", allowed, "user-charlie")).toBeNull();

    // Owner prefers their own unique device
    const owned = resolveConnectedDevice("xiaoshu", allowed, "user-alice");
    expect(owned.status).toBe("ok");
    if (owned.status === "ok") {
      expect(owned.device.deviceId).toBe("dev-alice");
    }

    // Explicit owner/name and deviceId always disambiguate
    const byOwner = resolveConnectedDevice("bob/xiaoshu", allowed, "user-alice");
    expect(byOwner.status).toBe("ok");
    if (byOwner.status === "ok") {
      expect(byOwner.device.deviceId).toBe("dev-bob");
    }

    const byId = resolveConnectedDevice("dev-bob", allowed, "user-charlie");
    expect(byId.status).toBe("ok");
    if (byId.status === "ok") {
      expect(byId.device.deviceId).toBe("dev-bob");
    }
  });

  it("qualifies colliding tool names with ownerName and blocks ambiguous targetDevice tool search", async () => {
    seedConnection({
      deviceId: "dev-alice",
      userId: "user-alice",
      ownerName: "Alice",
      name: "macbook",
    });
    seedConnection({
      deviceId: "dev-bob",
      userId: "user-bob",
      ownerName: "Bob",
      name: "macbook",
    });
    const allowed = new Set(["dev-alice", "dev-bob"]);

    const tools = await listDeviceTools("browser", undefined, allowed, "user-charlie");
    expect(tools.map((t) => t.qualifiedName).sort()).toEqual([
      "Alice/macbook__browser_open",
      "Bob/macbook__browser_open",
    ]);

    await expect(
      listDeviceTools("browser", "macbook", allowed, "user-charlie"),
    ).rejects.toMatchObject({ code: "device_ambiguous" });

    const bobOnly = await listDeviceTools("browser", "Bob/macbook", allowed, "user-charlie");
    expect(bobOnly).toHaveLength(1);
    expect(bobOnly[0]?.deviceId).toBe("dev-bob");
  });

  it("respects allowedDeviceIds isolation", () => {
    seedConnection({
      deviceId: "dev-alice",
      userId: "user-alice",
      ownerName: "Alice",
      name: "xiaoshu",
    });
    seedConnection({
      deviceId: "dev-bob",
      userId: "user-bob",
      ownerName: "Bob",
      name: "xiaoshu",
    });

    const onlyBob = resolveConnectedDevice("xiaoshu", new Set(["dev-bob"]), "user-charlie");
    expect(onlyBob.status).toBe("ok");
    if (onlyBob.status === "ok") {
      expect(onlyBob.device.deviceId).toBe("dev-bob");
    }
  });

  it("renders ownerName and id hints in trailing dynamic context when names collide", () => {
    const context = buildTrailingDynamicContext({
      devices: [
        { id: "dev-1", name: "xiaoshu", online: true, ownerName: "Yucheng", shared: false },
        { id: "dev-2", name: "xiaoshu", online: false, ownerName: "Alice", shared: true },
        { id: "dev-3", name: "homelab", online: true, ownerName: "Yucheng", shared: false },
      ],
    });
    expect(context).toContain("xiaoshu [id=dev-1] (online)");
    expect(context).toContain("Alice/xiaoshu [id=dev-2] (offline)");
    expect(context).toContain("homelab (online)");
  });

  it("advertises deferred device tool groups in trailing dynamic context", () => {
    const context = buildTrailingDynamicContext({
      devices: [
        {
          id: "dev-1",
          name: "xiaoshu",
          online: true,
          deferredToolGroups: [
            { name: "cobrowser", count: 12 },
            { name: "local_mcp", count: 2 },
          ],
        },
        {
          id: "dev-2",
          name: "laptop",
          online: false,
          deferredToolGroups: [{ name: "cobrowser", count: 12 }],
        },
      ],
    });
    expect(context).toContain(
      "Deferred device tools via tool_search: xiaoshu: cobrowser (12), local_mcp (2)",
    );
    expect(context).not.toContain("laptop: cobrowser");
  });
});
