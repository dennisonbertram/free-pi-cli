import { describe, expect, test } from "bun:test";
import {
  allowanceIsLow,
  suppressCardOnAllowanceMismatch,
  fetchRefillStats,
  formatCreditsBackNudge,
  formatExitRefillCard,
  formatLowAllowanceCard,
  formatRefillCard,
  formatRefillLocal,
  reportRefillCardShown,
  sessionCreditsUsed,
  sessionFromStats,
} from "../src/refill-card";

describe("formatRefillCard", () => {
  test("uses the server allowance and a local refill clock — never 15,000", () => {
    const refillAt = new Date("2026-10-23T00:00:00.000Z");
    const text = formatRefillCard({
      used: 240,
      allowance: 6_000,
      refillAt,
      timeZone: "America/New_York",
    });
    expect(text).toContain("You used 240 credits this session.");
    expect(text).toContain("6,000 free credits refill at");
    expect(text).toContain("8:00 PM EDT");
    expect(text).toContain("Come back tomorrow for a one-time bonus.");
    expect(text).not.toContain("15,000");
    expect(text).not.toMatch(/trace|training data|session log/i);
  });

  test("omits the used line when the session delta is unknown", () => {
    const text = formatRefillCard({
      allowance: 15_000,
      refillAt: new Date("2026-10-23T00:00:00.000Z"),
      timeZone: "UTC",
    });
    expect(text.startsWith("15,000 free credits refill at")).toBe(true);
    expect(text).not.toContain("You used");
  });
});

describe("formatRefillLocal", () => {
  test("prints 00:00 UTC in the supplied zone", () => {
    expect(formatRefillLocal(new Date("2026-10-23T00:00:00.000Z"), "America/Los_Angeles")).toBe(
      "5:00 PM PDT",
    );
  });
});

describe("sessionCreditsUsed / allowanceIsLow", () => {
  test("used is floored at 0 and rounded", () => {
    expect(sessionCreditsUsed(6000, 5760)).toBe(240);
    expect(sessionCreditsUsed(100, 200)).toBe(0);
  });

  test("low is remaining * 5 <= allowance (20%)", () => {
    expect(allowanceIsLow(1_200, 6_000)).toBe(true);
    expect(allowanceIsLow(1_201, 6_000)).toBe(false);
    expect(allowanceIsLow(0, 6_000)).toBe(true);
    expect(allowanceIsLow(3_000, 15_000)).toBe(true);
    expect(allowanceIsLow(3_001, 15_000)).toBe(false);
  });
});

describe("sessionFromStats + exit / low cards", () => {
  test("guests and show_card=false never produce a card", () => {
    expect(sessionFromStats({ remainingCreditsToday: 100, allowanceCredits: 400, showCard: true, creditsBack: false, guest: true }).show).toBe(false);
    expect(sessionFromStats({ remainingCreditsToday: 100, allowanceCredits: 400, showCard: false, creditsBack: false, guest: false }).show).toBe(false);
    const session = sessionFromStats({
      remainingCreditsToday: 5_000,
      allowanceCredits: 6_000,
      showCard: true,
      creditsBack: false,
      guest: false,
      refillAt: "2026-10-23T00:00:00.000Z",
    });
    expect(session.show).toBe(true);
    const exit = formatExitRefillCard(
      session,
      { remainingCreditsToday: 4_760, allowanceCredits: 6_000, showCard: true, creditsBack: false, guest: false, refillAt: "2026-10-23T00:00:00.000Z" },
      "America/New_York",
    );
    expect(exit).toContain("You used 240 credits this session.");
    expect(exit).toContain("6,000 free credits");
    expect(formatLowAllowanceCard(session, 5_000, "UTC")).toBeUndefined();
    expect(formatLowAllowanceCard(session, 1_000, "UTC")).toContain("Come back tomorrow");
  });
});

