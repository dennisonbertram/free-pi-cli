import { describe, expect, test } from "bun:test";
import { BIG_TURN_MIN_CREDITS, BIG_TURN_PERCENT, CANCEL, COMPACT, createBigTurnGuard, estimateTurnCredits, FRESH, isBigTurn, LONG_SESSION_THRESHOLDS, SEND } from "../src/big-turn";

const models = [
  { id: "astra", name: "Astra", display_name: "GPT-6.2 Astra", tier: "premium" as const, access: "premium_only" as const, input_credits_per_mtok: 200_000, output_credits_per_mtok: 1_000_000 },
  { id: "flash", name: "Flash", display_name: "DeepSeek V4 Flash", tier: "regular" as const, access: "free" as const },
  { id: "particle", name: "Particle", tier: "regular" as const, access: "free_unlimited" as const },
];
const mk = (balance: number | "unset" = 30_000) => {
  let cleared = 0;
  const guard = createBigTurnGuard({ providerName: "free-pi", models: () => models, getBalance: async () => (balance === "unset" ? undefined : balance) });
  guard.attach({ handleClearCommand: async () => void cleared++ });
  return { guard, cleared: () => cleared };
};
const ask = (answer: string | undefined) => {
  const titles: string[] = [];
  return { titles, select: async (t: string, o: string[]) => (titles.push(t), expect(o).toEqual([SEND, FRESH, CANCEL]), answer) };
};
const big = { model: { provider: "free-pi", id: "astra" }, sessionId: "s1", inputTokens: 159_000 };

describe("big-turn math", () => {
  test("estimate is integer credits: input + 1k output, rounded up", () => {
    // 159,000 x 200,000 / 1M = 31,800; 1,000 x 1,000,000 / 1M = 1,000
    expect(estimateTurnCredits(159_000, { input: 200_000, output: 1_000_000 })).toBe(32_800);
    expect(estimateTurnCredits(1, { input: 1, output: 1 })).toBe(1);
    expect(Number.isInteger(estimateTurnCredits(12_345, { input: 777, output: 333 }))).toBe(true);
  });
  test("threshold is 10% of the balance (strictly above) or >= 2,500 credits; zero balance never asks", () => {
    expect(BIG_TURN_PERCENT).toBe(10);
    expect(BIG_TURN_MIN_CREDITS).toBe(2_500);
    const r = { input: 1_000_000, output: 0 }; // 1 credit per input token
    // 10% of 10,000 = 1,000
    expect(isBigTurn(1_000, r, 10_000)).toBe(false);
    expect(isBigTurn(1_001, r, 10_000)).toBe(true);
    // Absolute floor: 2,500 credits asks even on a 500,000-credit balance (0.5%)
    expect(isBigTurn(2_499, r, 500_000)).toBe(false);
    expect(isBigTurn(2_500, r, 500_000)).toBe(true);
    // Zero balance never asks
    expect(isBigTurn(1_000_000, r, 0)).toBe(false);
    // compared before rounding up: 100.061 credits is under 10% of 1,001 (100.1)
    expect(isBigTurn(1, { input: 60_000, output: 100_001 }, 1_001)).toBe(false);
  });
});

