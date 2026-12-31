import { describe, expect, test } from "bun:test";
import { isSubscriptionPlanId, planById, planRank, SUBSCRIPTION_PLANS, subscriptionExpiringKind } from "./plans";

describe("subscription plans", () => {
  test("defines verified, pro, max with ascending rank and valid decimal strings (plus legacy mini)", () => {
    expect(SUBSCRIPTION_PLANS.map((p) => p.id)).toEqual(["verified", "pro", "max"]);
    expect(planRank("verified")).toBeLessThan(planRank("pro"));
    expect(planRank("pro")).toBeLessThan(planRank("max"));
    for (const p of SUBSCRIPTION_PLANS) {
      expect(isSubscriptionPlanId(p.id)).toBe(true);
      expect(planById(p.id)).toEqual(p);
      expect(p.monthlyBilledUsd).toMatch(/^\d+\.\d{6}$/);
      expect(p.cap5hBilledUsd).toMatch(/^\d+\.\d{6}$/);
    }
    expect(isSubscriptionPlanId("mini")).toBe(true);
    expect(isSubscriptionPlanId("api")).toBe(true);
    expect(planById("api")?.priceUsd).toBe("5.00");
    expect(planById("api")?.monthlyBilledUsd).toBe("5.000000");
    expect(planById("api")?.adFree).toBe(false);
    expect(planById("mini")?.adFree).toBe(false);
    expect(planById("verified")?.adFree).toBe(false);
    expect(planById("pro")?.adFree).toBe(true);
    expect(planById("max")?.adFree).toBe(true);
    expect(isSubscriptionPlanId("enterprise")).toBe(false);
    expect(planById("unknown")).toBeUndefined();
  });

  test("subscriptionExpiringKind strips hyphens and matches CREDIT_GRANT_KIND_RE", () => {
    const kind = subscriptionExpiringKind("123e4567-e89b-12d3-a456-426614174000");
    expect(kind).toBe("sub_123e4567e89b12d3a456426614174000");
    expect(kind).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    expect(() => subscriptionExpiringKind("not-a-uuid")).toThrow();
  });
});
