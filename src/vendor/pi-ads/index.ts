// pi extension entry point (U7). this extension registers only
// lifecycle/UI hooks (session_start, turn_end, session_shutdown). Ad content
// is rendered in the terminal through ctx.ui.setWidget.
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config";
import type { AdsDeps, AdTrigger } from "./api";
import { createBannerRenderer } from "./banner";
import type { AdScreen } from "./screen";
import { renderMeter } from "./meter";
import { isByoModel, isFreePiRequest } from "./byo";
import { BYO_INPUT_ENTRY, byoInputData, latestPairIsPrivate } from "./api";
import { TURN_HEADER, clearRenderedAdToken, createTurnHeaderExtension, currentTurnId, peekRenderedAdToken, setByoRun, startTurn } from "./turn";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT, AD_TOKEN_HEADER, type MeResponse } from "@freepi/shared";

export { createTurnHeaderExtension };
export { createSubagentHeartbeatExtension } from "./meter";
export { BYO_PROVIDER_IDS, freePiRequestScope, isByoModel, isByoProvider, isFreePiRequest } from "./byo";
export { BYO_INPUT_ENTRY, BYO_SUMMARY_ENTRY, latestPairIsPrivate, ownKeyMessageIndexes, privateMessageIndexes } from "./api";

/**
 * Owner decision 2026-11-11: ads are requested only when a person sends a message (plus the launch ad). Set true to bring back
 * 0.6.18's banner refresh on turn_end (per model turn, throttled below), which refreshes a long autonomous run about once a minute.
 */
export const REFRESH_ON_TURN_END = false;
// A turn_end banner refresh is capped at one per BANNER_MIN_REFRESH_MS (measured from the last render, as in 0.6.18).
const BANNER_MIN_REFRESH_MS = 60 * 1000;

export interface CreateAdsExtensionOptions {
  baseUrl: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  sessionId: string;
  /** CLI version, sent as x-client-version on /ads/next. */
  clientVersion?: string;
  fetchImpl?: typeof fetch;
  /** Base64url Gravity context for the /ads/next header; undefined result = header omitted. */
  getGravityContext?: () => string | undefined;
  /** Set only when the user accepted the current consent; enables sending the latest user+assistant text on /ads/next. */
  adContext?: AdsDeps["adContext"];
  isPrivateChat?: AdsDeps["isPrivateChat"];
  /** Mirrors the currently-shown banner ad's click URL to the caller;
   * undefined when no ad is shown. */
  onBannerAd?: (clickUrl: string | undefined) => void;
  /** Forwards each successful GET /me to the CLI allowance cache. */
  onMe?: AdsDeps["onMe"];
  /** A recent GET /me body from startup, if any. The first session_start meter render uses it instead of fetching /me again. */
  initialMe?: () => MeResponse | undefined;
  /**
   * Receives a function that re-polls GET /me and redraws the footer meter now (set at
   * session_start). The CLI calls it right after /login so a new account's credits show at once.
   */
  registerMeterRefresh?: (refresh: () => Promise<void>) => void;
  /**
   * Tool names that use something free-pi serves (server tools, subagents). On a turn whose model is the user's own key, the first
   * call to one of these starts the ad fetch for that turn. Without them, a BYO-only turn never fetches.
   */
  freePiTools?: readonly string[];
  /** Called once per run (a user message, its queued follow-ups and retries) that ran only on the user's own key. Provider id only. */
  onByoTurn?: (provider: string) => void;
}

/** Init function the cli calls with baseUrl + a token getter, decoupled from any credential-store detail. */
/** What a free-pi tool is, in the words of the "ads are on" notice. */
const TOOL_WORDS: Record<string, string> = {
  web_search: "Freepi web search",
  docs_lookup: "Freepi docs lookup",
  look_at_image: "Freepi image reading",
  generate_image: "Freepi image generation",
  subagent: "a Freepi subagent",
  send_message: "a Freepi subagent",
  submit_plan: "a Freepi subagent",
  fusion_plan: "Freepi Fusion",
};
const toolDescription = (name: string): string => TOOL_WORDS[name] ?? "a Freepi tool";

