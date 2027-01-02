import { afterEach, describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { initTheme, ModelSelectorComponent } from "@earendil-works/pi-coding-agent";
import { resetAllowanceCache, updateAllowanceCache } from "../src/allowance-counter";
import {
  balancesFrom,
  canUse,
  installModelPicker,
  orderPicker,
  pickerCard,
  pickerGroupOf,
  renderPicker,
  setPickerBalanceRefresh,
  setPickerBuyAction,
  setPickerEntries,
  spendSpeed,
  type PickerBalances,
  type PickerEntry,
} from "../src/model-picker";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const JAN3 = "2027-01-03T18:00:00Z";
const P = "free-pi";
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m|\x1b_[^\x07]*\x07/g, "");

const CATALOG: PickerEntry[] = [
  { id: "opus", display_name: "Claude Opus 5.6", access: "premium_only", usage_x: "26", maker: "Anthropic", intelligence: 65 },
  { id: "tiny", display_name: "Tiny", access: "premium_only", usage_x: "<0.001" },
  { id: "ergo", display_name: "Amazon Ergo", access: "free", usage_x: "4.3", maker: "Amazon", intelligence: 35 },
  { id: "glm", display_name: "GLM 5.3 Flash (limited capacity)", access: "free", usage_x: "0.8", maker: "Z.ai", vision: true, context_window: 1_048_576 },
  { id: "gemini", display_name: "Gemini 4 Hydrogen", access: "free_unlimited", promo_until: JAN3, promo_then: "premium_only", maker: "Google", intelligence: 51 },
  { id: "ultra", display_name: "Ultra Private", access: "premium_only", usage_x: "2.7", private: true },
  { id: "particle", display_name: "Particle-1", access: "free_unlimited" },
];
const rowsOf = (list: PickerEntry[]) => list.map((e) => ({ provider: P, ...e }));
const items = (list: PickerEntry[]) => orderPicker(list, (e) => e, "particle").map((e) => ({ provider: P, id: e.id, model: { name: e.display_name } }));
const draw = (b: PickerBalances | undefined, width = 120, selected = 0, list = CATALOG) => {
  setPickerEntries(rowsOf(list), { defaultId: "particle" });
  return renderPicker({ items: items(list), selected, balances: b, isCurrent: (i) => i.id === "particle", searchLine: "> ", rows: 60, now: NOW }, width).map(plain);
};
const NONE: PickerBalances = { free: 1840, premium: 0 };

afterEach(() => {
  setPickerEntries([]);
  resetAllowanceCache();
});

describe("groups and order", () => {
  test("unlimited, promo, free, private, premium; cheapest first in each", () => {
    const ordered = orderPicker(CATALOG.map((e) => ({ ...e, promo_until: e.promo_until && new Date(Date.now() + 86_400_000).toISOString() })), (e) => e, "particle");
    expect(ordered.map((e) => e.id)).toEqual(["particle", "gemini", "glm", "ergo", "ultra", "tiny", "opus"]);
  });

  test("a promo that has ended goes back to what the model needs", () => {
    const e = CATALOG[4]!;
    expect(pickerGroupOf(e, NOW)).toBe("promo");
    expect(pickerGroupOf(e, Date.parse(JAN3))).toBe("credit_only");
    expect(canUse(e, NONE, NOW)).toBe(true);
    expect(canUse(e, NONE, Date.parse(JAN3))).toBe(false);
  });

  test("speed words", () => {
    expect(["<0.001", "1", "1.1", "6", "6.1"].map((usage_x) => spendSpeed({ id: "m", usage_x }))).toEqual(["slowly", "slowly", "medium", "medium", "fast"]);
    expect(spendSpeed({ id: "m", usage_x: null })).toBeUndefined();
  });
});

