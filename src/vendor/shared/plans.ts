// Subscription plans (Mini $5 / Pro $20 / Max $50).
// Money is decimal strings (billed USD at 0312 markups, $1 = 10,000 credits) and integer cents; never floats.

export type SubscriptionPlanId = "mini" | "pro" | "max";

export interface SubscriptionPlan {
  readonly id: SubscriptionPlanId;
  readonly name: string;
  readonly rank: number;
  readonly priceCents: number;
  readonly priceUsd: string;
  /** Whether this plan removes ads (Pro and Max only; Mini $5 still shows ads). */
  readonly adFree: boolean;
  /** Monthly billed-USD budget granted into expiring_credits at period start. */
  readonly monthlyBilledUsd: string;
  /** 5-hour rolling session cap in billed USD (overflows to credit_usd or $0 free models). */
  readonly cap5hBilledUsd: string;
}

export const SUBSCRIPTION_PLANS: readonly SubscriptionPlan[] = [
  {
    id: "mini",
    name: "Mini",
    rank: 1,
    priceCents: 500,
    priceUsd: "5.00",
    adFree: false,
    monthlyBilledUsd: "5.000000",
    cap5hBilledUsd: "0.600000",
  },
  {
    id: "pro",
    name: "Pro",
    rank: 2,
    priceCents: 2000,
    priceUsd: "20.00",
    adFree: true,
    monthlyBilledUsd: "20.000000",
    cap5hBilledUsd: "2.500000",
  },
  {
    id: "max",
    name: "Max",
    rank: 3,
    priceCents: 5000,
    priceUsd: "50.00",
    adFree: true,
    monthlyBilledUsd: "50.000000",
    cap5hBilledUsd: "6.000000",
  },
] as const;

export const AD_FREE_PLAN_IDS: readonly SubscriptionPlanId[] = SUBSCRIPTION_PLANS.filter((p) => p.adFree).map((p) => p.id);

export function isSubscriptionPlanId(value: string | null | undefined): value is SubscriptionPlanId {
  return value === "mini" || value === "pro" || value === "max";
}

export function planById(id: string | null | undefined): SubscriptionPlan | undefined {
  return SUBSCRIPTION_PLANS.find((p) => p.id === id);
}

export function planRank(id: SubscriptionPlanId): number {
  return planById(id)?.rank ?? 0;
}

/**
 * Valid credit_grants / expiring_credits kind for a subscription period UUID.
 * CREDIT_GRANT_KIND_RE requires ^[a-z][a-z0-9_]{0,63}$ (no hyphens).
 * "sub_" + 32 hex chars = 36 chars.
 */
export function subscriptionExpiringKind(periodId: string): string {
  const hex = periodId.toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    throw new Error(`invalid subscription period uuid: ${periodId}`);
  }
  return `sub_${hex}`;
}
