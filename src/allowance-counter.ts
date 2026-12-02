// Visible allowance counter (treatment of the visible_allowance experiment).
// Numbers come from GET /me — the same poll the meter already makes. No extra
// server call. Copy is limited to the allowance numbers.
import {
  formatTieredModelStatus,
  formatLowAllowanceWarning,
  formatVisibleAllowanceLine,
  formatVisibleAllowanceStatus,
} from "@freepi/shared";

export interface AllowanceSnapshot {
  remaining: number;
  allowance: number;
  refillAt?: Date;
  bonusCredits?: number;
  /** Purchased credits (the server's premium_bought_credits); subagents on a paid model need > 0. */
  boughtCredits?: number;
  guest: boolean;
  visible: boolean;
  /** Credit tiers (server flag): premium credits and the server's how-to-get line. */
  premium?: number;
  regularWallet?: number;
  getLine?: string;
}

let cached: AllowanceSnapshot | undefined;

export function resetAllowanceCache(): void {
  cached = undefined;
}

export function updateAllowanceCache(input: {
  remaining_credits_today?: unknown;
  allowance_credits?: unknown;
  refill_at?: unknown;
  bonus_credits?: unknown;
  premium_bought_credits?: unknown;
  guest?: unknown;
  visible_allowance?: unknown;
  credit_tiers?: unknown;
  premium_credits?: unknown;
  premium_get_line?: unknown;
  regular_wallet_credits?: unknown;
}): AllowanceSnapshot | undefined {
  if (typeof input.remaining_credits_today !== "number" || typeof input.allowance_credits !== "number") {
    return cached;
  }
  const refill =
    typeof input.refill_at === "string" && !Number.isNaN(new Date(input.refill_at).getTime())
      ? new Date(input.refill_at)
      : undefined;
  cached = {
    remaining: input.remaining_credits_today,
    allowance: input.allowance_credits,
    refillAt: refill,
    bonusCredits: typeof input.bonus_credits === "number" ? input.bonus_credits : undefined,
    boughtCredits: typeof input.premium_bought_credits === "number" ? input.premium_bought_credits : undefined,
    guest: input.guest === true,
    visible: input.visible_allowance === true,
    ...(input.credit_tiers === true && typeof input.premium_credits === "number"
      ? { premium: input.premium_credits, ...(typeof input.regular_wallet_credits === "number" ? { regularWallet: input.regular_wallet_credits } : {}), ...(typeof input.premium_get_line === "string" ? { getLine: input.premium_get_line } : {}) }
      : {}),
  };
  return cached;
}

export function getAllowanceCache(): AllowanceSnapshot | undefined {
  return cached;
}

export function allowanceLine(snapshot = cached, timeZone?: string): string | undefined {
  // Credit tiers show on /model for everyone the server flags, whether or not the visible_allowance experiment is on.
  if (snapshot && !snapshot.guest && typeof snapshot.premium === "number") {
    return formatTieredModelStatus({ remaining: snapshot.remaining, regularWallet: snapshot.regularWallet, premium: snapshot.premium, getLine: snapshot.getLine });
  }
  if (!snapshot?.visible) return undefined;
  return formatVisibleAllowanceLine({
    remaining: snapshot.remaining,
    refillAt: snapshot.refillAt,
    guest: snapshot.guest,
    timeZone,
  });
}

export function allowanceStatus(snapshot = cached, timeZone?: string): string | undefined {
  if (!snapshot?.visible) return undefined;
  return formatVisibleAllowanceStatus({
    remaining: snapshot.remaining,
    bonusCredits: snapshot.bonusCredits,
    refillAt: snapshot.refillAt,
    guest: snapshot.guest,
    timeZone,
  });
}

export function lowAllowanceWarning(snapshot = cached, timeZone?: string, suffix?: string): string | undefined {
  if (!snapshot?.visible) return undefined;
  return formatLowAllowanceWarning({
    remaining: snapshot.remaining,
    refillAt: snapshot.refillAt,
    guest: snapshot.guest,
    timeZone,
    suffix,
  });
}

/** Installs a /model wrapper when InteractiveMode exposes handleModelCommand. */
export function installModelAllowanceHandler(
  mode: object,
  getLine: () => string | undefined = () => allowanceLine(),
): boolean {
  const m = mode as { handleModelCommand?: () => unknown; showStatus?: (message: string) => void };
  if (typeof m.handleModelCommand !== "function" || typeof m.showStatus !== "function") return false;
  const original = m.handleModelCommand.bind(mode);
  m.handleModelCommand = () => {
    const line = getLine();
    if (line) m.showStatus!(line);
    return original();
  };
  return true;
}

export function notifyAllowance(ctx: { ui: { notify(message: string, type?: "info" | "warning" | "error"): void } }): void {
  const line = allowanceLine();
  if (line) ctx.ui.notify(line, "info");
}
