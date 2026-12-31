import { describe, expect, it } from "vitest";
import { extractOvoTargetDevice, isNoActionChannel, isReservedCloudTarget } from "../src/index.js";

describe("shared enums", () => {
  it("reserves server/cloud/sandbox case-insensitively", () => {
    expect(isReservedCloudTarget("server")).toBe(true);
    expect(isReservedCloudTarget("CLOUD")).toBe(true);
    expect(isReservedCloudTarget(" Sandbox ")).toBe(true);
    expect(isReservedCloudTarget("")).toBe(true);
    expect(isReservedCloudTarget(null)).toBe(true);
    expect(isReservedCloudTarget("lab-pc")).toBe(false);
  });

  it("keeps cloud distinct from a missing target and reserved names", () => {
    for (const value of [undefined, null, "", "  ", 0, false, "server", " SANDBOX ", "CLOUD"]) {
      expect(extractOvoTargetDevice({ ovo_target_device: value, path: "a" })).toEqual({
        targetDevice: null, args: { path: "a" },
      });
    }
    for (const targetDevice of ["cloud", "Alice/Laptop", "dev-1"]) {
      expect(extractOvoTargetDevice({ ovo_target_device: targetDevice, path: "a" })).toEqual({
        targetDevice, args: { path: "a" },
      });
    }
  });

  it("recognizes proactive NO_ACTION sentinels", () => {
    expect(isNoActionChannel("NO_ACTION")).toBe(true);
    expect(isNoActionChannel("no_reply")).toBe(true);
    expect(isNoActionChannel("wechat_ilink")).toBe(false);
  });
});
