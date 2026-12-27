import { hmacSign, hmacVerify } from "../lib/crypto.js";
import { getRedisClient, isRedisEnabled } from "../infra/redis.js";
import type { ChannelKind } from "./types.js";

export interface BindTokenPayload {
  v: 1;
  connectionId: string;
  platformUserId: string;
  orgId: string | null;
  channelType?: ChannelKind;
  displayName?: string;
  iat: number;
  exp: number;
  nonce: string;
}

export interface BindTokenInput {
  connectionId: string;
  platformUserId: string;
  orgId?: string | null;
  channelType?: ChannelKind;
  displayName?: string;
  expiresInSeconds?: number;
}

export interface BindTokenVerifyResult {
  valid: boolean;
  payload?: BindTokenPayload;
  reason?: "malformed" | "bad_signature" | "expired";
}

const DEFAULT_BIND_TTL_SECONDS = 15 * 60;
const consumedNonces = new Map<string, number>();

/**
 * Mark a bind-token nonce as consumed until its expiry timestamp.
 * Returns false if the nonce was already redeemed (replay attempt).
 */
export function consumeBindTokenNonce(
  nonce: string,
  expSeconds: number,
  nowMs = Date.now(),
): boolean {
  const nowSeconds = Math.floor(nowMs / 1000);
  for (const [key, exp] of consumedNonces) {
    if (exp <= nowSeconds) consumedNonces.delete(key);
  }
  if (!nonce || consumedNonces.has(nonce)) {
    return false;
  }
  consumedNonces.set(nonce, expSeconds);
  return true;
}

export async function consumeBindTokenNonceAsync(
  nonce: string,
  expSeconds: number,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!nonce) return false;
  if (!isRedisEnabled()) {
    return consumeBindTokenNonce(nonce, expSeconds, nowMs);
  }
  const client = getRedisClient();
  if (!client) {
    return consumeBindTokenNonce(nonce, expSeconds, nowMs);
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  const ttlSeconds = Math.max(1, Math.floor(expSeconds - nowSeconds));
  const res = await client.set(
    `ovo:bind-nonce:${nonce}`,
    "1",
    "NX",
    "EX",
    ttlSeconds,
  );
  return res === "OK";
}

function signPayload(payloadB64: string, secret?: string): string {
  return hmacSign(`bind:${payloadB64}`, secret);
}

export function createBindToken(
  input: BindTokenInput,
  options: { secret?: string; nowMs?: number; nonce?: string } = {},
): string {
  const nowMs = options.nowMs ?? Date.now();
  const ttlSeconds = Math.max(
    30,
    Math.floor(input.expiresInSeconds ?? DEFAULT_BIND_TTL_SECONDS),
  );
  const payload: BindTokenPayload = {
    v: 1,
    connectionId: input.connectionId,
    platformUserId: input.platformUserId,
    orgId: input.orgId ?? null,
    ...(input.channelType ? { channelType: input.channelType } : {}),
    ...(input.displayName ? { displayName: input.displayName.slice(0, 120) } : {}),
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + ttlSeconds,
    nonce: options.nonce ?? crypto.randomUUID(),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signature = signPayload(payloadB64, options.secret);
  return `${payloadB64}.${signature}`;
}

export function verifyBindToken(
  token: string,
  options: { secret?: string; nowMs?: number } = {},
): BindTokenVerifyResult {
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "malformed" };
  }
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) {
    return { valid: false, reason: "malformed" };
  }
  const payloadB64 = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!payloadB64 || !signature) {
    return { valid: false, reason: "malformed" };
  }
  if (!hmacVerify(`bind:${payloadB64}`, signature, options.secret)) {
    return { valid: false, reason: "bad_signature" };
  }
  let payload: BindTokenPayload;
  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as Partial<BindTokenPayload>;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.connectionId !== "string" ||
      typeof parsed.platformUserId !== "string" ||
      typeof parsed.exp !== "number"
    ) {
      return { valid: false, reason: "malformed" };
    }
    payload = parsed as BindTokenPayload;
  } catch {
    return { valid: false, reason: "malformed" };
  }
  const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (payload.exp <= nowSeconds) {
    return { valid: false, payload, reason: "expired" };
  }
  return { valid: true, payload };
}

export function buildBindUrl(publicBaseUrl: string, token: string): string {
  const base = publicBaseUrl.replace(/\/+$/, "");
  return `${base}/bind?token=${encodeURIComponent(token)}`;
}
