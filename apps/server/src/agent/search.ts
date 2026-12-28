import { config } from "../config.js";
import { safeFetch } from "../lib/safe-fetch.js";
import { truncateUtf8Bytes } from "./search-helpers.js";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  engine?: string;
}

export interface SearchResponse {
  enabled: boolean;
  results: SearchResult[];
  error?: string;
}

const DISABLED_ENGINES = new Set(["yandex", "brave", "wikidata"]);
const UPSTREAM_TIMEOUT_MS = 4_000;
const UPSTREAM_SOFT_LIMIT_MS = 5_000;
const CLIENT_TIMEOUT_MS = 8_000;

export function isSearchEnabled(): boolean {
  return Boolean(config.searxng.enabled && config.searxng.url);
}

interface SearxngRawResult {
  title?: string;
  url?: string;
  content?: string;
  engine?: string;
}

export async function searxngSearch(
  query: string,
  options: { limit?: number; language?: string } = {},
): Promise<SearchResponse> {
  if (!isSearchEnabled()) {
    return { enabled: false, results: [], error: "searxng_disabled" };
  }
  const baseUrl = config.searxng.url!.replace(/\/$/, "");
  const url = new URL(`${baseUrl}/search?q=${encodeURIComponent(query)}&format=json`);
  if (options.language) url.searchParams.set("language", options.language);
  url.searchParams.set("safesearch", "1");

  const upstreamAbort = new AbortController();
  const hardTimer = setTimeout(
    () => upstreamAbort.abort(new Error("searxng upstream timeout")),
    UPSTREAM_TIMEOUT_MS,
  );
  const softTimer = setTimeout(
    () => upstreamAbort.abort(new Error("searxng soft timeout")),
    UPSTREAM_SOFT_LIMIT_MS,
  );
  const clientTimer = setTimeout(
    () => upstreamAbort.abort(new Error("searxng client timeout")),
    CLIENT_TIMEOUT_MS,
  );

  try {
    // OVO_SEARXNG_URL is operator-configured (often internal Docker / loopback like http://searxng:8080),
    // so use standard fetch with strict timeouts and redirect: "manual".
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: upstreamAbort.signal,
      redirect: "manual",
    });
    if (!response.ok) {
      return {
        enabled: true,
        results: [],
        error: `searxng_http_${response.status}`,
      };
    }
    const payload = (await response.json()) as {
      results?: SearxngRawResult[];
    };
    const limit = options.limit ?? 8;
    const results: SearchResult[] = [];
    for (const item of payload.results ?? []) {
      const engine = (item.engine ?? "").toLowerCase();
      if (DISABLED_ENGINES.has(engine)) continue;
      if (!item.url || !item.title) continue;
      results.push({
        title: item.title,
        url: item.url,
        snippet: item.content ?? "",
        engine: item.engine,
      });
      if (results.length >= limit) break;
    }
    return { enabled: true, results };
  } catch (error) {
    return {
      enabled: true,
      results: [],
      error: error instanceof Error ? error.message : "searxng_request_failed",
    };
  } finally {
    clearTimeout(hardTimer);
    clearTimeout(softTimer);
    clearTimeout(clientTimer);
  }
}

export { WEB_FETCH_MAX_TEXT_BYTES } from "./search-helpers.js";

export async function fetchWebPage(
  rawUrl: string,
  options: { timeoutMs?: number; maxBytes?: number; maxTextBytes?: number } = {},
): Promise<{ url: string; status: number; contentType: string; text: string; truncated?: boolean }> {
  const response = await safeFetch(rawUrl, {
    headers: {
      accept: "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5",
      "user-agent": "helloovo-agent/1.0",
    },
    timeoutMs: options.timeoutMs ?? CLIENT_TIMEOUT_MS,
  });
  const contentType = response.headers.get("content-type") ?? "";
  const maxBytes = options.maxBytes ?? 512 * 1024;
  let buffer: Buffer;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - total;
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    buffer = Buffer.concat(chunks, total);
  } else {
    buffer = Buffer.from(await response.arrayBuffer()).subarray(0, maxBytes);
  }
  let text = buffer.toString("utf8");
  if (contentType.includes("text/html")) {
    text = text
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  let truncated: boolean | undefined;
  if (typeof options.maxTextBytes === "number" && options.maxTextBytes > 0) {
    const capped = truncateUtf8Bytes(text, options.maxTextBytes);
    text = capped.text;
    truncated = capped.truncated;
  }
  return {
    url: response.url || rawUrl,
    status: response.status,
    contentType,
    text,
    ...(truncated !== undefined ? { truncated } : {}),
  };
}
