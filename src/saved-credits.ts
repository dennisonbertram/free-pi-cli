// Ask before a message would spend the user's saved credits — the bought-or-given wallet — in the two cases the server
// would draw on it silently: the wall (a `free` model with the day's allowance used up and bonus credits left) and
// premium (a `premium_only` model, billed even with allowance left). `ask` is the default; strict
// `{"spendBonusCredits": true}` in ~/.free-pi/config.json is `auto` (cli-config.ts). Any failure — the /me read, the
// select, an exception in the caller — sends without asking: this guard never blocks a turn because of its own failure.
import { accessNow } from "./model-picker";
import { DEFENSE_PROVIDER_NAME, PRIVATE_PROVIDER_NAME, type CatalogModel } from "./provider";
import { ULTRAFAST_CATALOG_ID, ULTRAFAST_LEGACY_PICKER_ID, ULTRAFAST_PICKER_ID } from "./ultrafast";

export type SpendMode = "ask" | "auto";

export const USE_THEM = "Use them";
export const BUY_MORE_CREDITS = "Buy more Premium credits";
export const NOT_NOW = "Not now";
export const ALWAYS_USE_THEM = "Always use them (don't ask again)";
export const SAVED_CREDITS_OPTIONS: string[] = [USE_THEM, BUY_MORE_CREDITS, NOT_NOW, ALWAYS_USE_THEM];

export const AUTO_NOTIFY = "Saved credits will be used without asking. /spend-bonus-credits ask turns the question back on.";
export const AUTO_SAVE_FAILED_NOTIFY = "Could not save that setting, so you will be asked again next time.";
export const NOT_SENT_NOTIFY = "Not sent. Your credits are untouched and your message is back in the editor.";
export const SPEND_BONUS_DESCRIPTION = "Ask before a message uses credits you bought or were given, or use them automatically.";

/** The /me balances the rule reads; each field is independently optional — a missing or non-number value counts as 0 for its case only. */
export interface SavedCreditBalances {
  remaining_credits_today?: number;
  bonus_credits?: number;
  premium_credits?: number;
}

/**
 * Which saved-credit balance one message on this model would draw: premium credits for a premium_only model, bonus
 * credits for a free model once the day's allowance is spent, else 0 = do not ask. A case whose fields are missing or
 * not numbers is 0 — the ask needs the balance it would draw on, nothing else. Callers never ask on a balance
 * <= 0 — the server's own refusal message covers an empty wallet.
 */
export function savedCreditsAtStake(access: string | undefined, balances: SavedCreditBalances): number {
  if (access === "premium_only") return typeof balances.premium_credits === "number" ? balances.premium_credits : 0;
  if (access === "free") {
    if (typeof balances.remaining_credits_today !== "number" || typeof balances.bonus_credits !== "number") return 0;
    return balances.remaining_credits_today <= 0 ? balances.bonus_credits : 0;
  }
  return 0; // free_unlimited, absent, or an access value this CLI does not know
}

/**
 * Whether a catalog row's `free_unlimited` label is unconfirmed: the list is the saved (up to 24h
 * old) copy, or the row itself contradicts the label (premium tier, per-token rates, a non-zero
 * usage multiplier). #62 showed a model labeled free_unlimited still drew from the daily
 * allowance, so an unconfirmed label is treated like a saved `free` row: ask before paid use.
 */
export function isUnconfirmedFreeUnlimited(
  entry:
    | Pick<CatalogModel, "access" | "tier" | "input_credits_per_mtok" | "output_credits_per_mtok" | "usage_x">
    | undefined,
  listIsSaved: boolean,
): boolean {
  if (entry?.access !== "free_unlimited") return false;
  if (listIsSaved) return true;
  if (entry.tier === "premium") return true;
  if (entry.input_credits_per_mtok !== undefined || entry.output_credits_per_mtok !== undefined) return true;
  const usageX = entry.usage_x;
  if (typeof usageX === "string" && usageX.trim() !== "" && Number(usageX) > 0) return true;
  return false;
}

export interface SavedCreditsCheck {
  decision: "send" | "cancel" | "buy";
  /** "Always use them" was picked: the write outcome (false = the save failed). Absent otherwise. */
  savedAlways?: boolean;
}

export interface SavedCreditsGuard {
  /** Resolves send/cancel; runs the select only when the message would draw saved credits. */
  check(args: {
    model: { provider?: string; id?: string } | undefined;
    select: (title: string, options: string[]) => Promise<string | undefined>;
  }): Promise<SavedCreditsCheck>;
  /** Counts a yes given elsewhere (the busy-free-models offer) as this process's "Use them" for `access`. */
  accept(access: "free" | "premium_only"): void;
  /** Clears this process's "Use them" answer; /spend-bonus-credits ask calls it. */
  reset(): void;
  /** The persisted mode, read each call so a config change takes effect at once. Unreadable = ask. */
  mode(): SpendMode;
  /** Persists the mode (the config's spendBonusCredits); false on a write failure. */
  setMode(mode: SpendMode): boolean;
}

