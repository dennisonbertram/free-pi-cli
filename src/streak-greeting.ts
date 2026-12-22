// Startup greeting line for an active streak (>= 2 consecutive qualifying days).
// Pure display helper — server owns the copy, eligibility, and badge progression.

export interface StreakGreetingInput {
  days?: unknown;
  eligible?: unknown;
  badge?: unknown;
  status_label?: unknown;
  message?: unknown;
}

/**
 * Returns a one-line startup greeting when the signed-in user has an active streak of at least
 * 2 days, or undefined when streaks are off/inert, below 2 days, or for guests.
 */
export function formatStreakGreeting(
  streak: StreakGreetingInput | null | undefined,
  opts?: { guest?: boolean },
): string | undefined {
  if (opts?.guest || !streak || streak.eligible !== true) return undefined;
  if (typeof streak.days !== "number" || !Number.isFinite(streak.days) || streak.days < 2) return undefined;
  if (typeof streak.message === "string" && streak.message.trim() !== "") return streak.message.trim();
  if (typeof streak.status_label === "string" && streak.status_label.trim() !== "") return streak.status_label.trim();
  const badge = typeof streak.badge === "string" && streak.badge.trim() !== "" ? ` (${streak.badge.trim()})` : "";
  return `${Math.floor(streak.days)}-day streak${badge}.`;
}
