import { describe, expect, it, vi } from "vitest";
import { SsrfBlockedError } from "../src/lib/safe-fetch.js";
import {
  issueVoiceSession,
  VoiceAdapterError,
  type IssueVoiceSessionInput,
} from "../src/voice/adapters.js";

function baseInput(overrides: Partial<IssueVoiceSessionInput> = {}): IssueVoiceSessionInput {
  return {
    provider: "openai",
    modelId: "gpt-realtime-2.1",
    apiKey: "sk-super-secret-master-key-123456",
    voice: "marin",
    instructions: "Be concise.",
    tools: [
      {
        name: "web_search",
        description: "Search the web",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
    ],
    ...overrides,
  };
}

describe("voice adapters", () => {
  it("issues OpenAI GA Realtime client secrets with flat tools and top-level value", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          value: "ek_ephemeral_token_999",
          expires_at: 1756310470,
          session: { id: "sess_1", type: "realtime" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const bootstrap = await issueVoiceSession(baseInput(), fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/realtime/client_secrets");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer sk-super-secret-master-key-123456",
    );

    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body.expires_after).toEqual({ anchor: "created_at", seconds: 600 });
    expect(body.session).toEqual({
      type: "realtime",
      model: "gpt-realtime-2.1",
      instructions: "Be concise.",
      output_modalities: ["audio"],
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24000 },
          transcription: { model: "gpt-4o-mini-transcribe" },
          turn_detection: { type: "server_vad" },
        },
        output: {
          format: { type: "audio/pcm", rate: 24000 },
          voice: "marin",
        },
      },
      tools: [
        {
          type: "function",
          name: "web_search",
          description: "Search the web",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      ],
    });

    expect(bootstrap).toEqual({
      protocol: "openai_webrtc",
      provider: "openai",
      modelId: "gpt-realtime-2.1",
      voice: "marin",
      ephemeralToken: "ek_ephemeral_token_999",
      expiresAt: new Date(1756310470 * 1000).toISOString(),
      endpointUrl: "https://api.openai.com/v1/realtime/calls",
    });
  });

  it("supports safe custom OpenAI baseUrl and omits voice/tools when empty", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ value: "ek_custom_1", expires_at: 1756310500 }), {
        status: 200,
      }),
    );

    const bootstrap = await issueVoiceSession(
      baseInput({
        baseUrl: "https://openai-proxy.example.com/v1/",
        voice: null,
        tools: [],
      }),
      fetchMock,
    );

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://openai-proxy.example.com/v1/realtime/client_secrets");
    const body = JSON.parse(String(init?.body)) as {
      session: { audio: { output: Record<string, unknown> }; tools?: unknown };
    };
    expect(body.session.audio.output).toEqual({
      format: { type: "audio/pcm", rate: 24000 },
    });
    expect(body.session.tools).toBeUndefined();
    expect(bootstrap.endpointUrl).toBe("https://openai-proxy.example.com/v1/realtime/calls");
    expect(bootstrap.voice).toBeNull();
  });

  it("appends /v1 and /v1beta when custom baseUrl is a bare origin", async () => {
    const openaiFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ value: "ek_bare_1", expires_at: 1756310500 }), {
        status: 200,
      }),
    );
    const openaiBoot = await issueVoiceSession(
      baseInput({ baseUrl: "https://openai-proxy.example.com" }),
      openaiFetch,
    );
    expect(openaiFetch.mock.calls[0]![0]).toBe(
      "https://openai-proxy.example.com/v1/realtime/client_secrets",
    );
    expect(openaiBoot.endpointUrl).toBe("https://openai-proxy.example.com/v1/realtime/calls");

    const googleFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ name: "auth_tokens/bare1", expireTime: "2026-12-27T10:30:00Z" }),
        { status: 200 },
      ),
    );
    await issueVoiceSession(
      baseInput({
        provider: "google",
        modelId: "gemini-live-1",
        apiKey: "AIzaSyBareOriginKey1234567890",
        baseUrl: "https://google-proxy.example.com/",
      }),
      googleFetch,
    );
    expect(googleFetch.mock.calls[0]![0]).toBe(
      "https://google-proxy.example.com/v1beta/auth_tokens",
    );
  });

  it("issues Google Live v1beta auth_tokens with BidiGenerateContentConstrained URL", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          name: "auth_tokens/abc+123/xyz",
          expireTime: "2026-12-27T10:30:00Z",
        }),
        { status: 200 },
      ),
    );

    const bootstrap = await issueVoiceSession(
      baseInput({
        provider: "google",
        modelId: "gemini-live-1",
        apiKey: "AIzaSyFakeKeyForTesting1234567890",
        voice: "Puck",
      }),
      fetchMock,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/auth_tokens");
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe(
      "AIzaSyFakeKeyForTesting1234567890",
    );

    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body.uses).toBe(1);
    expect(typeof body.expireTime).toBe("string");
    expect(typeof body.newSessionExpireTime).toBe("string");
    expect(new Date(body.expireTime as string).getTime()).toBeGreaterThan(
      new Date(body.newSessionExpireTime as string).getTime(),
    );

    expect(bootstrap).toEqual({
      protocol: "gemini_live_ws",
      provider: "google",
      modelId: "gemini-live-1",
      voice: "Puck",
      ephemeralToken: "auth_tokens/abc+123/xyz",
      expiresAt: "2026-12-27T10:30:00Z",
      endpointUrl:
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=auth_tokens%2Fabc%2B123%2Fxyz",
    });
  });

  it.each([
    "http://127.0.0.1:8080",
    "http://169.254.169.254/latest/meta-data",
    "http://localhost:3000",
    "https://user:pass@evil.example.com/v1",
    "file:///etc/passwd",
  ])("blocks unsafe custom baseUrl %s for OpenAI and Google", async (badUrl) => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(
      issueVoiceSession(baseInput({ provider: "openai", baseUrl: badUrl }), fetchMock),
    ).rejects.toThrow(SsrfBlockedError);
    await expect(
      issueVoiceSession(baseInput({ provider: "google", baseUrl: badUrl }), fetchMock),
    ).rejects.toThrow(SsrfBlockedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects unsupported providers with unsupported_voice_provider (400)", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    try {
      await issueVoiceSession(baseInput({ provider: "dashscope" }), fetchMock);
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(VoiceAdapterError);
      const voiceErr = err as VoiceAdapterError;
      expect(voiceErr.code).toBe("unsupported_voice_provider");
      expect(voiceErr.status).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never leaks API keys or token patterns in upstream error messages", async () => {
    const apiKey = "sk-topsecret-master-credential-xyz987";
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        `Invalid API key ${apiKey} and leaked ek-shouldnotleak123456 auth_tokens/secret999`,
        { status: 401 },
      ),
    );

    try {
      await issueVoiceSession(baseInput({ apiKey }), fetchMock);
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(VoiceAdapterError);
      const message = (err as VoiceAdapterError).message;
      expect(message).not.toContain(apiKey);
      expect(message).not.toContain("ek-shouldnotleak123456");
      expect(message).not.toContain("secret999");
      expect(message).toContain("[redacted]");
    }
  });

  it("never leaks Google API keys and rejects missing token payloads", async () => {
    const apiKey = "AIzaSySecretKeyNeverLeak123456789012";
    const errorFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(`Rejected key ${apiKey}`, { status: 403 }),
    );
    await expect(
      issueVoiceSession(baseInput({ provider: "google", apiKey }), errorFetch),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof VoiceAdapterError &&
        !err.message.includes(apiKey) &&
        err.message.includes("[redacted]")
      );
    });

    const missingFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({}), { status: 200 }),
    );
    await expect(
      issueVoiceSession(baseInput({ provider: "google", apiKey }), missingFetch),
    ).rejects.toMatchObject({
      code: "voice_provider_invalid_response",
      status: 502,
    });
  });
});
