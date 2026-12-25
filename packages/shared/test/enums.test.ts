import { describe, expect, it } from "vitest";
import { isNoActionChannel, isReservedCloudTarget } from "../src/index.js";

describe("shared enums", () => {
  it("reserves server/cloud/sandbox case-insensitively", () => {
    expect(isReservedCloudTarget("server")).toBe(true);
    expect(isReservedCloudTarget("CLOUD")).toBe(true);
    expect(isReservedCloudTarget(" Sandbox ")).toBe(true);
    expect(isReservedCloudTarget("")).toBe(true);
    expect(isReservedCloudTarget(null)).toBe(true);
    expect(isReservedCloudTarget("xiaoshu")).toBe(false);
  });

  it("recognizes proactive NO_ACTION sentinels", () => {
    expect(isNoActionChannel("NO_ACTION")).toBe(true);
    expect(isNoActionChannel("no_reply")).toBe(true);
    expect(isNoActionChannel("wechat_ilink")).toBe(false);
  });
});
