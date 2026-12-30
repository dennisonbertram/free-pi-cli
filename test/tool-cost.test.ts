import { describe, expect, test } from "bun:test";
import { costUsdToCredits, creditCostLine } from "../src/tool-cost";

describe("paid server tool cost line", () => {
  test("whole credits, rounded up, from the server's cost_usd string", () => {
    expect(costUsdToCredits("0.01155")).toBe(116);
    expect(costUsdToCredits("0.0001")).toBe(1);
    expect(costUsdToCredits("0.001")).toBe(10);
    for (const bad of [undefined, null, 0.01, "", "-1", "0", "abc", "0.00", "1e3"]) {
      expect(costUsdToCredits(bad), String(bad)).toBeUndefined();
    }
  });
  test("only a completed call with a usable cost renders a line", () => {
    expect(creditCostLine({ ok: true, cost_usd: "0.0001" })).toBe("Used 1 credit.");
    expect(creditCostLine({ ok: true, cost_usd: "0.01155" })).toBe("Used 116 credits.");
    expect(creditCostLine({ ok: false, cost_usd: "0.01155" })).toBeNull();
    expect(creditCostLine({ ok: true, cost_usd: "0.00000001" })).toBeNull();
    expect(creditCostLine(undefined)).toBeNull();
  });
});
