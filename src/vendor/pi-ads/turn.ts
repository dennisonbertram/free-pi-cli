// One ad request per user message. A fresh random id names each user message (its "turn"); the same id rides on that turn's
// /ads/next call and on every completion request the turn makes (tool-call follow-ups, subagents), as x-turn-id.
// Module state, not per-extension: subagent sessions run in this process and must report their parent's current turn.
import { isFreePiRequest } from "./byo";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT, AD_TOKEN_HEADER } from "@freepi/shared";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

export const TURN_HEADER = "x-turn-id";
let current: string | undefined;
/** The current run started on the user's own key. Its free-pi requests (subagents, a mid-run switch) carry x-ad-context: none. */
let byoRun = false;

/**
 * click_token of the ad rendered for one turn, stamped with that turn's id (#1931, #64).
 * It rides on EVERY free-pi completion of the turn — not once, as before: one user message is
 * dozens of provider requests (one per tool step), and a single-use token left requests 2..N
 * tokenless, which the server reads as "device is not viewing ads" and pauses the account.
 * The server dedups by x-turn-id, which already rides on every completion. Cleared when the
 * turn changes (startTurn) or the session ends, so a token can never leak into a later turn,
 * a BYO escalation, or a resumed session under a different account.
 */
let renderedAd: { token: string; turnId: string | undefined } | undefined;
/** Record a painted ad. `turnId` is the turn the ad was fetched for (defaults to the current one);
 * a widget painted late, after the turn moved on, stamps the old turn and is ignored. */
export const noteRenderedAd = (clickToken: string, turnId: string | undefined = current): void => void (renderedAd = { token: clickToken, turnId });

/** The token to send on this request: the current turn's rendered ad, if it belongs to this turn.
 * Both the main and subagent header hooks call this; peeking (not taking) is the point. */
export function peekRenderedAdToken(): string | undefined {
  return current !== undefined && renderedAd?.turnId === current ? renderedAd.token : undefined;
}

/** Forget the rendered ad (session shutdown). */
export function clearRenderedAdToken(): void {
  renderedAd = undefined;
}

export function startTurn(): string {
  current = crypto.randomUUID();
  renderedAd = undefined;
  return current;
}
export const currentTurnId = (): string | undefined => current;
export const setByoRun = (on: boolean): void => void (byoRun = on);
export const isByoRun = (): boolean => byoRun;

/** Adds x-turn-id to every free-pi model request of the session it is registered in. Register it in subagent sessions too. */
export function createTurnHeaderExtension(): InlineExtension {
  return {
    name: "free-pi-turn-header",
    factory(pi: ExtensionAPI) {
      pi.on("before_provider_headers", (event) => {
        if (!isFreePiRequest()) return;
        if (current) event.headers[TURN_HEADER] = current;
        const adToken = peekRenderedAdToken();
        if (adToken) event.headers[AD_TOKEN_HEADER] = adToken;
        // A subagent's task is written by a lead that may be on the user's own key: the server keeps nothing of it for ads.
        if (byoRun) event.headers[AD_CONTEXT_HEADER] = AD_CONTEXT_OPT_OUT;
      });
    },
  };
}
