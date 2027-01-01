// Pre-call consent for the paid server tools (web_search, docs_lookup, look_at_image,
// generate_image, image_to_svg, draft_tweet). They draw on the daily free allowance first and
// then on the user's saved credits, even on free_unlimited models. Once today's allowance is
// used up, a call would spend real credits: ask on screen first with ctx.ui.confirm (the same
// gate create_video uses for its price); with no terminal UI to ask on, refuse instead of
// charging. Any failure to read /me fails open: the gate must never block a call on its own error.
import { fetchSavedCreditBalances, type SavedCreditBalances } from "./saved-credits";

export interface SpendContext {
  hasUI?: boolean;
  ui?: { confirm?: (title: string, message: string, opts?: { signal?: AbortSignal }) => Promise<boolean> };
}

export type SpendCheck = (
  ctx: SpendContext | undefined,
  tool: string,
  signal?: AbortSignal,
) => Promise<{ ok: true } | { ok: false; text: string }>;

export const TOOL_SPEND_DECLINED = "The user declined; nothing was charged.";
export const TOOL_SPEND_CANCELLED = "Cancelled before the call; nothing was charged.";
export const TOOL_SPEND_NO_UI =
  "This call would use the user's saved credits because today's free allowance is used up, and this session has no screen to confirm the charge on. Nothing was charged. Tell the user to run it from an interactive terminal.";

export function createToolSpendCheck(opts: {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  /** How long a /me read is reused across tool calls. */
  cacheMs?: number;
  now?: () => number;
}): SpendCheck {
  const cacheMs = opts.cacheMs ?? 15_000;
  const now = opts.now ?? Date.now;
  let cached: { balances: SavedCreditBalances | undefined; at: number } | undefined;
  const balances = async (): Promise<SavedCreditBalances | undefined> => {
    if (cached && now() - cached.at < cacheMs) return cached.balances;
    const read = await fetchSavedCreditBalances({
      baseUrl: opts.baseUrl,
      getToken: opts.getToken,
      fetchImpl: opts.fetchImpl,
    }).catch(() => undefined);
    cached = { balances: read, at: now() };
    return read;
  };
  return async (ctx, tool, signal) => {
    const b = await balances();
    if (!b) return { ok: true }; // unreadable: never block on the gate's own failure
    const allowance = typeof b.remaining_credits_today === "number" ? b.remaining_credits_today : undefined;
    if (allowance === undefined || allowance > 0) return { ok: true }; // still covered by today's free allowance
    const credits =
      (typeof b.bonus_credits === "number" ? b.bonus_credits : 0) +
      (typeof b.premium_credits === "number" ? b.premium_credits : 0);
    if (credits <= 0) return { ok: true }; // nothing to draw: the server's own refusal covers an empty wallet
    const confirm = ctx?.hasUI === true ? ctx.ui?.confirm : undefined;
    if (typeof confirm !== "function") return { ok: false, text: TOOL_SPEND_NO_UI };
    let yes = false;
    try {
      yes =
        (await confirm.call(
          ctx!.ui,
          `Use your credits for ${tool}?`,
          `Today's free allowance is used up. This call will use the credits you bought or were given (${credits.toLocaleString("en-US")} left). Continue?`,
          { signal },
        )) === true;
    } catch {
      yes = false;
    }
    if (!yes) return { ok: false, text: TOOL_SPEND_DECLINED };
    if (signal?.aborted) return { ok: false, text: TOOL_SPEND_CANCELLED };
    return { ok: true };
  };
}
