#!/usr/bin/env node
/**
 * One-shot migration helper for consolidating legacy helloovo server .env files:
 * - OVO_OPENSANDBOX_DOMAIN / CPU / MEMORY / MAX_ACTIVE / USE_SERVER_PROXY -> OVO_OPENSANDBOX_NODES
 * - OVO_FREE_MODEL_* (11 flat keys) -> OVO_FREE_MODELS (JSON array)
 * - Drops redundant/stale OVO_SEARXNG_ENABLED, OVO_DESKTOP_SERVER_URL, OVO_LOCAL_STORAGE_DIR
 *
 * Usage:
 *   node scripts/migrate-env-v2.mjs --env /path/to/.env [--write]
 *
 * Never prints secret values. When --write is passed, creates a 0600 backup first.
 */
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const writeMode = args.includes("--write");
const envIdx = args.indexOf("--env");
const envPath = envIdx >= 0 ? args[envIdx + 1] : undefined;

if (!envPath) {
  console.error("Usage: node scripts/migrate-env-v2.mjs --env <path-to-.env> [--write]");
  process.exit(1);
}

const resolvedPath = path.resolve(envPath);
const raw = readFileSync(resolvedPath, "utf8");
const lines = raw.split(/\r?\n/);

const kv = new Map();
for (const line of lines) {
  const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (!match) continue;
  let value = match[2].trim();
  if (
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith('"') && value.endsWith('"'))
  ) {
    value = value.slice(1, -1);
  }
  kv.set(match[1], value);
}

const parseBool = (val) => ["1", "true", "yes", "on"].includes(String(val ?? "").trim().toLowerCase());
const parseIntOr = (val, fallback) => {
  const n = Number.parseInt(String(val ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
};

const DROP_KEYS = new Set([
  "OVO_OPENSANDBOX_DOMAIN",
  "OVO_OPENSANDBOX_CPU",
  "OVO_OPENSANDBOX_MEMORY",
  "OVO_OPENSANDBOX_MAX_ACTIVE",
  "OVO_OPENSANDBOX_USE_SERVER_PROXY",
  "OVO_SEARXNG_ENABLED",
  "OVO_DESKTOP_SERVER_URL",
  "OVO_LOCAL_STORAGE_DIR",
  "OVO_FREE_MODEL_ENABLED",
  "OVO_FREE_MODEL_LABEL",
  "OVO_FREE_MODEL_PROVIDER",
  "OVO_FREE_MODEL_BASE_URL",
  "OVO_FREE_MODEL_API_KEY",
  "OVO_FREE_MODEL_ID",
  "OVO_FREE_MODEL_SUPPORTS_VISION",
  "OVO_FREE_MODEL_CONTEXT_WINDOW",
  "OVO_FREE_MODEL_REASONING_LEVELS",
  "OVO_FREE_MODEL_DAILY_TOKENS",
  "OVO_FREE_MODEL_MAX_CONCURRENCY",
]);

const additions = [];
const summary = [];

if (!kv.has("OVO_OPENSANDBOX_NODES") && kv.get("OVO_OPENSANDBOX_DOMAIN")) {
  const node = {
    id: "default",
    domain: kv.get("OVO_OPENSANDBOX_DOMAIN"),
    maxActive: Math.max(1, parseIntOr(kv.get("OVO_OPENSANDBOX_MAX_ACTIVE"), 1)),
    priority: 0,
    cpu: kv.get("OVO_OPENSANDBOX_CPU") || "1",
    memory: kv.get("OVO_OPENSANDBOX_MEMORY") || "1Gi",
  };
  if (kv.has("OVO_OPENSANDBOX_USE_SERVER_PROXY") && kv.get("OVO_OPENSANDBOX_USE_SERVER_PROXY") !== "") {
    node.useServerProxy = parseBool(kv.get("OVO_OPENSANDBOX_USE_SERVER_PROXY"));
  }
  additions.push(`OVO_OPENSANDBOX_NODES='${JSON.stringify([node])}'`);
  summary.push(`converted OVO_OPENSANDBOX_DOMAIN -> OVO_OPENSANDBOX_NODES (1 node id=${node.id}, maxActive=${node.maxActive}, cpu=${node.cpu}, memory=${node.memory})`);
}

if (
  !kv.has("OVO_FREE_MODELS") &&
  parseBool(kv.get("OVO_FREE_MODEL_ENABLED")) &&
  kv.get("OVO_FREE_MODEL_API_KEY") &&
  kv.get("OVO_FREE_MODEL_ID")
) {
  const provider = kv.get("OVO_FREE_MODEL_PROVIDER") || "openai_compatible";
  const baseUrl = kv.get("OVO_FREE_MODEL_BASE_URL") || null;
  const ctxRaw = kv.get("OVO_FREE_MODEL_CONTEXT_WINDOW");
  const ctxNum = ctxRaw ? Number.parseInt(ctxRaw, 10) : NaN;
  const levelsRaw = kv.get("OVO_FREE_MODEL_REASONING_LEVELS") || "";
  const reasoningLevels = levelsRaw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const dailyTokens = parseIntOr(kv.get("OVO_FREE_MODEL_DAILY_TOKENS"), 1_000_000);
  const maxConcurrency = parseIntOr(kv.get("OVO_FREE_MODEL_MAX_CONCURRENCY"), 1);

  const entry = {
    id: "default",
    label: kv.get("OVO_FREE_MODEL_LABEL") || "OvO Free",
    provider,
    baseUrl,
    apiKey: kv.get("OVO_FREE_MODEL_API_KEY"),
    models: [
      {
        id: kv.get("OVO_FREE_MODEL_ID"),
        supportsVision: parseBool(kv.get("OVO_FREE_MODEL_SUPPORTS_VISION")),
        contextWindow: Number.isFinite(ctxNum) && ctxNum > 0 ? ctxNum : null,
        reasoningLevels: reasoningLevels.length > 0 ? reasoningLevels : null,
        dailyTokens,
        maxConcurrency,
      },
    ],
  };
  additions.push(`OVO_FREE_MODELS='${JSON.stringify([entry])}'`);
  summary.push(`converted OVO_FREE_MODEL_* -> OVO_FREE_MODELS (1 provider id=default, model=${entry.models[0].id}, dailyTokens=${dailyTokens}, maxConcurrency=${maxConcurrency})`);
}

const removedKeys = [];
const nextLines = [];
for (const line of lines) {
  const match = line.match(/^([A-Z0-9_]+)=/);
  if (match && DROP_KEYS.has(match[1])) {
    removedKeys.push(match[1]);
    continue;
  }
  nextLines.push(line);
}

while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
  nextLines.pop();
}
if (additions.length > 0) {
  nextLines.push("", "# Migrated by scripts/migrate-env-v2.mjs", ...additions);
}
const output = `${nextLines.join("\n")}\n`;

console.log(`Target: ${resolvedPath}`);
console.log(`Mode: ${writeMode ? "WRITE" : "DRY-RUN"}`);
console.log(`Removed keys (${removedKeys.length}): ${removedKeys.join(", ") || "(none)"}`);
for (const item of summary) console.log(`Change: ${item}`);

if (writeMode) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${resolvedPath}.bak-v2-${stamp}`;
  copyFileSync(resolvedPath, backupPath);
  chmodSync(backupPath, 0o600);
  writeFileSync(resolvedPath, output, { mode: 0o600 });
  console.log(`Backup written: ${backupPath}`);
  console.log("Migration complete.");
} else {
  console.log("Dry-run only. Re-run with --write to apply.");
}
