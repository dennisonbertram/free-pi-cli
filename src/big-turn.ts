// Warn before one message on a premium model would spend a large share of the user's premium credits (a long session switched to a
// premium model resends the whole context at that model's price), and warn after any model switch when the first message resends a
// long conversation: premium models get the same Send / Start fresh / Cancel question even under the share threshold, free models a
// one-line notice. Never blocks. Credits are whole integers; the rates come from /client-version (server-computed), the balance from /me.
import { accessNow } from "./model-picker";
import type { CatalogModel } from "./provider";
import { isUnconfirmedFreeUnlimited } from "./saved-credits";

/** A turn estimated above this share of the premium balance is asked about first. */
export const BIG_TURN_PERCENT = 10;
/** Any single turn estimated at or above this many credits ($0.25 at 10k cr/$) also asks, even on a large balance. */
export const BIG_TURN_MIN_CREDITS = 2_500;
/** Minimum context size before offering "Compact with free model first". */
export const COMPACT_OFFER_MIN_TOKENS = 20_000;
/** Below this context size a model switch is never mentioned — the resend is small. */
export const SWITCH_MIN_TOKENS = 20_000;
/** Prompt context thresholds where a once-per-threshold warning explains why long sessions use more credits per turn. */
export const LONG_SESSION_THRESHOLDS = [150_000, 300_000, 500_000] as const;
/** Output is small next to a long context; counted as this many tokens. */
const EXPECTED_OUTPUT_TOKENS = 1_000;

export const COMPACT = "Compact with free model first";
export const SEND = "Send it";
export const FRESH = "Start fresh with /new";
export const CANCEL = "Cancel";
export type BigTurnChoice = "send" | "compact" | "fresh" | "cancel";

const PER_M = 1_000_000;

/** One turn's cost in credits x 1,000,000 (input and expected output tokens x per-million rates): an exact integer, no rounding yet. */
function turnMicroCredits(inputTokens: number, rates: { input: number; output: number }): number {
  return Math.max(0, Math.ceil(inputTokens)) * rates.input + EXPECTED_OUTPUT_TOKENS * rates.output;
}

/** Credits for one turn at the model's per-million-token rates, rounded up once at the end. */
export function estimateTurnCredits(inputTokens: number, rates: { input: number; output: number }): number {
  return Math.ceil(turnMicroCredits(inputTokens, rates) / PER_M);
}

/** Over the percentage threshold OR at/above the absolute credit floor. A zero balance never asks: the server refuses with its own message. */
export function isBigTurn(inputTokens: number, rates: { input: number; output: number }, balance: number): boolean {
  if (balance <= 0) return false;
  const mc = turnMicroCredits(inputTokens, rates);
  return mc * 100 > balance * BIG_TURN_PERCENT * PER_M || mc >= BIG_TURN_MIN_CREDITS * PER_M;
}

export interface BigTurnGuard {
  /** Gives the guard the interactive mode, which can start a new session. */
  attach(mode: { handleClearCommand?: () => Promise<void> }): void;
  /** Resolves "send" when nothing needs asking. */
  check(args: {
    model: { provider?: string; id?: string } | undefined;
    sessionId: string;
    inputTokens: number;
    canCompact?: boolean;
    select: (title: string, options: string[]) => Promise<string | undefined>;
    /** Shown once per (session, model) when a free model resends a long conversation after a switch. */
    notify?: (message: string, level?: "info" | "warning") => void;
  }): Promise<BigTurnChoice>;
  /** Clears the long-session threshold watermark for a session (e.g. after /compact). */
  resetLongContext?(sessionId: string): void;
  startFresh(): Promise<void>;
}

