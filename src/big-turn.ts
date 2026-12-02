// Warn before one message on a premium model would spend a large share of the user's premium credits (a long session switched to a
// premium model resends the whole context at that model's price). Asks Send / Start fresh / Cancel; never blocks. Credits are whole
// integers; the rates come from /client-version (server-computed), the balance from /me.
import type { CatalogModel } from "./provider";

/** A turn estimated above this share of the premium balance is asked about first. */
export const BIG_TURN_PERCENT = 25;
/** Output is small next to a long context; counted as this many tokens. */
const EXPECTED_OUTPUT_TOKENS = 1_000;

export const SEND = "Send it";
export const FRESH = "Start fresh with /new";
export const CANCEL = "Cancel";
export type BigTurnChoice = "send" | "fresh" | "cancel";

const PER_M = 1_000_000;

/** One turn's cost in credits x 1,000,000 (input and expected output tokens x per-million rates): an exact integer, no rounding yet. */
function turnMicroCredits(inputTokens: number, rates: { input: number; output: number }): number {
  return Math.max(0, Math.ceil(inputTokens)) * rates.input + EXPECTED_OUTPUT_TOKENS * rates.output;
}

/** Credits for one turn at the model's per-million-token rates, rounded up once at the end. */
export function estimateTurnCredits(inputTokens: number, rates: { input: number; output: number }): number {
  return Math.ceil(turnMicroCredits(inputTokens, rates) / PER_M);
}

/** Over the threshold, compared exactly (before display rounding). A zero balance never asks: the server refuses with its own message. */
export function isBigTurn(inputTokens: number, rates: { input: number; output: number }, balance: number): boolean {
  return balance > 0 && turnMicroCredits(inputTokens, rates) * 100 > balance * BIG_TURN_PERCENT * PER_M;
}

export interface BigTurnGuard {
  /** Gives the guard the interactive mode, which can start a new session. */
  attach(mode: { handleClearCommand?: () => Promise<void> }): void;
  /** Resolves "send" when nothing needs asking. */
  check(args: {
    model: { provider?: string; id?: string } | undefined;
    sessionId: string;
    inputTokens: number;
    select: (title: string, options: string[]) => Promise<string | undefined>;
  }): Promise<BigTurnChoice>;
  startFresh(): Promise<void>;
}

export function createBigTurnGuard(opts: { providerName: string; models: () => CatalogModel[]; getBalance: () => Promise<number | undefined> }): BigTurnGuard {
  let mode: { handleClearCommand?: () => Promise<void> } | undefined;
  // Once per conversation and model, unless a later turn is at least twice as large as the one asked about.
  const asked = new Map<string, number>();
  return {
    attach: (m) => {
      mode = m;
    },
    async startFresh() {
      await mode?.handleClearCommand?.();
    },
    async check({ model, sessionId, inputTokens, select }) {
      if (!model?.id || model.provider !== opts.providerName) return "send"; // a model on the user's own key is not billed in credits
      const entry = opts.models().find((m) => m.id === model.id);
      if (entry?.tier !== "premium" || entry.input_credits_per_mtok === undefined || entry.output_credits_per_mtok === undefined) return "send";
      const rates = { input: entry.input_credits_per_mtok, output: entry.output_credits_per_mtok };
      const estimate = estimateTurnCredits(inputTokens, rates);
      const key = `${sessionId}\0${model.id}`;
      const before = asked.get(key);
      if (before !== undefined && estimate < before * 2) return "send";
      const balance = await opts.getBalance();
      if (balance === undefined || !isBigTurn(inputTokens, rates, balance)) return "send";
      const pct = Math.round((estimate * 100) / balance);
      const answer = await select(
        `This message will use about ${estimate.toLocaleString("en-US")} credits (${pct}% of your premium balance). Send it?`,
        [SEND, FRESH, CANCEL],
      );
      if (answer !== SEND) return answer === FRESH ? "fresh" : "cancel"; // a Cancel asks again on the next send
      asked.set(key, estimate);
      return "send";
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
