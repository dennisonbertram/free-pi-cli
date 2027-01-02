// R4: inline ad card after every `adInlineTurnFrequency`-th assistant turn
// (default 5), shown for exactly one turn, then cleared. Driven entirely
// from turn_end (see index.ts) — no turn_start hook needed: the card set at
// turn N's turn_end is cleared at the *next* turn_end before that turn's own
// cadence check runs, which is "visible for one turn" without adding a
// second hook to the extension's registered surface.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Config } from "./config";
import type { AdsDeps } from "./api";
import { currentTurnId, noteRenderedAd } from "./turn";
import { fetchAdNextResult, fireGravityImpression, postImpression } from "./api";
import type { AdScreen } from "./screen";
import { adWidget } from "./style";

export const INLINE_WIDGET_ID = "freepi-ad-inline";

export interface InlineRenderer {
  onTurnEnd(deps: AdsDeps, ctx: ExtensionContext, config: Config): Promise<void>;
  /** Reset turn count / visibility — called on session_start so a /new or /resume starts cadence fresh. */
  reset(ctx: ExtensionContext): void;
}

export function createInlineRenderer(screen: AdScreen = {}): InlineRenderer {
  let turnCount = 0;
  let inlineVisible = false;
  let lastPostedToken: string | undefined;
  let postingToken: string | undefined;

  const clearInline = (ctx: ExtensionContext) => {
    if (inlineVisible) ctx.ui.setWidget?.(INLINE_WIDGET_ID, undefined);
    inlineVisible = false;
    screen.inline = undefined;
  };

  return {
    async onTurnEnd(deps, ctx, config) {
      turnCount += 1;

      clearInline(ctx);

      if (turnCount % config.adInlineTurnFrequency !== 0) return;
      // A Gravity banner is on screen: no other ad (of any source) may appear beside it.
      if (screen.banner === "gravity") return;

      const result = await fetchAdNextResult(deps, "inline", undefined, ctx);
      if (result.kind !== "ad") return;
      const ad = result.ad;
      const isGravity = ad.source === "gravity";
      // The banner may have turned into a Gravity ad while this fetch was in flight.
      if ((screen as AdScreen).banner === "gravity") return;
      // Never show the same ad twice (the server can serve one creative, e.g. Earn, to both slots).
      if (!isGravity && screen.banner && screen.bannerAdId === ad.ad_id) return;
      if (isGravity && screen.banner) screen.clearBanner?.();

      const fetchedTurn = currentTurnId();
      // As with the banner, the token and impression are recorded only once the widget paints.
      const onPainted = () => {
        noteRenderedAd(ad.click_token, fetchedTurn);
        if (lastPostedToken === ad.click_token || postingToken === ad.click_token) return;
        postingToken = ad.click_token;
        const impFired = fireGravityImpression(deps, ad);
        void postImpression(deps, ad.ad_id, ad.click_token, impFired).then((ok) => {
          if (ok) lastPostedToken = ad.click_token;
          if (postingToken === ad.click_token) postingToken = undefined;
        });
      };
      ctx.ui.setWidget?.(INLINE_WIDGET_ID, adWidget(ad.creative, ad.click_url, config.adMinColumns, onPainted), { placement: "belowEditor" });
      inlineVisible = true;
      screen.inline = isGravity ? "gravity" : "own";
      screen.clearInline = () => clearInline(ctx);
    },

    reset(ctx) {
      turnCount = 0;
      clearInline(ctx);
    },
  };
}
