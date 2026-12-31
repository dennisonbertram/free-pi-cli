// R7: one-line usage meter fed by GET /me. Refreshed on session start and
// after every turn end (see index.ts). Stateless — unlike banner/inline it
// never posts an impression, so it needs no per-instance dedup state.
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { AdsDeps } from "./api";
import { fetchMe } from "./api";
import { formatLowAllowanceWarning, formatTieredFooter, formatVisibleAllowanceStatus, premiumExpiryWarning, SLOW_LANE_METER_LINE, SLOW_LANE_NOTICE, usdToCredits } from "@freepi/shared";
import { inferErrorFromRemainingBudget, mapErrorCode } from "./errors";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { EarnRewardSurface, MeResponse } from "@freepi/shared";
import { osc8, renderErrorLine, renderWarningLine, sanitizeText, type ThemeLike } from "./style";

export const METER_WIDGET_ID = "freepi-meter";
// Routine credit balance lives in pi's footer status bar; the widget is kept
// for notices and errors only.
export const METER_STATUS_KEY = "freepi-credits";

/** Standard-lane balance at or below this share of the daily allowance triggers the low-credit warning. */
export const LOW_CREDIT_FRACTION = 0.1;
const BUY_LINK_TEXT = "freepi.ai/buy";

// buy_url carries a token, so it is only the OSC 8 target; the visible text is fixed.
function buyMore(buyUrl: unknown): string {
  const url = typeof buyUrl === "string" ? sanitizeText(buyUrl) : "";
  return url !== "" ? ` · Buy more: ${osc8(BUY_LINK_TEXT, url)}` : "";
}

// 2026-09-01: purchase confirmation. The meter already polls /me every turn;
// when credit_usd rises between two polls in this process, the widget shows a
// "credit added" line for the next CONFIRM_TURNS polls (display-only, no hook,
// no new request). More than one turn because a single prompt often spans
// several turn_ends (tool calls) and a one-poll line vanished before the user
// looked. The baseline is per-process and starts unset, so a restart never
// shows a stale confirmation. Exported reset for tests.
export const CONFIRM_TURNS = 3;
let lastCreditUsd: number | undefined;
// Baseline belongs to one identity (token). Sign-in or any token swap resets it
// silently, so guest(0) -> account(150k) is never read as a purchase.
let lastToken: string | undefined;
let confirm: { addedUsd: number; turnsLeft: number } | undefined;
export function resetMeterState(): void {
  lastCreditUsd = undefined;
  lastToken = undefined;
  confirm = undefined;
}

export function creditAddedMessage(addedUsd: number): string {
  // #credits: show the round credit figure, never the granted-dollar amount —
  // the wallet is stored in dollars; the user only ever sees credits.
  return `Payment received — ${usdToCredits(addedUsd).toLocaleString("en-US")} credits added to your balance.`;
}

const GOLD = "\x1b[1;38;5;220m"; // bold 256-colour gold
const GOLD_OFF = "\x1b[22;39m";

function streakStatusLabel(streak: MeResponse["streak"]): string | undefined {
  if (!streak || streak.eligible !== true || typeof streak.days !== "number" || streak.days < 2) return undefined;
  const label = typeof streak.status_label === "string" ? sanitizeText(streak.status_label).trim() : "";
  return label || undefined;
}

function appendStreakStatus(status: string, streak: MeResponse["streak"]): string {
  const label = streakStatusLabel(streak);
  return label ? `${status} · ${label}` : status;
}

/** Footer line for an active earn reward, or undefined when there is nothing to show. Minutes are computed from ends_at at render time. */
export function formatRewardStatus(r: EarnRewardSurface | null | undefined, now: number, columns: number): string | undefined {
  if (!r || typeof r.model_name !== "string") return undefined;
  const model = sanitizeText(r.model_name);
  let tail: string;
  if (typeof r.tokens_about === "number") {
    tail = `about ${r.tokens_about.toLocaleString("en-US")} tokens left`;
  } else if (r.ends_at) {
    const ms = Date.parse(r.ends_at) - now;
    if (!(ms > 0)) return undefined;
    tail = `${Math.ceil(ms / 60_000).toLocaleString("en-US")} min left`;
  } else {
    tail = `starts with your next ${model} message`;
  }
  const text = truncateToWidth(`★ REWARD MODE · ${model} · ${tail}`, Math.max(1, columns), "…");
  return process.env.NO_COLOR ? text : `${GOLD}${text}${GOLD_OFF}`;
}

