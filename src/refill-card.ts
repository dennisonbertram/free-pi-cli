// First-session refill card: credits used, local refill time, come-back bonus.
// Compatible with the first-session recap (a different file).
// Display-only — integer credits from the server, never a billed dollar.

import { nextUtcMidnight } from "@freepi/shared";

/** 20% remaining (integer): remaining * 5 <= allowance. */
export const LOW_ALLOWANCE_NUMERATOR = 1;
export const LOW_ALLOWANCE_DENOMINATOR = 5;

export interface RefillCardStats {
  remainingCreditsToday: number;
  allowanceCredits: number;
  refillAt?: string;
  showCard: boolean;
  creditsBack: boolean;
  guest: boolean;
}

export function sessionCreditsUsed(startRemaining: number, endRemaining: number): number {
  if (!Number.isFinite(startRemaining) || !Number.isFinite(endRemaining)) return 0;
  return Math.max(0, Math.round(startRemaining) - Math.round(endRemaining));
}

export function allowanceIsLow(remaining: number, allowance: number): boolean {
  if (!Number.isFinite(remaining) || !Number.isFinite(allowance) || allowance <= 0) return false;
  return remaining * LOW_ALLOWANCE_DENOMINATOR <= allowance * LOW_ALLOWANCE_NUMERATOR;
}

/**
 * 00:00 UTC as the user's local clock. `timeZone` is a test seam;
 * production omits it so Intl uses the host zone.
 */
export function formatRefillLocal(refillAt: Date, timeZone?: string): string {
  const opts: Intl.DateTimeFormatOptions = {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  };
  if (timeZone) opts.timeZone = timeZone;
  return new Intl.DateTimeFormat("en-US", opts).format(refillAt);
}

export function refillAtFromIso(iso?: string, now: Date = new Date()): Date {
  if (iso) {
    const parsed = new Date(iso);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return nextUtcMidnight(now);
}

export function formatRefillCard(input: {
  used?: number;
  allowance: number;
  refillAt: Date;
  timeZone?: string;
}): string {
  const refill = formatRefillLocal(input.refillAt, input.timeZone);
  const lines = [
    `${input.allowance.toLocaleString("en-US")} free credits refill at ${refill}.`,
  ];
  if (typeof input.used === "number") {
    lines.unshift(`You used ${input.used.toLocaleString("en-US")} credits this session.`);
  }
  lines.push("Come back tomorrow for a one-time bonus.");
  return lines.join("\n");
}

const STATS_TIMEOUT_MS = 2_000;

interface MeBody {
  remaining_credits_today?: unknown;
  allowance_credits?: unknown;
  refill_at?: unknown;
  guest?: unknown;
  return_bonus?: { show_card?: unknown; credits_back?: unknown };
}

/** Refill stats from a GET /me body, so startup can reuse the one /me response (#1912). */
export function refillStatsFromMe(body: MeBody | null | undefined): RefillCardStats | undefined {
  if (!body || typeof body.remaining_credits_today !== "number" || typeof body.allowance_credits !== "number") {
    return undefined;
  }
  return {
    remainingCreditsToday: body.remaining_credits_today,
    allowanceCredits: body.allowance_credits,
    refillAt: typeof body.refill_at === "string" ? body.refill_at : undefined,
    showCard: body.return_bonus?.show_card === true,
    creditsBack: body.return_bonus?.credits_back === true,
    guest: body.guest === true,
  };
}

export async function fetchRefillStats(
  baseUrl: string,
  jwt: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RefillCardStats | undefined> {
  try {
    const res = await fetchImpl(`${baseUrl}/me`, {
      headers: { Authorization: `Bearer ${jwt}` },
      signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) return undefined;
    return refillStatsFromMe((await res.json()) as MeBody);
  } catch {
    return undefined;
  }
}

export async function reportRefillCardShown(input: {
  baseUrl: string;
  jwt: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  try {
    await (input.fetchImpl ?? fetch)(`${input.baseUrl}/telemetry/return-bonus`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.jwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "card_shown" }),
      signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
      redirect: "error",
    });
  } catch {
    // fire-and-forget
  }
}

export interface RefillCardSession {
  show: boolean;
  startRemaining?: number;
  allowance?: number;
  refillAt?: string;
  shown: boolean;
}

export function sessionFromStats(stats: RefillCardStats | undefined): RefillCardSession {
  if (!stats || stats.guest || !stats.showCard) return { show: false, shown: false };
  return {
    show: true,
    startRemaining: stats.remainingCreditsToday,
    allowance: stats.allowanceCredits,
    refillAt: stats.refillAt,
    shown: false,
  };
}

export function formatCreditsBackNudge(stats: RefillCardStats, timeZone?: string): string | undefined {
  if (stats.guest || !stats.creditsBack) return undefined;
  const refill = formatRefillLocal(refillAtFromIso(stats.refillAt), timeZone);
  return `Your credits are back. ${stats.allowanceCredits.toLocaleString("en-US")} free credits refill at ${refill}.`;
}

export function formatLowAllowanceCard(session: RefillCardSession, remaining: number, timeZone?: string): string | undefined {
  if (!session.show || session.shown || session.allowance === undefined) return undefined;
  if (!allowanceIsLow(remaining, session.allowance)) return undefined;
  const used =
    session.startRemaining !== undefined ? sessionCreditsUsed(session.startRemaining, remaining) : undefined;
  return formatRefillCard({
    used,
    allowance: session.allowance,
    refillAt: refillAtFromIso(session.refillAt),
    timeZone,
  });
}

export function formatExitRefillCard(
  session: RefillCardSession,
  end: RefillCardStats | undefined,
  timeZone?: string,
): string | undefined {
  if (!session.show || session.shown) return undefined;
  const allowance = end?.allowanceCredits ?? session.allowance;
  if (allowance === undefined) return undefined;
  const used =
    session.startRemaining !== undefined && end
      ? sessionCreditsUsed(session.startRemaining, end.remainingCreditsToday)
      : undefined;
  return formatRefillCard({
    used,
    allowance,
    refillAt: refillAtFromIso(end?.refillAt ?? session.refillAt),
    timeZone,
  });
}

/**
 * True when a refusal's allowance_credits differs from the allowance the card quotes.
 * Turns the session's cards off for good (show=false, so the exit card is skipped too); shown stays false because none was shown.
 */
export function suppressCardOnAllowanceMismatch(session: RefillCardSession, refusalAllowance: number | undefined): boolean {
  if (!session.show || refusalAllowance === undefined || refusalAllowance === session.allowance) return false;
  session.show = false;
  return true;
}
