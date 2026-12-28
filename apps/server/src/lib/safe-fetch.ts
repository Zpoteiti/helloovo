import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import ipaddr from "ipaddr.js";
import { Agent, fetch as undiciFetch, type RequestInit, type Response } from "undici";

export class SsrfBlockedError extends Error {
  readonly code = "ssrf_blocked";
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

export interface SafeAddress {
  address: string;
  family: 4 | 6;
}

function unwrapAddress(input: ipaddr.IPv4 | ipaddr.IPv6): ipaddr.IPv4 | ipaddr.IPv6 {
  if (input.kind() === "ipv6") {
    const v6 = input as ipaddr.IPv6;
    if (v6.isIPv4MappedAddress()) {
      return v6.toIPv4Address();
    }
  }
  return input;
}

export function isPublicUnicastAddress(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // Strip IPv6 zone identifiers; zones are only meaningful for link-local anyway.
  const withoutZone = trimmed.split("%")[0] ?? trimmed;
  if (!ipaddr.isValid(withoutZone)) return false;
  const parsed = unwrapAddress(ipaddr.parse(withoutZone));
  return parsed.range() === "unicast";
}

export function assertPublicAddress(raw: string): SafeAddress {
  const trimmed = raw.trim();
  const withoutZone = trimmed.split("%")[0] ?? trimmed;
  if (!ipaddr.isValid(withoutZone)) {
    throw new SsrfBlockedError(`Invalid IP address: ${raw}`);
  }
  const parsed = unwrapAddress(ipaddr.parse(withoutZone));
  const range = parsed.range();
  if (range !== "unicast") {
    throw new SsrfBlockedError(
      `Outbound address ${raw} is blocked (range: ${range})`,
    );
  }
  const normalized = parsed.toString();
  return { address: normalized, family: parsed.kind() === "ipv4" ? 4 : 6 };
}

export function assertSafeOutboundUrl(rawUrl: string | URL): URL {
  let url: URL;
  try {
    url = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError("Invalid outbound URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfBlockedError(`Unsupported protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new SsrfBlockedError("Credentials in outbound URLs are not allowed");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!hostname) throw new SsrfBlockedError("Outbound URL is missing a host");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new SsrfBlockedError("Localhost outbound requests are blocked");
  }
  if (ipaddr.isValid(hostname)) {
    assertPublicAddress(hostname);
  }
  return url;
}

/**
 * Validate an outbound endpoint URL at write time (e.g. model base URLs or
 * MCP server URLs): enforces HTTPS when `requireHttps` is true (default),
 * rejects URL-embedded credentials and localhost, and resolves DNS to reject
 * any non-public unicast IP address.
 */
export async function assertSafeHttpsCredentialUrl(
  rawUrl: string | URL,
  options?: {
    requireHttps?: boolean;
    resolver?: (hostname: string) => Promise<LookupAddress[]>;
  },
): Promise<URL> {
  const url = assertSafeOutboundUrl(rawUrl);
  const requireHttps = options?.requireHttps ?? true;
  if (requireHttps && url.protocol !== "https:") {
    throw new SsrfBlockedError(
      "HTTPS is required for external endpoints carrying credentials",
    );
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!ipaddr.isValid(hostname)) {
    const resolver =
      options?.resolver ??
      (async (host: string) => dnsLookup(host, { all: true, verbatim: true }));
    let records: LookupAddress[];
    try {
      records = await resolver(hostname);
    } catch (error) {
      if (error instanceof SsrfBlockedError) throw error;
      throw new SsrfBlockedError(
        `Unable to resolve outbound host "${hostname}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!records.length) {
      throw new SsrfBlockedError(`No DNS records found for "${hostname}"`);
    }
    for (const record of records) {
      assertPublicAddress(record.address);
    }
  }
  return url;
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | SafeAddress[],
  family?: number,
) => void;

export interface PinnedLookupOptions {
  all?: boolean;
  family?: number | string;
  hints?: number;
  verbatim?: boolean;
}

export type PinnedLookup = (
  hostname: string,
  options: PinnedLookupOptions | number | undefined,
  callback: LookupCallback,
) => void;

export function createPinnedLookup(options?: {
  resolver?: (hostname: string) => Promise<LookupAddress[]>;
}): PinnedLookup {
  const resolver =
    options?.resolver ??
    (async (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));

  return (hostname, lookupOptions, callback) => {
    const opts: PinnedLookupOptions =
      typeof lookupOptions === "number" ? { family: lookupOptions } : (lookupOptions ?? {});
    const wantsAll = opts.all === true;

    resolver(hostname)
      .then((records) => {
        if (!records.length) {
          const err = Object.assign(new Error(`No addresses found for ${hostname}`), {
            code: "ENOTFOUND",
          }) as NodeJS.ErrnoException;
          callback(err, wantsAll ? [] : "", wantsAll ? undefined : 0);
          return;
        }
        const validated: SafeAddress[] = [];
        for (const record of records) {
          const safe = assertPublicAddress(record.address);
          if (opts.family === 4 || opts.family === 6) {
            if (safe.family !== opts.family) continue;
          }
          validated.push(safe);
        }
        if (!validated.length) {
          throw new SsrfBlockedError(
            `No public unicast address available for ${hostname}`,
          );
        }
        const first = validated[0]!;
        if (wantsAll) {
          // undici's `lookup` contract with `all: true` expects an array of
          // { address, family } objects.
          callback(null, validated);
        } else {
          // With `all` false/omitted Node expects (err, address, family).
          callback(null, first.address, first.family);
        }
      })
      .catch((error: unknown) => {
        const err =
          error instanceof Error
            ? (error as NodeJS.ErrnoException)
            : Object.assign(new Error(String(error)), { code: "EAI_AGAIN" });
        if (!err.code) err.code = "EAI_AGAIN";
        callback(err, wantsAll ? [] : "", wantsAll ? undefined : 0);
      });
  };
}

export interface PinnedIpAgentOptions {
  resolver?: (hostname: string) => Promise<LookupAddress[]>;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  connectTimeoutMs?: number;
}

/**
 * Creates an undici Agent whose connector resolves DNS once, validates every
 * resolved address, and pins the socket to the validated address.
 */
export function createPinnedIpAgent(options?: PinnedIpAgentOptions): Agent {
  const pinnedLookup = createPinnedLookup(options);
  return new Agent({
    connect: {
      lookup: pinnedLookup as never,
      // Resolve once and pin; never allow autoSelectFamily to bypass our check.
      autoSelectFamily: false,
    },
    headersTimeout: options?.headersTimeoutMs ?? 30_000,
    bodyTimeout: options?.bodyTimeoutMs ?? 30_000,
    connectTimeout: options?.connectTimeoutMs ?? 10_000,
  });
}

export const pinnedIpAgent = createPinnedIpAgent();

/**
 * Dedicated SSRF-safe agent for long-running / reasoning / streaming LLM calls
 * whose first response header or inter-chunk gap can legitimately exceed 30s.
 */
export const llmPinnedIpAgent = createPinnedIpAgent({
  headersTimeoutMs: 180_000,
  bodyTimeoutMs: 180_000,
  connectTimeoutMs: 15_000,
});

export interface SafeFetchOptions extends Omit<RequestInit, "dispatcher"> {
  timeoutMs?: number;
  maxRedirects?: never;
  maxRedirections?: never;
  agent?: Agent;
}

export function llmSafeFetch(
  input: string | URL | Request,
  init: SafeFetchOptions = {},
): Promise<Response> {
  return safeFetch(input, {
    ...init,
    agent: init.agent ?? llmPinnedIpAgent,
  });
}

export async function safeFetch(
  input: string | URL | Request,
  init: SafeFetchOptions = {},
): Promise<Response> {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  assertSafeOutboundUrl(rawUrl);

  const { timeoutMs, agent, ...rest } = init;
  const controller = new AbortController();
  const timeout = timeoutMs
    ? setTimeout(() => controller.abort(new Error("Request timed out")), timeoutMs)
    : undefined;
  const externalSignal = rest.signal;
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    return await undiciFetch(rawUrl, {
      ...rest,
      signal: controller.signal,
      dispatcher: agent ?? pinnedIpAgent,
      redirect: "manual",
      maxRedirections: 0,
    } as never);
  } finally {
    if (timeout) clearTimeout(timeout);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  }
}