describe("big-turn guard", () => {
  test("asks with credits and percent, and maps the choices (including compact when eligible)", async () => {
    const a = ask(SEND);
    expect(await mk().guard.check({ ...big, select: a.select })).toBe("send");
    expect(a.titles[0]).toBe("This message will use about 32,800 credits (109% of your premium balance). Send it?");
    expect(await mk().guard.check({ ...big, select: ask(FRESH).select })).toBe("fresh");
    expect(await mk().guard.check({ ...big, select: ask(CANCEL).select })).toBe("cancel");
    expect(await mk().guard.check({ ...big, select: ask(undefined).select })).toBe("cancel"); // Esc

    // When canCompact is true and inputTokens >= 20k, COMPACT is offered first
    const compactOpts: string[][] = [];
    const choice = await mk().guard.check({
      ...big,
      canCompact: true,
      select: async (_t, o) => (compactOpts.push(o), COMPACT),
    });
    expect(choice).toBe("compact");
    expect(compactOpts[0]).toEqual([COMPACT, SEND, FRESH, CANCEL]);
  });
  test("a Cancel is asked again on the next send", async () => {
    const a = ask(CANCEL);
    const { guard } = mk();
    await guard.check({ ...big, select: a.select });
    await guard.check({ ...big, select: a.select });
    expect(a.titles.length).toBe(2);
  });
  test("startFresh runs the new-session action", async () => {
    const m = mk();
    await m.guard.startFresh();
    expect(m.cleared()).toBe(1);
  });
  test("a small turn, a zero balance and an unreadable balance never ask", async () => {
    const a = ask(SEND);
    expect(await mk().guard.check({ ...big, inputTokens: 1_000, select: a.select })).toBe("send");
    expect(await mk(0).guard.check({ ...big, select: a.select })).toBe("send");
    expect(await mk("unset").guard.check({ ...big, select: a.select })).toBe("send");
    expect(a.titles).toEqual([]);
  });
  test("free-allowance models, unknown models and models on the user's own key are skipped", async () => {
    const a = ask(SEND);
    const { guard } = mk();
    expect(await guard.check({ ...big, model: { provider: "free-pi", id: "flash" }, select: a.select })).toBe("send");
    expect(await guard.check({ ...big, model: { provider: "free-pi", id: "nope" }, select: a.select })).toBe("send");
    expect(await guard.check({ ...big, model: { provider: "openai", id: "astra" }, select: a.select })).toBe("send");
    expect(a.titles).toEqual([]);
  });
  test("asks once per conversation and model, again when the estimate doubles, and again in a new conversation", async () => {
    const a = ask(SEND);
    const { guard } = mk(10_000);
    const c = (sessionId: string, inputTokens: number) => guard.check({ model: big.model, sessionId, inputTokens, select: a.select });
    await c("s1", 20_000); // ~5,000 credits: over 25% of 10,000
    await c("s1", 20_000);
    await c("s1", 30_000);
    expect(a.titles.length).toBe(1);
    await c("s1", 45_000); // more than double
    expect(a.titles.length).toBe(2);
    await c("s2", 20_000);
    expect(a.titles.length).toBe(3);
  });
});

