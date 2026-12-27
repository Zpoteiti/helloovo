import { assertSafeOutboundUrl, safeFetch } from "../lib/safe-fetch.js";

export type VoiceProtocol = "openai_webrtc" | "gemini_live_ws";

export interface VoiceSessionBootstrap {
  protocol: VoiceProtocol;
  provider: "openai" | "google";
  modelId: string;
  voice: string | null;
  ephemeralToken: string;
  expiresAt: string | null;
  endpointUrl: string;
}

export interface IssueVoiceSessionInput {
  provider: string;
  modelId: string;
  apiKey: string;
  baseUrl?: string | null;
  voice?: string | null;
  instructions: string;
  tools: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }>;
}

export class VoiceAdapterError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = "VoiceAdapterError";
    this.code = code;
    this.status = status;
  }
}

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_GOOGLE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const GEMINI_CONSTRAINED_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

const OPENAI_SECRET_TTL_SECONDS = 600;
const OPENAI_TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";
const GOOGLE_TOKEN_TTL_MS = 30 * 60 * 1000;
const GOOGLE_NEW_SESSION_TTL_MS = 2 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

function normalizeBaseUrl(
  raw: string | null | undefined,
  fallback: string,
  defaultPath: string,
): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return fallback;
  }
  assertSafeOutboundUrl(trimmed);
  const parsed = new URL(trimmed);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const nextPath = cleanPath === "" ? defaultPath : cleanPath;
  return `${parsed.origin}${nextPath}`;
}

function sanitizeSecretText(text: string, secrets: Array<string | null | undefined>): string {
  let clean = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      clean = clean.split(secret).join("[redacted]");
    }
  }
  clean = clean
    .replace(/\b(?:sk|ek)-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\bauth_tokens\/[A-Za-z0-9._-]+\b/g, "auth_tokens/[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[redacted]");
  return clean.replace(/\s+/g, " ").trim().slice(0, 240);
}

function unixSecondsToIso(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return new Date(value * 1000).toISOString();
}

async function performJsonPost(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  apiKey: string,
  fetchFn?: typeof fetch,
): Promise<{ status: number; ok: boolean; text: string }> {
  const serialized = JSON.stringify(body);
  const response = fetchFn
    ? await fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...headers,
        },
        body: serialized,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    : await safeFetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...headers,
        },
        body: serialized,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });

  const text = await response.text().catch(() => "");
  if (!response.ok) {
    const snippet = sanitizeSecretText(text, [apiKey]);
    throw new VoiceAdapterError(
      "voice_provider_error",
      `Voice provider request failed with HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
      response.status >= 400 && response.status < 500 ? 400 : 502,
    );
  }
  return { status: response.status, ok: true, text };
}

async function issueOpenAiSession(
  input: IssueVoiceSessionInput,
  fetchFn?: typeof fetch,
): Promise<VoiceSessionBootstrap> {
  const baseUrl = normalizeBaseUrl(input.baseUrl, DEFAULT_OPENAI_BASE_URL, "/v1");
  const secretUrl = `${baseUrl}/realtime/client_secrets`;
  const endpointUrl = `${baseUrl}/realtime/calls`;

  if (input.baseUrl?.trim()) {
    assertSafeOutboundUrl(secretUrl);
    assertSafeOutboundUrl(endpointUrl);
  }

  const voice = input.voice?.trim() || null;
  const outputConfig: Record<string, unknown> = {
    format: { type: "audio/pcm", rate: 24000 },
  };
  if (voice) {
    outputConfig.voice = voice;
  }

  const sessionConfig: Record<string, unknown> = {
    type: "realtime",
    model: input.modelId,
    instructions: input.instructions,
    output_modalities: ["audio"],
    audio: {
      input: {
        format: { type: "audio/pcm", rate: 24000 },
        transcription: { model: OPENAI_TRANSCRIPTION_MODEL },
        turn_detection: { type: "server_vad" },
      },
      output: outputConfig,
    },
  };

  if (input.tools.length > 0) {
    sessionConfig.tools = input.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }

  const { text } = await performJsonPost(
    secretUrl,
    { Authorization: `Bearer ${input.apiKey}` },
    {
      expires_after: {
        anchor: "created_at",
        seconds: OPENAI_SECRET_TTL_SECONDS,
      },
      session: sessionConfig,
    },
    input.apiKey,
    fetchFn,
  );

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new VoiceAdapterError(
      "voice_provider_invalid_response",
      "OpenAI returned invalid JSON while issuing a Realtime client secret",
      502,
    );
  }

  const ephemeralToken = typeof parsed.value === "string" ? parsed.value.trim() : "";
  if (!ephemeralToken) {
    throw new VoiceAdapterError(
      "voice_provider_invalid_response",
      "OpenAI Realtime client secret response did not include a top-level value",
      502,
    );
  }

  return {
    protocol: "openai_webrtc",
    provider: "openai",
    modelId: input.modelId,
    voice,
    ephemeralToken,
    expiresAt: unixSecondsToIso(parsed.expires_at),
    endpointUrl,
  };
}

async function issueGoogleSession(
  input: IssueVoiceSessionInput,
  fetchFn?: typeof fetch,
): Promise<VoiceSessionBootstrap> {
  const baseUrl = normalizeBaseUrl(input.baseUrl, DEFAULT_GOOGLE_BASE_URL, "/v1beta");
  const tokenUrl = `${baseUrl}/auth_tokens`;

  if (input.baseUrl?.trim()) {
    assertSafeOutboundUrl(tokenUrl);
  }

  const now = Date.now();
  const expireTime = new Date(now + GOOGLE_TOKEN_TTL_MS).toISOString();
  const newSessionExpireTime = new Date(now + GOOGLE_NEW_SESSION_TTL_MS).toISOString();

  const { text } = await performJsonPost(
    tokenUrl,
    { "x-goog-api-key": input.apiKey },
    {
      uses: 1,
      expireTime,
      newSessionExpireTime,
    },
    input.apiKey,
    fetchFn,
  );

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new VoiceAdapterError(
      "voice_provider_invalid_response",
      "Google returned invalid JSON while issuing a Live API ephemeral token",
      502,
    );
  }

  const tokenName = typeof parsed.name === "string" ? parsed.name.trim() : "";
  if (!tokenName) {
    throw new VoiceAdapterError(
      "voice_provider_invalid_response",
      "Google Live API auth_tokens response did not include a token name",
      502,
    );
  }

  const responseExpire =
    typeof parsed.expireTime === "string" && parsed.expireTime.trim()
      ? parsed.expireTime.trim()
      : expireTime;

  return {
    protocol: "gemini_live_ws",
    provider: "google",
    modelId: input.modelId,
    voice: input.voice?.trim() || null,
    ephemeralToken: tokenName,
    expiresAt: responseExpire,
    endpointUrl: `${GEMINI_CONSTRAINED_WS_BASE}?access_token=${encodeURIComponent(tokenName)}`,
  };
}

export async function issueVoiceSession(
  input: IssueVoiceSessionInput,
  fetchFn?: typeof fetch,
): Promise<VoiceSessionBootstrap> {
  if (input.provider === "openai") {
    return issueOpenAiSession(input, fetchFn);
  }
  if (input.provider === "google") {
    return issueGoogleSession(input, fetchFn);
  }
  throw new VoiceAdapterError(
    "unsupported_voice_provider",
    `Unsupported realtime voice provider: ${sanitizeSecretText(input.provider, [input.apiKey])}`,
    400,
  );
}
