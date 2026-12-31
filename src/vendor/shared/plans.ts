// Subscription plans (Verified $1 / Pro $9 / Max $49; API $5 Inference API; legacy 'mini' kept resolvable).
// Money is decimal strings (billed USD at 0312 markups, $1 = 10,000 credits) and integer cents; never floats.

export type SubscriptionPlanId = "verified" | "mini" | "pro" | "max" | "api";

export interface SubscriptionPlan {
  readonly id: SubscriptionPlanId;
  readonly name: string;
  readonly rank: number;
  readonly priceCents: number;
  readonly priceUsd: string;
  /** Whether this plan removes ads (Pro and Max only; Verified $1 and legacy Mini $5 still show ads). */
  readonly adFree: boolean;
  /** Monthly billed-USD budget granted into expiring_credits at period start. */
  readonly monthlyBilledUsd: string;
  /** 5-hour rolling session cap in billed USD (overflows to credit_usd or $0 free models). */
  readonly cap5hBilledUsd: string;
}

/** Active plans offered on the Buy page: Verified ($1/mo), Pro ($9/mo), Max ($49/mo). */
export const SUBSCRIPTION_PLANS: readonly SubscriptionPlan[] = [
  {
    id: "verified",
    name: "Verified",
    rank: 1,
    priceCents: 100,
    priceUsd: "1.00",
    adFree: false,
    monthlyBilledUsd: "0.750000",
    cap5hBilledUsd: "0.250000",
  },
  {
    id: "pro",
    name: "Pro",
    rank: 2,
    priceCents: 900,
    priceUsd: "9.00",
    adFree: true,
    monthlyBilledUsd: "9.000000",
    cap5hBilledUsd: "1.500000",
  },
  {
    id: "max",
    name: "Max",
    rank: 3,
    priceCents: 4900,
    priceUsd: "49.00",
    adFree: true,
    monthlyBilledUsd: "49.000000",
    cap5hBilledUsd: "6.000000",
  },
] as const;

/** Inference API plan: offered via subscribe?plan=api, not the CLI buy picker (SUBSCRIPTION_PLANS). */
export const API_PLAN: SubscriptionPlan = {
  id: "api",
  name: "API",
  rank: 0,
  priceCents: 500,
  priceUsd: "5.00",
  adFree: false,
  monthlyBilledUsd: "5.000000",
  cap5hBilledUsd: "5.000000",
};

const LEGACY_PLANS: readonly SubscriptionPlan[] = [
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
] as const;

const ALL_PLANS: readonly SubscriptionPlan[] = [...SUBSCRIPTION_PLANS, API_PLAN, ...LEGACY_PLANS];

export const AD_FREE_PLAN_IDS: readonly SubscriptionPlanId[] = SUBSCRIPTION_PLANS.filter((p) => p.adFree).map((p) => p.id);

export function isSubscriptionPlanId(value: string | null | undefined): value is SubscriptionPlanId {
  return value === "verified" || value === "mini" || value === "pro" || value === "max" || value === "api";
}

export function planById(id: string | null | undefined): SubscriptionPlan | undefined {
  return ALL_PLANS.find((p) => p.id === id);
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