describe("model-switch warnings", () => {
  const flash = { provider: "free-pi", id: "flash" };
  const astra = { provider: "free-pi", id: "astra" };
  const particle = { provider: "free-pi", id: "particle" };
  const check = (guard: ReturnType<typeof createBigTurnGuard>, model: typeof flash, sessionId: string, inputTokens: number, select: Parameters<typeof guard.check>[0]["select"], notify?: (m: string) => void) =>
    guard.check({ model, sessionId, inputTokens, select, notify });

  test("the first message of a session never mentions a switch — it gets the share question at most", async () => {
    const a = ask(SEND);
    const { guard } = mk(100_000); // 30k tokens ≈ 7,000 credits: under 10% but over the 2,500-credit floor; no previous model
    expect(await check(guard, astra, "s1", 30_000, a.select)).toBe("send");
    expect(a.titles).toEqual(["This message will use about 7,000 credits (7% of your premium balance). Send it?"]);
  });

  test("a premium switch over 20k tokens asks with the switch title even under 25%", async () => {
    const a = ask(SEND);
    const { guard } = mk(100_000);
    await check(guard, flash, "s1", 30_000, a.select);
    expect(await check(guard, astra, "s1", 30_000, a.select)).toBe("send");
    expect(a.titles).toEqual([
      "You switched to GPT-6.2 Astra. This first message reloads the prompt cache and sends the whole conversation again: about 7,000 credits. Send it?",
    ]);
  });

  test("the same switch at 5,000 tokens does not ask", async () => {
    const a = ask(SEND);
    const { guard } = mk(100_000);
    await check(guard, flash, "s1", 30_000, a.select);
    expect(await check(guard, astra, "s1", 5_000, a.select)).toBe("send");
    expect(a.titles).toEqual([]);
  });

  test("a premium switch does not ask when the balance is unknown or zero", async () => {
    for (const balance of ["unset", 0] as const) {
      const a = ask(SEND);
      const { guard } = mk(balance);
      await check(guard, flash, "s1", 30_000, a.select);
      expect(await check(guard, astra, "s1", 30_000, a.select)).toBe("send");
      expect(a.titles).toEqual([]);
    }
  });

  test('"Send it" remembers the switch — no second question at the same size, a Cancel asks again', async () => {
    const a = ask(SEND);
    const { guard } = mk(100_000);
    await check(guard, flash, "s1", 30_000, a.select);
    await check(guard, astra, "s1", 30_000, a.select);
    await check(guard, astra, "s1", 30_000, a.select);
    expect(a.titles).toHaveLength(1);
    // A cancel never recorded the switch send, so the next send on the new model is still "the first" — asked again.
    const { guard: g2 } = mk(100_000);
    const cancel = ask(CANCEL);
    await check(g2, flash, "s1", 30_000, cancel.select);
    expect(await check(g2, astra, "s1", 30_000, cancel.select)).toBe("cancel");
    expect(await check(g2, astra, "s1", 30_000, cancel.select)).toBe("cancel");
    expect(cancel.titles).toHaveLength(2);
  });

  test("a free model after a switch notifies once with the exact text and resolves send", async () => {
    const a = ask(SEND);
    const notes: string[] = [];
    const notify = (m: string) => notes.push(m);
    const { guard } = mk(100_000);
    await check(guard, astra, "s1", 5_000, a.select); // first model of the session (2,000 credits: no question)
    expect(await check(guard, flash, "s1", 30_000, a.select, notify)).toBe("send");
    expect(notes).toEqual([
      "You switched to DeepSeek V4 Flash. This first message reloads the prompt cache and sends the whole conversation again (about 30,000 tokens), so it uses more of today's credits than usual. /new starts fresh.",
    ]);
    expect(a.titles).toEqual([]); // a notice, never a question
    // Once per (session, model): even a later switch back to it does not repeat.
    await check(guard, astra, "s1", 5_000, a.select);
    await check(guard, flash, "s1", 30_000, a.select, notify);
    expect(notes).toHaveLength(1);
  });

  test("free_unlimited after a switch neither asks nor notifies", async () => {
    const a = ask(SEND);
    const notes: string[] = [];
    const { guard } = mk(100_000);
    await check(guard, flash, "s1", 30_000, a.select);
    expect(await check(guard, particle, "s1", 30_000, a.select, (m) => notes.push(m))).toBe("send");
    expect(notes).toEqual([]);
    expect(a.titles).toEqual([]);
  });

  test("a saved-list free_unlimited row gets the free-model switch notice and long-session warning (#62)", async () => {
    const notes: string[] = [];
    const guard = createBigTurnGuard({
      providerName: "free-pi",
      models: () => models,
      getBalance: async () => 100_000,
      listIsSaved: () => true,
    });
    await guard.check({ model: { provider: "free-pi", id: "flash" }, sessionId: "s1", inputTokens: 30_000, select: ask(SEND).select, notify: (m) => notes.push(m) });
    await guard.check({ model: { provider: "free-pi", id: "particle" }, sessionId: "s1", inputTokens: 30_000, select: ask(SEND).select, notify: (m) => notes.push(m) });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("You switched to Particle");
    await guard.check({ model: { provider: "free-pi", id: "particle" }, sessionId: "s1", inputTokens: 200_000, select: ask(SEND).select, notify: (m) => notes.push(m) });
    expect(notes).toHaveLength(2);
    expect(notes[1]).toContain("Long session");
  });

  test("switching back to a model it already asked about follows the twice-as-large rule", async () => {
    const a = ask(SEND);
    const { guard } = mk(100_000);
    await check(guard, flash, "s1", 30_000, a.select);
    await check(guard, astra, "s1", 30_000, a.select); // switch question, answered Send it
    expect(a.titles).toHaveLength(1);
    await check(guard, flash, "s1", 30_000, a.select);
    // Back on astra at the same size: the earlier yes still covers it, though it is after a switch again.
    expect(await check(guard, astra, "s1", 30_000, a.select)).toBe("send");
    expect(a.titles).toHaveLength(1);
    // Away and back once more: a first message at least twice as large asks again, with the switch title.
    await check(guard, flash, "s1", 30_000, a.select);
    expect(await check(guard, astra, "s1", 65_000, a.select)).toBe("send");
    expect(a.titles).toHaveLength(2);
    expect(a.titles[1]).toBe("You switched to GPT-6.2 Astra. This first message reloads the prompt cache and sends the whole conversation again: about 14,000 credits. Send it?");
  });
});

