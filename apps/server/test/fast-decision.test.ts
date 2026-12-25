import { describe, expect, it } from "vitest";
import { decideRisk, matchesRiskyControlFloor } from "../src/security/fast-decision.js";

describe("fast_decision", () => {
  it("matches EN and ZH risky control labels deterministically", () => {
    expect(matchesRiskyControlFloor("Send email")).toMatch(/send/i);
    expect(matchesRiskyControlFloor("Delete account")).toMatch(/delete/i);
    expect(matchesRiskyControlFloor("Confirm Payment")).toMatch(/pay|confirm/i);
    expect(matchesRiskyControlFloor("确认支付")).toMatch(/支付|确认/);
    expect(matchesRiskyControlFloor("发送消息")).toMatch(/发送/);
    expect(matchesRiskyControlFloor("删除文件")).toMatch(/删除/);
    expect(matchesRiskyControlFloor("Open settings")).toBeNull();
  });

  it("fails closed when no fast_decision model is configured", async () => {
    const res = await decideRisk({ action: "click", controlLabel: "Open settings", model: null });
    expect(res.verdict).toBe(true);
    expect(res.source).toBe("fail_closed");
  });

  it("triggers hard floor before calling any model", async () => {
    const res = await decideRisk({ action: "click", controlLabel: "提交订单" });
    expect(res.verdict).toBe(true);
    expect(res.source).toBe("hard_floor");
  });
});
