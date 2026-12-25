import type { TestConnectionInput } from "@helloovo/shared";
import { safeFetch } from "../lib/safe-fetch.js";

export interface TestConnectionResult {
  ok: boolean;
  latencyMs: number;
  message: string;
}

function defaultBaseUrl(input: TestConnectionInput): string | null {
  if (input.baseUrl?.trim()) return input.baseUrl.trim().replace(/\/$/, "");
  switch (input.provider) {
    case "openai":
      return "https://api.openai.com/v1";
    case "anthropic":
      return "https://api.anthropic.com/v1";
    case "google":
      return "https://generativelanguage.googleapis.com/v1beta";
    case "openai_compatible":
      return null;
  }
}

/**
 * Pure connectivity check: never saves, clears, or mutates any database state.
 */
export async function testModelConnection(
  input: TestConnectionInput,
): Promise<TestConnectionResult> {
  const started = Date.now();
  const baseUrl = defaultBaseUrl(input);
  if (!baseUrl) {
    return {
      ok: false,
      latencyMs: 0,
      message: "A base URL is required for OpenAI-compatible providers",
    };
  }
  const url = new URL(`${baseUrl}/models`);
  const headers: Record<string, string> = { accept: "application/json" };
  if (input.provider === "anthropic") {
    headers["x-api-key"] = input.apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (input.provider === "google") {
    url.searchParams.set("key", input.apiKey);
  } else {
    headers.authorization = `Bearer ${input.apiKey}`;
  }
  try {
    const response = await safeFetch(url, {
      method: "GET",
      headers,
      timeoutMs: 8_000,
    });
    const latencyMs = Date.now() - started;
    if (response.ok) {
      return {
        ok: true,
        latencyMs,
        message: `Connected to ${input.provider} (${input.capability})`,
      };
    }
    const body = await response.text().catch(() => "");
    return {
      ok: false,
      latencyMs,
      message: `Provider returned ${response.status}${body ? `: ${body.slice(0, 160)}` : ""}`,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: error instanceof Error ? error.message : "Connection failed",
    };
  }
}