describe("long-session context cost warnings (#2779)", () => {
  const flash = { provider: "free-pi", id: "flash" };
  const astra = { provider: "free-pi", id: "astra" };
  const particle = { provider: "free-pi", id: "particle" };

  test("warns once per threshold (>= 150k, 300k, 500k) with /compact and /new guidance and no dollar amounts", async () => {
    expect(LONG_SESSION_THRESHOLDS).toEqual([150_000, 300_000, 500_000]);
    const notes: Array<{ msg: string; level?: string }> = [];
    const notify = (msg: string, level?: "info" | "warning") => notes.push({ msg, level });
    const { guard } = mk(100_000);
    const select = ask(SEND).select;

    // Below 150k: silent
    await guard.check({ model: flash, sessionId: "s1", inputTokens: 149_999, select, notify });
    expect(notes).toEqual([]);

    // Crosses 150k: warns once with warning level, /compact, /new, and zero dollar amounts
    await guard.check({ model: flash, sessionId: "s1", inputTokens: 150_000, select, notify });
    await guard.check({ model: flash, sessionId: "s1", inputTokens: 220_000, select, notify });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.level).toBe("warning");
    expect(notes[0]!.msg).toContain("150k tokens");
    expect(notes[0]!.msg).toContain("resends the full conversation history");
    expect(notes[0]!.msg).toContain("/compact");
    expect(notes[0]!.msg).toContain("/new");
    expect(notes[0]!.msg).not.toMatch(/\$/);

    // Crosses 300k: warns once again; crosses 500k: warns once again
    await guard.check({ model: flash, sessionId: "s1", inputTokens: 310_000, select, notify });
    await guard.check({ model: flash, sessionId: "s1", inputTokens: 450_000, select, notify });
    expect(notes).toHaveLength(2);
    expect(notes[1]!.msg).toContain("310k tokens");

    await guard.check({ model: flash, sessionId: "s1", inputTokens: 520_000, select, notify });
    expect(notes).toHaveLength(3);
    expect(notes[2]!.msg).toContain("520k tokens");
  });

  test("jumping over multiple thresholds at once emits only a single warning for the highest threshold", async () => {
    const notes: string[] = [];
    const { guard } = mk(100_000);
    await guard.check({ model: flash, sessionId: "s1", inputTokens: 350_000, select: ask(SEND).select, notify: (m) => notes.push(m) });
    await guard.check({ model: flash, sessionId: "s1", inputTokens: 400_000, select: ask(SEND).select, notify: (m) => notes.push(m) });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("350k tokens");
  });

  test("resetLongContext lets the warning fire again after compaction", async () => {
    const notes: string[] = [];
    const { guard } = mk(100_000);
    await guard.check({ model: flash, sessionId: "s1", inputTokens: 160_000, select: ask(SEND).select, notify: (m) => notes.push(m) });
    expect(notes).toHaveLength(1);
    guard.resetLongContext?.("s1");
    await guard.check({ model: flash, sessionId: "s1", inputTokens: 165_000, select: ask(SEND).select, notify: (m) => notes.push(m) });
    expect(notes).toHaveLength(2);
  });

  test("skips free_unlimited and BYO models; on premium models warns only when user sends (not on cancel/fresh)", async () => {
    const notes: string[] = [];
    const notify = (m: string) => notes.push(m);
    const { guard } = mk(100_000);

    await guard.check({ model: particle, sessionId: "s1", inputTokens: 200_000, select: ask(SEND).select, notify });
    await guard.check({ model: { provider: "openai", id: "astra" }, sessionId: "s1", inputTokens: 200_000, select: ask(SEND).select, notify });
    expect(notes).toEqual([]);

    // Cancelled premium turn does not warn or consume the threshold
    await guard.check({ model: astra, sessionId: "s1", inputTokens: 160_000, select: ask(CANCEL).select, notify });
    expect(notes).toEqual([]);

    // Confirmed premium turn warns once
    await guard.check({ model: astra, sessionId: "s1", inputTokens: 160_000, select: ask(SEND).select, notify });
    expect(notes).toHaveLength(1);
  });
});
