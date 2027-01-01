import { afterEach, describe, expect, it } from "vitest";
import { selectDevice, type DeviceGrant } from "../src/agent/device-target.js";
import { buildTrailingDynamicContext } from "../src/agent/device-updates.js";
import {
  createAmbiguousDeviceError,
  callDeviceTool,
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
  it("binds the online device and owner and refuses an offline user's same-name replacement", async () => {
    const mine: DeviceGrant = { id: "id-1", name: "lab", ownerUserId: "alice", role: "admin" };
    const shared: DeviceGrant = { id: "id-2", name: "lab", ownerUserId: "bob", role: "operator" };
    seedConnection({ deviceId: "id-2", userId: "bob", name: "lab", ownerName: "Bob" });
    expect(() => selectDevice([mine, shared], "alice", "lab", "exec")).toThrow(/offline/);
    const target = selectDevice([mine, shared], "alice", "Bob/lab", "exec");
    expect(target.binding).toBe("bob/id-2");
    expect(selectDevice([{ ...shared, name: "renamed" }], "alice", target.binding, "exec", true).id).toBe(shared.id);
    expect(() => selectDevice([], "alice", target.binding, "exec", true)).toThrow(/inaccessible/);
    seedConnection({ deviceId: "id-2", userId: "charlie", name: "lab", ownerName: "Charlie" });
    expect(() => selectDevice([shared], "alice", target.binding, "exec", true)).toThrow(/changed owner/);
    expect(() => selectDevice([{ ...shared, ownerUserId: "charlie" }], "alice", target.binding, "exec", true)).toThrow();
    await expect(callDeviceTool(shared.id, "exec", { command: "ls" }, "bob")).rejects.toMatchObject({ code: "device_offline" });
  });

  it("requires device rights for the operation, including after a downgrade", () => {
    seedConnection({ deviceId: "dev", userId: "owner", name: "pc", ownerName: "Owner" });
    const viewer: DeviceGrant = { id: "dev", name: "pc", ownerUserId: "owner", role: "viewer" };
    const editor: DeviceGrant = { ...viewer, role: "editor" };
    expect(selectDevice([viewer], "other", "pc", "read_file").id).toBe("dev");
    expect(() => selectDevice([viewer], "other", "pc", "write_file")).toThrow(/editor/);
    const write = selectDevice([editor], "other", "pc", "write_file");
    expect(() => selectDevice([editor], "other", write.binding, "exec", true)).toThrow(/operator/);
    expect(() => selectDevice([viewer], "other", write.binding, "write_file", true)).toThrow(/editor/);
  });

  it("fails closed on bare colliding shared device names and resolves owner/name or deviceId", () => {
    seedConnection({
      deviceId: "dev-alice",
      userId: "user-alice",
      ownerName: "Alice",
      name: "lab-pc",
    });
    seedConnection({
      deviceId: "dev-bob",
      userId: "user-bob",
      ownerName: "Bob",
      name: "lab-pc",
    });
    const allowed = new Set(["dev-alice", "dev-bob"]);

    // Third-party viewer gets explicit ambiguity (fail-closed)
    const amb = resolveConnectedDevice("lab-pc", allowed, "user-charlie");
    expect(amb.status).toBe("ambiguous");
    if (amb.status === "ambiguous") {
      expect(amb.candidates.map((c) => c.deviceId)).toEqual(["dev-alice", "dev-bob"]);
      const err = createAmbiguousDeviceError("lab-pc", amb.candidates);
      expect((err as { code?: string }).code).toBe("device_ambiguous");
      expect(err.message).toContain("Alice/lab-pc");
      expect(err.message).toContain("Bob/lab-pc");
    }
    expect(findConnectedDevice("lab-pc", allowed, "user-charlie")).toBeNull();

    // Owner prefers their own unique device
    const owned = resolveConnectedDevice("lab-pc", allowed, "user-alice");
    expect(owned.status).toBe("ok");
    if (owned.status === "ok") {
      expect(owned.device.deviceId).toBe("dev-alice");
    }

    // Explicit owner/name and deviceId always disambiguate
    const byOwner = resolveConnectedDevice("bob/lab-pc", allowed, "user-alice");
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
      name: "lab-pc",
    });
    seedConnection({
      deviceId: "dev-bob",
      userId: "user-bob",
      ownerName: "Bob",
      name: "lab-pc",
    });

    const onlyBob = resolveConnectedDevice("lab-pc", new Set(["dev-bob"]), "user-charlie");
    expect(onlyBob.status).toBe("ok");
    if (onlyBob.status === "ok") {
      expect(onlyBob.device.deviceId).toBe("dev-bob");
    }
  });

  it("renders ownerName and id hints in trailing dynamic context when names collide", () => {
    const context = buildTrailingDynamicContext({
      devices: [
        { id: "dev-1", name: "lab-pc", online: true, ownerName: "Casey", shared: false },
        { id: "dev-2", name: "lab-pc", online: false, ownerName: "Alice", shared: true },
        { id: "dev-3", name: "homelab", online: true, ownerName: "Casey", shared: false },
      ],
    });
    expect(context).toContain("lab-pc [id=dev-1] (online)");
    expect(context).toContain("Alice/lab-pc [id=dev-2] (offline)");
    expect(context).toContain("homelab (online)");
  });

  it("advertises deferred device tool groups in trailing dynamic context", () => {
    const context = buildTrailingDynamicContext({
      devices: [
        {
          id: "dev-1",
          name: "lab-pc",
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
      "Deferred device tools via tool_search: lab-pc: cobrowser (12), local_mcp (2)",
    );
    expect(context).not.toContain("laptop: cobrowser");
  });
});
