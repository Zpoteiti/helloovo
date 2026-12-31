import { EventEmitter } from "node:events";
import type { RedisLikeClient, RedisSubLikeClient } from "../../src/infra/redis.js";

export class InMemoryRedis implements RedisLikeClient, RedisSubLikeClient {
  private readonly strings = new Map<string, string>();
  private readonly sets = new Map<string, Set<string>>();
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly streams = new Map<string, Array<[string, string[]]>>();
  private readonly subscriptions = new Set<string>();
  private readonly emitter = new EventEmitter();
  private streamSeq = 0;

  async get(key: string): Promise<string | null> {
    return this.strings.get(key) ?? null;
  }

  async set(key: string, value: string, ...args: (string | number)[]): Promise<unknown> {
    const nx = args.includes("NX");
    if (nx && this.strings.has(key)) return null;
    this.strings.set(key, value);
    return "OK";
  }

  async incr(key: string): Promise<number> {
    return this.incrby(key, 1);
  }

  async incrby(key: string, increment: number): Promise<number> {
    const cur = Number.parseInt(this.strings.get(key) ?? "0", 10);
    const next = (Number.isFinite(cur) ? cur : 0) + increment;
    this.strings.set(key, String(next));
    return next;
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (this.strings.delete(key)) deleted += 1;
      if (this.sets.delete(key)) deleted += 1;
      if (this.hashes.delete(key)) deleted += 1;
      if (this.streams.delete(key)) deleted += 1;
    }
    return deleted;
  }

  async exists(...keys: string[]): Promise<number> {
    return keys.filter(
      (k) => this.strings.has(k) || this.sets.has(k) || this.hashes.has(k) || this.streams.has(k),
    ).length;
  }

  async getdel(key: string): Promise<string | null> {
    const val = this.strings.get(key) ?? null;
    this.strings.delete(key);
    return val;
  }

  async mget(...keys: string[]): Promise<(string | null)[]> {
    return keys.map((k) => this.strings.get(k) ?? null);
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    let set = this.sets.get(key);
    if (!set) {
      set = new Set();
      this.sets.set(key, set);
    }
    let added = 0;
    for (const m of members) {
      if (!set.has(m)) {
        set.add(m);
        added += 1;
      }
    }
    return added;
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    const set = this.sets.get(key);
    if (!set) return 0;
    let removed = 0;
    for (const m of members) {
      if (set.delete(m)) removed += 1;
    }
    return removed;
  }

  async smembers(key: string): Promise<string[]> {
    return [...(this.sets.get(key) ?? [])];
  }

  async hset(key: string, ...args: string[]): Promise<number> {
    let map = this.hashes.get(key);
    if (!map) {
      map = new Map();
      this.hashes.set(key, map);
    }
    let added = 0;
    for (let i = 0; i < args.length; i += 2) {
      const f = args[i]!;
      const v = args[i + 1]!;
      if (!map.has(f)) added += 1;
      map.set(f, v);
    }
    return added;
  }

  async hget(key: string, field: string): Promise<string | null> {
    return this.hashes.get(key)?.get(field) ?? null;
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.hashes.get(key)?.entries() ?? []) out[k] = v;
    return out;
  }

  async hdel(key: string, ...fields: string[]): Promise<number> {
    const map = this.hashes.get(key);
    if (!map) return 0;
    let removed = 0;
    for (const f of fields) {
      if (map.delete(f)) removed += 1;
    }
    if (map.size === 0) this.hashes.delete(key);
    return removed;
  }

  async xadd(key: string, ...args: (string | number)[]): Promise<string | null> {
    let idx = 0;
    if (args[idx] === "MAXLEN") {
      idx += args[idx + 1] === "~" ? 3 : 2;
    }
    // Skip "*"
    idx += 1;
    const fields = args.slice(idx).map(String);
    this.streamSeq += 1;
    const id = `${Date.now()}-${this.streamSeq}`;
    const list = this.streams.get(key) ?? [];
    list.push([id, fields]);
    this.streams.set(key, list);
    return id;
  }

  async xrange(key: string, _start: string, _end: string): Promise<Array<[string, string[]]>> {
    return [...(this.streams.get(key) ?? [])];
  }

  async expire(_key: string, _seconds: number): Promise<number> {
    return 1;
  }

  async subscribe(...channels: string[]): Promise<unknown> {
    for (const ch of channels) this.subscriptions.add(ch);
    return this.subscriptions.size;
  }

  async unsubscribe(...channels: string[]): Promise<unknown> {
    for (const ch of channels) this.subscriptions.delete(ch);
    return this.subscriptions.size;
  }

  async publish(channel: string, message: string): Promise<number> {
    if (!this.subscriptions.has(channel)) return 0;
    queueMicrotask(() => {
      this.emitter.emit("message", channel, message);
    });
    return 1;
  }

  async ping(): Promise<string> {
    return "PONG";
  }

  async eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown> {
    if (script.includes('current > tonumber(ARGV[1])')) {
      const key = String(args[0]);
      if (Number(this.strings.get(key)) > Number(args[1])) return 0;
      this.strings.set(key, String(args[1]));
      return 1;
    }
    if (script.includes("-- park-sleeping")) {
      const [records, guard, binding, , id, token, previous, next] = args.map(String);
      const entries = this.hashes.get(records!);
      if (this.strings.get(guard!) !== token || this.strings.get(binding!) !== id ||
          !entries || entries.get(id!) !== previous) return 0;
      entries.set(id!, next!);
      return 1;
    }
    if (script.includes('redis.call("get", KEYS[3]) ~= ARGV[2]')) {
      const recordsKey = String(args[0]);
      const sandboxId = String(args[numkeys]);
      const guardToken = String(args[numkeys + 1]);
      if (guardToken && this.strings.get(String(args[2])) !== guardToken) return 0;
      const removed = this.hashes.get(recordsKey)?.delete(sandboxId);
      if (!this.hashes.get(recordsKey)?.size) this.hashes.delete(recordsKey);
      this.hashes.delete(String(args[1]));
      if (numkeys === 4 && this.strings.get(String(args[3])) === sandboxId) this.strings.delete(String(args[3]));
      return removed ? 1 : 0;
    }
    if (script.includes('redis.call("hexists", KEYS[2], ARGV[2])')) {
      const [recordsKey, leasesKey, bindingKey, sandboxId, token, data] = args.map(String);
      const records = this.hashes.get(recordsKey!);
      if (!records?.has(sandboxId!) || !this.hashes.get(leasesKey!)?.has(token!)) return 0;
      const current = this.strings.get(bindingKey!);
      if (current && current !== sandboxId) return 0;
      records.set(sandboxId!, data!);
      this.strings.set(bindingKey!, sandboxId!);
      return 1;
    }
    if (script.includes('redis.call("hset", KEYS[1], ARGV[1], ARGV[3])')) {
      const leasesKey = String(args[0]);
      const teardownKey = String(args[1]);
      if (this.strings.has(teardownKey)) return -1;
      const token = String(args[numkeys]);
      const nowMs = Number(args[numkeys + 1]);
      const expiresAtMs = String(args[numkeys + 2]);
      const reservation = args[numkeys + 7];
      const joining = numkeys === 4 && args[numkeys + 5] === undefined;
      if (joining) {
        const id = String(args[numkeys + 4]);
        if (this.strings.get(String(args[3])) !== id || !this.hashes.get(String(args[2]))?.has(id)) return -1;
      } else if (numkeys >= 4 && String(args[3]).startsWith("ovo:sandbox:computer:") && this.strings.has(String(args[3]))) {
        return -1;
      }
      if (reservation !== undefined) {
        const slots = this.hashes.get(String(args[numkeys - 1]));
        const expiry = Number(slots?.get(String(reservation)));
        if (!Number.isFinite(expiry) || expiry <= nowMs) return -1;
        slots?.delete(String(reservation));
      }
      let map = this.hashes.get(leasesKey);
      if (!map) {
        map = new Map();
        this.hashes.set(leasesKey, map);
      }
      for (const [k, v] of [...map.entries()]) {
        const exp = Number(v);
        if (!Number.isFinite(exp) || exp <= nowMs) map.delete(k);
      }
      map.set(token, expiresAtMs);
      if (numkeys >= 3 && !joining) {
        const recordsKey = String(args[2]);
        const id = String(args[numkeys + 4]);
        const records = this.hashes.get(recordsKey) ?? new Map<string, string>();
        records.set(id, String(args[numkeys + 5]));
        this.hashes.set(recordsKey, records);
        if (numkeys === (reservation === undefined ? 4 : 5)) this.strings.set(String(args[3]), id);
      }
      return map.size;
    }
    if (script.includes('redis.call("hget", KEYS[1], ARGV[1])')) {
      const leasesKey = String(args[0]);
      const token = String(args[numkeys]);
      const expiresAtMs = String(args[numkeys + 1]);
      const map = this.hashes.get(leasesKey);
      if (!map?.has(token) || Number(map.get(token)) <= Number(args[numkeys + 3])) return 0;
      map.set(token, expiresAtMs);
      return 1;
    }
    if (script.includes('redis.call("set", KEYS[2], ARGV[1], "EX", ARGV[3])')) {
      const leasesKey = String(args[0]);
      const teardownKey = String(args[1]);
      if (this.strings.has(teardownKey)) return 0;
      const guard = String(args[2]);
      const nowMs = Number(args[3]);
      const map = this.hashes.get(leasesKey);
      let alive = 0;
      if (map) {
        for (const [k, v] of [...map.entries()]) {
          const exp = Number(v);
          if (!Number.isFinite(exp) || exp <= nowMs) map.delete(k);
          else alive += 1;
        }
      }
      if (alive > 0) return 0;
      this.hashes.delete(leasesKey);
      this.strings.set(teardownKey, guard);
      return 1;
    }
    if (script.includes('local needle = \'"nodeId":"\' .. nodeId .. \'"\'')) {
      const warmKey = String(args[0]);
      const reserveKey = String(args[1]);
      const nodeId = String(args[numkeys]);
      const token = String(args[numkeys + 1]);
      const nowMs = Number(args[numkeys + 2]);
      const expiresAtMs = String(args[numkeys + 3]);
      const maxActive = Number(args[numkeys + 5]);
      const needle = `"nodeId":"${nodeId}"`;
      let warmCount = 0;
      for (const value of this.hashes.get(warmKey)?.values() ?? []) {
        if (value.includes(needle)) warmCount += 1;
      }
      let resMap = this.hashes.get(reserveKey);
      if (!resMap) {
        resMap = new Map();
        this.hashes.set(reserveKey, resMap);
      }
      let reservedCount = 0;
      for (const [k, v] of [...resMap.entries()]) {
        const exp = Number(v);
        if (!Number.isFinite(exp) || exp <= nowMs) resMap.delete(k);
        else reservedCount += 1;
      }
      if (maxActive > 0 && warmCount + reservedCount >= maxActive) return 0;
      resMap.set(token, expiresAtMs);
      return warmCount + reservedCount + 1;
    }
    if (script.includes('redis.call("get", KEYS[1]) == ARGV[1]')) {
      const key = String(args[0]);
      const token = String(args[1]);
      if (this.strings.get(key) === token) {
        if (script.includes('redis.call("expire", KEYS[1], ARGV[2])')) return 1;
        this.strings.delete(key);
        return 1;
      }
      return 0;
    }
    return 0;
  }

  async scan(_cursor: string | number, ...args: (string | number)[]): Promise<[string, string[]]> {
    const matchIdx = args.indexOf("MATCH");
    const pattern = matchIdx >= 0 ? String(args[matchIdx + 1]) : "*";
    const regex = new RegExp(`^${pattern.replace(/\*/g, ".*")}$`);
    const keys = [...this.strings.keys()].filter((k) => regex.test(k));
    return ["0", keys];
  }

  on(
    event: "message" | "ready" | "reconnecting" | "end" | "error",
    listener: ((channel: string, message: string) => void) | (() => void) | ((error: Error) => void),
  ): unknown {
    this.emitter.on(event, listener);
    return this;
  }

  async quit(): Promise<unknown> {
    this.emitter.removeAllListeners();
    this.subscriptions.clear();
    return "OK";
  }
}
