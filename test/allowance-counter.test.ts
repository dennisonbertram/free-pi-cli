import { describe, expect, test } from "bun:test";
import {
  allowanceLine,
  allowanceStatus,
  getAllowanceCache,
  installModelAllowanceHandler,
  lowAllowanceWarning,
  notifyAllowance,
  onAllowanceChange,
  resetAllowanceCache,
  updateAllowanceCache,
} from "../src/allowance-counter";

const refill = "2026-10-15T00:00:00.000Z";
const forbidden = /handoff|trace|session logging|training data/i;

describe("allowance-counter cache", () => {
  test("control (visible_allowance absent or false) yields no display strings", () => {
    resetAllowanceCache();
    expect(
      updateAllowanceCache({
        remaining_credits_today: 12_400,
        allowance_credits: 15_000,
        refill_at: refill,
      }),
    ).toMatchObject({ visible: false, remaining: 12_400 });
    expect(allowanceLine()).toBeUndefined();
    expect(allowanceStatus()).toBeUndefined();
    expect(lowAllowanceWarning()).toBeUndefined();

    updateAllowanceCache({
      remaining_credits_today: 12_400,
      allowance_credits: 15_000,
      refill_at: refill,
      visible_allowance: false,
    });
    expect(allowanceLine()).toBeUndefined();
  });

  test("treatment signed-in line uses local reset; guest line does not", () => {
    resetAllowanceCache();
    updateAllowanceCache({
      remaining_credits_today: 12_400,
      allowance_credits: 15_000,
      refill_at: refill,
      visible_allowance: true,
    });
    const line = allowanceLine(undefined, "America/Los_Angeles");
    expect(line).toBe("12,400 credits left today · resets 5:00 PM PDT");
    expect(line).not.toMatch(forbidden);
    expect(allowanceStatus(undefined, "America/Los_Angeles")).toContain("free credits · Free credits reset at");

    updateAllowanceCache({
      remaining_credits_today: 400,
      allowance_credits: 400,
      refill_at: refill,
      guest: true,
      visible_allowance: true,
    });
    const guest = allowanceLine(undefined, "America/Los_Angeles");
    expect(guest).toBe("400 credits left · sign in for a daily allowance");
    expect(guest).not.toMatch(/today|resets/i);
    expect(lowAllowanceWarning(undefined, "America/Los_Angeles")).toBe("Low on credits: 400 left");
    expect(getAllowanceCache()?.guest).toBe(true);
  });

  test("notifyAllowance is silent on control and speaks once on treatment", () => {
    resetAllowanceCache();
    const notes: Array<{ msg: string; type?: string }> = [];
    const ctx = { ui: { notify: (msg: string, type?: "info" | "warning" | "error") => notes.push({ msg, type }) } };
    notifyAllowance(ctx);
    expect(notes).toEqual([]);

    updateAllowanceCache({
      remaining_credits_today: 1_500,
      allowance_credits: 15_000,
      refill_at: refill,
      visible_allowance: true,
    });
    notifyAllowance(ctx);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.type).toBe("info");
    expect(notes[0]!.msg).toContain("credits left today");
    expect(notes[0]!.msg).not.toMatch(forbidden);
  });

  test("installModelAllowanceHandler wraps /model and still runs the original picker", () => {
    resetAllowanceCache();
    updateAllowanceCache({
      remaining_credits_today: 12_400,
      allowance_credits: 15_000,
      refill_at: refill,
      visible_allowance: true,
    });
    const shown: string[] = [];
    let original = 0;
    const mode = {
      handleModelCommand: () => {
        original++;
      },
      showStatus: (message: string) => shown.push(message),
    };
    expect(installModelAllowanceHandler(mode, () => allowanceLine(undefined, "America/Los_Angeles"))).toBe(true);
    mode.handleModelCommand();
    expect(original).toBe(1);
    expect(shown).toEqual(["12,400 credits left today · resets 5:00 PM PDT"]);
    expect(installModelAllowanceHandler({})).toBe(false);
  });
});

describe("credit tiers /model status", () => {
  test("with the server flag the line is credits, premium credits and the get line, even without the visible_allowance experiment", () => {
    resetAllowanceCache();
    updateAllowanceCache({
      remaining_credits_today: 12_400, allowance_credits: 15_000, refill_at: "2026-11-05T00:00:00Z",
      credit_tiers: true, premium_credits: 8_000, premium_get_line: "Buy: /buy-credits", visible_allowance: false,
    });
    expect(allowanceLine()).toBe("12,400 credits · 8,000 premium credits\nGet premium credits: Buy: /buy-credits");
  });
  test("referral credit is counted with credits on /model", () => {
    resetAllowanceCache();
    updateAllowanceCache({ remaining_credits_today: 0, allowance_credits: 15_000, refill_at: "2026-11-05T00:00:00Z", credit_tiers: true, premium_credits: 0, regular_wallet_credits: 5_000 });
    expect(allowanceLine()).toBe("5,000 credits · 0 premium credits");
  });
  test("without the flag nothing changes", () => {
    resetAllowanceCache();
    updateAllowanceCache({ remaining_credits_today: 1, allowance_credits: 2, refill_at: "2026-11-05T00:00:00Z", premium_credits: 8_000, visible_allowance: false });
    expect(allowanceLine()).toBeUndefined();
  });
});

describe("zero-credit spare-capacity wording and credit cache helpers (#2217, #2380)", () => {
  test("fallback lane clarifies running on spare capacity in allowanceLine and allowanceStatus without dollar amounts", () => {
    resetAllowanceCache();
    updateAllowanceCache({
      remaining_credits_today: 0,
      allowance_credits: 15_000,
      refill_at: refill,
      lane: "fallback",
      visible_allowance: true,
    });
    expect(allowanceLine(undefined, "America/Los_Angeles")).toBe("0 credits left today · running on spare capacity · resets 5:00 PM PDT");
    expect(allowanceStatus(undefined, "America/Los_Angeles")).toBe("0 credits left today · running on spare capacity · resets 5:00 PM PDT");
    expect(allowanceLine(undefined, "America/Los_Angeles")).not.toContain("$");

    updateAllowanceCache({
      remaining_credits_today: 0,
      allowance_credits: 15_000,
      refill_at: refill,
      lane: "fallback",
      credit_tiers: true,
      premium_credits: 0,
      premium_get_line: "Buy: /buy-credits",
      visible_allowance: true,
    });
    expect(allowanceLine(undefined, "America/Los_Angeles")).toBe(
      "0 credits · running on spare capacity · 0 premium credits\nGet premium credits: Buy: /buy-credits",
    );
  });

  test("credit_usd fallback and owner_unlimited populate cache and notify listeners", () => {
    resetAllowanceCache();
    let calls = 0;
    const unsub = onAllowanceChange(() => calls++);
    updateAllowanceCache({ remaining_credits_today: 100, allowance_credits: 100, credit_usd: 5 });
    expect(getAllowanceCache()?.boughtCredits).toBe(50_000);
    expect(calls).toBe(1);
    updateAllowanceCache({ remaining_credits_today: 100, allowance_credits: 100, owner_unlimited: true });
    expect(getAllowanceCache()?.ownerUnlimited).toBe(true);
    expect(calls).toBe(2);
    unsub();
    updateAllowanceCache({ remaining_credits_today: 50, allowance_credits: 100 });
    expect(calls).toBe(2);
    resetAllowanceCache();
  });
});
