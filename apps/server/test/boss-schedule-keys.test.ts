import { describe, expect, it } from "vitest";
import {
  cronScheduleKey,
  dreamScheduleKey,
  heartbeatScheduleKey,
} from "../src/scheduler/boss.js";

// Mirrors pg-boss attorney.js assertObjectName / assertKey rule.
const PG_BOSS_KEY_RE = /^[a-zA-Z0-9_.\-/]+$/;

describe("pg-boss schedule keys", () => {
  it("generates pg-boss-safe schedule keys without colons", () => {
    const keys = [
      heartbeatScheduleKey("iRG57f2yjNw7hf1fAbWGYpb3Rr1PaqI5"),
      dreamScheduleKey("iRG57f2yjNw7hf1fAbWGYpb3Rr1PaqI5"),
      cronScheduleKey("4c36d357-1b61-43a7-aede-b3c29f429d76"),
    ];
    for (const key of keys) {
      expect(key).not.toContain(":");
      expect(key).toMatch(PG_BOSS_KEY_RE);
    }
  });
});
