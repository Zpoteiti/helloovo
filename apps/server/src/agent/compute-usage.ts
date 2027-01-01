import { config } from "../config.js";
import { getRedisClient } from "../infra/redis.js";
import type { SandboxInstance } from "./sandbox.js";

// The coordinator owns the clock. All regions and replicas charge the same
// elapsed interval just once, including warm time. Paused instances cost zero.
const SAMPLE = `
local elapsed = tonumber(redis.call("hget", KEYS[1], "ms") or "0")
local raw = redis.call("hget", KEYS[2], ARGV[1])
if not raw then return {elapsed, 0} end
local current = cjson.decode(raw)
if current.userId ~= ARGV[2] then return {elapsed, 0} end
if current.sleep then return {elapsed, 2} end
local now = tonumber(ARGV[3])
local field = "clock:" .. ARGV[1]
local last = tonumber(redis.call("hget", KEYS[1], field) or "0")
local from = math.max(last, tonumber(ARGV[4]), current.awakeSince or current.createdAt)
if now > from then
  elapsed = elapsed + now - from
  redis.call("hset", KEYS[1], "ms", elapsed, field, now)
  redis.call("expire", KEYS[1], 172800)
end
return {elapsed, 1}
`;

export const warmRecordsKey = "ovo:sandbox:warm";
const day = 86_400_000;

export async function computeUsage(
  userId: string, sandboxId?: string, limit = config.openSandbox?.dailySeconds ?? 0, now = Date.now(),
) {
  if (!limit) return;
  const start = Math.floor(now / day) * day;
  const redis = getRedisClient();
  const key = "ovo:computer:usage:" + start + ":" + userId;
  const sample = sandboxId
    ? await redis.eval(SAMPLE, 2, key, warmRecordsKey, sandboxId, userId, now, start)
    : [Number(await redis.hget(key, "ms") ?? 0), 1];
  if (!Array.isArray(sample) || !Number.isSafeInteger(sample[0]) || sample[0] < 0) throw new Error("Invalid compute usage");
  return { usedMs: Number(sample[0]), remainingMs: Math.max(0, limit * 1000 - sample[0]),
    limitSeconds: limit, resetAt: new Date(start + day).toISOString(), active: sample[1] === 1 };
}

export async function requireComputeTime(userId: string, sandboxId?: string) {
  const usage = await computeUsage(userId, sandboxId);
  if (!usage) return;
  if (!usage.remainingMs) throw Object.assign(new Error("Daily cloud computer time exhausted. Resets at " + usage.resetAt), {
    code: "computer_time_exhausted", status: 429,
  });
  if (!usage.active) throw Object.assign(new Error("Computer lease ended"), { code: "computer_gone" });
  return usage.remainingMs;
}

// Leave a bounded grace period for the coordinator to save the last file changes.
export function leaseTimeout(seconds: number, remainingMs?: number) {
  return remainingMs === undefined ? seconds : Math.min(seconds, Math.ceil(remainingMs / 1000) + 120);
}

// Other isolated jobs can spend the same user's allowance. Use a local deadline
// even if the next Redis sample stalls. Cancel all timers when the caller exits.
export function watchComputeTime(userId: string, sandboxId: string, remainingMs: number | undefined, expire: () => void) {
  if (remainingMs === undefined) return () => undefined;
  let closed = false;
  let deadline: NodeJS.Timeout, sample: NodeJS.Timeout | undefined;
  const stop = () => { closed = true; clearTimeout(deadline); clearTimeout(sample); };
  const end = () => { if (!closed) { stop(); expire(); } };
  const arm = (ms: number) => {
    clearTimeout(deadline);
    deadline = setTimeout(end, Math.min(ms, 2_147_483_647)).unref();
    if (ms > 3000) sample = setTimeout(async () => {
      try {
        const usage = await computeUsage(userId, sandboxId);
        if (closed) return;
        if (!usage?.active || !usage.remainingMs) return end();
        arm(usage.remainingMs);
      } catch (error) {
        console.warn("[computer] lost usage meter during command", error);
        end();
      }
    }, 3000).unref();
  };
  arm(remainingMs);
  return stop;
}

// Wrap only task execution. Final file synchronization must still be allowed
// to run on the original handle after the user's allowance has expired.
export function timedComputer(instance: SandboxInstance, userId: string): SandboxInstance {
  if (!config.openSandbox?.dailySeconds) return instance;
  const check = () => requireComputeTime(userId, instance.id);
  return {
    id: instance.id, nodeId: instance.nodeId,
    exec: async (command, opts = {}) => {
      const remaining = await check();
      if (!remaining) throw new Error("Compute limit missing");
      const deadline = new AbortController();
      const stop = watchComputeTime(userId, instance.id, remaining, () => deadline.abort());
      try {
        return await instance.exec(command, { ...opts,
          timeoutSeconds: Math.min(opts.timeoutSeconds ?? 120, Math.ceil(remaining / 1000)),
          signal: opts.signal ? AbortSignal.any([deadline.signal, opts.signal]) : deadline.signal,
        });
      } finally { stop(); }
    },
    renew: async seconds => {
      const left = await check();
      await instance.renew(leaseTimeout(seconds, left));
    },
    ...(instance.terminal && { terminal: async () => { await check(); return instance.terminal!(); } }),
    readFile: async (...args) => { await check(); return instance.readFile(...args); },
    writeFile: async (...args) => { await check(); return instance.writeFile(...args); },
    listFiles: async (...args) => { await check(); return instance.listFiles(...args); },
    kill: instance.kill.bind(instance), close: instance.close.bind(instance),
  };
}
