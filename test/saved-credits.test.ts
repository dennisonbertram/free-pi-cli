import { describe, expect, test } from "bun:test";
import {
  ALWAYS_USE_THEM,
  BUY_MORE_CREDITS,
  createSavedCreditsGuard,
  fetchSavedCreditBalances,
  isUnconfirmedFreeUnlimited,
  NOT_NOW,
  SAVED_CREDITS_OPTIONS,
  savedCreditsAtStake,
  USE_THEM,
  type SavedCreditBalances,
} from "../src/saved-credits";
import type { CatalogModel } from "../src/provider";

const BALANCES: SavedCreditBalances = { remaining_credits_today: 0, bonus_credits: 1_200, premium_credits: 500 };

const MODELS: CatalogModel[] = [
  { id: "particle", name: "Particle", access: "free_unlimited" },
  { id: "flash", name: "Flash", display_name: "DeepSeek V4 Flash", access: "free" },
  { id: "astra", name: "Astra", display_name: "GPT-6.2 Astra", access: "premium_only" },
  { id: "promo-over", name: "Promo over", access: "free_unlimited", promo_until: "2026-01-01T00:00:00Z", promo_then: "premium_only" },
  { id: "promo-on", name: "Promo on", access: "free_unlimited", promo_until: "2099-01-01T00:00:00Z", promo_then: "premium_only" },
];
const PREMIUM_MODEL = { provider: "free-pi", id: "astra" };
const FREE_MODEL = { provider: "free-pi", id: "flash" };

const mk = (opts: { balances?: SavedCreditBalances | "fail"; mode?: "ask" | "auto"; writeOk?: boolean; saved?: boolean } = {}) => {
  let balanceCalls = 0;
  const autos: boolean[] = [];
  const guard = createSavedCreditsGuard({
    providerName: "free-pi",
    models: () => MODELS,
    getBalances: () => {
      balanceCalls++;
      if (opts.balances === "fail") return Promise.reject(new Error("/me down"));
      return Promise.resolve(opts.balances);
    },
    listIsSaved: () => opts.saved === true,
    readMode: () => opts.mode ?? "ask",
    setAuto: (auto) => {
      autos.push(auto);
      return opts.writeOk !== false;
    },
  });
  return { guard, balanceCalls: () => balanceCalls, autos };
};

/** A select fake that records every title and checks the offered options. */
const ask = (answer: string | undefined) => {
  const titles: string[] = [];
  return {
    titles,
    select: async (title: string, options: string[]) => (titles.push(title), expect(options).toEqual(SAVED_CREDITS_OPTIONS), answer),
  };
};
/** A select fake that must never be called. */
const noDialog = (title: string): Promise<string | undefined> => Promise.reject(new Error(`unexpected dialog: ${title}`));

test("a promo that ended while the session was open asks again before premium credits; a running one does not", async () => {
  for (const [id, asked] of [["promo-over", 1], ["promo-on", 0]] as const) {
    const titles: string[] = [];
    await mk({ balances: BALANCES }).guard.check({ model: { provider: "free-pi", id }, select: async (t: string) => (titles.push(t), NOT_NOW) });
    expect(titles).toHaveLength(asked);
  }
});

describe("savedCreditsAtStake", () => {
  test("free_unlimited, missing, and unknown access never draw on saved credits", () => {
    for (const access of ["free_unlimited", undefined, "partner", ""]) {
      expect(savedCreditsAtStake(access, BALANCES)).toBe(0);
    }
  });
  test("premium_only draws premium credits, whatever the daily allowance says", () => {
    expect(savedCreditsAtStake("premium_only", BALANCES)).toBe(500);
    expect(savedCreditsAtStake("premium_only", { ...BALANCES, remaining_credits_today: 99 })).toBe(500);
    expect(savedCreditsAtStake("premium_only", { ...BALANCES, premium_credits: 0 })).toBe(0);
  });
  test("a free model draws bonus credits only once today's allowance is used up", () => {
    expect(savedCreditsAtStake("free", BALANCES)).toBe(1_200);
    expect(savedCreditsAtStake("free", { ...BALANCES, remaining_credits_today: -1 })).toBe(1_200);
    expect(savedCreditsAtStake("free", { ...BALANCES, remaining_credits_today: 10 })).toBe(0);
    expect(savedCreditsAtStake("free", { ...BALANCES, bonus_credits: 0 })).toBe(0);
  });
  test("each case needs only its own fields: a missing or non-number field is 0 for that case, not for the others", () => {
    // premium_only needs only premium_credits.
    expect(savedCreditsAtStake("premium_only", { premium_credits: 500 })).toBe(500);
    expect(savedCreditsAtStake("premium_only", { remaining_credits_today: 0, bonus_credits: 1_200 })).toBe(0);
    expect(savedCreditsAtStake("premium_only", { premium_credits: "lots" as unknown as number })).toBe(0);
    // the wall case needs only remaining_credits_today and bonus_credits.
    expect(savedCreditsAtStake("free", { remaining_credits_today: 0, bonus_credits: 1_200 })).toBe(1_200);
    expect(savedCreditsAtStake("free", { bonus_credits: 1_200 })).toBe(0);
    expect(savedCreditsAtStake("free", { remaining_credits_today: 0 })).toBe(0);
    expect(savedCreditsAtStake("free", {})).toBe(0);
  });
});