export function createSavedCreditsGuard(opts: {
  providerName: string;
  models: () => CatalogModel[];
  getBalances: () => Promise<SavedCreditBalances | undefined>;
  readMode: () => SpendMode;
  /** True while the model list is the saved one: a `free` model may have turned premium, so prices are unconfirmed. */
  listIsSaved?: () => boolean;
  setAuto: (auto: boolean) => boolean;
}): SavedCreditsGuard {
  // "Use them" covers only the case it was asked about ("free" wall or "premium_only") until the process exits: a yes to
  // spending gifted credit at the wall is not a yes to spending premium credits.
  const accepted = new Set<string>();
  const send: SavedCreditsCheck = { decision: "send" };
  return {
    async check({ model, select }) {
      // A model on the user's own key is not billed in credits; free-pi-defense and free-pi-private bill the same wallets.
      if (!model?.id || (model.provider !== opts.providerName && model.provider !== DEFENSE_PROVIDER_NAME && model.provider !== PRIVATE_PROVIDER_NAME)) return send;
      // The ultrafast picker ids are virtual aliases of one catalog row (ultrafast.ts); ask on that row's access.
      const catalogId = model.id === ULTRAFAST_PICKER_ID || model.id === ULTRAFAST_LEGACY_PICKER_ID ? ULTRAFAST_CATALOG_ID : model.id;
      const entry = opts.models().find((m) => m.id === catalogId);
      const access = entry && accessNow(entry);
      if (!entry) return send;
      let savedListOnDisk = false;
      try {
        savedListOnDisk = opts.listIsSaved?.() === true;
      } catch {
        // keep false
      }
      // A free_unlimited row from a saved list, or one whose own fields contradict the label, is not
      // trusted as unlimited (#62): ask like a saved free row before it may spend paid credits.
      const unconfirmedUnlimited = isUnconfirmedFreeUnlimited({ ...entry, access }, savedListOnDisk);
      if (access === "free_unlimited" && !unconfirmedUnlimited) return send;
      if (access !== "free" && access !== "premium_only" && access !== "free_unlimited") return send;
      const savedList = unconfirmedUnlimited || (access === "free" && savedListOnDisk);
      // The saved-list question is about premium credits, not the free wall's bonus credits: its own yes.
      const askKey = savedList ? "saved_free" : access;
      if (accepted.has(askKey)) return send;
      let mode: SpendMode = "ask"; // an unreadable config means ask
      try {
        mode = opts.readMode();
      } catch {
        // keep ask
      }
      if (mode === "auto") return send;
      let balances: SavedCreditBalances | undefined;
      try {
        balances = await opts.getBalances();
      } catch {
        return send; // a balance read that fails never blocks a turn
      }
      const atStake = !balances ? 0 : savedList ? savedCreditsAtStake("premium_only", balances) : savedCreditsAtStake(access, balances);
      if (atStake <= 0) return send;
      const left = atStake.toLocaleString("en-US");
      const title = savedList
        ? `We couldn't confirm current prices. This message may use your Premium credits (${left} Premium credits left). Use them?`
        : access === "free"
          ? `Today's free credits are used up. This message will use your saved credits (${left} saved credits left). Use them?`
          : `${entry.display_name ?? entry.name} requires Premium credits (you have ${left} Premium credits left; daily free credits don't apply). Use them?`;
      const answer = await select(title, SAVED_CREDITS_OPTIONS);
      if (answer === USE_THEM) {
        accepted.add(askKey);
        return { decision: "send" };
      }
      if (answer === BUY_MORE_CREDITS) {
        return { decision: "buy" };
      }
      if (answer === ALWAYS_USE_THEM) {
        let saved = false;
        try {
          saved = opts.setAuto(true) === true;
        } catch {
          // reported to the caller as savedAlways: false
        }
        // accepted stays unset: the saved `auto` mode — read on every message — is what skips the question now, so
        // another terminal switching the config back to `ask` takes effect at once.
        return { decision: "send", savedAlways: saved };
      }
      // "Not now", Esc, or a dismissed dialog: do not send; the next submit asks again.
      return { decision: "cancel" };
    },
    accept: (access) => void accepted.add(access),
    reset() {
      accepted.clear();
    },
    mode: () => {
      try {
        return opts.readMode();
      } catch {
        return "ask";
      }
    },
    setMode: (mode) => opts.setAuto(mode === "auto"),
  };
}

/** The balances from one GET /me — each field kept only when it is a number — or undefined on any failure: never blocks a send. */
export async function fetchSavedCreditBalances(opts: {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
}): Promise<SavedCreditBalances | undefined> {
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl}/me`, {
      headers: { Authorization: `Bearer ${await opts.getToken()}` },
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return undefined;
    const me = (await res.json()) as { remaining_credits_today?: unknown; bonus_credits?: unknown; premium_credits?: unknown } | null;
    if (me === null || typeof me !== "object") return undefined;
    const balances: SavedCreditBalances = {};
    if (typeof me.remaining_credits_today === "number") balances.remaining_credits_today = me.remaining_credits_today;
    if (typeof me.bonus_credits === "number") balances.bonus_credits = me.bonus_credits;
    if (typeof me.premium_credits === "number") balances.premium_credits = me.premium_credits;
    return balances;
  } catch {
    return undefined;
  }
}