describe("formatCreditsBackNudge", () => {
  test("names the refill clock and keeps to the refill message", () => {
    const line = formatCreditsBackNudge(
      {
        remainingCreditsToday: 15_000,
        allowanceCredits: 15_000,
        refillAt: "2026-10-24T00:00:00.000Z",
        showCard: false,
        creditsBack: true,
        guest: false,
      },
      "America/New_York",
    );
    expect(line).toBe("Your credits are back. 15,000 free credits refill at 8:00 PM EDT.");
    expect(line).not.toMatch(/trace|training|Handoff/i);
    expect(
      formatCreditsBackNudge({
        remainingCreditsToday: 100,
        allowanceCredits: 400,
        showCard: false,
        creditsBack: false,
        guest: false,
      }),
    ).toBeUndefined();
  });
});

describe("fetchRefillStats / reportRefillCardShown", () => {
  test("reads allowance from /me and never invents 15,000", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/me") {
          return Response.json({
            remaining_credits_today: 5_400,
            allowance_credits: 6_000,
            refill_at: "2026-10-23T00:00:00.000Z",
            guest: false,
            return_bonus: { show_card: true, credits_back: false, day2_granted: false, day7_granted: false },
          });
        }
        if (url.pathname === "/telemetry/return-bonus") {
          const body = (await req.json()) as { type?: string };
          expect(body.type).toBe("card_shown");
          return Response.json({ ok: true });
        }
        return new Response("no", { status: 404 });
      },
    });
    try {
      const stats = await fetchRefillStats(server.url.toString(), "jwt", fetch);
      expect(stats).toEqual({
        remainingCreditsToday: 5_400,
        allowanceCredits: 6_000,
        refillAt: "2026-10-23T00:00:00.000Z",
        showCard: true,
        creditsBack: false,
        guest: false,
      });
      await reportRefillCardShown({ baseUrl: server.url.toString(), jwt: "jwt" });
    } finally {
      server.stop(true);
    }
  });
});

describe("suppressCardOnAllowanceMismatch (refill card guard)", () => {
  const fresh = () => ({ show: true, shown: false, allowance: 15_000, startRemaining: 15_000 });
  const end = { remainingCreditsToday: 0, allowanceCredits: 15_000, showCard: true, creditsBack: false, guest: false };
  // What pi-launch's extraNotice does: no card unless the refusal's allowance agrees with the startup one.
  const cardFor = (session: ReturnType<typeof fresh>, refusalAllowance: number | undefined, remaining = 0) =>
    suppressCardOnAllowanceMismatch(session, refusalAllowance) ? undefined : formatLowAllowanceCard(session, remaining, "UTC");

  test("a refusal carrying a lower abuse-capped allowance shows no card", () => {
    expect(cardFor(fresh(), 2_000)).toBeUndefined();
  });
  test("after a mismatch, neither a later matching refusal nor the exit card shows a card", () => {
    const session = fresh();
    expect(cardFor(session, 2_000)).toBeUndefined();
    expect(session.shown).toBe(false); // nothing was shown, so nothing is reported as shown
    expect(formatExitRefillCard(session, end, "UTC")).toBeUndefined();
    expect(cardFor(session, 15_000)).toBeUndefined();
  });
  test("equal allowances show the card with the startup numbers, and the session stays eligible", () => {
    const session = fresh();
    const card = cardFor(session, 15_000)!;
    expect(card).toContain("15,000 free credits refill");
    expect(card).toContain("You used 15,000 credits this session.");
    expect(session.show).toBe(true);
  });
  test("a refusal without allowance_credits behaves as before (card shown)", () => {
    expect(cardFor(fresh(), undefined)).toContain("Come back tomorrow");
  });
  test("a session that never showed cards stays off", () => {
    const session = { ...fresh(), show: false };
    expect(suppressCardOnAllowanceMismatch(session, 15_000)).toBe(false);
    expect(session.show).toBe(false);
  });
});
