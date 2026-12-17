// Visible allowance counter (treatment of the visible_allowance experiment).
// Numbers come from GET /me — the same poll the meter already makes. No extra
// server call. Copy is limited to the allowance numbers.
import {
  CREDITS_PER_USD,
  formatLowAllowanceWarning,
  formatRefillLocal,
  formatTieredModelStatus,
  formatVisibleAllowanceLine,
  formatVisibleAllowanceStatus,
  SLOW_LANE_METER_LINE,
  type UsageLane,
} from "@freepi/shared";

export interface AllowanceSnapshot {
  remaining: number;
  allowance: number;
  refillAt?: Date;
  bonusCredits?: number;
  /** Purchased credits (the server's premium_bought_credits); subagents on a paid model need > 0. */
  boughtCredits?: number;
  ownerUnlimited?: boolean;
  lane?: UsageLane;
  guest: boolean;
  visible: boolean;
  /** Credit tiers (server flag): premium credits and the server's how-to-get line. */
  premium?: number;
  regularWallet?: number;
  getLine?: string;
}

let cached: AllowanceSnapshot | undefined;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      // listener failure must never break cache updates
    }
  }
}

export function onAllowanceChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetAllowanceCache(): void {
  cached = undefined;
  notifyListeners();
}

export function updateAllowanceCache(input: {
  remaining_credits_today?: unknown;
  allowance_credits?: unknown;
  refill_at?: unknown;
  bonus_credits?: unknown;
  premium_bought_credits?: unknown;
  bought_credits?: unknown;
  credit_usd?: unknown;
  owner_unlimited?: unknown;
  lane?: unknown;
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
  const boughtCredits =
    typeof input.premium_bought_credits === "number"
      ? input.premium_bought_credits
      : typeof input.bought_credits === "number"
        ? input.bought_credits
        : typeof input.credit_usd === "number" && input.credit_usd > 0
          ? Math.round(input.credit_usd * CREDITS_PER_USD)
          : undefined;
  const lane: UsageLane | undefined =
    input.lane === "standard" || input.lane === "fallback" || input.lane === "wait" ? input.lane : undefined;
  cached = {
    remaining: input.remaining_credits_today,
    allowance: input.allowance_credits,
    refillAt: refill,
    bonusCredits: typeof input.bonus_credits === "number" ? input.bonus_credits : undefined,
    boughtCredits,
    ...(input.owner_unlimited === true ? { ownerUnlimited: true } : {}),
    ...(lane ? { lane } : {}),
    guest: input.guest === true,
    visible: input.visible_allowance === true,
    ...(input.credit_tiers === true && typeof input.premium_credits === "number"
      ? { premium: input.premium_credits, ...(typeof input.regular_wallet_credits === "number" ? { regularWallet: input.regular_wallet_credits } : {}), ...(typeof input.premium_get_line === "string" ? { getLine: input.premium_get_line } : {}) }
      : {}),
  };
  notifyListeners();
  return cached;
}

export function getAllowanceCache(): AllowanceSnapshot | undefined {
  return cached;
}

function formatFallbackAllowanceLine(snapshot: AllowanceSnapshot, timeZone?: string): string {
  const reset =
    snapshot.refillAt && !Number.isNaN(snapshot.refillAt.getTime())
      ? ` · resets ${formatRefillLocal(snapshot.refillAt, timeZone)}`
      : "";
  return `0 credits left today · ${SLOW_LANE_METER_LINE}${reset}`;
}

export function allowanceLine(snapshot = cached, timeZone?: string): string | undefined {
  // Credit tiers show on /model for everyone the server flags, whether or not the visible_allowance experiment is on.
  if (snapshot && !snapshot.guest && typeof snapshot.premium === "number") {
    const total = snapshot.remaining + (snapshot.regularWallet ?? 0);
    if (snapshot.lane === "fallback" && total === 0) {
      const head = `0 credits · ${SLOW_LANE_METER_LINE} · ${snapshot.premium.toLocaleString("en-US")} premium credits`;
      return snapshot.getLine ? `${head}\nGet premium credits: ${snapshot.getLine}` : head;
    }
    return formatTieredModelStatus({ remaining: snapshot.remaining, regularWallet: snapshot.regularWallet, premium: snapshot.premium, getLine: snapshot.getLine });
  }
  if (!snapshot?.visible) return undefined;
  if (snapshot.lane === "fallback" && !snapshot.guest && snapshot.remaining === 0) {
    return formatFallbackAllowanceLine(snapshot, timeZone);
  }
  return formatVisibleAllowanceLine({
    remaining: snapshot.remaining,
    refillAt: snapshot.refillAt,
    guest: snapshot.guest,
    timeZone,
  });
}

export function allowanceStatus(snapshot = cached, timeZone?: string): string | undefined {
  if (!snapshot?.visible) return undefined;
  if (snapshot.lane === "fallback" && !snapshot.guest && snapshot.remaining === 0) {
    return formatFallbackAllowanceLine(snapshot, timeZone);
  }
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
