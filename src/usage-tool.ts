// A read-only pi tool that reports the caller's own
// free-pi usage (spend, remaining budget, token counts, account tier) by
// calling GET /me/stats with the CLI's own JWT.
//
// Deliberately a new module in packages/cli, never added to packages/pi-ads:
// the ads extension registers no tools, so this tool lives in its
// own module and needs no new workspace package.
//
// R9: read-only (GET only; parameters is an empty schema, so no argument
// exists that could mutate anything), scoped to the caller's own JWT (the
// same bearer token the cli already holds for /v1/chat/completions and
// /me — see pi-launch.ts's getToken wiring), no write path exists anywhere
// in this file.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { friendlyStatus, friendlyThrown } from "./friendly-error";
import { formatCreditsLeftLine, formatTieredUsageLines, SLOW_LANE_NOTICE, type MeStatsResponse } from "@freepi/shared";

export interface CreateUsageToolOptions {
  baseUrl: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
}

type UsageToolDetails = MeStatsResponse | { ok: false };

// The one legitimate custom tool name outside SAFE_TOOLS — needed
// by pi-launch.ts's tool-guard allowlist (tool-guard.ts) and the SDK's own
// strict `tools` allowlist so this tool isn't blocked as if it were rogue.
export const USAGE_TOOL_NAME = "free_pi_usage";

const PARAMS = Type.Object({});

/** Display-only: whole-percent share of today's free allowance that is spent (founder decision 2026-09-01: never show free-usage dollars). */
export function percentUsed(spentUsd: number, capUsd: number): number {
  if (!(capUsd > 0)) return 100;
  return Math.min(100, Math.max(0, Math.round((spentUsd / capUsd) * 100)));
}

function formatAccountLine(stats: MeStatsResponse): string | undefined {
  if ((stats as { guest?: boolean }).guest) return undefined;
  const rawHandle = typeof stats.handle === "string" ? stats.handle.trim() : "";
  const handle = rawHandle ? (rawHandle.startsWith("@") ? rawHandle : `@${rawHandle}`) : "";
  const rawEmail = typeof (stats as Partial<MeStatsResponse>).email === "string" ? (stats as Partial<MeStatsResponse>).email!.trim() : "";
  if (handle && rawEmail) return `account: ${handle} (${rawEmail})`;
  if (handle) return `account: ${handle}`;
  if (rawEmail) return `account: ${rawEmail}`;
  return undefined;
}

function formatSubscriptionLine(sub: NonNullable<MeStatsResponse["subscription"]>): string {
  const endDate = new Date(sub.period_end);
  const dateLabel = Number.isNaN(endDate.getTime())
    ? sub.period_end
    : endDate.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const verb = sub.source === "stripe_sub" && !sub.cancel_at_period_end ? "renews" : "ends";
  const adFree = sub.ad_free ?? (sub.plan_id === "pro" || sub.plan_id === "max");
  const details = adFree ? `ad-free, ${verb} ${dateLabel}` : `${verb} ${dateLabel}`;
  return `plan: ${sub.plan_name} (${details})`;
}

