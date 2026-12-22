import { beforeEach, describe, expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { renderMeter, resetMeterState } from "./meter";
import { mapErrorCode } from "./errors";

function setup() {
  const widgets: string[] = [];
  const ctx = {
    ui: {
      setStatus: () => {},
      setWidget: (_id: string, v: string[] | undefined) => widgets.push((v ?? []).join("\n")),
      theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
    },
  } as unknown as ExtensionContext;
  let token = "guest-jwt";
  const credit = { guest: 0, github: 150, github2: 300 } as Record<string, number>;
  const key = { "guest-jwt": "guest", "github-jwt": "github" } as Record<string, string>;
  const deps = {
    baseUrl: "https://api.test",
    sessionId: "s",
    getToken: () => token,
    fetchImpl: (async (_u: string, init?: RequestInit) => {
      const t = new Headers(init?.headers).get("authorization")!.slice(7);
      return Response.json({ remaining_usd_today: 1, credit_usd: credit[key[t]] });
    }) as unknown as typeof fetch,
  };
  return { ctx, deps, widgets, setToken: (t: string) => (token = t), credit, key };
}

describe("purchase confirmation", () => {
  beforeEach(resetMeterState);

  test("signing in (guest -> account with an existing balance) is not a payment", async () => {
    const s = setup();
    await renderMeter(s.deps, s.ctx);
    s.setToken("github-jwt");
    await renderMeter(s.deps, s.ctx);
    expect(s.widgets.join("\n")).not.toContain("Payment received");
  });

  test("a later increase in the same account still announces the payment", async () => {
    const s = setup();
    await renderMeter(s.deps, s.ctx);
    s.setToken("github-jwt");
    await renderMeter(s.deps, s.ctx);
    s.credit.github = 300;
    await renderMeter(s.deps, s.ctx);
    expect(s.widgets.at(-1)).toContain("Payment received");
  });
});

describe("good news is not drawn in the error color", () => {
  beforeEach(resetMeterState);

  function colored(noticeFromServer?: string) {
    const widgets: string[] = [];
    const ctx = {
      ui: {
        setStatus: () => {},
        setWidget: (_id: string, v: string[] | undefined) => widgets.push((v ?? []).join("\n")),
        theme: { fg: (c: string, t: string) => `<${c}>${t}`, bold: (t: string) => t },
      },
    } as unknown as ExtensionContext;
    let credit = 150;
    const deps = {
      baseUrl: "https://api.test",
      sessionId: "s",
      getToken: () => "github-jwt",
      fetchImpl: (async () =>
        Response.json({ remaining_usd_today: 1, credit_usd: credit, ...(noticeFromServer ? { notice: noticeFromServer } : {}) })) as unknown as typeof fetch,
    };
    return { ctx, deps, widgets, setCredit: (n: number) => (credit = n) };
  }

  test("'Payment received' uses a non-error color", async () => {
    const s = colored();
    await renderMeter(s.deps, s.ctx);
    s.setCredit(300);
    await renderMeter(s.deps, s.ctx);
    const line = s.widgets.at(-1)!;
    expect(line).toContain("Payment received");
    expect(line).not.toContain("<error>");
  });

  test("a server notice (bonus or refill) uses a non-error color", async () => {
    const s = colored("Welcome back: 2,000 bonus credits added.");
    await renderMeter(s.deps, s.ctx);
    const line = s.widgets.at(-1)!;
    expect(line).toContain("Welcome back");
    expect(line).not.toContain("<error>");
  });
});

describe("earn reward mode", () => {
  beforeEach(resetMeterState);
  const NOW = Date.parse("2026-11-02T12:00:00Z");
  const base = { label: "x", model_id: "m", model_name: "Opus 5.5", expires_at: "2026-11-03T12:00:00Z", remaining_micros: "500000" };

  function run(earn_reward: unknown, columns = 80) {
    const statuses: (string | undefined)[] = [];
    const ctx = {
      ui: {
        setStatus: (_k: string, v: string | undefined) => statuses.push(v),
        setWidget: () => {},
        theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
      },
    } as unknown as ExtensionContext;
    const deps = {
      baseUrl: "https://api.test",
      sessionId: "s",
      getToken: () => "t",
      fetchImpl: (async () =>
        Response.json({
          remaining_usd_today: 1,
          credit_usd: 0,
          remaining_credits_today: 900,
          allowance_credits: 1000,
          refill_at: "2026-11-03T00:00:00Z",
          earn_reward,
        })) as unknown as typeof fetch,
    };
    return renderMeter(deps, ctx, { now: NOW, columns }).then(() => statuses.at(-1));
  }
  const plain = (s: string | undefined) => (s ?? "").replace(/\x1b\[[0-9;]*m/g, "");

  test("timed pass shows minutes left", async () => {
    const saved = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      const s = await run({ ...base, ends_at: new Date(NOW + 42 * 60_000).toISOString() });
      expect(plain(s)).toBe("★ REWARD MODE · Opus 5.5 · 42 min left");
      expect(s).toContain("\x1b[");
    } finally {
      if (saved !== undefined) process.env.NO_COLOR = saved;
    }
  });
  test("a token reward shows tokens even if ends_at is present", async () => {
    const s = await run({ ...base, tokens_about: 31_000, ends_at: new Date(NOW + 42 * 60_000).toISOString() });
    expect(plain(s)).toBe("★ REWARD MODE · Opus 5.5 · about 31,000 tokens left");
  });
  test("NO_COLOR gives plain text", async () => {
    const saved = process.env.NO_COLOR;
    process.env.NO_COLOR = "1";
    try {
      const s = await run({ ...base, tokens_about: 5 });
      expect(s).toBe("★ REWARD MODE · Opus 5.5 · about 5 tokens left");
    } finally {
      if (saved === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = saved;
    }
  });
  test("pass with under a minute left rounds up to 1 min", async () => {
    expect(plain(await run({ ...base, ends_at: new Date(NOW + 10_000).toISOString() }))).toBe("★ REWARD MODE · Opus 5.5 · 1 min left");
  });
  test("token balance shows about N tokens", async () => {
    expect(plain(await run({ ...base, tokens_about: 31_000 }))).toBe("★ REWARD MODE · Opus 5.5 · about 31,000 tokens left");
  });
  test("unstarted pass says it starts with the next message", async () => {
    expect(plain(await run(base))).toBe("★ REWARD MODE · Opus 5.5 · starts with your next Opus 5.5 message");
  });
  test("null reward shows the normal credits status", async () => {
    expect(plain(await run(null))).toContain("credits");
    expect(plain(await run(null))).not.toContain("REWARD");
  });
  test("an already-ended pass falls back to normal status", async () => {
    expect(plain(await run({ ...base, ends_at: new Date(NOW - 1000).toISOString() }))).not.toContain("REWARD");
  });
  test("narrow width truncates and never exceeds it", async () => {
    const s = plain(await run(base, 30));
    expect(s.length).toBeLessThanOrEqual(30);
    expect(s.startsWith("★ REWARD MODE")).toBe(true);
  });
  test("untrusted model name is sanitized", async () => {
    expect(await run({ ...base, model_name: "Op\x1b[31mus" })).not.toContain("\x1b[31m");
  });
});

describe("reward_required error", () => {
  test("maps to the reward-holders message", () => {
    expect(mapErrorCode("reward_required")).toContain("only for reward holders");
  });
});

describe("credit tiers footer", () => {
  beforeEach(resetMeterState);
  const me = (extra: Record<string, unknown>) => ({
    remaining_usd_today: 1, credit_usd: 0, remaining_credits_today: 12_400, allowance_credits: 15_000, refill_at: "2026-11-05T00:00:00Z", bonus_credits: 8_000, ...extra,
  });
  async function run(body: Record<string, unknown>, now = Date.parse("2026-11-04T00:00:00Z")) {
    const statuses: Array<string | undefined> = [];
    const widgets: string[] = [];
    const ctx = {
      ui: {
        setStatus: (_k: string, v: string | undefined) => statuses.push(v),
        setWidget: (_id: string, v: string[] | undefined) => widgets.push((v ?? []).join("\n")),
        theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
      },
    } as unknown as ExtensionContext;
    const deps = { baseUrl: "https://api.test", sessionId: "s", getToken: () => "t", fetchImpl: (async () => Response.json(body)) as unknown as typeof fetch };
    await renderMeter(deps, ctx, { now });
    return { statuses, widgets };
  }

  test("flag off (no credit_tiers): the footer uses Free/Premium credits wording", async () => {
    const { statuses } = await run(me({ premium_credits: 8_000 }));
    expect(statuses.at(-1)).toBe("12,400 free credits, 8,000 Premium credits");
  });
  test("flag on: credits and premium credits", async () => {
    const { statuses } = await run(me({ credit_tiers: true, premium_credits: 8_000 }));
    expect(statuses.at(-1)).toMatch(/^12,400 credits · resets .*   8,000 premium credits$/);
  });
  test("flag on: unspent referral credit is counted with credits, not hidden", async () => {
    const { statuses } = await run(me({ credit_tiers: true, premium_credits: 0, remaining_credits_today: 0, regular_wallet_credits: 5_000 }));
    expect(statuses.at(-1)).toMatch(/^5,000 credits · resets .*   0 premium credits$/);
  });
  test("flag on, credits expiring: the footer says how many and when", async () => {
    const { statuses } = await run(me({ credit_tiers: true, premium_credits: 8_000, premium_expiring_credits: 5_000, premium_expires_at: "2026-11-16T12:00:00Z" }));
    expect(statuses.at(-1)).toMatch(/8,000 premium credits \(5,000 expire Nov 16\)$/);
  });
  test("final day: a warning widget names the amount and the time", async () => {
    const { widgets } = await run(me({ credit_tiers: true, premium_credits: 5_000, premium_expiring_credits: 5_000, premium_expires_at: "2026-11-04T20:00:00Z" }), Date.parse("2026-11-04T12:00:00Z"));
    expect(widgets.at(-1)).toMatch(/^5,000 premium credits expire today at 3:00 PM ET/);
  });
  test("flag on with fallback lane: footer clarifies running on spare capacity alongside premium credits without dollar amounts", async () => {
    const { statuses, widgets } = await run(me({ credit_tiers: true, lane: "fallback", remaining_credits_today: 0, premium_credits: 0, bonus_credits: 0 }));
    expect(statuses.at(-1)).toBe("0 credits · running on spare capacity   0 premium credits");
    expect(widgets.at(-1)).toContain("spare capacity");
    expect(statuses.at(-1)).not.toContain("$");
    expect(widgets.at(-1)).not.toContain("$");
  });
});

describe("transient /me failure", () => {
  beforeEach(resetMeterState);
  test("keeps the credits status and widget when /me fails", async () => {
    const calls: Array<[string, string | undefined]> = [];
    const ctx = {
      ui: {
        setStatus: (_k: string, v: string | undefined) => calls.push(["status", v]),
        setWidget: (_id: string, v: string[] | undefined) => calls.push(["widget", v?.join("\n")]),
        theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
      },
    } as unknown as ExtensionContext;
    let fail = false;
    const deps = {
      baseUrl: "https://api.test", sessionId: "s", getToken: () => "t",
      fetchImpl: (async () => (fail ? new Response("x", { status: 500 }) : Response.json({ remaining_usd_today: 1, credit_usd: 0, remaining_credits_today: 12_400, allowance_credits: 15_000, refill_at: "2026-11-05T00:00:00Z" }))) as unknown as typeof fetch,
    };
    await renderMeter(deps, ctx, { now: Date.parse("2026-11-04T00:00:00Z") });
    expect(calls.some(([k, v]) => k === "status" && v?.includes("12,400"))).toBe(true);
    const before = calls.length;
    fail = true;
    await renderMeter(deps, ctx);
    expect(calls.length).toBe(before);
  });
  test("clears the footer when the account changed and /me fails", async () => {
    const calls: Array<[string, string | undefined]> = [];
    const ctx = {
      ui: {
        setStatus: (_k: string, v: string | undefined) => calls.push(["status", v]),
        setWidget: (_id: string, v: string[] | undefined) => calls.push(["widget", v?.join("\n")]),
        theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
      },
    } as unknown as ExtensionContext;
    let fail = false;
    let token = "a";
    const deps = {
      baseUrl: "https://api.test", sessionId: "s", getToken: () => token,
      fetchImpl: (async () => (fail ? new Response("x", { status: 500 }) : Response.json({ remaining_usd_today: 1, credit_usd: 0, remaining_credits_today: 12_400, allowance_credits: 15_000, refill_at: "2026-11-05T00:00:00Z" }))) as unknown as typeof fetch,
    };
    await renderMeter(deps, ctx, { now: Date.parse("2026-11-04T00:00:00Z") });
    fail = true;
    token = "b";
    calls.length = 0;
    await renderMeter(deps, ctx);
    expect(calls).toEqual([["status", undefined], ["widget", undefined]]);
  });
});

describe("startup /me snapshot (#1912)", () => {
  beforeEach(resetMeterState);
  test("renders from the given /me body without a request and forwards it to onMe", async () => {
    const statuses: Array<string | undefined> = [];
    const seenMe: unknown[] = [];
    const ctx = {
      ui: { setStatus: (_k: string, v: string | undefined) => statuses.push(v), setWidget: () => {}, theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t } },
    } as unknown as ExtensionContext;
    let requests = 0;
    const deps = {
      baseUrl: "https://api.test",
      sessionId: "s",
      getToken: () => "t",
      onMe: (body: unknown) => seenMe.push(body),
      fetchImpl: (async () => { requests++; return Response.json({}); }) as unknown as typeof fetch,
    };
    const me = { remaining_usd_today: 1, credit_usd: 0, remaining_credits_today: 12_400, allowance_credits: 15_000, refill_at: "2026-11-05T00:00:00Z" } as never;
    await renderMeter(deps, ctx, { now: Date.parse("2026-11-04T00:00:00Z"), me });
    expect(requests).toBe(0);
    expect(seenMe).toEqual([me]);
    expect(statuses.some((v) => v?.includes("12,400"))).toBe(true);
  });
});

describe("streak status in footer", () => {
  beforeEach(resetMeterState);
  async function runWithStreak(streak: Record<string, unknown> | undefined) {
    const statuses: Array<string | undefined> = [];
    const ctx = {
      ui: {
        setStatus: (_k: string, v: string | undefined) => statuses.push(v),
        setWidget: () => {},
        theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
      },
    } as unknown as ExtensionContext;
    const deps = {
      baseUrl: "https://api.test",
      sessionId: "s",
      getToken: () => "t",
      fetchImpl: (async () =>
        Response.json({
          remaining_usd_today: 1,
          credit_usd: 0,
          remaining_credits_today: 12_400,
          allowance_credits: 15_000,
          refill_at: "2026-11-05T00:00:00Z",
          ...(streak ? { streak } : {}),
        })) as unknown as typeof fetch,
    };
    await renderMeter(deps, ctx, { now: Date.parse("2026-11-04T00:00:00Z") });
    return statuses.at(-1);
  }

  test("appends streak status_label when eligible and days >= 2", async () => {
    const s = await runWithStreak({
      days: 5,
      next_milestone_day: 7,
      next_reward_credits: null,
      eligible: true,
      badge: "Momentum",
      next_badge: "Regular",
      status_label: "5d streak · Momentum",
    });
    expect(s).toBe("12,400 free credits · 5d streak · Momentum");
  });

  test("omits streak status below 2 days or when ineligible", async () => {
    expect(
      await runWithStreak({
        days: 1,
        next_milestone_day: 3,
        next_reward_credits: null,
        eligible: true,
        status_label: "1d streak",
      }),
    ).toBe("12,400 free credits");
    expect(
      await runWithStreak({
        days: 5,
        next_milestone_day: 7,
        next_reward_credits: null,
        eligible: false,
        status_label: "5d streak · Momentum",
      }),
    ).toBe("12,400 free credits");
  });

  test("keeps streak label in footer when a server notice is shown (unless an Earn reward owns the footer)", async () => {
    const statuses: Array<string | undefined> = [];
    const widgets: Array<string[] | undefined> = [];
    const ctx = {
      ui: {
        setStatus: (_k: string, v: string | undefined) => statuses.push(v),
        setWidget: (_id: string, v: string[] | undefined) => widgets.push(v),
        theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
      },
    } as unknown as ExtensionContext;
    const deps = {
      baseUrl: "https://api.test",
      sessionId: "s",
      getToken: () => "t",
      fetchImpl: (async () =>
        Response.json({
          remaining_usd_today: 0,
          credit_usd: 0,
          notice: "Using bonus credits — 2,000 left.",
          streak: {
            days: 5,
            next_milestone_day: 7,
            next_reward_credits: null,
            eligible: true,
            badge: "Momentum",
            status_label: "5d streak · Momentum",
          },
        })) as unknown as typeof fetch,
    };
    await renderMeter(deps, ctx, { now: Date.parse("2026-11-04T00:00:00Z") });
    expect(statuses.at(-1)).toBe("5d streak · Momentum");
    expect(widgets.at(-1)).toEqual(["Using bonus credits — 2,000 left."]);
  });
});