describe("isUnconfirmedFreeUnlimited", () => {
  test("only free_unlimited rows can be unconfirmed, and only for a saved list or a contradicting row", () => {
    expect(isUnconfirmedFreeUnlimited({ access: "free_unlimited" }, false)).toBe(false);
    expect(isUnconfirmedFreeUnlimited({ access: "free_unlimited" }, true)).toBe(true);
    expect(isUnconfirmedFreeUnlimited({ access: "free_unlimited", tier: "premium" }, false)).toBe(true);
    expect(isUnconfirmedFreeUnlimited({ access: "free_unlimited", input_credits_per_mtok: 1 }, false)).toBe(true);
    expect(isUnconfirmedFreeUnlimited({ access: "free_unlimited", usage_x: "0.6" }, false)).toBe(true);
    expect(isUnconfirmedFreeUnlimited({ access: "free_unlimited", usage_x: "0" }, false)).toBe(false);
    expect(isUnconfirmedFreeUnlimited({ access: "free", tier: "premium" }, true)).toBe(false);
    expect(isUnconfirmedFreeUnlimited(undefined, true)).toBe(false);
  });

  test("a contradicting free_unlimited row asks even on a fresh list", async () => {
    const models: CatalogModel[] = [{ id: "particle", name: "Particle", access: "free_unlimited", usage_x: "0.6" }];
    const guard = createSavedCreditsGuard({
      providerName: "free-pi",
      models: () => models,
      getBalances: () => Promise.resolve(BALANCES),
      listIsSaved: () => false,
      readMode: () => "ask",
      setAuto: () => true,
    });
    const a = ask(NOT_NOW);
    expect((await guard.check({ model: { provider: "free-pi", id: "particle" }, select: a.select })).decision).toBe("cancel");
    expect(a.titles).toHaveLength(1);
  });
});