describe("what you can use", () => {
  const free = CATALOG[3]!;
  const paid = CATALOG[0]!;
  test("follows the balances; nothing is locked when they are not known", () => {
    expect([canUse(free, NONE), canUse(paid, NONE)]).toEqual([true, false]);
    // Credit locked to one model opens that model and no other.
    const locked = { ...NONE, models: { [paid.id]: 5000 } };
    expect([canUse(paid, locked), canUse({ ...paid, id: "another" }, locked)]).toEqual([true, false]);
    expect(pickerCard(paid, locked, { now: NOW }).body.join(" ")).toContain("Uses your 5,000 credits for this model first.");
    expect([canUse(free, { free: 0, premium: 0 }), canUse(free, { free: 0, premium: 5 }), canUse(paid, { free: 0, premium: 5 })]).toEqual([false, true, true]);
    expect([canUse(paid, undefined), canUse(paid, { free: 0, premium: 0, unlimited: true })]).toEqual([true, true]);
    expect(canUse({ ...free, unavailable: true }, undefined)).toBe(false);
  });

  test("balances count referral credit as free credit and fall back to the whole wallet without credit tiers", () => {
    const base = { allowance: 10, guest: false, visible: true };
    expect(balancesFrom({ ...base, remaining: 100, regularWallet: 50, premium: 7 })).toEqual({ free: 150, premium: 7 });
    expect(balancesFrom({ ...base, remaining: 1, boughtCredits: 3, bonusCredits: 4 })).toEqual({ free: 1, premium: 4 });
    expect(balancesFrom({ ...base, remaining: 1, guest: true })).toBeUndefined();
  });

  test("the card says who pays and what Enter does", () => {
    const o = { now: NOW, best: 65 };
    expect(pickerCard(free, NONE, o)).toEqual({
      title: "GLM 5.3 Flash",
      status: "You can use this now",
      usable: true,
      body: ["Made by Z.ai. Can look at images. Holds 1M tokens of your project at once.", "Uses your free credits. Spends them slowly. May be busy."],
      enter: "Enter: use this model",
    });
    expect(pickerCard(paid, NONE, o)).toMatchObject({ status: "You need premium credits", enter: "Enter: buy premium credits", body: ["Made by Anthropic.", "Intelligence score: 65. The best here is 65.", "Needs premium credits. You have 0."] });
    expect(pickerCard(free, { free: 0, premium: 9 }, o).body.at(-1)).toContain("so this uses your premium credits");
    expect(pickerCard(CATALOG[4], NONE, o).body.at(-1)).toBe("Free until Jan 3. After that it uses premium credits.");
    expect(pickerCard({ ...CATALOG[4]!, promo_then: "free" }, NONE, o).body.at(-1)).toBe("Free until Jan 3. After that it uses your free credits.");
  });
});