export function createBigTurnGuard(opts: {
  providerName: string;
  models: () => CatalogModel[];
  getBalance: () => Promise<number | undefined>;
  /** True while the model list is the saved copy: a free_unlimited label is then unconfirmed (#62). */
  listIsSaved?: () => boolean;
}): BigTurnGuard {
  let mode: { handleClearCommand?: () => Promise<void> } | undefined;
  // Once per conversation and model, unless a later turn is at least twice as large as the one asked about.
  const asked = new Map<string, number>();
  // The model of the last message the guard let through, per session: a different current model means the first send resends the
  // whole conversation. A declined or fresh start never updates it — the switch has not happened yet.
  const lastSentModel = new Map<string, string>();
  // Free models got the switch notice already (a notice has no "twice as large" rule: it is once per session and model).
  const notified = new Set<string>();
  // Highest long-session token threshold already warned about per session.
  const warnedLongThreshold = new Map<string, number>();

  const highestLongThreshold = (inputTokens: number): number | undefined => {
    let matched: number | undefined;
    for (const threshold of LONG_SESSION_THRESHOLDS) {
      if (inputTokens >= threshold) matched = threshold;
    }
    return matched;
  };

  return {
    attach: (m) => {
      mode = m;
    },
    resetLongContext(sessionId) {
      warnedLongThreshold.delete(sessionId);
    },
    async startFresh() {
      await mode?.handleClearCommand?.();
    },
    async check({ model, sessionId, inputTokens, canCompact, select, notify }) {
      if (!model?.id || model.provider !== opts.providerName) return "send"; // a model on the user's own key is not billed in credits
      const modelId = model.id;
      const afterSwitch = lastSentModel.get(sessionId) !== undefined && lastSentModel.get(sessionId) !== modelId;
      const entry = opts.models().find((m) => m.id === modelId);
      let listIsSaved = false;
      try {
        listIsSaved = opts.listIsSaved?.() === true;
      } catch {
        // keep false
      }
      // An unconfirmed free_unlimited row (#62) is treated like a free model for the warnings below.
      const access = entry && accessNow(entry);
      const unconfirmedUnlimited = access === "free_unlimited" && isUnconfirmedFreeUnlimited({ ...entry!, access }, listIsSaved);
      const maybeWarnLongSession = () => {
        if (!entry || (access === "free_unlimited" && !unconfirmedUnlimited)) return;
        const threshold = highestLongThreshold(inputTokens);
        if (threshold === undefined) return;
        if (threshold <= (warnedLongThreshold.get(sessionId) ?? 0)) return;
        warnedLongThreshold.set(sessionId, threshold);
        const k = Math.round(inputTokens / 1_000).toLocaleString("en-US");
        notify?.(
          `Long session (about ${k}k tokens): each turn resends the full conversation history, which uses more credits per turn. Run /compact to summarize history or /new to start fresh.`,
          "warning",
        );
      };
      const send = (): "send" => {
        lastSentModel.set(sessionId, modelId);
        return "send";
      };
      const key = `${sessionId}\0${modelId}`;
      if (entry?.tier === "premium" && entry.input_credits_per_mtok !== undefined && entry.output_credits_per_mtok !== undefined) {
        const rates = { input: entry.input_credits_per_mtok, output: entry.output_credits_per_mtok };
        const estimate = estimateTurnCredits(inputTokens, rates);
        const before = asked.get(key);
        if (before !== undefined && estimate < before * 2) {
          maybeWarnLongSession();
          return send();
        }
        const balance = (await opts.getBalance()) ?? 0;
        const overShare = isBigTurn(inputTokens, rates, balance);
        // After a switch the whole conversation is resent at the premium price: ask once over SWITCH_MIN_TOKENS even when the
        // estimate stays under the share rule. The switch title wins when both fire — it explains the cause.
        const switchResend = afterSwitch && inputTokens >= SWITCH_MIN_TOKENS && balance > 0;
        if (!overShare && !switchResend) {
          maybeWarnLongSession();
          return send();
        }
        const offerCompact = canCompact === true && inputTokens >= COMPACT_OFFER_MIN_TOKENS;
        const answer = await select(
          switchResend
            ? `You switched to ${entry.display_name ?? entry.name}. This first message reloads the prompt cache and sends the whole conversation again: about ${estimate.toLocaleString("en-US")} credits. Send it?`
            : `This message will use about ${estimate.toLocaleString("en-US")} credits (${Math.round((estimate * 100) / balance)}% of your premium balance). Send it?`,
          offerCompact ? [COMPACT, SEND, FRESH, CANCEL] : [SEND, FRESH, CANCEL],
        );
        if (answer === COMPACT) return "compact"; // the compact path re-runs check on the next send, with the smaller context
        if (answer !== SEND) return answer === FRESH ? "fresh" : "cancel"; // a Cancel asks again on the next send
        asked.set(key, estimate);
        maybeWarnLongSession();
        return send();
      }
      // A free model after a switch also resends the conversation — worth a one-line notice, not a question. Confirmed
      // free_unlimited and anything else: nothing (they cost the user nothing).
      if (entry && (entry.access === "free" || unconfirmedUnlimited) && afterSwitch && inputTokens >= SWITCH_MIN_TOKENS && !notified.has(key)) {
        notified.add(key);
        const n = (Math.round(inputTokens / 1_000) * 1_000).toLocaleString("en-US");
        notify?.(`You switched to ${entry.display_name ?? entry.name}. This first message reloads the prompt cache and sends the whole conversation again (about ${n} tokens), so it uses more of today's credits than usual. /new starts fresh.`, "info");
      } else {
        maybeWarnLongSession();
      }
      return send();
    },
  };
}

/** Rough input size when pi has no estimate (right after a compaction): characters / 4. */
export function roughTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** premium_credits from /me, or undefined when unreadable (never blocks a send). */
export async function fetchPremiumBalance(opts: { baseUrl: string; getToken: () => string | Promise<string>; fetchImpl?: typeof fetch }): Promise<number | undefined> {
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl}/me`, { headers: { Authorization: `Bearer ${await opts.getToken()}` }, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return undefined;
    const me = (await res.json()) as { premium_credits?: unknown };
    return typeof me.premium_credits === "number" ? me.premium_credits : undefined;
  } catch {
    return undefined;
  }
}