export function formatStats(stats: MeStatsResponse, opts?: { includeAccount?: boolean }): string {
  // Founder decision (2026-09-01, same reasoning as the meter's 2026-08-17
  // decision): free usage is never shown as a dollar amount — not the cap, not
  // today's spend, not lifetime spend.
  // Phase 0: prefer the server-owned credit remaining / refill line. An older
  // server without those fields still gets the percentage.
  // #credits: purchased balance is shown as whole "credits" (server-owned peg),
  // never a dollar figure, so the $paid -> $granted margin is never visible.
  // Guarded at runtime: an older server omits credit_credits.
  const credits = (stats as Partial<MeStatsResponse>).credit_credits;
  const remaining = (stats as Partial<MeStatsResponse>).remaining_credits_today;
  const allowance = (stats as Partial<MeStatsResponse>).allowance_credits;
  const refillAt = (stats as Partial<MeStatsResponse>).refill_at;
  const lane = (stats as Partial<MeStatsResponse>).lane;
  // Promo wallet (web-claim, return, guest sign-in bonuses). Optional: older servers omit it.
  const bonus = (stats as Partial<MeStatsResponse>).bonus_wallet_credits;
  const todayLine =
    typeof remaining === "number" && typeof allowance === "number" && typeof refillAt === "string"
      ? formatCreditsLeftLine(remaining, allowance, new Date(refillAt))
      : `today: ${percentUsed(stats.spent_usd_today, stats.cap_usd_today)}% of your free daily allowance used`;
  // Credit tiers (server flag; absent = unchanged): credits and premium credits replace the credit/bonus lines.
  const t = stats as Partial<MeStatsResponse>;
  const tiered =
    t.credit_tiers === true && typeof t.premium_credits === "number" && typeof remaining === "number" && typeof allowance === "number" && typeof refillAt === "string";
  const tieredLines = tiered
    ? [
        ...formatTieredUsageLines({
          remaining: remaining as number,
          regularWallet: t.regular_wallet_credits,
          allowance: allowance as number,
          refillAt: new Date(refillAt as string),
          premium: t.premium_credits as number,
          bought: t.premium_bought_credits ?? 0,
          gifted: t.premium_gifted_credits ?? 0,
          expiring: t.premium_expiring_credits,
          expiresAt: t.premium_expires_at,
        }),
        `Premium credits do not reset.${t.premium_get_line ? ` ${t.premium_get_line}` : ""}`,
      ]
    : undefined;
  const accountLine = opts?.includeAccount ? formatAccountLine(stats) : undefined;
  // Request counts are omitted on purpose (#credits): a count next to the
  // percentage would let a user back into per-request cost. Tokens stay.
  return [
    ...(accountLine ? [accountLine] : []),
    `tier: ${stats.tier}`,
    ...(t.subscription ? [formatSubscriptionLine(t.subscription)] : []),
    ...(tieredLines ? [tieredLines[0]!] : [todayLine]),
    ...(lane === "fallback" ? [SLOW_LANE_NOTICE] : []),
    ...(tieredLines
      ? tieredLines.slice(1)
      : [
          ...(typeof credits === "number" ? [`credit: ${credits.toLocaleString("en-US")} credits remaining`] : []),
          ...(typeof bonus === "number" && bonus > 0 ? [`bonus: ${bonus.toLocaleString("en-US")} credits remaining`] : []),
        ]),
    // Streaks: the server writes the whole line (and omits it for ineligible accounts), so the copy changes without a CLI release.
    ...(typeof stats.streak?.message === "string" && stats.streak.message ? [stats.streak.message] : []),
    `today tokens: ${stats.prompt_tokens_today} prompt / ${stats.completion_tokens_today} completion`,
    `lifetime: ${stats.lifetime.prompt_tokens} prompt / ${stats.lifetime.completion_tokens} completion tokens`,
    ...(tieredLines ? [] : ["buy more credits: /buy-credits"]),
    ...((stats as { guest?: boolean }).guest
      ? ["guest trial: sign in (/login) for a free daily allowance"]
      : []),
    "see details at freepi.ai/dashboard",
  ].join("\n");
}

/** One place fetches + formats usage: shared by the free_pi_usage tool and the /usage slash command. Never throws. */
export async function fetchUsageText(
  opts: CreateUsageToolOptions & { includeAccount?: boolean },
): Promise<{ ok: true; text: string; stats: MeStatsResponse } | { ok: false; text: string }> {
  try {
    const token = await opts.getToken();
    const doFetch = opts.fetchImpl ?? fetch;
    const res = await doFetch(`${opts.baseUrl}/me/stats`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return { ok: false, text: friendlyStatus(res.status) };
    const stats = (await res.json()) as MeStatsResponse;
    return { ok: true, text: formatStats(stats, { includeAccount: opts.includeAccount }), stats };
  } catch (err) {
    return { ok: false, text: friendlyThrown(err) };
  }
}

export function createUsageToolExtension(opts: CreateUsageToolOptions): InlineExtension {
  return {
    name: "free-pi-usage-tool",
    factory(pi: ExtensionAPI) {
      pi.registerTool({
        name: USAGE_TOOL_NAME,
        label: "My Usage",
        description:
          "Reports how much of the caller's free daily allowance is used (as a percentage), purchased credit, token counts, and account tier. Read-only, takes no arguments, makes no changes.",
        promptSnippet: "Check your own Freepi usage and remaining daily allowance",
        parameters: PARAMS,
        async execute() {
          // Never expose account email/handle to the LLM or Hive guests; local /usage opts in via showUsage().
          const r = await fetchUsageText({ ...opts, includeAccount: false });
          const safeDetails = r.ok ? (({ email: _email, ...rest }) => rest)(r.stats) : { ok: false };
          return {
            content: [{ type: "text" as const, text: r.text }],
            details: safeDetails as UsageToolDetails,
          };
        },
      });
    },
  };
}
