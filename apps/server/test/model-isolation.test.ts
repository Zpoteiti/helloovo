import { describe, expect, it } from "vitest";
import {
  isReservedCloudTarget,
  ServerHandshakeAckSchema,
  PairDeviceHandshakeSchema,
} from "@helloovo/shared";
import { createLanguageModel } from "../src/models/registry.js";
import {
  getModelCatalog,
  inferCapabilities,
} from "../src/models/catalog.js";

describe("model capability & reserved device names", () => {
  it("allows matching chat credential without hitting the network", () => {
    const model = createLanguageModel(
      { id: "cred-chat", provider: "openai_compatible", capability: "chat", baseUrl: "https://example.com/v1", apiKey: "sk-test" },
      "custom-model",
      { capability: "chat" },
    );
    expect(model).toBeTruthy();
  });

  it("excludes realtime/live audio models from chat catalog", () => {
    expect(inferCapabilities("gpt-4o-realtime-preview")).toEqual([]);
    expect(inferCapabilities("gemini-2.0-flash-live-001")).toEqual([]);
    expect(inferCapabilities("gpt-4o-mini")).toEqual(["chat"]);

    const chatModels = getModelCatalog("chat");
    expect(chatModels.every((model) => model.capabilities.includes("chat"))).toBe(true);
    expect(chatModels.some((model) => model.modelId.includes("realtime"))).toBe(false);
    expect(chatModels.some((model) => model.modelId.includes("-live"))).toBe(false);
  });

  it("rejects reserved device names server/cloud/sandbox", () => {
    expect(isReservedCloudTarget("server")).toBe(true);
    expect(isReservedCloudTarget("cloud")).toBe(true);
    expect(isReservedCloudTarget("sandbox")).toBe(true);
    expect(isReservedCloudTarget("SERVER")).toBe(true);
    expect(isReservedCloudTarget("my-laptop")).toBe(false);
  });

  it("validates handshake schemas", () => {
    const parsed = PairDeviceHandshakeSchema.safeParse({
      type: "hello",
      pairingCode: "ABCD1234",
      deviceName: "laptop",
      platform: "linux",
    });
    expect(parsed.success).toBe(true);
    const ack = ServerHandshakeAckSchema.safeParse({
      type: "welcome",
      deviceId: "dev-1",
      serverFingerprint: "f".repeat(64),
      serverSignature: "sig",
      nonce: "nonce",
    });
    expect(ack.success).toBe(true);
  });
});