/** The server keeps one /me receipt per account per 2 s (routes/auth.ts), so calls closer together than that are wasted. */
const HEARTBEAT_GAP_MS = 2_100;
/** Turns waiting for their call. At one per gap these all arrive inside the server's 2-minute settle grace. */
const HEARTBEAT_MAX_OWED = 50;

/**
 * For subagent sessions, which have no meter. The server compares an account's model requests with its GET /me calls to tell the
 * official CLI from a bypass (apps/server/src/abuse.ts), so a subagent's turns must send /me as the lead's do. One call per turn;
 * turns of parallel subagents that end together are spaced out. Not awaited, draws nothing, asks for no ad.
 * Register the same returned extension in every subagent session: they share its spacing.
 */
export function createSubagentHeartbeatExtension(deps: Pick<AdsDeps, "baseUrl" | "getToken" | "fetchImpl">): InlineExtension {
  let owed = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const beat = () => {
    if (timer) {
      owed = Math.min(owed + 1, HEARTBEAT_MAX_OWED);
      return;
    }
    void fetchMe(deps);
    timer = setTimeout(() => {
      timer = undefined;
      if (owed === 0) return;
      owed--;
      beat();
    }, HEARTBEAT_GAP_MS);
    timer.unref?.(); // never keeps a quitting CLI alive
  };
  return {
    name: "free-pi-subagent-heartbeat",
    factory(pi: ExtensionAPI) {
      pi.on("turn_end", () => beat());
    },
  };
}

