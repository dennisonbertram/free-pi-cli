import { describe, expect, test } from "bun:test";
import { BIG_TURN_PERCENT, CANCEL, createBigTurnGuard, estimateTurnCredits, FRESH, isBigTurn, SEND } from "../src/big-turn";

const models = [
  { id: "astra", name: "Astra", tier: "premium" as const, input_credits_per_mtok: 200_000, output_credits_per_mtok: 1_000_000 },
  { id: "flash", name: "Flash", tier: "regular" as const },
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
  test("threshold is 25% of the balance, strictly above; zero balance never asks", () => {
    expect(BIG_TURN_PERCENT).toBe(25);
    const r = { input: 1_000_000, output: 0 }; // 1 credit per input token
    expect(isBigTurn(7_500, r, 30_000)).toBe(false);
    expect(isBigTurn(7_501, r, 30_000)).toBe(true);
    expect(isBigTurn(1_000_000, r, 0)).toBe(false);
    // compared before rounding up: 300.061 credits is under 25% of 1,204 (301)
    expect(isBigTurn(1, { input: 60_000, output: 300_001 }, 1_204)).toBe(false);
  });
});

describe("big-turn guard", () => {
  test("asks with credits and percent, and maps the three choices", async () => {
    const a = ask(SEND);
    expect(await mk().guard.check({ ...big, select: a.select })).toBe("send");
    expect(a.titles[0]).toBe("This message will use about 32,800 credits (109% of your premium balance). Send it?");
    expect(await mk().guard.check({ ...big, select: ask(FRESH).select })).toBe("fresh");
    expect(await mk().guard.check({ ...big, select: ask(CANCEL).select })).toBe("cancel");
    expect(await mk().guard.check({ ...big, select: ask(undefined).select })).toBe("cancel"); // Esc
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
