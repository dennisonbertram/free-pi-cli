import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MeStatsResponse } from "@freepi/shared";
import { createUsageToolExtension, formatStats, percentUsed } from "../src/usage-tool";

// Fake-ExtensionAPI Proxy harness: a Proxy that records every call instead of throwing on the
// unexpected ones, so a structural assertion ("only registerTool, nothing
// else") is meaningful rather than trivially true.
type ToolCall = {
  name: string;
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: unknown }>;
};

function createFakePi(): {
  pi: ExtensionAPI;
  onEvents: string[];
  calls: Array<{ method: string; args: unknown[] }>;
} {
  const onEvents: string[] = [];
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const pi = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === "on") {
          return (event: string) => {
            onEvents.push(event);
          };
        }
        return (...args: unknown[]) => {
          calls.push({ method: prop, args });
          return undefined;
        };
      },
    },
  ) as unknown as ExtensionAPI;

  return { pi, onEvents, calls };
}

function registerAndGetTool(fetchImpl?: typeof fetch): ToolCall {
  const { pi, onEvents, calls } = createFakePi();
  const ext = createUsageToolExtension({
    baseUrl: "https://api.test",
    getToken: () => "jwt",
    fetchImpl,
  }) as { name: string; factory: (pi: ExtensionAPI) => void };
  ext.factory(pi);

  // R9 / structural: no event handler registered, and registerTool is the
  // only pi surface this extension ever touches.
  expect(onEvents).toEqual([]);
  expect(calls.every((c) => c.method === "registerTool")).toBe(true);
  expect(calls).toHaveLength(1);

  return calls[0]!.args[0] as ToolCall;
}

const STATS: MeStatsResponse = {
  user_id: "u1",
  handle: "octocat",
  tier: "young",
  cap_usd_today: 1.125,
  spent_usd_today: 0.195,
  remaining_usd_today: 0.93,
  credit_usd: 0,
  credit_credits: 0,
  allowance_credits: 15_000,
  remaining_credits_today: 12_400,
  refill_at: "2026-10-15T00:00:00.000Z",
  lane: "standard",
  bonus_credits: 0,
  request_count_today: 3,
  prompt_tokens_today: 120,
  completion_tokens_today: 60,
  lifetime: { spent_usd: 4.2, prompt_tokens: 900, completion_tokens: 400, request_count: 12 },
};

