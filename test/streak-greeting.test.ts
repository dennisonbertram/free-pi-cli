import { describe, expect, test } from "bun:test";
import { formatStreakGreeting } from "../src/streak-greeting";

describe("formatStreakGreeting", () => {
  test("returns undefined when absent, guest, ineligible, or below 2 days", () => {
    expect(formatStreakGreeting(undefined)).toBeUndefined();
    expect(formatStreakGreeting(null)).toBeUndefined();
    expect(formatStreakGreeting({ days: 0, eligible: true, message: "Streak: use Freepi 3 days..." })).toBeUndefined();
    expect(formatStreakGreeting({ days: 1, eligible: true, message: "1-day streak." })).toBeUndefined();
    expect(formatStreakGreeting({ days: 5, eligible: false, message: "5-day streak." })).toBeUndefined();
    expect(formatStreakGreeting({ days: 5, eligible: true, message: "5-day streak." }, { guest: true })).toBeUndefined();
  });

  test("returns the server-owned message when eligible and days >= 2", () => {
    expect(
      formatStreakGreeting({
        days: 3,
        eligible: true,
        badge: "Momentum",
        status_label: "3d streak · Momentum",
        message: "3-day streak (Momentum). 4 more days to unlock the Regular badge.",
      }),
    ).toBe("3-day streak (Momentum). 4 more days to unlock the Regular badge.");
  });

  test("falls back to status_label or days + badge when message is omitted", () => {
    expect(formatStreakGreeting({ days: 7, eligible: true, status_label: "7d streak · Regular" })).toBe("7d streak · Regular");
    expect(formatStreakGreeting({ days: 14, eligible: true, badge: "Dedicated" })).toBe("14-day streak (Dedicated).");
    expect(formatStreakGreeting({ days: 2, eligible: true })).toBe("2-day streak.");
  });
});
