import { describe, expect, it } from "vitest";
import {
  isReservedCloudTarget,
  ServerHandshakeAckSchema,
  PairDeviceHandshakeSchema,
} from "@helloovo/shared";
import { CapabilityMismatchError, createLanguageModel } from "../src/models/registry.js";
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

  it("strictly isolates voice_realtime from chat in catalog and provider factory", () => {
    expect(inferCapabilities("gpt-4o-realtime-preview")).toEqual(["voice_realtime"]);
    expect(inferCapabilities("gpt-realtime-2.1")).toEqual(["voice_realtime"]);
    expect(inferCapabilities("gemini-2.0-flash-live-001")).toEqual(["voice_realtime"]);
    expect(inferCapabilities("gemini-4-live")).toEqual(["voice_realtime"]);
    expect(inferCapabilities("gpt-4o-mini")).toEqual(["chat"]);

    const chatModels = getModelCatalog("chat");
    expect(chatModels.every((model) => model.capabilities.includes("chat"))).toBe(true);
    expect(chatModels.some((model) => model.modelId.includes("realtime"))).toBe(false);
    expect(chatModels.some((model) => model.modelId.includes("-live"))).toBe(false);

    const voiceModels = getModelCatalog("voice_realtime");
    expect(voiceModels.length).toBeGreaterThan(0);
    expect(voiceModels.every((model) => model.capabilities.includes("voice_realtime"))).toBe(true);
    expect(voiceModels.some((model) => model.modelId === "gpt-realtime-2.1")).toBe(true);
    expect(voiceModels.some((model) => model.modelId === "gemini-2.5-flash-native-audio-latest")).toBe(true);

    expect(() =>
      createLanguageModel(
        { id: "cred-voice", provider: "openai", capability: "voice_realtime", apiKey: "sk-test" },
        "gpt-4.1-mini",
        { capability: "chat" },
      ),
    ).toThrow(CapabilityMismatchError);
    expect(() =>
      createLanguageModel(
        { id: "cred-chat", provider: "openai", capability: "chat", apiKey: "sk-test" },
        "gpt-realtime-2.1",
        { capability: "voice_realtime" },
      ),
    ).toThrow(CapabilityMismatchError);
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
