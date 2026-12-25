import { config } from "../config.js";
import { db } from "../db/index.js";
import { serverMetadata } from "../db/schema.js";
import { eq } from "drizzle-orm";
import {
  exportPrivateKeyPem,
  exportPublicKeyPem,
  fingerprintPublicKey,
  generateEd25519Keypair,
  importPrivateKeyPem,
  publicKeyFromPrivate,
  signWithPrivateKey,
  verifyWithPublicKey,
  type Ed25519Keypair,
} from "../lib/crypto.js";

export interface ServerIdentity {
  privateKey: import("node:crypto").KeyObject;
  publicKey: import("node:crypto").KeyObject;
  publicKeyPem: string;
  fingerprint: string;
  privateKeyPem: string;
}

const METADATA_KEY = "server_signing_key_pem";

let cachedIdentity: Promise<ServerIdentity> | null = null;
let ephemeralIdentity: ServerIdentity | null = null;

function identityFromPrivatePem(pem: string): ServerIdentity {
  const privateKey = importPrivateKeyPem(pem);
  const publicKey = publicKeyFromPrivate(privateKey);
  return {
    privateKey,
    publicKey,
    publicKeyPem: exportPublicKeyPem(publicKey),
    fingerprint: fingerprintPublicKey(publicKey),
    privateKeyPem: pem,
  };
}

function generateIdentity(): ServerIdentity {
  const pair: Ed25519Keypair = generateEd25519Keypair();
  const privateKeyPem = exportPrivateKeyPem(pair.privateKey);
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicKeyPem: exportPublicKeyPem(pair.publicKey),
    fingerprint: fingerprintPublicKey(pair.publicKey),
    privateKeyPem,
  };
}

async function loadIdentity(): Promise<ServerIdentity> {
  if (config.serverSigningKeyPem) {
    return identityFromPrivatePem(config.serverSigningKeyPem);
  }
  try {
    const [row] = await db
      .select({ value: serverMetadata.valueJson })
      .from(serverMetadata)
      .where(eq(serverMetadata.key, METADATA_KEY))
      .limit(1);
    if (row && typeof row.value === "string") {
      return identityFromPrivatePem(row.value);
    }
    const generated = generateIdentity();
    await db
      .insert(serverMetadata)
      .values({ key: METADATA_KEY, valueJson: generated.privateKeyPem })
      .onConflictDoNothing();
    const [again] = await db
      .select({ value: serverMetadata.valueJson })
      .from(serverMetadata)
      .where(eq(serverMetadata.key, METADATA_KEY))
      .limit(1);
    if (again && typeof again.value === "string") {
      return identityFromPrivatePem(again.value);
    }
    return generated;
  } catch {
    if (!ephemeralIdentity) ephemeralIdentity = generateIdentity();
    return ephemeralIdentity;
  }
}

export function getServerIdentity(): Promise<ServerIdentity> {
  if (!cachedIdentity) cachedIdentity = loadIdentity();
  return cachedIdentity;
}

export async function getServerFingerprint(): Promise<string> {
  return (await getServerIdentity()).fingerprint;
}

export function resetServerIdentityCacheForTests(): void {
  cachedIdentity = null;
  ephemeralIdentity = null;
}

export function signServerChallenge(
  identity: ServerIdentity,
  payload: string,
): string {
  return signWithPrivateKey(identity.privateKey, payload);
}

export function verifyServerChallenge(
  identity: ServerIdentity,
  payload: string,
  signature: string,
): boolean {
  return verifyWithPublicKey(identity.publicKey, payload, signature);
}