describe("createUsageToolExtension", () => {
  test("registers exactly one read-only tool (name, empty parameter schema) and no event handlers", () => {
    const tool = registerAndGetTool();
    expect(tool.name).toBe("free_pi_usage");
    // R9: no argument exists that could mutate anything.
    expect(tool.parameters).toEqual({ type: "object", properties: {} });
  });

  test("execute() against a stub returning a canned MeStatsResponse reports spend/remaining/tier and never leaks email/account to LLM", async () => {
    const fetchImpl = (async () => Response.json({ ...STATS, email: "octocat@example.com" })) as unknown as typeof fetch;
    const tool = registerAndGetTool(fetchImpl);

    const result = await tool.execute("call-1", {}, undefined, undefined, {});
    expect(result.content[0]!.text).toContain("12,400 / 15,000 credits left today");
    expect(result.content[0]!.text).not.toContain("$"); // never a free-usage dollar figure
    expect(result.content[0]!.text).not.toContain("octocat@example.com");
    expect(result.content[0]!.text).not.toContain("account:");
    expect(result.content[0]!.text).toContain("young"); // tier
    expect(result.details).toEqual(STATS);
    expect((result.details as Record<string, unknown>).email).toBeUndefined();
  });

  test("shows a separate bonus line only when the promo wallet has credits", () => {
    const withBonus = formatStats({ ...STATS, credit_credits: 0, bonus_wallet_credits: 10000 });
    expect(withBonus).toContain("credit: 0 credits remaining\nbonus: 10,000 credits remaining");
    expect(formatStats({ ...STATS, bonus_wallet_credits: 0 })).not.toContain("bonus:");
    expect(formatStats(STATS)).not.toContain("bonus:");
  });

  test("credit tiers: credits and premium credits lines replace the credit and bonus lines; flag off is unchanged", () => {
    const tiered = {
      ...STATS, credit_tiers: true, premium_credits: 58_000, premium_bought_credits: 50_000, premium_gifted_credits: 8_000,
      credit_credits: 50_000, bonus_wallet_credits: 8_000,
      premium_get_line: "Earn: finish a short task at freepi.ai/earn (up to 3 a day) · Buy: /buy-credits",
    } as MeStatsResponse;
    const lines = formatStats(tiered).split("\n");
    expect(lines).toContain("credits: 12,400 / 15,000 left today · refills 8:00 PM ET");
    expect(lines).toContain("premium credits: 58,000 (bought 50,000 · gifted 8,000)");
    expect(lines).toContain("Premium credits do not reset. Earn: finish a short task at freepi.ai/earn (up to 3 a day) · Buy: /buy-credits");
    expect(formatStats(tiered)).not.toContain("credit: 50,000 credits remaining");
    expect(formatStats(tiered)).not.toContain("bonus:");
    expect(formatStats({ ...tiered, credit_tiers: undefined })).toContain("credit: 50,000 credits remaining");
  });

  test("credit tiers: referral credit keeps its own line when the daily allowance is spent", () => {
    const t = { ...STATS, remaining_credits_today: 0, credit_tiers: true, premium_credits: 0, premium_bought_credits: 0, premium_gifted_credits: 0, regular_wallet_credits: 5_000 } as MeStatsResponse;
    const lines = formatStats(t).split("\n");
    expect(lines).toContain("credits: 0 / 15,000 left today · refills 8:00 PM ET");
    expect(lines).toContain("referral credits: 5,000");
  });

  test("credit tiers: expiring premium credits", () => {
    const t = { ...STATS, credit_tiers: true, premium_credits: 25_000, premium_bought_credits: 5_000, premium_gifted_credits: 20_000, premium_expiring_credits: 20_000, premium_expires_at: "2026-11-17T04:00:00Z" } as MeStatsResponse;
    expect(formatStats(t)).toContain("premium credits: 25,000 (20,000 expire Nov 16)");
  });

  test("prints the server's streak line when present and nothing when it is absent", () => {
    const streak = { days: 4, next_milestone_day: 7, next_reward_credits: 5000, eligible: true, message: "4-day streak. 3 more days for +5,000 credits." };
    expect(formatStats({ ...STATS, streak }).split("\n")).toContain("4-day streak. 3 more days for +5,000 credits.");
    expect(formatStats({ ...STATS, streak: { ...streak, eligible: false, message: undefined } })).not.toContain("streak");
    expect(formatStats(STATS)).not.toContain("streak");
  });

  test("free usage is shown as credits left + refill — never a dollar figure", () => {
    expect(formatStats({ ...STATS, credit_credits: 50000 }).split("\n")).toEqual([
      "tier: young",
      "12,400 / 15,000 credits left today · refills 8:00 PM ET",
      "credit: 50,000 credits remaining",
      "today tokens: 120 prompt / 60 completion",
      "lifetime: 900 prompt / 400 completion tokens",
      "buy more credits: /buy-credits",
      "see details at freepi.ai/dashboard",
    ]);
    expect(formatStats({ ...STATS, email: "octocat@example.com" }, { includeAccount: true }).split("\n")[0]).toBe("account: @octocat (octocat@example.com)");
    expect(formatStats({ ...STATS }, { includeAccount: true }).split("\n")[0]).toBe("account: @octocat");
    expect(formatStats({ ...STATS, guest: true, handle: "guest" }, { includeAccount: true })).not.toContain("account:");
    expect(formatStats({ ...STATS, lane: "fallback" })).toContain("You're out of free credits for today. You can keep working on our spare capacity while it lasts, or use /buy-credits to keep going at full speed.");
    const { credit_credits: _omit, allowance_credits: _a, remaining_credits_today: _r, refill_at: _f, lane: _l, bonus_credits: _b, ...oldServer } = STATS;
    const without = formatStats(oldServer as MeStatsResponse);
    expect(without).not.toContain("credits remaining");
    expect(without.split("\n").at(-2)).toBe("buy more credits: /buy-credits");
    expect(without).toContain("17% of your free daily allowance used"); // 0.195 of 1.125
    for (const s of [without, formatStats(STATS)]) {
      expect(s).not.toMatch(/\$/);
    }
    expect(formatStats(STATS)).toContain("credit: 0 credits remaining");
    expect(formatStats(STATS)).not.toContain("plan:");
    expect(
      formatStats({
        ...STATS,
        subscription: {
          plan_id: "pro",
          plan_name: "Pro",
          source: "stripe_sub",
          period_end: "2027-01-16T00:00:00.000Z",
          cancel_at_period_end: false,
          has_portal: true,
        },
      }),
    ).toContain("plan: Pro (ad-free, renews Jan 16)");
    expect(
      formatStats({
        ...STATS,
        subscription: {
          plan_id: "pro",
          plan_name: "Pro",
          source: "stripe_sub",
          period_end: "2027-01-16T00:00:00.000Z",
          cancel_at_period_end: true,
          has_portal: true,
        },
      }),
    ).toContain("plan: Pro (ad-free, ends Jan 16)");
    expect(
      formatStats({
        ...STATS,
        subscription: {
          plan_id: "mini",
          plan_name: "Mini",
          source: "prepaid_pass",
          period_end: "2027-01-16T00:00:00.000Z",
          cancel_at_period_end: false,
          has_portal: false,
          ad_free: false,
        },
      }),
    ).toContain("plan: Mini (ends Jan 16)");
  });

  test("percentUsed rounds to a whole percent, clamps to 0..100, and treats a zero cap as fully used", () => {
    expect(percentUsed(0, 5)).toBe(0);
    expect(percentUsed(0.0023, 5)).toBe(0);
    expect(percentUsed(2.5, 5)).toBe(50);
    expect(percentUsed(4.976, 5)).toBe(100);
    expect(percentUsed(7, 5)).toBe(100);
    expect(percentUsed(1, 0)).toBe(100);
  });

  test("a non-OK response produces a graceful text result, not a thrown error", async () => {
    const fetchImpl = (async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch;
    const tool = registerAndGetTool(fetchImpl);

    const result = await tool.execute("call-1", {}, undefined, undefined, {});
    expect(result.content[0]!.text).toBe("Your Freepi sign-in has expired. Run /login.");
    expect(result.details).toEqual({ ok: false });
  });

  test("a rejected fetch is caught and produces a graceful text result — execute() never throws", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const tool = registerAndGetTool(fetchImpl);

    let threw = false;
    let result: Awaited<ReturnType<ToolCall["execute"]>> | undefined;
    try {
      result = await tool.execute("call-1", {}, undefined, undefined, {});
    } catch {
      threw = true;
    }
    expect(threw).toBe(false);
    expect(result?.details).toEqual({ ok: false });
  });
});

describe("fetchUsageText friendly errors", () => {
  const { fetchUsageText } = require("../src/usage-tool");
  const o = (fetchImpl: unknown) => ({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl });
  test("network error, timeout and 503 HTML become plain sentences", async () => {
    expect((await fetchUsageText(o(async () => { throw new TypeError("fetch failed"); }))).text).toBe("Couldn't reach Freepi — check your connection.");
    expect((await fetchUsageText(o(async () => { throw new DOMException("t", "TimeoutError"); }))).text).toBe("Freepi took too long to answer. Try again.");
    expect((await fetchUsageText(o(async () => new Response("<html>bad gateway</html>", { status: 503 })))).text).toBe("Freepi is having trouble right now (HTTP 503). Try again in a minute.");
  });
});