export function createAdsExtension(opts: CreateAdsExtensionOptions): InlineExtension & { toolGate: InlineExtension } {
  const deps: AdsDeps = {
    baseUrl: opts.baseUrl,
    getToken: opts.getToken,
    sessionId: opts.sessionId,
    clientVersion: opts.clientVersion,
    fetchImpl: opts.fetchImpl,
    getGravityContext: opts.getGravityContext,
    adContext: opts.adContext,
    isPrivateChat: opts.isPrivateChat,
    onMe: opts.onMe,
  };
  const config = loadConfig();
  const branchOf = (ctx: ExtensionContext | undefined) => {
    try {
      return (ctx?.sessionManager.getBranch() ?? []) as never[];
    } catch {
      return [];
    }
  };

  let onToolAllowed: ((toolName: string, ctx: ExtensionContext) => void) | undefined;
  return {
    /**
     * Register LAST among the session's extensions. pi stops at the first tool_call handler that blocks, so this one sees only calls
     * that every guard (tool guard, Hive, ...) let through. pi's tool_execution_start fires before the guards, so it cannot be used.
     */
    toolGate: {
      name: "free-pi-ads-tool-gate",
      factory(pi: ExtensionAPI) {
        pi.on("tool_call", (event, ctx) => {
          onToolAllowed?.((event as { toolName: string }).toolName, ctx);
          return undefined;
        });
      },
    },
    name: "free-pi-ads",
    factory(pi: ExtensionAPI) {
      let stopped = false;
      const screen: AdScreen = {};
      const banner = createBannerRenderer({ onBannerAd: opts.onBannerAd, isActive: () => !stopped, screen });
      // Cadence: one /ads/next request per new user message (Gravity: "call this for each user query"), never awaited by the model
      // call. No idle timer, no inline-card request, and (REFRESH_ON_TURN_END off) no refresh during a run. With the flag on, turn_end
      // refreshes at most once a minute and a user-message request restarts that minute. The launch ad is the first message's ad.
      let launchTurnUnused = false;
      let launchToken: string | undefined;
      let launchAt = 0;
      let lastBannerAt = 0;
      let bannerInFlight = false;
      // The current run (from a user message until pi settles: queued follow-ups and retries included) started on the user's own key.
      // `escalated`: it has since used something free-pi serves, so it shows an ad. Counted once, when the run settles.
      let byoRun: { provider: string; escalated: boolean } | undefined;
      const renderBanner = async (ctx: ExtensionContext, trigger: AdTrigger, force = false, prompt?: string, noContext = false): Promise<boolean> => {
        if (stopped) return false;
        if (!force && (bannerInFlight || Date.now() - lastBannerAt < BANNER_MIN_REFRESH_MS)) return false;
        bannerInFlight = true;
        // The response paints only while it still belongs to the turn that asked for it and that turn still shows ads.
        const turn = currentTurnId();
        const isCurrent = () => currentTurnId() === turn && !(byoRun && !byoRun.escalated);
        try {
          return await banner.render(deps, ctx, config, trigger, prompt, { noContext, isCurrent });
        } catch {
          // Most callers do not await this, so a UI that cannot draw the result must not become an unhandled rejection (Node exits on one).
          return false;
        } finally {
          bannerInFlight = false;
          lastBannerAt = Date.now();
        }
      };

      // Every free-pi model request of this session carries the current turn's id. isFreePiRequest() is true only for a request that
      // goes to free-pi's own API (set per request by the CLI's model-runtime wrapper), never from the selected model: a BYO run that
      // sends any request to free-pi (a model switch, Fusion, a retry) becomes an ad run, and our turn id never goes elsewhere.
      pi.on("before_provider_headers", (event, ctx) => {
        if (!isFreePiRequest()) return;
        escalate(ctx, "a Freepi model");
        const id = currentTurnId();
        if (id) event.headers[TURN_HEADER] = id;
        const adToken = peekRenderedAdToken();
        if (adToken) event.headers[AD_TOKEN_HEADER] = adToken;
        // The server keeps each completion's latest user/assistant pair for later ads (and inline ads use it): not when that pair, or
        // the run, is on the user's own key.
        if (byoRun || deps.isPrivateChat?.(ctx) || latestPairIsPrivate(branchOf(ctx))) event.headers[AD_CONTEXT_HEADER] = AD_CONTEXT_OPT_OUT;
      });
      // The run used something free-pi serves: it shows an ad from here. No conversation text is sent as its context.
      // Said once per session: the first time a turn on the user's key brings the ad back, say what brought it.
      let explained = false;
      const escalate = (ctx: ExtensionContext, what: string) => {
        if (!byoRun || byoRun.escalated) return;
        byoRun.escalated = true;
        startTurn();
        void renderBanner(ctx, "user_message", true, undefined, true);
        if (explained) return;
        explained = true;
        try {
          ctx.ui.notify(`Ads are on for this turn: it used ${what}.`, "info");
        } catch {
          // no UI (print mode)
        }
      };

      pi.on("session_start", async (_event, ctx) => {
        stopped = false;
        explained = false;
        startTurn();
        launchAt = Date.now();
        launchToken = await Promise.resolve(deps.getToken()).catch(() => undefined);

        opts.registerMeterRefresh?.(() => renderMeter(deps, ctx));
        const [launchShown] = await Promise.all([renderBanner(ctx, "launch", true), renderMeter(deps, ctx, { me: opts.initialMe?.() })]);
        // The launch ad covers the first message only if an ad actually showed: a 204
        // no-fill or a failed fetch must not spend it, or the whole first turn runs
        // with no ad on screen and no token to send (#64).
        launchTurnUnused = launchShown;
      });

      // A run started by a user message (not a tool-result continuation, which is the same run).
      // The launch ad covers the first message only while it is still that account's and still fresh (a /login after the guest
      // start, or a long wait before the first prompt, means the first message needs its own request).
      // Shorter than both server windows that look for recent ad activity (30 min ABUSE_WINDOW_MINUTES, 20 min ADS_TURN_GRACE_MINUTES),
      // with time left for the run itself.
      const LAUNCH_AD_MAX_AGE_MS = 15 * 60_000;
      const isPrivateTeeModel = (model: { provider?: string } | undefined): boolean =>
        model?.provider === "free-pi-private" || model?.provider === "timp";
      const settleRun = () => {
        if (byoRun && !byoRun.escalated && !isPrivateTeeModel({ provider: byoRun.provider })) opts.onByoTurn?.(byoRun.provider);
        byoRun = undefined;
        setByoRun(false);
      };
      const newMessage = async (ctx: ExtensionContext, prompt: string | undefined, queued: boolean) => {
        const byo = isByoModel(ctx.model);
        const privateTee = isPrivateTeeModel(ctx.model);
        const suppressAds = byo || privateTee;
        // Durable, at input time: this message was sent on the user's own key or private TEE, so it is never ad context,
        // even after a kill and /resume before any reply (api.ts privateMessageIndexes).
        if (suppressAds) pi.appendEntry(BYO_INPUT_ENTRY, { ...byoInputData(prompt ?? ""), provider: ctx.model?.provider });
        if (queued) {
          // A message typed during a run joins that run. On the user's key or private TEE, it fetches nothing;
          // otherwise one ad per user message, as before.
          if (suppressAds || byoRun) return;
        } else {
          settleRun(); // a new run starts only after the previous one is over
        }
        if (!queued && suppressAds) {
          // A run on the user's own key or private TEE: no /ads/next, no banner. The launch ad is spent so the next free-pi message asks for its own.
          byoRun = { provider: ctx.model!.provider, escalated: false };
          setByoRun(true);
          launchTurnUnused = false;
          startTurn(); // drops any ad response still in flight for the previous run
          screen.clearBanner?.();
          screen.clearInline?.();
          return;
        }
        if (launchTurnUnused) {
          launchTurnUnused = false;
          const token = await Promise.resolve(deps.getToken()).catch(() => undefined);
          if (token === launchToken && Date.now() - launchAt < LAUNCH_AD_MAX_AGE_MS) return;
        }
        startTurn();
        // Not awaited: a slow /ads/next (Gravity can take seconds) must not hold up the model call.
        void renderBanner(ctx, "user_message", true, prompt);
      };
      pi.on("before_agent_start", async (event, ctx) => {
        if ((event as { messageType?: string }).messageType !== "user") return;
        await newMessage(ctx, (event as { prompt?: string }).prompt, false);
      });
      // A message typed while a run is active (steer or follow-up) is queued by pi without a new run start; it is still a user message.
      pi.on("input", (event, ctx) => {
        const e = event as { streamingBehavior?: string; source?: string; text?: string };
        if (e.streamingBehavior && e.source !== "extension") return newMessage(ctx, e.text, true).then(() => ({ action: "continue" as const }));
        return { action: "continue" as const };
      });

      // A BYO run becomes an ad run when a free-pi tool or subagent call has passed every guard (the toolGate extension below calls
      // this; it is registered after the guards). The user's prompt is not sent as ad context.
      onToolAllowed = (toolName, ctx) => {
        if (opts.freePiTools?.includes(toolName)) escalate(ctx, toolDescription(toolName));
      };
      // The count-only BYO ping goes out once the run has settled (after pi's retries and compaction, which come after agent_end),
      // and only if nothing free-pi ran in it.
      pi.on("agent_settled", () => settleRun());

      pi.on("turn_end", async (_event, ctx) => {
        // Not awaited: a slow /ads/next (Gravity can take seconds) must not hold up the agent's next step.
        if (REFRESH_ON_TURN_END) void renderBanner(ctx, "turn_end");
        await renderMeter(deps, ctx);
      });

      pi.on("session_shutdown", () => {
        stopped = true;
        clearRenderedAdToken();
      });
    },
  };
}