export async function renderMeter(
  deps: AdsDeps,
  ctx: ExtensionContext,
  opts: { now?: number; columns?: number; /** An already-fetched /me body; skips the request. */ me?: MeResponse } = {},
): Promise<void> {
  const me = opts.me ?? (await fetchMe(deps));
  if (opts.me && me) {
    try {
      deps.onMe?.(me);
    } catch {
      // cache update must never break the meter
    }
  }
  if (!me) {
    // A failed /me (timeout, 5xx) keeps the last footer and widget, but only for the
    // same account: after a login switch they would show the old balance and buy link.
    if ((await deps.getToken()) !== lastToken) {
      ctx.ui.setStatus(METER_STATUS_KEY, undefined);
      ctx.ui.setWidget(METER_WIDGET_ID, undefined);
    }
    return;
  }
  // Any widget state below (notice, confirmation, error, hidden) clears the
  // footer balance so the two never disagree; the credits branches set it.
  ctx.ui.setStatus(METER_STATUS_KEY, undefined);
  const theme = ctx.ui.theme as ThemeLike;
  // An active earn reward owns the footer status; every branch below keeps it.
  const reward = formatRewardStatus(me.earn_reward, opts.now ?? Date.now(), opts.columns ?? (process.stdout.columns || 80));
  if (reward) ctx.ui.setStatus(METER_STATUS_KEY, reward);
  const credit = typeof me.credit_usd === "number" ? me.credit_usd : undefined;
  const token = await deps.getToken();
  if (token !== lastToken) {
    lastToken = token;
    lastCreditUsd = undefined;
    confirm = undefined;
  }
  const added = credit !== undefined && lastCreditUsd !== undefined ? credit - lastCreditUsd : 0;
  lastCreditUsd = credit;
  if (added > 0) confirm = { addedUsd: added, turnsLeft: CONFIRM_TURNS };
  if (confirm && confirm.turnsLeft > 0) {
    confirm.turnsLeft--;
    ctx.ui.setWidget(METER_WIDGET_ID, [theme.fg("accent", creditAddedMessage(confirm.addedUsd))]);
    return;
  }
  confirm = undefined;
  // A server-supplied `notice` wins over the client-baked
  // string, so the offer/price/URL are server-owned after this one release.
  // Display-only — rendered as sanitized plain text through the same widget,
  // never interpreted, never a message or tool surface.
  // Absent (old server) → the exact pre-#225 behavior below.
  const notice = typeof me.notice === "string" ? sanitizeText(me.notice).trim() : "";
  if (notice !== "") {
    if (!reward) {
      const streakOnly = streakStatusLabel(me.streak);
      if (streakOnly) ctx.ui.setStatus(METER_STATUS_KEY, theme.fg("muted", streakOnly));
    }
    ctx.ui.setWidget(METER_WIDGET_ID, [theme.fg("accent", notice)]);
    return;
  }
  // Phase 0: credits, never dollars, for free usage. Server-owned fields
  // (optional so an older /me still falls through to the pre-Phase-0 hide).
  if (me.lane === "fallback") {
    const tiered = me.credit_tiers === true && typeof me.premium_credits === "number";
    const fallbackStatus = appendStreakStatus(
      tiered
        ? `0 credits · ${SLOW_LANE_METER_LINE}   ${me.premium_credits!.toLocaleString("en-US")} premium credits`
        : `0 credits · ${SLOW_LANE_METER_LINE}`,
      me.streak,
    );
    ctx.ui.setStatus(METER_STATUS_KEY, reward ?? theme.fg("muted", fallbackStatus));
    ctx.ui.setWidget(METER_WIDGET_ID, [
      renderWarningLine(`${SLOW_LANE_NOTICE}${buyMore(me.buy_url)}`, theme),
    ]);
    return;
  }
  if (
    typeof me.remaining_credits_today === "number" &&
    typeof me.allowance_credits === "number" &&
    typeof me.refill_at === "string"
  ) {
    const refill = new Date(me.refill_at);
    if (!Number.isNaN(refill.getTime()) && me.lane !== "wait") {
      const left = me.remaining_credits_today;
      // Purchased credits ride along in the footer as Premium credits; the low warning below stays on free credits.
      const bought = typeof me.bonus_credits === "number" && me.bonus_credits > 0
        ? `, ${me.bonus_credits.toLocaleString("en-US")} Premium credits`
        : "";
      const refill = new Date(me.refill_at);
      const treatment = me.visible_allowance === true;
      // Credit tiers (server flag; absent = unchanged): "N credits · resets T   M premium credits (K expire D)".
      const tiered = me.credit_tiers === true && typeof me.premium_credits === "number";
      const status = appendStreakStatus(
        tiered
          ? formatTieredFooter({
              remaining: left,
              regularWallet: me.regular_wallet_credits,
              premium: me.premium_credits as number,
              expiring: me.premium_expiring_credits,
              expiresAt: me.premium_expires_at,
              refillAt: refill,
            })
          : treatment
          ? formatVisibleAllowanceStatus({
              remaining: left,
              bonusCredits: typeof me.bonus_credits === "number" ? me.bonus_credits : undefined,
              refillAt: refill,
              guest: me.guest === true,
            })
          : `${left.toLocaleString("en-US")} free credits${bought}`,
        me.streak,
      );
      ctx.ui.setStatus(METER_STATUS_KEY, reward ?? theme.fg("muted", status));
      const low = left > 0 && left <= me.allowance_credits * LOW_CREDIT_FRACTION;
      const warning = treatment
        ? formatLowAllowanceWarning({
            remaining: left,
            refillAt: refill,
            guest: me.guest === true,
            suffix: buyMore(me.buy_url),
          })
        : `Low on credits: ${left.toLocaleString("en-US")} left today${buyMore(me.buy_url)}`;
      // Final day of expiring premium credits: the warning names the amount and the time and wins over the low-credit line.
      const expiryWarning =
        tiered && typeof me.premium_expiring_credits === "number" && typeof me.premium_expires_at === "string"
          ? premiumExpiryWarning({ expiring: me.premium_expiring_credits, expiresAt: me.premium_expires_at, now: new Date(opts.now ?? Date.now()) })
          : undefined;
      ctx.ui.setWidget(
        METER_WIDGET_ID,
        expiryWarning ? [renderWarningLine(expiryWarning, theme)] : low ? [renderWarningLine(warning, theme)] : undefined,
      );
      return;
    }
  }
  const errorCode = inferErrorFromRemainingBudget(me.remaining_usd_today);
  // Founder decision (2026-08-17): never show free-usage dollars. An old
  // server without credit fields still hides the meter until the cap is hit.
  if (errorCode === undefined) {
    ctx.ui.setWidget(METER_WIDGET_ID, undefined);
    return;
  }
  ctx.ui.setWidget(METER_WIDGET_ID, [renderErrorLine(mapErrorCode(errorCode), theme)]);
}
