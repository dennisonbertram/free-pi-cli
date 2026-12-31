// R4/R6: persistent ad banner above the editor. Refreshed on session start and on each new
// user message (index.ts owns the cadence). Empty slot (204) clears the widget; a failed
// fetch keeps what is on screen — never a stale or half-drawn frame, never anything that
// blocks the chat turn.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Config } from "./config";
import type { AdsDeps, AdTrigger } from "./api";
import { currentTurnId, noteRenderedAd } from "./turn";
import { fetchAdNextResult, fireGravityImpression, postImpression } from "./api";
import type { AdScreen } from "./screen";
import { adWidget } from "./style";

export const BANNER_WIDGET_ID = "freepi-ad";

export interface BannerRendererOptions {
  /** Mirrors the currently-shown banner's click URL to the caller.
   * Called with the ad's click_url after a successful fetch, and with
   * `undefined` when no ad is shown (204). */
  onBannerAd?: (clickUrl: string | undefined) => void;
  /** Checked after the fetch resolves: false (session shut down) skips every side effect. */
  isActive?: () => boolean;
  /** Shared with the inline renderer so no own ad is ever visible beside a Gravity ad. */
  screen?: AdScreen;
}

export interface BannerRenderer {
  /** Fetch + show the banner slot. The widget lays itself out at the width pi renders it at.
   * Resolves true only when an ad was actually put on screen (false on 204 no-fill, fetch
   * failure, or a stale response) — the launch cadence spends its one free first-message
   * fetch only on a shown ad (#64). */
  render(deps: AdsDeps, ctx: ExtensionContext, config: Config, trigger?: AdTrigger, prompt?: string, opts?: { noContext?: boolean; isCurrent?: () => boolean }): Promise<boolean>;
}

/**
 * Per-extension-instance renderer. Tracks the last click_token an impression
 * was posted for so a re-render of the *same* fetched ad (a repaint, not a
 * new /ads/next call) never double-posts — each /ads/next call always mints
 * a fresh click_token server-side, so this dedup only ever suppresses actual
 * repaints, never distinct impressions.
 */
export function createBannerRenderer(opts: BannerRendererOptions = {}): BannerRenderer {
  let lastPostedToken: string | undefined;
  let postingToken: string | undefined;
  const screen = opts.screen ?? {};

  return {
    async render(deps, ctx, config, trigger, prompt, per) {
      // Startup waits for the launch request, so that one is not retried: the first message asks again instead (index.ts).
      const mayRetry = () => trigger !== "launch" && opts.isActive?.() !== false && per?.isCurrent?.() === true;
      const result = await fetchAdNextResult(deps, "banner", trigger, ctx, prompt, per?.noContext, { mayRetry });
      if (opts.isActive && !opts.isActive()) return false;
      // A response for an earlier turn (the user has since moved to a BYO-only turn) is dropped, not painted.
      if (per?.isCurrent && !per.isCurrent()) return false;
      if (result.kind === "error") {
        // A failed fetch is not an authoritative no-fill: keep what is on screen instead of
        // wiping a good banner over one transient error (#27).
        return false;
      }
      if (result.kind === "no-fill") {
        screen.banner = undefined;
        screen.bannerAdId = undefined;
        ctx.ui.setWidget?.(BANNER_WIDGET_ID, undefined);
        opts.onBannerAd?.(undefined);
        return false;
      }
      const ad = result.ad;

      // Gravity's rule: no other ad (of any source) on screen beside a Gravity ad.
      // A banner yields to a visible Gravity inline card; a Gravity banner clears any inline card.
      const isGravity = ad.source === "gravity";
      if (screen.inline === "gravity") {
        screen.banner = undefined;
        ctx.ui.setWidget?.(BANNER_WIDGET_ID, undefined);
        opts.onBannerAd?.(undefined);
        return false;
      }
      if (isGravity && screen.inline) screen.clearInline?.();
      screen.banner = isGravity ? "gravity" : "own";
      screen.bannerAdId = ad.ad_id;
      screen.clearBanner = () => {
        screen.banner = undefined;
        screen.bannerAdId = undefined;
        ctx.ui.setWidget?.(BANNER_WIDGET_ID, undefined);
        opts.onBannerAd?.(undefined);
      };

      // Stamp the token with the turn this ad was fetched for: a widget painted after the
      // turn moved on must not authenticate the new turn with the old turn's ad.
      const fetchedTurn = currentTurnId();
      // A UI without setWidget (print mode, a headless session) cannot show the ad: the
      // guarded calls below no-op there instead of throwing out of a fire-and-forget render.
      const canShow = typeof ctx.ui.setWidget === "function";
      // The ad counts as shown only once the widget actually paints: the ad token and the
      // impression are recorded from that paint, not when setWidget is merely called.
      const onPainted = () => {
        noteRenderedAd(ad.click_token, fetchedTurn);
        if (lastPostedToken === ad.click_token || postingToken === ad.click_token) return;
        postingToken = ad.click_token;
        const impFired = fireGravityImpression(deps, ad);
        void postImpression(deps, ad.ad_id, ad.click_token, impFired).then((ok) => {
          // Remember a posted token only after the server accepted it, so a lost impression
          // can be posted by the next paint instead of being silently dropped.
          if (ok) lastPostedToken = ad.click_token;
          if (postingToken === ad.click_token) postingToken = undefined;
        });
      };
      ctx.ui.setWidget?.(BANNER_WIDGET_ID, adWidget(ad.creative, ad.click_url, config.adMinColumns, onPainted), { placement: "belowEditor" });
      opts.onBannerAd?.(ad.click_url);
      return canShow;
    },
  };
}
