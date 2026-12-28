import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emptyConfigStore,
  getActiveProfile,
  getProfile,
  loadConfigStore,
  loadConfigStoreFromFile,
  normalizeServerOrigin,
  removeServerProfile,
  serializeConfigStore,
  setActiveServer,
  upsertServerProfile,
  writeConfigStoreToFile,
  type DeviceProfile,
  type SafeStorageLike,
} from "../src/main/config-store";

function fakeSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`enc:${value}`, "utf8"),
    decryptString: (buffer) => {
      const raw = buffer.toString("utf8");
      if (!raw.startsWith("enc:")) throw new Error("not encrypted");
      return raw.slice(4);
    },
  };
}

function profile(serverUrl: string, token: string, fingerprint: string): DeviceProfile {
  return {
    serverUrl,
    deviceId: `device-${serverUrl}`,
    deviceToken: token,
    deviceName: `device-${fingerprint.slice(0, 6)}`,
    serverFingerprint: fingerprint,
  };
}

describe("desktop config store", () => {
  let dir: string;
  let filePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "helloovo-desktop-config-"));
    filePath = path.join(dir, "config.json");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("normalizes server origins consistently", () => {
    expect(normalizeServerOrigin("https://Helloovo.COM:443/")).toBe("https://helloovo.com");
    expect(normalizeServerOrigin("wss://dev.helloovo.com/ws/device")).toBe("https://dev.helloovo.com");
    expect(normalizeServerOrigin("http://127.0.0.1:8090/path")).toBe("http://127.0.0.1:8090");
  });

  it("isolates credentials and TOFU pins per server domain", () => {
    let store = emptyConfigStore();
    store = upsertServerProfile(store, profile("https://helloovo.com", "token-a", "pin-a"));
    store = upsertServerProfile(
      store,
      profile("https://openoctopus.apple.com", "token-b", "pin-b"),
    );

    expect(getProfile(store, "https://helloovo.com")?.deviceToken).toBe("token-a");
    expect(getProfile(store, "https://openoctopus.apple.com")?.deviceToken).toBe("token-b");
    expect(getProfile(store, "https://dev.helloovo.com")).toBeNull();
    expect(getActiveProfile(store)?.serverUrl).toBe("https://openoctopus.apple.com");

    // Updating server B never touches server A.
    store = upsertServerProfile(
      store,
      profile("https://openoctopus.apple.com", "token-b2", "pin-b2"),
    );
    expect(getProfile(store, "https://helloovo.com")).toMatchObject({
      deviceToken: "token-a",
      serverFingerprint: "pin-a",
    });

    store = setActiveServer(store, "https://helloovo.com/");
    expect(getActiveProfile(store)?.deviceToken).toBe("token-a");

    store = removeServerProfile(store, "https://helloovo.com");
    expect(getProfile(store, "https://helloovo.com")).toBeNull();
    expect(getProfile(store, "https://openoctopus.apple.com")).toMatchObject({
      deviceToken: "token-b2",
      serverFingerprint: "pin-b2",
    });
  });

  it("encrypts tokens with safeStorage and leaks no plaintext to disk", async () => {
    let store = emptyConfigStore();
    store = upsertServerProfile(store, profile("https://helloovo.com", "token-secret-a", "pin-a"));
    store = upsertServerProfile(
      store,
      profile("https://dev.helloovo.com", "token-secret-b", "pin-b"),
    );
    await writeConfigStoreToFile(filePath, store, fakeSafeStorage());
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    const raw = await readFile(filePath, "utf8");
    expect(raw).not.toContain("token-secret-a");
    expect(raw).not.toContain("token-secret-b");

    const loaded = await loadConfigStoreFromFile(filePath, fakeSafeStorage());
    expect(getProfile(loaded, "https://helloovo.com")?.deviceToken).toBe("token-secret-a");
    expect(getProfile(loaded, "https://dev.helloovo.com")?.deviceToken).toBe("token-secret-b");
    expect(loaded.activeServerOrigin).toBe("https://dev.helloovo.com");
  });

  it("falls back to a 0600 plaintext file when safeStorage is unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let store = emptyConfigStore();
    store = upsertServerProfile(store, profile("https://helloovo.com", "plain-token", "pin-a"));
    await writeConfigStoreToFile(filePath, store, null);
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    const loaded = await loadConfigStoreFromFile(filePath, null);
    expect(getProfile(loaded, "https://helloovo.com")?.deviceToken).toBe("plain-token");
    expect(warn).toHaveBeenCalled();
    for (const call of warn.mock.calls) {
      expect(String(call[0])).not.toContain("plain-token");
    }
  });

  it("handles corrupt files and legacy single-profile files gracefully", () => {
    expect(loadConfigStore("not json", null)).toEqual(emptyConfigStore());
    expect(loadConfigStore("[1,2,3]", null)).toEqual(emptyConfigStore());

    const legacy = JSON.stringify({
      serverUrl: "https://helloovo.com",
      deviceId: "dev-1",
      deviceToken: "legacy-token",
      deviceName: "laptop",
      serverFingerprint: "legacy-pin",
    });
    const migrated = loadConfigStore(legacy, null);
    expect(getProfile(migrated, "https://helloovo.com")).toMatchObject({
      deviceToken: "legacy-token",
      serverFingerprint: "legacy-pin",
      deviceId: "dev-1",
    });
    expect(migrated.activeServerOrigin).toBe("https://helloovo.com");
  });

  it("serializes deterministically and drops malformed profiles", () => {
    const raw = JSON.stringify({
      version: 2,
      activeServerOrigin: "https://helloovo.com",
      profiles: {
        a: { serverUrl: "https://helloovo.com", deviceToken: "super-secret-value", deviceId: "d", deviceName: "n" },
        b: { nope: true },
      },
    });
    const store = loadConfigStore(raw, null);
    expect(Object.keys(store.profiles)).toEqual(["https://helloovo.com"]);
    const serialized = serializeConfigStore(store, fakeSafeStorage());
    expect(serialized).not.toContain("super-secret-value");
    expect(JSON.parse(serialized)).toMatchObject({ version: 2 });
  });
});
