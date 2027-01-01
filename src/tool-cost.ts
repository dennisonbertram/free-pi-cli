// Whole-credit cost line for paid server tools (web_search, docs_lookup, look_at_image,
// generate_image, image_to_svg, draft_tweet): the server returns cost_usd in tool details, and
// the user sees the rounded-up credit cost under the result. Render-only: never in model context.
import { MICROS_PER_CREDIT, usdToMicros } from "@freepi/shared";

const COST_USD_RE = /^\d+(\.\d+)?$/;

/** cost_usd (the decimal string the server charged) -> whole credits, rounded up; undefined when there is nothing to show. Integer micros only, never a float. */
export function costUsdToCredits(costUsd: unknown): number | undefined {
  if (typeof costUsd !== "string" || !COST_USD_RE.test(costUsd.trim())) return undefined;
  const micros = usdToMicros(costUsd.trim());
  if (micros <= 0n) return undefined;
  return Number((micros + MICROS_PER_CREDIT - 1n) / MICROS_PER_CREDIT);
}

/** "Used N credits." for a completed paid tool call, or null when the call failed or cost_usd is missing, malformed or zero. Render-only. */
export function creditCostLine(details: unknown): string | null {
  const d = details as { ok?: unknown; cost_usd?: unknown } | undefined;
  if (d?.ok !== true) return null;
  const credits = costUsdToCredits(d.cost_usd);
  if (credits === undefined) return null;
  return `Used ${credits.toLocaleString("en-US")} ${credits === 1 ? "credit" : "credits"}.`;
}
