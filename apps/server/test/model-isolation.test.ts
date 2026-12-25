import { describe, expect, it } from "vitest";
import { isReservedCloudTarget } from "@helloovo/shared";
import {
  ServerHandshakeAckSchema,
  PairDeviceHandshakeSchema,
} from "@helloovo/shared";
import {
  CapabilityMismatchError,
  createLanguageModel,
} from "../src/models/registry.js";
import {
  getModelCatalog,
  inferCapabilities,
} from "../src/models/catalog.js";

describe("model capability isolation & reserved device names", () => {
  it("rejects voice_realtime credential for chat calls", () => {
    expect(() =>
      createLanguageModel(
        {
          id: "cred-voice",
          provider: "openai",
          capability: "voice_realtime",
          apiKey: "sk-test",
        },
        "gpt-4o-realtime-preview",
        { capability: "chat" },
      ),
    ).toThrow(CapabilityMismatchError);

    try {
      createLanguageModel(
        { id: "cred-voice", provider: "google", capability: "voice_realtime", apiKey: "key" },
        "gemini-live",
      );
    } catch (error) {
      expect(error).toBeInstanceOf(CapabilityMismatchError);
      expect((error as CapabilityMismatchError).code).toBe("capability_mismatch");
    }
  });

  it("rejects cross-capability chat/fast_decision credentials", () => {
    expect(() =>
      createLanguageModel(
        { id: "cred-fast", provider: "openai", capability: "fast_decision", apiKey: "sk-test" },
        "gpt-4o-mini",
        { capability: "chat" },
      ),
    ).toThrow(CapabilityMismatchError);
    expect(() =>
      createLanguageModel(
        { id: "cred-chat", provider: "openai", capability: "chat", apiKey: "sk-test" },
        "gpt-4o-mini",
        { capability: "fast_decision" },
      ),
    ).toThrow(CapabilityMismatchError);
  });

  it("allows matching chat credential without hitting the network", () => {
    const model = createLanguageModel(
      { id: "cred-chat", provider: "openai_compatible", capability: "chat", baseUrl: "https://example.com/v1", apiKey: "sk-test" },
      "custom-model",
      { capability: "chat" },
    );
    expect(model).toBeTruthy();
  });

  it("separates voice_realtime capability from chat in catalog", () => {
    expect(inferCapabilities("gpt-4o-realtime-preview")).toEqual(["voice_realtime"]);
    expect(inferCapabilities("gemini-2.0-flash-live-001")).toEqual(["voice_realtime"]);
    expect(inferCapabilities("gpt-4o-mini")).toContain("chat");
    expect(inferCapabilities("gpt-4o-mini")).toContain("fast_decision");

    const chatModels = getModelCatalog("chat");
    const voiceModels = getModelCatalog("voice_realtime");
    expect(chatModels.every((model) => model.capabilities.includes("chat"))).toBe(true);
    expect(chatModels.some((model) => model.modelId.includes("realtime"))).toBe(false);
    expect(voiceModels.every((model) => !model.capabilities.includes("chat"))).toBe(true);
    expect(voiceModels.length).toBeGreaterThan(0);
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
