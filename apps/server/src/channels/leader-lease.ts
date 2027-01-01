import { deleteRedisKeyIfMatch, getRedisClient } from "../infra/redis.js";

const key = "ovo:channel-leader";
const ttl = 20;
const renew = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("expire", KEYS[1], ARGV[2]) end return 0';

/** No long-lived SQL session. Each term has a new token, including on the same replica. */
export class ChannelLeaderLease {
  private term?: string;
  private validUntil = 0;
  private timer?: ReturnType<typeof setInterval>;
  private expiry?: ReturnType<typeof setTimeout>;
  private pending = false;
  private draining?: Promise<void>;

  constructor(
    private readonly acquired: (term: string) => Promise<void>,
    private readonly lost: () => Promise<void>,
  ) {}

  get current() {
    return performance.now() < this.validUntil ? this.term : undefined;
  }

  async verify(term = this.current) {
    if (term && term === this.current) {
      try {
        if (await getRedisClient().get(key) === term && term === this.current) return;
      } catch (error) {
        console.warn("[channels] lease check failed", error instanceof Error ? error.name : "unknown");
      }
      void this.drop(term);
    }
    throw Object.assign(new Error("Channel leadership changed"), { code: "not_leader" });
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), 5_000);
    this.timer.unref();
    return this.tick();
  }

  private async tick() {
    const timer = this.timer;
    if (!timer || this.pending || this.draining) return;
    const previous = this.term;
    if (previous && !this.current) return this.drop(previous);
    const token = previous ?? crypto.randomUUID();
    const deadline = performance.now() + (ttl - 1) * 1000;
    this.pending = true;
    try {
      const redis = getRedisClient();
      const held = previous ? Number(await redis.eval(renew, 1, key, token, ttl)) === 1
        : await redis.set(key, token, "NX", "EX", ttl) === "OK";
      if (!held) return previous ? this.drop(token) : undefined;
      if (this.timer !== timer || performance.now() >= deadline || (previous && this.current !== previous)) {
        if (this.term === token) return this.drop(token);
        await deleteRedisKeyIfMatch(key, token);
        return;
      }
      this.term = token;
      this.validUntil = deadline;
      clearTimeout(this.expiry);
      this.expiry = setTimeout(() => void this.drop(token), deadline - performance.now());
      this.expiry.unref();
      if (!previous) void this.acquired(token).catch(error => {
        console.warn("[channels] could not start adapters", error instanceof Error ? error.name : "unknown");
        void this.drop(token);
      });
    } catch (error) {
      console.warn("[channels] lease unavailable", error instanceof Error ? error.name : "unknown");
      await this.drop(token);
    } finally {
      this.pending = false;
    }
  }

  private async drop(term: string) {
    if (term !== this.term) return;
    this.term = undefined;
    clearTimeout(this.expiry);
    this.draining = (async () => {
      try {
        // Abort the adapters before attempts to release the lease, even on Redis loss.
        await this.lost();
        await deleteRedisKeyIfMatch(key, term);
      } catch (error) {
        console.warn("[channels] yielding lease", error instanceof Error ? error.name : "unknown");
      }
    })();
    await this.draining;
    this.draining = undefined;
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.term) await this.drop(this.term);
    await this.draining;
  }
}
