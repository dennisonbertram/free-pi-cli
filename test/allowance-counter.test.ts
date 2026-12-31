import { describe, expect, test } from "bun:test";
import {
  allowanceLine,
  allowanceStatus,
  getAllowanceCache,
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
});