describe("saved-credits guard", () => {
  test("a free_unlimited model sends without calling getBalances", async () => {
    const m = mk();
    expect((await m.guard.check({ model: { provider: "free-pi", id: "particle" }, select: noDialog })).decision).toBe("send");
    expect(m.balanceCalls()).toBe(0);
  });
  test("auto mode sends without a dialog or getBalances", async () => {
    const m = mk({ mode: "auto" });
    expect((await m.guard.check({ model: PREMIUM_MODEL, select: noDialog })).decision).toBe("send");
    expect(m.balanceCalls()).toBe(0);
  });
  test("a model on the user's own key sends without getBalances", async () => {
    const m = mk({ balances: BALANCES });
    expect((await m.guard.check({ model: { provider: "openai", id: "astra" }, select: noDialog })).decision).toBe("send");
    expect(m.balanceCalls()).toBe(0);
  });
  test("an unreadable or failing balance read sends without asking", async () => {
    for (const balances of [undefined, "fail"] as const) {
      const m = mk({ balances });
      const a = ask(USE_THEM);
      expect((await m.guard.check({ model: PREMIUM_MODEL, select: a.select })).decision).toBe("send");
      expect(a.titles).toEqual([]);
    }
  });
  test("a zero balance in either case sends without asking — the server's refusal covers an empty wallet", async () => {
    const premium = mk({ balances: { ...BALANCES, premium_credits: 0 } });
    const a = ask(USE_THEM);
    expect((await premium.guard.check({ model: PREMIUM_MODEL, select: a.select })).decision).toBe("send");
    const wall = mk({ balances: { remaining_credits_today: 0, bonus_credits: 0, premium_credits: 9 } });
    expect((await wall.guard.check({ model: FREE_MODEL, select: a.select })).decision).toBe("send");
    expect(a.titles).toEqual([]);
  });

  test("premium case: asks with the display name and balance; Use them covers this case for this process", async () => {
    const m = mk({ balances: BALANCES });
    const a = ask(USE_THEM);
    const r = await m.guard.check({ model: PREMIUM_MODEL, select: a.select });
    expect(r).toEqual({ decision: "send" });
    expect(a.titles[0]).toContain("GPT-6.2 Astra");
    expect(a.titles[0]).toContain("500");
    // The same case never asks twice in one process — no second dialog, no second /me.
    const again = ask(USE_THEM);
    expect((await m.guard.check({ model: PREMIUM_MODEL, select: again.select })).decision).toBe("send");
    expect(again.titles).toEqual([]);
    expect(m.balanceCalls()).toBe(1);
  });
  test("Use them covers only the case it answered: a yes at the wall still asks before premium credits, and back", async () => {
    const m = mk({ balances: BALANCES });
    const wall = ask(USE_THEM);
    expect((await m.guard.check({ model: FREE_MODEL, select: wall.select })).decision).toBe("send");
    expect(wall.titles).toHaveLength(1);
    const premium = ask(NOT_NOW);
    expect((await m.guard.check({ model: PREMIUM_MODEL, select: premium.select })).decision).toBe("cancel");
    expect(premium.titles[0]).toContain("Premium credits (you have 500 Premium credits left");
    const wallAgain = ask(NOT_NOW);
    expect((await m.guard.check({ model: FREE_MODEL, select: wallAgain.select })).decision).toBe("send");
    expect(wallAgain.titles).toEqual([]);
  });
  test("a model without display_name falls back to its name in the premium title", async () => {
    const m = mk({ balances: BALANCES });
    const models = [{ id: "astra2", name: "Astra II", access: "premium_only" as const }];
    const guard = createSavedCreditsGuard({
      providerName: "free-pi",
      models: () => models,
      getBalances: () => Promise.resolve(BALANCES),
      readMode: () => "ask" as const,
      setAuto: () => true,
    });
    const a = ask(NOT_NOW);
    await guard.check({ model: { provider: "free-pi", id: "astra2" }, select: a.select });
    expect(a.titles[0]).toContain("Astra II");
  });

  test("wall case: a free model at zero allowance asks with the bonus balance; allowance left sends", async () => {
    const m = mk({ balances: BALANCES });
    const a = ask(NOT_NOW);
    expect(await m.guard.check({ model: FREE_MODEL, select: a.select })).toEqual({ decision: "cancel" });
    expect(a.titles[0]).toBe(
      "Today's free credits are used up. This message will use your saved credits (1,200 saved credits left). Use them?",
    );
    const rich = mk({ balances: { ...BALANCES, remaining_credits_today: 10 } });
    expect((await rich.guard.check({ model: FREE_MODEL, select: noDialog })).decision).toBe("send");
  });

  test("each case asks on the only fields it needs: partial balances still work, a missing field sends", async () => {
    // premium needs only premium_credits — the daily-allowance fields may be absent from /me entirely.
    const premium = mk({ balances: { premium_credits: 500 } });
    const a = ask(NOT_NOW);
    expect((await premium.guard.check({ model: PREMIUM_MODEL, select: a.select })).decision).toBe("cancel");
    expect(a.titles[0]).toContain("500");
    // the wall case needs only remaining_credits_today and bonus_credits — premium_credits may be absent.
    const wall = mk({ balances: { remaining_credits_today: 0, bonus_credits: 1_200 } });
    const w = ask(NOT_NOW);
    expect((await wall.guard.check({ model: FREE_MODEL, select: w.select })).decision).toBe("cancel");
    // but a case whose own field is missing sends without asking.
    expect((await mk({ balances: { premium_credits: 500 } }).guard.check({ model: FREE_MODEL, select: noDialog })).decision).toBe("send");
  });

  test("Buy more Premium credits returns buy and asks again on the next message", async () => {
    const m = mk({ balances: BALANCES });
    const first = ask(BUY_MORE_CREDITS);
    expect(await m.guard.check({ model: PREMIUM_MODEL, select: first.select })).toEqual({ decision: "buy" });
    expect(SAVED_CREDITS_OPTIONS).toContain(BUY_MORE_CREDITS);
    const second = ask(USE_THEM);
    expect((await m.guard.check({ model: PREMIUM_MODEL, select: second.select })).decision).toBe("send");
    expect(second.titles).toHaveLength(1);
  });

  test("Not now and a dismissed dialog cancel, and the next message asks again", async () => {
    for (const answer of [NOT_NOW, undefined]) {
      const m = mk({ balances: BALANCES });
      const first = ask(answer);
      const r = await m.guard.check({ model: PREMIUM_MODEL, select: first.select });
      expect(r).toEqual({ decision: "cancel" });
      const second = ask(USE_THEM);
      expect((await m.guard.check({ model: PREMIUM_MODEL, select: second.select })).decision).toBe("send");
      expect(second.titles).toHaveLength(1);
      expect(m.balanceCalls()).toBe(2);
    }
  });

  test("Always use them writes the setting once and sends — and the saved mode, not a memory flag, decides from then on", async () => {
    const m = mk({ balances: BALANCES });
    const r = await m.guard.check({ model: PREMIUM_MODEL, select: ask(ALWAYS_USE_THEM).select });
    expect(r).toEqual({ decision: "send", savedAlways: true });
    expect(m.autos).toEqual([true]);
    // `accepted` is not set: the next message reads the mode again (a config back to `ask` — for example written by
    // another terminal — must take effect), so it asks rather than riding on an in-memory yes.
    const again = ask(NOT_NOW);
    expect((await m.guard.check({ model: PREMIUM_MODEL, select: again.select })).decision).toBe("cancel");
    expect(again.titles).toHaveLength(1);
  });
  test("Always use them under auto mode sends without asking on the next message", async () => {
    // The mode is what skips the question: when readMode reports auto (as the saved config would), no dialog runs.
    const m = mk({ balances: BALANCES, mode: "auto" });
    expect((await m.guard.check({ model: PREMIUM_MODEL, select: noDialog })).decision).toBe("send");
    expect(m.balanceCalls()).toBe(0);
  });
  test("a failed always-write sends but reports savedAlways false, and asks again next time", async () => {
    const m = mk({ balances: BALANCES, writeOk: false });
    const r = await m.guard.check({ model: PREMIUM_MODEL, select: ask(ALWAYS_USE_THEM).select });
    expect(r).toEqual({ decision: "send", savedAlways: false });
    const again = ask(NOT_NOW);
    expect((await m.guard.check({ model: PREMIUM_MODEL, select: again.select })).decision).toBe("cancel");
    expect(again.titles).toHaveLength(1);
  });

  test("accept() counts as a yes: a premium model is then sent without a question or a balance read", async () => {
    const m = mk({ balances: BALANCES });
    m.guard.accept("premium_only");
    const a = ask(NOT_NOW);
    expect((await m.guard.check({ model: PREMIUM_MODEL, select: a.select })).decision).toBe("send");
    expect(a.titles).toHaveLength(0);
    expect(m.balanceCalls()).toBe(0);
  });

  test("reset() makes the guard ask again", async () => {
    const m = mk({ balances: BALANCES });
    await m.guard.check({ model: PREMIUM_MODEL, select: ask(USE_THEM).select });
    m.guard.reset();
    const a = ask(USE_THEM);
    await m.guard.check({ model: PREMIUM_MODEL, select: a.select });
    expect(a.titles).toHaveLength(1);
    expect(m.balanceCalls()).toBe(2);
  });
});

