import { afterEach, beforeEach } from "vitest";
import { closeRedis, setRedisClientsForTests } from "../../src/infra/redis.js";
import { InMemoryRedis } from "./in-memory-redis.js";

beforeEach(() => {
  const redis = new InMemoryRedis();
  setRedisClientsForTests(redis, redis);
});

afterEach(async () => {
  await closeRedis();
});