describe("the drawn picker", () => {
  test("shows balances on top and in the headings", () => {
    const text = draw(NONE).join("\n");
    expect(text).toContain("🔥 Free Unlimited: on   │   Free credits today: 1,840   │   Premium credits: 0");
    for (const h of ["Free Unlimited · no credits needed", "Promo · free for a few days, no credits needed", "Free credits · you have 1,840 today", "Private · needs premium credits, you have 0", "Premium credits · you have 0"]) expect(text).toContain(`── ${h} ──`);
    expect(text).toContain("Free until Jan 3");
    expect(draw({ free: 0, premium: 3 }).join("\n")).toContain("Free credits · none left, back at midnight UTC");
  });

  test("makes no claim about balances it does not know", () => {
    const text = draw(undefined).join("\n");
    expect(text).not.toMatch(/you have|credits today|You need/);
  });

  test("no line is wider than the terminal, at any width, balance or row", () => {
    for (const width of [40, 60, 80, 99, 100, 120, 200])
      for (const b of [undefined, NONE, { free: 0, premium: 0 }, { free: 1_234_567, premium: 98_765_432 }])
        for (let i = 0; i < CATALOG.length; i++) for (const line of draw(b, width, i)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  });

  test("the explanation sits beside the list when wide and below it when narrow", () => {
    const at = (lines: string[], s: string) => lines.findIndex((l) => l.includes(s));
    const wide = draw(NONE, 120);
    expect(at(wide, "The default model in Freepi.")).toBeLessThan(at(wide, "Claude Opus 5.6"));
    const narrow = draw(NONE, 80);
    expect(at(narrow, "The default model in Freepi.")).toBeGreaterThan(at(narrow, "Claude Opus 5.6"));
  });
});

describe("inside pi's own selector", () => {
  type Sel = { filteredModels: Array<{ id: string }>; selectedIndex: number; handleInput(k: string): void; render(w: number): string[]; dispose(): void };
  const open = (premium: number, search?: string, extra: PickerEntry[] = []) => {
    initTheme("dark");
    installModelPicker();
    updateAllowanceCache({ remaining_credits_today: 500, allowance_credits: 1000, credit_tiers: true, premium_credits: premium });
    const list = [...extra, ...CATALOG.filter((e) => e.id !== "gemini")];
    setPickerEntries(rowsOf(list), { defaultId: "particle" });
    const models = list.map((e) => ({ provider: P, id: e.id, name: e.display_name }));
    const log: string[] = [];
    setPickerBuyAction(() => log.push("buy"));
    const runtime = { getAvailableSnapshot: () => models, getModel: (_: string, id: string) => models.find((m) => m.id === id), getError: () => undefined, refresh: async () => ({ errors: new Map(), aborted: false }) };
    const s = new ModelSelectorComponent(
      { requestRender() {} } as never, models.find((m) => m.id === "particle") as never, runtime as never,
      models.map((model) => ({ model })) as never, (m) => log.push(`use ${m.id}`), () => log.push("cancel"), search, (m) => log.push(`default ${m.id}`),
    ) as unknown as Sel;
    return { s, log };
  };
  const DOWN = "\x1b[B";
  const ENTER = "\r";
  const go = (s: Sel, id: string) => {
    for (let i = 0; i < 20 && s.filteredModels[s.selectedIndex]!.id !== id; i++) s.handleInput(DOWN);
    expect(s.filteredModels[s.selectedIndex]!.id).toBe(id);
  };

  test("starts on the current model, cheapest first, with a buy row when there is no premium credit", () => {
    const { s } = open(0);
    expect(s.filteredModels.map((i) => i.id)).toEqual(["particle", "glm", "ergo", "ultra", "buy", "tiny", "opus"]);
    expect(s.filteredModels[s.selectedIndex]!.id).toBe("particle");
    s.dispose();
    const paid = open(10).s;
    expect(paid.filteredModels.map((i) => i.id)).not.toContain("buy");
    paid.dispose();
  });

  test("Enter uses a model you can use, and opens the credits page for one you cannot", () => {
    for (const [premium, id, want] of [[0, "glm", ["use glm"]], [0, "opus", ["cancel", "buy"]], [0, "buy", ["cancel", "buy"]], [10, "opus", ["use opus"]]] as const) {
      const { s, log } = open(premium);
      go(s, id);
      s.handleInput(ENTER);
      expect(log).toEqual([...want]);
      s.dispose();
    }
  });

  test("credits bought in the browser unlock the models as soon as the picker opens again", async () => {
    setPickerBalanceRefresh(async () => void updateAllowanceCache({ remaining_credits_today: 500, allowance_credits: 1000, credit_tiers: true, premium_credits: 50_000 }));
    const { s, log } = open(0);
    s.handleInput(DOWN);
    await new Promise((r) => setTimeout(r, 5));
    setPickerBalanceRefresh(async () => {});
    expect(s.filteredModels.map((i) => i.id)).not.toContain("buy");
    expect(s.filteredModels[s.selectedIndex]!.id).toBe("glm");
    go(s, "opus");
    s.handleInput(ENTER);
    expect(log).toEqual(["use opus"]);
    s.dispose();
  });

  test("ctrl+s does not pick a model you cannot use", () => {
    const { s, log } = open(0);
    go(s, "opus");
    s.handleInput("\x13");
    expect(log.some((l) => l.startsWith("default"))).toBe(false);
    s.dispose();
  });

  test("a search finds models by name and by maker, on the best match, and the highlight stays put after a refresh", async () => {
    const { s } = open(0, "opus");
    expect(s.filteredModels[s.selectedIndex]!.id).toBe("opus");
    s.dispose();
    // "opus" also loosely matches "Other plus" in the free group; the real match still comes first.
    const loose = open(0, "opus", [{ id: "loose", display_name: "Other plus", access: "free", usage_x: "1" }]).s;
    expect(loose.filteredModels.map((i) => i.id)).toContain("loose");
    expect(loose.filteredModels[loose.selectedIndex]!.id).toBe("opus");
    loose.dispose();
    // pi ranks a loose match of a short name first; a name that holds the typed text still comes before it.
    const exact = open(10, "1214", [
      { id: "loose-paid", display_name: "1 2 1 4", access: "premium_only" }, { id: "loose-free", display_name: "1.2 1.4", access: "free" }, { id: "flash", display_name: "DeepSeek V4.1 Flash 1214", access: "free" },
      { id: "pro", display_name: "DeepSeek V4.1 Flash Extended 1214", access: "premium_only" },
    ]).s;
    expect(exact.filteredModels.map((i) => i.id)).toEqual(["flash", "pro", "loose-paid", "loose-free"]);
    expect(exact.filteredModels[exact.selectedIndex]!.id).toBe("flash");
    exact.dispose();
    const made = open(0, "anthropic").s;
    expect(made.filteredModels.map((i) => i.id)).toContain("opus");
    made.dispose();
    const moved = open(0).s;
    go(moved, "ergo");
    await new Promise((r) => setTimeout(r, 20));
    expect(moved.filteredModels[moved.selectedIndex]!.id).toBe("ergo");
    moved.dispose();
  });
});