describe("saved model list", () => {
  const ALLOWANCE_LEFT: SavedCreditBalances = { remaining_credits_today: 900, bonus_credits: 0, premium_credits: 500 };
  const TITLE = "We couldn't confirm current prices. This message may use your Premium credits (500 Premium credits left). Use them?";
  test("saved list + free model + premium credits asks, even with allowance left", async () => {
    const m = mk({ balances: ALLOWANCE_LEFT, saved: true });
    const a = ask(USE_THEM);
    expect((await m.guard.check({ model: FREE_MODEL, select: a.select })).decision).toBe("send");
    expect(a.titles).toEqual([TITLE]);
    const b = ask(NOT_NOW);
    expect((await mk({ balances: ALLOWANCE_LEFT, saved: true }).guard.check({ model: FREE_MODEL, select: b.select })).decision).toBe("cancel");
    const c = ask(ALWAYS_USE_THEM);
    const always = mk({ balances: ALLOWANCE_LEFT, saved: true });
    expect(await always.guard.check({ model: FREE_MODEL, select: c.select })).toEqual({ decision: "send", savedAlways: true });
    expect(always.autos).toEqual([true]);
  });
  test("a yes to the free-wall question does not cover the saved-list question (different credits)", async () => {
    const o = { balances: { remaining_credits_today: 0, bonus_credits: 100, premium_credits: 500 } as SavedCreditBalances, saved: false };
    const m = mk(o);
    expect((await m.guard.check({ model: FREE_MODEL, select: ask(USE_THEM).select })).decision).toBe("send");
    o.saved = true;
    const again = ask(USE_THEM);
    expect((await m.guard.check({ model: FREE_MODEL, select: again.select })).decision).toBe("send");
    expect(again.titles).toEqual([TITLE]);
  });
  test("a fresh list does not ask while allowance is left", async () => {
    const m = mk({ balances: ALLOWANCE_LEFT, saved: false });
    expect((await m.guard.check({ model: FREE_MODEL, select: noDialog })).decision).toBe("send");
  });
  test("no premium credits, auto mode and unreadable balances do not ask", async () => {
    const none = mk({ balances: { ...ALLOWANCE_LEFT, premium_credits: 0 }, saved: true });
    expect((await none.guard.check({ model: FREE_MODEL, select: noDialog })).decision).toBe("send");
    const auto = mk({ balances: ALLOWANCE_LEFT, saved: true, mode: "auto" });
    expect((await auto.guard.check({ model: FREE_MODEL, select: noDialog })).decision).toBe("send");
    const unreadable = mk({ balances: "fail", saved: true });
    expect((await unreadable.guard.check({ model: FREE_MODEL, select: noDialog })).decision).toBe("send");
    const unlimitedNone = mk({ balances: { ...ALLOWANCE_LEFT, premium_credits: 0 }, saved: true });
    expect((await unlimitedNone.guard.check({ model: { provider: "free-pi", id: "particle" }, select: noDialog })).decision).toBe("send");
  });

  test("a saved-list free_unlimited label is unconfirmed and asks before paid use, like a saved free row (#62)", async () => {
    const m = mk({ balances: ALLOWANCE_LEFT, saved: true });
    const a = ask(USE_THEM);
    expect((await m.guard.check({ model: { provider: "free-pi", id: "particle" }, select: a.select })).decision).toBe("send");
    expect(a.titles).toEqual([TITLE]);
    // a fresh list with a clean free_unlimited row still never asks
    const fresh = mk({ balances: ALLOWANCE_LEFT, saved: false });
    expect((await fresh.guard.check({ model: { provider: "free-pi", id: "particle" }, select: noDialog })).decision).toBe("send");
    expect(fresh.balanceCalls()).toBe(0);
  });
});

describe("fetchSavedCreditBalances", () => {
  const res = (status: number, body: unknown) =>
    ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }) as unknown as Response;

  test("maps the three /me fields on success and sends the bearer token", async () => {
    let auth: string | undefined;
    let hasSignal = false;
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      auth = (init?.headers as Record<string, string>)?.Authorization;
      hasSignal = init?.signal instanceof AbortSignal;
      return res(200, { remaining_credits_today: 3, bonus_credits: 40, premium_credits: 7 });
    }) as unknown as typeof fetch;
    expect(await fetchSavedCreditBalances({ baseUrl: "https://api.test", getToken: () => "tok", fetchImpl })).toEqual({
      remaining_credits_today: 3,
      bonus_credits: 40,
      premium_credits: 7,
    });
    expect(auth).toBe("Bearer tok");
    expect(hasSignal).toBe(true);
  });

  test("undefined on a non-2xx, a non-object body, and a thrown fetch", async () => {
    const impls: Array<typeof fetch> = [
      (async () => res(500, {})) as unknown as typeof fetch,
      (async () => res(200, null)) as unknown as typeof fetch,
      (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    ];
    for (const fetchImpl of impls) {
      expect(await fetchSavedCreditBalances({ baseUrl: "https://api.test", getToken: () => "tok", fetchImpl })).toBeUndefined();
    }
  });

  test("each field is kept independently — a non-number or missing field drops out, the rest still map", async () => {
    const cases: Array<[unknown, SavedCreditBalances]> = [
      [{ remaining_credits_today: 3, bonus_credits: "lots", premium_credits: 7 }, { remaining_credits_today: 3, premium_credits: 7 }],
      [{ remaining_credits_today: 3, premium_credits: 7 }, { remaining_credits_today: 3, premium_credits: 7 }],
      [{ bonus_credits: 40 }, { bonus_credits: 40 }],
      [{}, {}],
    ];
    for (const [body, expected] of cases) {
      const fetchImpl = (async () => res(200, body)) as unknown as typeof fetch;
      expect(await fetchSavedCreditBalances({ baseUrl: "https://api.test", getToken: () => "tok", fetchImpl })).toEqual(expected);
    }
  });
});
