import { z } from "zod";

// ---- POST /v1/chat/completions ----
// OpenAI-compatible chat completion request. Permissive passthrough so
// client-supplied fields we don't police (tools, tool_choice, etc.) survive
// to the upstream forward.

export const ChatMessageSchema = z
  .object({
    role: z.string(),
    content: z.unknown().optional(),
  })
  .passthrough();

export const ChatCompletionRequestSchema = z
  .object({
    model: z.string().optional(),
    messages: z.array(ChatMessageSchema).min(1),
    stream: z.boolean().optional(),
    max_tokens: z.number().optional(),
    temperature: z.number().optional(),
    tools: z.array(z.unknown()).optional(),
  })
  .passthrough();

export type ChatCompletionRequest = z.infer<typeof ChatCompletionRequestSchema>;

// ---- Auth: GitHub device flow ----

/** POST /auth/github/device request. Everything optional: old clients send `{}` or no body at all. */
export const GithubDeviceRequestSchema = z.object({
  /**
   * Opt-in to the poll secret (#1209). A client that can echo one back on /auth/token sends
   * `{"poll_secret": true}` here; the server then issues a secret at start, stores only its
   * hash on the session, and refuses any poll without it for that session's lifetime. Without
   * the opt-in the session gets no secret and polls by session id alone.
   */
  poll_secret: z.literal(true).optional(),
});
export type GithubDeviceRequest = z.infer<typeof GithubDeviceRequestSchema>;

export const GithubDeviceResponseSchema = z.object({
  session_id: z.string(),
  user_code: z.string(),
  verification_uri: z.string(),
  interval: z.number(),
  /** Seconds until the GitHub device code expires. Optional so older servers still parse. */
  expires_in: z.number().optional(),
  /** GitHub's prefilled URL (or the server's synthesis). Optional so older servers still parse. */
  verification_uri_complete: z.string().optional(),
  /** CLI-only secret /auth/token wants echoed back (the session id alone appears in telemetry). Present only when the client opted in at start; absent on older servers. */
  poll_secret: z.string().optional(),
});
export type GithubDeviceResponse = z.infer<typeof GithubDeviceResponseSchema>;

/**
 * Optional, untrusted device report from the CLI (IANA timezone and locale). Typed `unknown` on
 * purpose: the server validates each value itself and treats a bad one as absent, never a 400.
 */
export const DeviceReportShape = { timezone: z.unknown().optional(), locale: z.unknown().optional() };

export const AuthTokenRequestSchema = z.object({
  session_id: z.string().uuid(),
  /** Device-flow poll secret from /auth/github/device. Required when the session opted in at start; sessions without a stored hash (old clients) still poll by id alone (#1209). */
  poll_secret: z.string().optional(),
  ...DeviceReportShape,
});
export type AuthTokenRequest = z.infer<typeof AuthTokenRequestSchema>;

export const AuthTokenPendingSchema = z.object({
  status: z.literal("pending"),
  /** Seconds to wait before the next poll. Present only when GitHub said slow_down. */
  retry_after: z.number().optional(),
  /** Web connect only, and only while sign-in experiments are on: the /connect page has loaded in a browser. */
  opened: z.boolean().optional(),
});
export const AuthTokenIssuedSchema = z.object({
  token: z.string(),
  /** Present only when this sign-in paid the one-time guest GitHub bonus. */
  guest_bonus_credits_granted: z.number().int().optional(),
});
export const AuthTokenConsentRequiredSchema = z.object({
  code: z.literal("consent_required"),
  message: z.string(),
});

export const AuthTokenResponseSchema = z.union([
  AuthTokenPendingSchema,
  AuthTokenIssuedSchema,
  AuthTokenConsentRequiredSchema,
]);
export type AuthTokenResponse = z.infer<typeof AuthTokenResponseSchema>;

export const AuthConsentRequestSchema = z.object({
  session_id: z.string().uuid(),
  consent_version: z.string().min(1).max(32),
  /** Campaign/channel (`?src=` / `--src`). Invalid values are dropped at the handler, not here. */
  signup_src: z.string().optional(),
  /** Personal or ambassador code (`?ref=` / `--ref`). Invalid values are dropped at the handler. */
  referral_code: z.string().optional(),
});
export type AuthConsentRequest = z.infer<typeof AuthConsentRequestSchema>;

/** POST /auth/consent: the consent is recorded. */
export const AuthConsentResponseSchema = z.object({ ok: z.literal(true) });
export type AuthConsentResponse = z.infer<typeof AuthConsentResponseSchema>;

/** POST /me/consent: the signed-in account's consent is recorded. */
export const MeConsentResponseSchema = z.object({ ok: z.literal(true) });
export type MeConsentResponse = z.infer<typeof MeConsentResponseSchema>;

// ---- POST /auth/connect/start (web "Connect this terminal" sign-in) ----

export const ConnectStartRequestSchema = z.object({
  consent_version: z.string().min(1).max(32),
  signup_src: z.string().optional(),
  referral_code: z.string().optional(),
  /** Coarse, display-only: shown on the approval page so the user can recognise the request. */
  client: z.object({ os: z.string().max(64).optional(), cli_version: z.string().max(64).optional() }).optional(),
});
export type ConnectStartRequest = z.infer<typeof ConnectStartRequestSchema>;

/** Sign-in experiment arms. Absent (old server, experiments off) means control for the CLI. */
export const SigninExperimentsSchema = z.object({
  signin_copy: z.enum(["control", "steps"]).optional(),
  signin_nudge: z.enum(["control", "help"]).optional(),
});
export type SigninExperiments = z.infer<typeof SigninExperimentsSchema>;

export const ConnectStartResponseSchema = z.object({
  session_id: z.string().uuid(),
  /** CLI-only secret that /auth/connect/poll requires together with session_id. */
  poll_secret: z.string(),
  /** High-entropy one-time secret; it is already inside connect_url. */
  token: z.string(),
  /** Short human code, shown in the terminal and on the web page (anti-phishing). */
  confirm_code: z.string(),
  connect_url: z.string(),
  expires_in: z.number(),
  interval: z.number(),
  experiments: SigninExperimentsSchema.optional(),
});
export type ConnectStartResponse = z.infer<typeof ConnectStartResponseSchema>;

// ---- POST /auth/guest ----

export const GuestStartRequestSchema = z.object({
  consent_version: z.string().min(1).max(32),
  signup_src: z.string().optional(),
  referral_code: z.string().optional(),
  /** Optional CLI self-report, stored with the guest session to explain bursts. Not trusted. */
  client: z.object({ os: z.string().max(64).optional(), cli_version: z.string().max(64).optional() }).optional(),
  ...DeviceReportShape,
});
export type GuestStartRequest = z.infer<typeof GuestStartRequestSchema>;

export const ExperimentVariantSchema = z.enum(["control", "treatment"]);
export type ExperimentVariant = z.infer<typeof ExperimentVariantSchema>;

export const ExperimentAssignmentSchema = z.object({
  guest_handoff: ExperimentVariantSchema.optional(),
  // retain.first_task: only present when the owner has switched the experiment on.
  first_task: ExperimentVariantSchema.optional(),
});
export type ExperimentAssignment = z.infer<typeof ExperimentAssignmentSchema>;

export const GuestStartResponseSchema = z.object({
  token: z.string(),
  guest: z.literal(true),
  allowance_usd: z.string(),
  remaining_usd: z.string(),
  experiments: ExperimentAssignmentSchema.optional(),
  /** Display token for the GitHub sign-in bonus offer. Absent when the offer is off. */
  claim_code: z.string().optional(),
  github_bonus_credits: z.number().int().optional(),
});
export type GuestStartResponse = z.infer<typeof GuestStartResponseSchema>;

export const GuestUnavailableResponseSchema = z.object({
  code: z.literal("guest_unavailable"),
  message: z.string(),
  reason: z.enum(["disabled", "global_budget", "ip_sessions", "ip_allowance"]),
});
export type GuestUnavailableResponse = z.infer<typeof GuestUnavailableResponseSchema>;

export const FunnelEventNameSchema = z.enum([
  "device_code_shown",
  "browser_opened",
  "device_code_reminted",
  "device_code_expired",
  "device_poll_slow_down",
  // Web-connect steps reported by the CLI (see login_funnel.cli_events).
  "browser_open_failed",
  "nudge_shown",
  "device_key_pressed",
  "signin_exited",
]);
export type FunnelEventName = z.infer<typeof FunnelEventNameSchema>;

export const FunnelEventRequestSchema = z.object({
  event: FunnelEventNameSchema,
  session_id: z.string().uuid().optional(),
});
export type FunnelEventRequest = z.infer<typeof FunnelEventRequestSchema>;

/** Authenticated CLI ping when the refill/return-bonus card is shown. */
export const ReturnBonusTelemetrySchema = z.object({
  type: z.enum(["card_shown", "credits_back"]),
});

/** Authenticated CLI ping for an experiment offer (shown / accepted), a mid-session 426 update-and-continue event, or auto-compact-on-prompt-cap. */
export const ExperimentExposureSchema = z.object({
  experiment: z.enum([
    "resume_on_launch",
    "retain.first_task",
    "first_session_starter",
    "update_resume_on_426",
    "switch_in",
    "no_serving_recovery",
    "auto_compact_on_prompt_cap",
  ]),
  event: z.enum([
    "offer_shown",
    "offer_accepted",
    "offer_declined",
    "starter_shown",
    "starter_picked",
    "upgrade_required_prompt",
    "upgrade_required_accepted",
    "relaunch_attempted",
    "relaunch_fallback",
    "session_resumed",
    "relaunch_abort",
    "relaunch_error",
    "relaunch_crash",
    "retry_succeeded",
    "paid_model_auto_switch",
    "prompt_cap_hit",
    "overflow_hit",
    "compact_attempted",
    "compact_succeeded",
    "compact_failed",
    "retry_attempted",
    "retry_failed",
    "skipped",
  ]),
  /** relaunch_fallback, or auto-compact skip/fail. */
  reason: z
    .enum(["auto_update_off", "npm_unhealthy", "loop_guard", "non_tty", "spawn_error", "already_used", "compact_in_progress", "no_user_text", "extension_input"])
    .optional(),
  /** auto_compact_on_prompt_cap: which refusal triggered the event. */
  trigger: z.enum(["prompt_cap", "overflow"]).optional(),
  /** auto_compact_on_prompt_cap compact_succeeded: compact duration in ms. */
  latency_ms: z.number().int().nonnegative().max(600_000).optional(),
});
export type ExperimentExposure = z.infer<typeof ExperimentExposureSchema>;

/** GET /me/year-recap (CLI + desktop JSON). No dollars, credits, or cost fields. */
export const YearRecapStatsSchema = z.object({
  active_days: z.number().int(),
  sessions: z.number().int(),
  longest_streak: z.number().int(),
  favorite_model: z.string().nullable(),
  tokens: z.number().int(),
});
export const YearRecapCardSchema = z.object({
  title: z.string(),
  lines: z.array(z.string()),
  share_text: z.string(),
  share_url: z.string(),
  dismiss_hint: z.string(),
});
export const YearRecapResponseSchema = z.object({
  show: z.boolean(),
  variant: ExperimentVariantSchema.optional(),
  card: YearRecapCardSchema.optional(),
  stats: YearRecapStatsSchema.optional(),
});
export type YearRecapResponse = z.infer<typeof YearRecapResponseSchema>;

/** POST /me/year-recap/event */
export const YearRecapEventRequestSchema = z.object({
  event: z.enum(["shown", "dismissed", "quit", "launch"]),
  session_id: z.string().min(1).max(128).optional(),
});
export type YearRecapEventRequest = z.infer<typeof YearRecapEventRequestSchema>;
export const YearRecapEventResponseSchema = z.object({ ok: z.literal(true) });
export type YearRecapEventResponse = z.infer<typeof YearRecapEventResponseSchema>;
export type ReturnBonusTelemetry = z.infer<typeof ReturnBonusTelemetrySchema>;

/** Signed-in refill / next-day card. Absent for guests (no bonus amounts). */
export const ReturnBonusSurfaceSchema = z.object({
  show_card: z.boolean(),
  /** Next-day "your credits are back" nudge (first billed UTC day is in the past). */
  credits_back: z.boolean(),
  day2_granted: z.boolean(),
  day7_granted: z.boolean(),
});
export type ReturnBonusSurface = z.infer<typeof ReturnBonusSurfaceSchema>;

/** Streaks (server-owned). `message` is a ready-to-print line, present only for eligible accounts. */
export const StreakSurfaceSchema = z.object({
  days: z.number().int(),
  next_milestone_day: z.number().int().nullable(),
  next_reward_credits: z.number().int().nullable(),
  eligible: z.boolean(),
  message: z.string().optional(),
  /** Current unlocked cosmetic milestone title (3d/7d/14d/30d). Absent below 3 days or when inert. */
  badge: z.string().optional(),
  /** Next cosmetic milestone title to unlock. Absent once the top tier is reached or when inert. */
  next_badge: z.string().optional(),
  /** Compact server-owned label for CLI footer/greeting when days >= 2 (e.g. "5d streak · Momentum"). */
  status_label: z.string().optional(),
});
export type StreakSurface = z.infer<typeof StreakSurfaceSchema>;

// ---- GET /me, GET /me/stats ----

export const AccountTierSchema = z.enum(["new", "young", "established"]);
export type AccountTier = z.infer<typeof AccountTierSchema>;

export const UsageLaneSchema = z.enum(["standard", "fallback", "wait"]);
export type UsageLane = z.infer<typeof UsageLaneSchema>;

/** An active earn reward (see the Earn reward docs). remaining_micros is an integer string; tokens_about is display-only. */
export const EarnRewardSurfaceSchema = z.object({
  label: z.string(),
  model_id: z.string(),
  model_name: z.string(),
  /** Absent for a token balance and for a pass that has not started. */
  ends_at: z.string().optional(),
  expires_at: z.string(),
  remaining_micros: z.string(),
  tokens_about: z.number().optional(),
});
export type EarnRewardSurface = z.infer<typeof EarnRewardSurfaceSchema>;

/** The slow tier as /me and /me/stats show it. `line` is server-owned text; older CLIs show it through `notice`. */
export const SlowTierSurfaceSchema = z.object({ until: z.string(), line: z.string() });
export type SlowTierSurface = z.infer<typeof SlowTierSurfaceSchema>;

export const SubscriptionSurfaceSchema = z.object({
  plan_id: z.enum(["verified", "mini", "pro", "max", "api"]),
  plan_name: z.string(),
  source: z.enum(["stripe_sub", "prepaid_pass", "admin_comp"]),
  period_end: z.string(),
  cancel_at_period_end: z.boolean(),
  has_portal: z.boolean(),
  /** True for Pro and Max; false for Mini ($5 still shows ads). Optional for older server compatibility. */
  ad_free: z.boolean().optional(),
});
export type SubscriptionSurface = z.infer<typeof SubscriptionSurfaceSchema>;

export const MeResponseSchema = z.object({
  user_id: z.string(),
  handle: z.string(),
  /** Signed-in account's verified email when present on a user's own session token. Absent on old servers, guests, or delegated tokens. */
  email: z.string().nullable().optional(),
  remaining_usd_today: z.number(),
  cap_usd_today: z.number(),
  tier: AccountTierSchema,
  /** Purchased-usage balance in USD (display-only). Additive; old CLIs ignore it. */
  credit_usd: z.number(),
  /** Consent version the user last accepted; the CLI re-prompts when it differs from its own. Absent on old servers. */
  consent_version: z.string().nullable().optional(),
  /** True for an account on the owner list (ABUSE_EXEMPT_GITHUB_IDS): the CLI then offers /gift. Server-decided; absent for everyone else. */
  owner_unlimited: z.boolean().optional(),
  /** Server-owned plain-text line for the meter widget; present only when free budget AND credit are both exhausted. Rendered as text, never interpreted. */
  notice: z.string().optional(),
  /** A fresh short-lived buy-page URL (what the /buy-credits tool opens). Never cache it. */
  buy_url: z.string().optional(),
  /** Phase 0 credits: optional so older CLIs ignore them. Same values as /me/stats. */
  allowance_credits: z.number().optional(),
  remaining_credits_today: z.number().optional(),
  refill_at: z.string().optional(),
  lane: UsageLaneSchema.optional(),
  bonus_credits: z.number().optional(),
  /** Credit locked to one model, in no other balance. Absent when there is none. */
  model_credits: z.array(z.object({ model_id: z.string(), model_name: z.string(), credits: z.number(), expires_at: z.string().nullable() })).optional(),
  /** Remaining promotional wallet (return bonuses + referral one-shots). Older CLIs ignore it. */
  bonus_wallet_credits: z.number().optional(),
  /** Credit tiers: premium credits = bought + gifted (never reset). Display-only; absent on old servers. */
  premium_credits: z.number().optional(),
  premium_bought_credits: z.number().optional(),
  premium_gifted_credits: z.number().optional(),
  /** Part of the premium credits that expires, and when the soonest of it does. Absent when nothing expires. */
  premium_expiring_credits: z.number().optional(),
  /** Unspent regular wallet credit (referral rewards). Counted with credits when credit tiers are on. */
  regular_wallet_credits: z.number().optional(),
  premium_expires_at: z.string().optional(),
  /** Credit tiers flag is on: show credits and premium credits. Absent otherwise (older servers, flag off). */
  credit_tiers: z.boolean().optional(),
  /** Server-owned one-line text on how to get premium credits (Earn and/or Buy). */
  premium_get_line: z.string().optional(),
  /** Treatment wall line, e.g. "use your bonus — 2,000 credits left". */
  use_bonus: z.string().optional(),
  /** True when this JWT is a guest trial (provider=guest). Older CLIs ignore it. */
  guest: z.boolean().optional(),
  /** Server asks the CLI to start GitHub device flow (first task done or allowance gone). */
  guest_prompt_login: z.boolean().optional(),
  /** Guest-only. Whole remaining requests before the lifetime wall (headroom units). */
  guest_requests_remaining: z.number().int().optional(),
  /** Guest-only. True when remaining requests are in (0, 3]. */
  guest_near_wall: z.boolean().optional(),
  /** Sticky A/B assignments for this account. Older CLIs ignore it. */
  experiments: ExperimentAssignmentSchema.optional(),
  /** Signed-in only. Guests never receive this object (bonus amounts stay off their path). */
  return_bonus: ReturnBonusSurfaceSchema.optional(),
  /** Signed-in only, absent when STREAKS_ENABLED=off. Older CLIs ignore it. */
  streak: StreakSurfaceSchema.optional(),
  /**
   * visible_allowance experiment: true = show the remaining-credits counter
   * at startup, /model, and the status line. Optional so older CLIs ignore it.
   */
  visible_allowance: z.boolean().optional(),
  /** Choice-prompts A/B arm (CHOICE_PROMPTS_TREATMENT_PCT). Guests, kill switches, and CHOICE_PROMPTS_RETIRED report control. */
  choice_prompts_arm: z.enum(["control", "treatment"]).optional(),
  /** Soonest-ending active earn reward, or null. Absent on old servers. */
  earn_reward: EarnRewardSurfaceSchema.nullable().optional(),
  /** Time-limited perks the account holds (spend grants), e.g. a model that is free until `ends_at`. Absent when none. */
  active_perks: z.array(z.object({ kind: z.string(), models: z.array(z.string()), ends_at: z.string() })).optional(),
  /** Slow tier (SLOW_TIER=on), present only while the account is in it: the end date and the one-line explanation, which is also `notice`. */
  slow_tier: SlowTierSurfaceSchema.optional(),
  /** Active subscription plan (Mini/Pro/Max), present only when an active non-revoked period covers now. */
  subscription: SubscriptionSurfaceSchema.optional(),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

export const MeStatsResponseSchema = z.object({
  /** Credit locked to one model, in no other balance. Absent when there is none. */
  model_credits: z.array(z.object({ model_id: z.string(), model_name: z.string(), credits: z.number(), expires_at: z.string().nullable() })).optional(),
  user_id: z.string(),
  handle: z.string(),
  /** Signed-in account's verified email when present on a user's own session token. Absent on old servers, guests, or delegated tokens. */
  email: z.string().nullable().optional(),
  /** GitHub account id when the user signed in with GitHub, else null. FreePi Mobile's workspaces control plane keys on it. */
  github_provider_id: z.string().nullable().optional(),
  tier: AccountTierSchema,
  cap_usd_today: z.number(),
  spent_usd_today: z.number(),
  remaining_usd_today: z.number(),
  /** Purchased-usage balance in USD (display-only). */
  credit_usd: z.number(),
  /** #credits: purchased balance as whole display credits (server-owned peg; display-only). */
  credit_credits: z.number(),
  /** Session tokens only: the purchase page for this account (the FreePi bar's "Buy credits" link). */
  buy_url: z.string().optional(),
  /** Phase 0: today's free allowance in whole display credits (display-only). */
  allowance_credits: z.number(),
  /** Phase 0: free-allowance credits still unused today (excludes purchased bonus). */
  remaining_credits_today: z.number(),
  /** Phase 0: next UTC midnight (usage_daily.date boundary), ISO-8601. */
  refill_at: z.string(),
  /** Phase 0: standard | fallback (slow lane) | wait (queue_wait or daily_cap). */
  lane: UsageLaneSchema,
  /** Phase 0: purchased plus granted bonus credits (display-only). */
  bonus_credits: z.number(),
  /** Remaining promotional wallet (return bonuses + referral one-shots). */
  bonus_wallet_credits: z.number().optional(),
  premium_credits: z.number().optional(),
  premium_bought_credits: z.number().optional(),
  premium_gifted_credits: z.number().optional(),
  /** Part of the premium credits that expires, and when the soonest of it does. Absent when nothing expires. */
  premium_expiring_credits: z.number().optional(),
  /** Unspent regular wallet credit (referral rewards). Counted with credits when credit tiers are on. */
  regular_wallet_credits: z.number().optional(),
  premium_expires_at: z.string().optional(),
  /** Credit tiers flag is on: show credits and premium credits. Absent otherwise (older servers, flag off). */
  credit_tiers: z.boolean().optional(),
  /** Server-owned one-line text on how to get premium credits (Earn and/or Buy). */
  premium_get_line: z.string().optional(),
  /** Treatment wall line, e.g. "use your bonus — 2,000 credits left". */
  use_bonus: z.string().optional(),
  /** Slow tier (SLOW_TIER=on), present only while the account is in it. */
  slow_tier: SlowTierSurfaceSchema.optional(),
  request_count_today: z.number(),
  prompt_tokens_today: z.number(),
  completion_tokens_today: z.number(),
  lifetime: z.object({
    spent_usd: z.number(),
    prompt_tokens: z.number(),
    completion_tokens: z.number(),
    request_count: z.number(),
  }),
  guest: z.boolean().optional(),
  guest_prompt_login: z.boolean().optional(),
  guest_requests_remaining: z.number().int().optional(),
  guest_near_wall: z.boolean().optional(),
  experiments: ExperimentAssignmentSchema.optional(),
  /** Signed-in only. Same object as GET /me. */
  return_bonus: ReturnBonusSurfaceSchema.optional(),
  /** Signed-in only, absent when STREAKS_ENABLED=off. Same object as GET /me. */
  streak: StreakSurfaceSchema.optional(),
  /** Active subscription plan (Mini/Pro/Max), present only when an active non-revoked period covers now. Same object as GET /me. */
  subscription: SubscriptionSurfaceSchema.optional(),
});
export type MeStatsResponse = z.infer<typeof MeStatsResponseSchema>;

// ---- Ads ----

export const AdSlotSchema = z.enum(["banner", "inline"]);
export type AdSlot = z.infer<typeof AdSlotSchema>;

export const AdCreativeSchema = z.object({
  headline: z.string(),
  body: z.string(),
  cta: z.string(),
  accent: z.string(),
});
export type AdCreative = z.infer<typeof AdCreativeSchema>;

// /ads/next response creative only. Stored (own/admin/hive) creatives stay text-only; the image
// urls are Gravity's and are sent to desktop/web clients only.
export const AdNextCreativeSchema = AdCreativeSchema.extend({
  icon_url: z.string().optional(),
  image_url: z.string().optional(),
  brand_name: z.string().optional(),
});
export type AdNextCreative = z.infer<typeof AdNextCreativeSchema>;

export const AdNextQuerySchema = z.object({
  slot: AdSlotSchema,
  // own_only=1: serve only FreePi's own creatives (never Gravity) and insert no pending Gravity impression.
  own_only: z.enum(["1"]).optional(),
});
export type AdNextQuery = z.infer<typeof AdNextQuerySchema>;

// 200 response body; a 204 (no active ad) carries no body.
export const AdNextResponseSchema = z.object({
  ad_id: z.string(),
  click_token: z.string(),
  creative: AdNextCreativeSchema,
  click_url: z.string(),
  // Who supplied the ad. Optional so older servers still parse. Gravity's
  // guidelines forbid any other ad on screen beside a Gravity ad, so the
  // client hides our own ads while one is showing.
  source: z.enum(["gravity", "own"]).optional(),
  // Gravity's impression pixel (source "gravity" only). The client fires it
  // from the user's machine when the ad is actually shown, then reports
  // imp_fired (informational: the server never fires the pixel).
  imp_url: z.string().optional(),
});
export type AdNextResponse = z.infer<typeof AdNextResponseSchema>;

// Request header carrying the client's Gravity context (gravityContext() from
// @gravity-ai/api: pixel session/visitor ids + device signals), base64url JSON.
export const GRAVITY_CONTEXT_HEADER = "x-gravity-context";
/** Completion header: the click_token of the ad the client just rendered; the server records that impression first (#1931). */
export const AD_TOKEN_HEADER = "x-freepi-ad-token";
export const GRAVITY_CONTEXT_MAX_BYTES = 8192;

// Request header carrying the session's latest user message and latest assistant reply (text only, <= 1000 chars each),
// base64url JSON {"user"?: string, "assistant"?: string}. Sent on /ads/next only, and only after the user accepted consent.
export const AD_CONTEXT_HEADER = "x-ad-context";
export const AD_CONTEXT_MAX_CHARS = 1000;
// Value of x-ad-context meaning "this user opted out of conversation text for ads" (FREEPI_NO_GRAVITY_PIXEL=1 or no current
// consent). The CLI sends it on /ads/next and on every completion. The server then keeps no copy of the conversation and sends
// Gravity only the generic placeholder message.
export const AD_CONTEXT_OPT_OUT = "none";

// "direct" on /ads/next: this client reports ad clicks itself (`clicked` on POST /ads/impression), so a Gravity ad's click_url
// is Gravity's own address. Gravity forbids sending clicks through another domain. Without it, click_url is our /c/ redirect.
export const AD_CLICKS_HEADER = "x-ad-clicks";

export const AdImpressionRequestSchema = z.object({
  ad_id: z.string(),
  click_token: z.string(),
  // true = the client already fired the Gravity impression pixel itself.
  imp_fired: z.boolean().optional(),
  // true = the user clicked the ad and the client opened its click_url (see AD_CLICKS_HEADER).
  clicked: z.boolean().optional(),
});
export type AdImpressionRequest = z.infer<typeof AdImpressionRequestSchema>;
/** POST /ads/impression: the render is recorded (a repeat answers the same). */
export const AdImpressionResponseSchema = z.object({ ok: z.literal(true) });
export type AdImpressionResponse = z.infer<typeof AdImpressionResponseSchema>;

// ---- GET /client-version ----

/** Inference cost A/B arms (server assigns one per user). */
export const COST_ARMS = ["control", "compact100", "efficiency"] as const;
export type CostArm = (typeof COST_ARMS)[number];

export const ClientVersionResponseSchema = z.object({
  min: z.string(),
  latest: z.string(),
  // Trial display (optional): the active model name the CLI shows, and a
  // one-line notice printed at startup (e.g. a data-handling disclosure during
  // a free-model trial). Both server-driven + env-controlled so enabling a
  // trial is a pure box-env toggle — no CLI release. Unset preserves today.
  model: z.string().optional(),
  // The catalog default's model id (`model` above is display text). Present whenever the catalog has a default.
  default_model: z.string().optional(),
  notice: z.string().optional(),
  // The selectable model catalog. Each entry's `id` is what the CLI sends
  // as the request model (the server resolves it against model_catalog); `name`
  // is the picker label. Optional so a plain response still parses — the CLI
  // falls back to the single `model` field.
  models: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        section: z.string().optional(),
        tier: z.enum(["regular", "premium"]).optional(),
        // Premium rows only: billed whole credits per million input / output tokens (the CLI's big-turn warning).
        input_credits_per_mtok: z.number().int().nonnegative().optional(),
        output_credits_per_mtok: z.number().int().nonnegative().optional(),
        // Structured cost fields for FreePi Desktop (same computation as `name`). The server sends the first four on every row;
        // they stay optional so an older server or a bare fixture still parses with this schema.
        display_name: z.string().optional(),
        free: z.boolean().optional(),
        // Picker access label: free_unlimited (free right now or a promo), free (uses the daily free allowance), premium_only. Absent on an older server.
        access: z.enum(["free_unlimited", "free", "premium_only"]).optional(),
        // A promo makes this model free until this time (ISO 8601); then it goes back to `promo_then`. Absent = no promo.
        promo_until: z.string().optional(),
        promo_then: z.enum(["free_unlimited", "free", "premium_only"]).optional(),
        // Who made the model, and its public intelligence index. Absent when not recorded.
        maker: z.string().optional(),
        intelligence: z.number().optional(),
        usage_x: z.string().nullable().optional(),
        note: z.string().nullable().optional(),
        // Sent as true only, on a model that is listed but refuses every request.
        unavailable: z.boolean().optional(),
        // Cached, non-blocking route health. false = no healthy Particle/Surplus route right now. Absent = unknown.
        healthy: z.boolean().optional(),
        // True when the model accepts direct image inputs in /v1/chat/completions (otherwise the CLI uses look_at_image).
        vision: z.boolean().optional(),
        // Optional model checkpoint / snapshot label (e.g. "1214"). Absent when unknown or omitted.
        checkpoint: z.string().optional(),
        // Only OpenRouter-routed rows; lets the website look up public model stats.
        stats_id: z.string().optional(),
        // The model's route limits in tokens (model_catalog, migration 0363): its output limit, and its context window lowered
        // to the model's prompt cap when it has one. Absent = not recorded; the client then keeps its own default.
        max_output_tokens: z.number().int().positive().optional(),
        context_window: z.number().int().positive().optional(),
        // Prompt cache on the model's normal route, in seconds (docs/prompt-cache-metadata.md). Absent = unknown; no `short` = lifetime unknown.
        prompt_cache: z
          .object({
            supported: z.boolean(),
            short: z.number().int().positive().optional(),
            long: z.number().int().positive().optional(),
            supports_long_retention: z.boolean().optional(),
            refreshes_on_hit: z.boolean().nullable().optional(),
          })
          .optional(),
        // TIMP Private TEE enclave metadata (present only on `section === "private"` rows).
        timp_enclave_url: z.string().optional(),
        timp_expected_mrtd: z.array(z.string()).optional(),
        timp_expected_rtmr3: z.array(z.string()).optional(),
        timp_stream_supported: z.boolean().optional(),
      }),
    )
    .optional(),
  // Server-chosen Fusion models (catalog ids). Optional: old servers omit it.
  fusion: z.object({ planner: z.string(), executor: z.string() }).optional(),
  // Sticky A/B assignments (optional: old servers omit it). Values are
  // passthrough so each experiment can carry extra knobs; recent_hours (resume_on_launch only) is declared.
  experiments: z
    .record(z.string(), z.object({ variant: z.enum(["control", "treatment"]), recent_hours: z.number().optional() }).passthrough())
    .optional(),
  // Cost A/B arm for this user. Only sent to a signed-in CLI that asked (x-freepi-cost-exp: 1) while COST_EXPERIMENT=on.
  cost_experiment: z.object({ arm: z.enum(COST_ARMS) }).optional(),
  // FreePi Desktop / web app gates, independent of min/latest above. Always sent today; optional so an older server still parses.
  min_desktop_version: z.string().optional(),
  latest_desktop_version: z.string().optional(),
  min_web_version: z.string().optional(),
  latest_web_version: z.string().optional(),
  min_dsh_plugin_version: z.string().optional(),
  latest_dsh_plugin_version: z.string().optional(),
  // Only when DESKTOP_DOWNLOAD_URL is configured.
  desktop_download_url: z.string().optional(),
  // Recent CLI changelog highlights (versions <= latest), so users on an older
  // CLI still see what's new in the newest release before deciding to update.
  whats_new: z
    .array(z.object({ version: z.string(), highlights: z.array(z.string()) }))
    .optional(),
});
export type ClientVersionResponse = z.infer<typeof ClientVersionResponseSchema>;

// ---- POST /session/reset (0.2.6: /close-other-session) ----

export const SessionResetResponseSchema = z.object({
  // true = a stuck lease was cleared; false = nothing was held (already free).
  released: z.boolean(),
});
export type SessionResetResponse = z.infer<typeof SessionResetResponseSchema>;

// ---- POST /bug-reports (0.3.0: /bug) ----

export const BUG_REPORTS_PER_DAY = 20;
export const BugReportRequestSchema = z.object({
  description: z.string().trim().min(1).max(4000),
  session_id: z.string().max(128).optional(),
  cli_version: z.string().max(32).optional(),
  model: z.string().max(128).optional(),
  /** Which app sent it. Older CLIs omit it; the server then infers "desktop" from a "[feedback] " prefix. */
  client: z.enum(["cli", "desktop"]).optional(),
});
export type BugReportRequest = z.infer<typeof BugReportRequestSchema>;
export const BugReportResponseSchema = z.object({ id: z.string() });
export type BugReportResponse = z.infer<typeof BugReportResponseSchema>;

// ---- Referrals ----

/** GET /me/referral (CLI only): the one place a user's code and link are returned. */
export const MeReferralResponseSchema = z.object({
  code: z.string(),
  share_url: z.string(),
  share_line: z.string(),
  leaderboard_opt_in: z.boolean(),
});
export type MeReferralResponse = z.infer<typeof MeReferralResponseSchema>;

/** POST /me/referral/opt-in: the leaderboard opt-in as now stored. */
export const ReferralOptInResponseSchema = z.object({ ok: z.literal(true), opt_in: z.boolean() });
export type ReferralOptInResponse = z.infer<typeof ReferralOptInResponseSchema>;

/**
 * GET /me/referral/status and POST /internal/referral-status (web). Numbers
 * only: the code and link are deliberately not in this shape, so the web
 * dashboard can show it without ever being able to expose them.
 */
export const ReferralStatusResponseSchema = z.object({
  /** Everyone who signed up with your code (including ones rejected by the GitHub-age rule). */
  signups: z.number(),
  /** Signups that made a first billed request. */
  qualified: z.number(),
  /** Your inviter bonuses still running. */
  active_bonuses: z.number(),
  /** Sum of the running inviter bonuses, in credits/day. */
  active_bonus_credits_per_day: z.number(),
  /** When the latest running inviter bonus ends (ISO), or null. */
  latest_bonus_ends_at: z.string().nullable(),
  /** The bonus you got for signing up through someone's code, if it is running. */
  own_bonus: z.object({ credits_per_day: z.number(), ends_at: z.string() }).nullable(),
});
export type ReferralStatusResponse = z.infer<typeof ReferralStatusResponseSchema>;

export const ReferralLeaderboardResponseSchema = z.object({
  entries: z.array(
    z.object({ rank: z.number(), qualified_count: z.number(), handle: z.string().nullable() }),
  ),
});
export type ReferralLeaderboardResponse = z.infer<typeof ReferralLeaderboardResponseSchema>;

// Re-exported here (not from index.ts) so the public-CLI mirror's held-back
// index.ts does not need a review. Same pattern as the sign-up tracking and referral fields.
export { ASKED_SIGNUP_SRCS, parseSignupSrc, SIGNUP_SRC_MAX, SIGNUP_SRC_PATTERN, SIGNUP_SRC_YEAR_RECAP } from "./signup-src";
export { parseReferralCode, REFERRAL_CODE_MAX, REFERRAL_CODE_PATTERN } from "./referral-code";

// ---- GET /health, GET /health/deep ----

/** GET /health: answers without touching the database. */
export const HealthResponseSchema = z.object({ ok: z.literal(true), sha: z.string() });
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** GET /health/deep: 200 when the database pool answers, 503 with the same body shape when it does not. */
export const HealthDeepResponseSchema = z.object({
  ok: z.boolean(),
  db: z.enum(["ok", "timeout", "error"]),
  sha: z.string(),
  /** ISO instant of the last probe query that completed; null before the first one. */
  last_db_ok_at: z.string().nullable(),
});
export type HealthDeepResponse = z.infer<typeof HealthDeepResponseSchema>;

// ---- POST /me/redeem, POST /auth/login-funnel, POST /telemetry/*, GET /blog/posts ----

/** POST /me/redeem: the code's credits are added; `balance` is the whole wallet afterwards, in credits. */
export const RedeemResponseSchema = z.object({
  ok: z.literal(true),
  credits_added: z.number().int(),
  /** Set when the numbers need explaining: credit locked to a model. */
  message: z.string().optional(),
  balance: z.number().int(),
});
export type RedeemResponse = z.infer<typeof RedeemResponseSchema>;

/** POST /auth/login-funnel: `started` answers the new attempt id, every later step answers `{ ok: true }`. */
export const LoginFunnelResponseSchema = z.union([
  z.object({ attempt_id: z.string() }),
  z.object({ ok: z.literal(true) }),
]);
export type LoginFunnelResponse = z.infer<typeof LoginFunnelResponseSchema>;

/** POST /telemetry/tool-guard, /funnel, /return-bonus, /choice, /choice/counters and /experiment: the beacon is accepted. */
export const TelemetryOkResponseSchema = z.object({ ok: z.literal(true) });
export type TelemetryOkResponse = z.infer<typeof TelemetryOkResponseSchema>;

/**
 * GET /blog/posts: every published post, newest first. Dates are `YYYY-MM-DD` text; `updated_at` is an ISO
 * instant. `body` is the post's markdown, so it can be long.
 */
export const BlogPostsResponseSchema = z.object({
  posts: z.array(
    z.object({
      slug: z.string(),
      title: z.string(),
      category: z.string(),
      description: z.string().nullable(),
      author: z.string().nullable(),
      published: z.string(),
      revised: z.string().nullable(),
      updated_at: z.string(),
      body: z.string(),
    }),
  ),
});
export type BlogPostsResponse = z.infer<typeof BlogPostsResponseSchema>;

// ---- POST /tools/web-search, /tools/docs, /tools/image, /tools/vision ----

/** POST /tools/web-search: up to `num_results` hits. `cost_usd` is a decimal string with nine places. */
export const ToolWebSearchResponseSchema = z.object({
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      published_date: z.string().nullable(),
      text: z.string(),
    }),
  ),
  /** One labelled sponsored line for the agent, or null. Absent on older servers. */
  sponsored: z.object({ title: z.string(), url: z.string(), text: z.string() }).nullable().optional(),
  cost_usd: z.string(),
});
export type ToolWebSearchResponse = z.infer<typeof ToolWebSearchResponseSchema>;

/** POST /tools/docs: the documentation text (cut at 20,000 characters) for the library the server resolved. */
export const ToolDocsResponseSchema = z.object({
  library_id: z.string(),
  title: z.string(),
  docs: z.string(),
  cost_usd: z.string(),
});
export type ToolDocsResponse = z.infer<typeof ToolDocsResponseSchema>;

/** POST /tools/image: one generated image as base64. `model` is the model that produced it (the fallback when the primary failed). */
export const ToolImageResponseSchema = z.object({
  image_b64: z.string(),
  media_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
  cost_usd: z.string(),
  model: z.string(),
});
export type ToolImageResponse = z.infer<typeof ToolImageResponseSchema>;

/** Bots data tools (docs/plans/2026-12-07-bots-data-tools-plan.md). Bots tokens only. */
export const ToolDataEnabledResponseSchema = z.object({ enabled: z.boolean() });
export type ToolDataEnabledResponse = z.infer<typeof ToolDataEnabledResponseSchema>;

/** GET /tools/data/search query. An empty q with a platform lists that platform's services. */
export const ToolDataSearchQuerySchema = z.object({
  q: z.string().trim().max(200),
  platform: z.string().trim().min(1).max(40).optional(),
});

/** One data service as the model sees it: our id and label, its params JSON schema and its billed price in micro-USD. */
export const ToolDataServiceSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  platform: z.string(),
  params: z.record(z.string(), z.unknown()),
  price_micros: z.number().int().min(0),
});
export const ToolDataSearchResponseSchema = z.object({ services: z.array(ToolDataServiceSchema).max(10) });
export type ToolDataSearchResponse = z.infer<typeof ToolDataSearchResponseSchema>;

/** POST /tools/data/call. `call_id` is the client's idempotency id: a retry with the same id never calls or bills twice.
 *  `max_price_micros` is the billed price the client showed (from search); a higher current price answers 409 price_changed. */
export const ToolDataCallRequestSchema = z.object({
  service: z.string().regex(/^svc_[0-9a-f]{12}$/),
  params: z.record(z.string(), z.unknown()).default({}),
  call_id: z.string().min(1).max(200).regex(/^[\x21-\x7e]+$/),
  max_price_micros: z.number().int().min(0).max(1_000_000_000),
});
export type ToolDataCallRequest = z.infer<typeof ToolDataCallRequestSchema>;

/** The shaped result as JSON text, cut to the server's character limit (truncated says so); price_micros is what was billed. */
export const ToolDataCallResponseSchema = z.object({
  service: z.string(),
  result: z.string(),
  price_micros: z.number().int().min(0),
  truncated: z.boolean(),
});
export type ToolDataCallResponse = z.infer<typeof ToolDataCallResponseSchema>;

/** POST /tools/vision: the model's answer about the image. */
export const ToolVisionResponseSchema = z.object({
  text: z.string(),
  cost_usd: z.string(),
  model: z.string(),
  /** Who paid for this read (#1969): a free daily read, the daily allowance, or credit / bonus balance. Optional: older servers omit it. */
  paid_by: z.enum(["free", "allowance", "credit", "bonus"]).optional(),
  /** Free reads per day on this server. */
  free_limit: z.number().int().min(0).optional(),
  /** Whole credits debited from credit or bonus balance, when paid that way. */
  credits_used: z.number().int().min(0).optional(),
  /** Short line for the tool result, e.g. "(free image read 3 of 20 today)". */
  note: z.string().optional(),
});
export type ToolVisionResponse = z.infer<typeof ToolVisionResponseSchema>;

/** POST /tools/svg: request body for baidu/Unlimited-SVG conversion. */
export const ToolSvgRequestSchema = z.object({
  image_b64: z.string().min(1).max(Math.ceil((5 * 1024 * 1024 * 4) / 3) + 64),
  media_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
  style: z.enum(["precise", "balanced", "creative"]).default("precise"),
  max_tokens: z.number().int().min(256).max(30_000).optional(),
});
export type ToolSvgRequest = z.infer<typeof ToolSvgRequestSchema>;

/** POST /tools/svg: sanitized SVG returned by baidu/Unlimited-SVG. */
export const ToolSvgResponseSchema = z.object({
  svg: z.string(),
  viewBox: z.string().nullable(),
  width: z.string().nullable(),
  height: z.string().nullable(),
  model: z.string(),
  elapsed_ms: z.number().int().min(0),
  usage: z.object({
    prompt_tokens: z.number().int().min(0),
    completion_tokens: z.number().int().min(0),
  }),
  cost_usd: z.string(),
});
export type ToolSvgResponse = z.infer<typeof ToolSvgResponseSchema>;

/** POST /tools/tweet: request body for human-voice tweet drafting (Inkling-2-Mini-tweet-v5). */
export const ToolTweetRequestSchema = z.object({
  spark: z.string().trim().min(4).max(600),
  num_candidates: z.number().int().min(4).max(12).default(8),
  top_k: z.number().int().min(1).max(5).default(3),
  temperature: z.number().min(0.3).max(1.2).default(0.76),
});
export type ToolTweetRequest = z.infer<typeof ToolTweetRequestSchema>;

export const ToolTweetDraftSchema = z.object({
  text: z.string().max(2000),
  human_score: z.number(),
  gate_score: z.number(),
  violations: z.array(z.string()),
  spark_faithful: z.boolean(),
  logic_ok: z.boolean().nullable(),
  logic_faithful: z.boolean().nullable(),
});
export type ToolTweetDraft = z.infer<typeof ToolTweetDraftSchema>;

/** POST /tools/tweet: ranked human-voice tweet drafts returned by the RunPod worker. */
export const ToolTweetResponseSchema = z.object({
  drafts: z.array(ToolTweetDraftSchema),
  candidates_generated: z.number().int().min(0),
  model: z.string(),
  elapsed_ms: z.number().int().min(0),
  usage: z.object({
    prompt_tokens: z.number().int().min(0),
    completion_tokens: z.number().int().min(0),
  }),
  cost_usd: z.string(),
});
export type ToolTweetResponse = z.infer<typeof ToolTweetResponseSchema>;

// Extra wallet fields on POST /internal/account-stats. The split fields are sent only when CREDIT_TIERS_ENABLED=true.
export type AccountStatsWallet = {
  balance_credits: number;
  slow_tier: boolean;
  premium_bought_credits: number;
  premium_gifted_credits: number;
  regular_wallet_credits: number;
  premium_expiring_credits: number;
  premium_expires_at: string;
  /** Credit locked to one model, in no other balance. Absent when there is none. */
  model_credits: Array<{ model_id: string; model_name: string; credits: number; expires_at: string | null }>;
};
// POST /internal/account-redeem: 200 {ok, credits_added}; errors {code: bad_request|no_account|unauthorized} or the /me/redeem codes.
export type AccountRedeemResponse = { ok: true; credits_added: number; balance: number | null; /** Set when the numbers need explaining: credit locked to a model. */ message?: string };

// ---- create_video: paid Fal AI video jobs, charged to premium credit only ----
// The contract (docs/plans/2026-11-23-create-video/contract.md) is fixed; both PRs implement it.
// Video error bodies are `{error: <code>, message: string}` on the statuses the contract lists;
// those codes are contract vocabulary, not the shared ErrorCode union.

export const toolVideoImage = z.object({
  /** Base64 image data, at most ~10 MiB decoded; the server verifies the type by magic bytes. */
  data_b64: z.string().min(1).max(15_000_000),
  media_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
});

const toolVideoClip = z.object({
  /** Base64 MP4/MOV clip, at most ~20 MiB decoded; the server verifies the ftyp box and
   *  parses the mvhd duration itself. */
  data_b64: z.string().min(1).max(30_000_000),
  media_type: z.enum(["video/mp4", "video/quicktime"]),
});

/** POST /tools/video and /tools/video/quote body: a structured spec, not an arbitrary prompt. */
export const ToolVideoRequestSchema = z
  .object({
    /** Catalog id from GET /tools/video/models. */
    model: z.string().min(1).max(80),
    /** One of the model's resolutions; omitted = the model's cheapest. */
    resolution: z.string().min(1).max(20).optional(),
    /** Bounds are loose on purpose: the server validates against the model's own duration list. */
    duration_seconds: z.number().int().min(1).max(30),
    aspect_ratio: z.enum(["16:9", "9:16", "1:1"]),
    subject: z.string().min(1).max(300),
    beats: z.array(z.string().min(1).max(200)).min(1).max(6),
    /** Multi-shot: a camera cut between beats. Omitted/false = a single take. */
    cuts: z.boolean().optional(),
    camera: z.string().min(1).max(150),
    setting: z.string().min(1).max(150),
    lighting: z.string().min(1).max(150),
    style: z.string().min(1).max(150),
    /** "none" disables audio. */
    audio: z.string().min(1).max(200),
    avoid: z.string().min(1).max(200),
    /** First frame; selects image-to-video. Mutually exclusive with reference_images. */
    start_image: toolVideoImage.optional(),
    /** Last frame; only allowed together with start_image. */
    end_image: toolVideoImage.optional(),
    /** Style/identity references; selects reference-to-video. Not allowed with start_image. */
    reference_images: z.array(toolVideoImage).max(4).optional(),
    /** Camera/motion reference clips (mp4/mov); selects reference-to-video on the models that
     *  accept video references (Wan 3.0, Seedance 2.5). Their seconds are billed, so they ride
     *  the quote too — the server prices them from the bytes it parses, not a hint. */
    reference_videos: z.array(toolVideoClip).max(3).optional(),
    /** Quote-only hints: which image inputs the submit will carry, without the bytes — so the
     *  quote lands on the same endpoint kind (and price row) as the real request. */
    planned_inputs: z
      .object({
        start_image: z.boolean().optional(),
        end_image: z.boolean().optional(),
        reference_images: z.number().int().min(0).max(4).optional(),
      })
      .optional(),
    /** Bots submit only: client-generated UUID persisted before sending, used to recover a lost submit response safely. */
    client_job_id: z.string().uuid().optional(),
    /** Submit only: the price_credits the user just confirmed. Workspace keeps the existing
     *  upper-bound check; Bots must match the exact current price and wallet mode. */
    confirmed_price_credits: z.number().int().positive().optional(),
    /** Bots submit only: wallet mode returned by the quote; together with the exact price, confirms what the user approved. */
    confirmed_paid_with: z.enum(["purchased", "premium"]).optional(),
  })
  .refine((s) => !s.end_image || s.start_image, { message: "end_image requires start_image" })
  .refine((s) => !s.start_image || !s.reference_images?.length, { message: "start_image and reference_images are mutually exclusive" })
  .refine((s) => !s.start_image || !s.reference_videos?.length, { message: "start_image and reference_videos are mutually exclusive" });
export type ToolVideoRequest = z.infer<typeof ToolVideoRequestSchema>;

/** GET /tools/video/enabled: whether this user may submit video jobs right now. */
export const ToolVideoEnabledResponseSchema = z.object({ enabled: z.boolean() });
export type ToolVideoEnabledResponse = z.infer<typeof ToolVideoEnabledResponseSchema>;

/** One model's duration contract on GET /tools/video/models. */
export const ToolVideoDurationsSchema = z.union([
  z.object({ type: z.literal("range"), min: z.number(), max: z.number() }),
  z.object({ type: z.literal("list"), values: z.array(z.number().int()) }),
]);
export type ToolVideoDurations = z.infer<typeof ToolVideoDurationsSchema>;

/** One entry of GET /tools/video/models: everything a client needs to offer the model. */
export const ToolVideoModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  vendor: z.string(),
  summary: z.string(),
  durations: ToolVideoDurationsSchema,
  /** Present when the image endpoint's allowed durations differ (luma: 5 s only). */
  durations_image: ToolVideoDurationsSchema.optional(),
  resolutions: z.array(
    z.object({
      id: z.string(),
      /** Whole credits per second at this resolution, audio on or same-either-way rate. */
      credits_per_second: z.number().int(),
      /** Present only for models priced differently with the audio flag off. */
      credits_per_second_no_audio: z.number().int().optional(),
    }),
  ),
  /** optional: the audio flag controls sound; always: sound with no toggle; none: silent. */
  audio: z.enum(["optional", "always", "none", "unknown"]),
  accepts: z.object({
    /** False means the model has no text-only endpoint: it needs a start image or reference inputs. */
    text: z.boolean(),
    start_image: z.boolean(),
    end_image: z.boolean(),
    reference_images: z.number().int().min(0),
    /** How many reference video clips the model takes (0 = none). */
    reference_videos: z.number().int().min(0),
  }),
  /** Present when accepts.reference_videos > 0: the clip duration bounds the server enforces. */
  reference_videos: z
    .object({
      each_min_seconds: z.number().optional(),
      each_max_seconds: z.number().optional(),
      total_seconds: z.number().optional(),
    })
    .optional(),
});
export type ToolVideoModel = z.infer<typeof ToolVideoModelSchema>;

/** GET /tools/video/models: the full catalog the server offers. */
export const ToolVideoModelsResponseSchema = z.object({
  models: z.array(ToolVideoModelSchema),
  /** Which wallet a submit is charged from: "purchased" under VIDEO_PURCHASED_ONLY (only
   *  credit_usd counts), else "premium" (credit + the premium part of bonus). Additive; absent
   *  on older servers, which behave as "premium". */
  paid_with: z.enum(["purchased", "premium"]).optional(),
  /** The spendable-on-video balance in THAT wallet — the same figure admission accepts
   *  (a regular remainder blocks the whole bonus wallet), and the same two fields the
   *  quote returns. */
  premium_balance_usd: z.string().optional(),
  premium_balance_credits: z.number().int().optional(),
});
export type ToolVideoModelsResponse = z.infer<typeof ToolVideoModelsResponseSchema>;

/** POST /tools/video/quote: the price the spec would run at; never charges. */
export const ToolVideoQuoteResponseSchema = z.object({
  price_usd: z.string(),
  /** Whole premium credits — the exact amount a submit would charge (display). */
  price_credits: z.number().int(),
  model: z.string(),
  resolution: z.string(),
  duration_seconds: z.number().int(),
  /** Which wallet the balance fields report and a submit would charge: "purchased" under
   *  VIDEO_PURCHASED_ONLY (only credit_usd counts and only credit_usd is debited), else
   *  "premium". Additive; absent on older servers, which behave as "premium". */
  paid_with: z.enum(["purchased", "premium"]).optional(),
  premium_balance_usd: z.string(),
  /** Whole credits spendable on video in the paid_with wallet (display) — the same
   *  computation admission applies: under VIDEO_PURCHASED_ONLY credit_usd alone, else
   *  premium credit with any regular remainder blocking the whole bonus wallet. */
  premium_balance_credits: z.number().int(),
});
export type ToolVideoQuoteResponse = z.infer<typeof ToolVideoQuoteResponseSchema>;

/** POST /tools/video accepted (202): the job id and the price charged at submit. */
export const ToolVideoSubmitResponseSchema = z.object({
  job_id: z.string(),
  price_usd: z.string(),
  price_credits: z.number().int(),
  model: z.string(),
});
export type ToolVideoSubmitResponse = z.infer<typeof ToolVideoSubmitResponseSchema>;

/** GET /tools/video/:job_id: the owner's view of a job (another user's job is a 404). */
export const ToolVideoJobResponseSchema = z.object({
  job_id: z.string(),
  status: z.enum(["queued", "running", "completed", "failed"]),
  price_usd: z.string(),
  price_credits: z.number().int(),
  /** True when a failed job's submit-time charge was refunded as premium credit. */
  refunded: z.boolean(),
  /** The wallet mode in force now: "purchased" under VIDEO_PURCHASED_ONLY, else "premium".
   *  The client words a refund's destination with it — the refund landed as premium
   *  credit, which purchased-only mode cannot spend on video. Additive; absent on
   *  older servers. */
  paid_with: z.enum(["purchased", "premium"]).optional(),
  /** Present on failed jobs: "upstream_error" (refunded) or "content_rejected" — a policy
   *  rejection at submit is refunded like any nonbillable failure (`refunded` true); one
   *  reported after the job ran keeps the charge (`refunded` false). Read `refunded`, not
   *  the code, to tell the two rejections apart. */
  error: z.enum(["upstream_error", "content_rejected"]).optional(),
  model: z.string(),
  /** The catalog resolution the render ran at; absent on pre-catalog rows. */
  resolution: z.string().optional(),
  actual_prompt: z.string().optional(),
});
export type ToolVideoJobResponse = z.infer<typeof ToolVideoJobResponseSchema>;

// Bots talking-avatar video (POST /tools/avatar-video/quote, POST /tools/avatar-video; Bots tokens only). The quote turns
// the script into a voice track and prices it; the submit sends one image and runs the lip-sync render as a video job,
// read back through GET /tools/video/:job_id and /file. Voices are the fal Kokoro American English voice ids.
export const AVATAR_VOICES = [
  "af_heart", "af_alloy", "af_aoede", "af_bella", "af_jessica", "af_kore", "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky",
  "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx", "am_puck", "am_santa",
] as const;

/** POST /tools/avatar-video/quote. The script is at most 55 words and 400 characters (the server counts words). */
export const ToolAvatarVideoQuoteRequestSchema = z.object({
  /** The Bots job id, generated and persisted by the client; the submit and the video job reuse it. */
  client_job_id: z.string().uuid(),
  script: z.string().trim().min(1).max(400),
  /** Defaults to af_heart. */
  voice: z.enum(AVATAR_VOICES).optional(),
});
export type ToolAvatarVideoQuoteRequest = z.infer<typeof ToolAvatarVideoQuoteRequestSchema>;

/** The quote: the exact price a submit with the same client_job_id charges. Avatar videos are paid from purchased
 *  credit only. A user whose purchased balance is short gets 402 insufficient_credits with ToolAvatarVideoShortfall
 *  fields instead (estimated: true when it was decided before the voice track was made). */
export const ToolAvatarVideoQuoteResponseSchema = z.object({
  client_job_id: z.string(),
  model: z.string(),
  voice: z.string(),
  /** Length of the voice track, in seconds (display). */
  audio_seconds: z.number(),
  /** Video seconds the price covers: the voice track plus a 2 s pad. */
  billed_seconds: z.number(),
  price_usd: z.string(),
  price_credits: z.number().int(),
  paid_with: z.literal("purchased"),
  /** The part of the price the starter pack pays; the rest is purchased credit. Absent when it pays nothing. */
  free_credits: z.number().int().optional(),
  purchased_balance_usd: z.string(),
  purchased_balance_credits: z.number().int(),
  /** ISO time after which the submit refuses this quote (409 price_changed); quote again. */
  expires_at: z.string(),
  /** Present when this client_job_id was already submitted: the job to poll (the price is the one it was charged). */
  job_id: z.string().optional(),
});
export type ToolAvatarVideoQuoteResponse = z.infer<typeof ToolAvatarVideoQuoteResponseSchema>;

/** Extra fields of the 402 insufficient_credits answer of both avatar routes: what a "buy credits" card needs. */
export const ToolAvatarVideoShortfallResponseSchema = z.object({
  error: z.literal("insufficient_credits"),
  message: z.string(),
  paid_with: z.literal("purchased"),
  price_usd: z.string(),
  price_credits: z.number().int(),
  /** True when the price is a lower-bound estimate from the script length (the voice track was not made). */
  estimated: z.boolean(),
  purchased_balance_usd: z.string(),
  purchased_balance_credits: z.number().int(),
  shortfall_usd: z.string(),
  shortfall_credits: z.number().int(),
});
export type ToolAvatarVideoShortfallResponse = z.infer<typeof ToolAvatarVideoShortfallResponseSchema>;

/** POST /tools/avatar-video: answered with ToolVideoSubmitResponseSchema (202). */
export const ToolAvatarVideoRequestSchema = z.object({
  client_job_id: z.string().uuid(),
  /** The quoted script again: a renderer that reads the words gets them in its prompt. Must be the quote's own script. */
  script: z.string().trim().min(1).max(400).optional(),
  /** The character in its setting, ideally 9:16: PNG, JPEG or WebP, 16 bytes to 1 MiB decoded. */
  image: toolVideoImage,
  /** Optional direction for gestures and expression (not the spoken words). */
  prompt: z.string().trim().max(500).optional(),
  confirmed_price_credits: z.number().int().min(1),
  confirmed_paid_with: z.literal("purchased"),
  /** The quote's free_credits, as the user saw it. Without it the whole price is purchased credit. */
  confirmed_free_credits: z.number().int().min(0).optional(),
});
export type ToolAvatarVideoRequest = z.infer<typeof ToolAvatarVideoRequestSchema>;

// Web dashboard Usage and Privacy pages (POST /internal/account-usage, /internal/account-privacy). Whole credits only; no dollar amounts.
export type AccountUsageDay = { date: string; credits: number; requests: number; prompt_tokens: number; completion_tokens: number };
export type AccountUsageModel = { name: string; requests: number; prompt_tokens: number; completion_tokens: number };
export type AccountCreditAdded = { date: string; kind: "purchase" | "grant" | "code"; label: string; credits: number };
export type AccountUsage = {
  days: AccountUsageDay[];
  totals: { credits: number; requests: number; active_days: number };
  models: AccountUsageModel[];
  /** `models` always covers the last this-many UTC days, whatever `days` is (upstream_usage has one row per request). */
  models_window_days: number;
  credits_added: AccountCreditAdded[];
  balance_credits: number;
};
export type AccountPrivacy = {
  handle: string;
  email_masked: string | null;
  joined_on: string;
  requests_lifetime: number;
  ip_count: number;
  timezone: string | null;
  ads_shown: number;
  ad_links_followed: number;
  /** ads_shown and ad_links_followed count impressions shown in the last this-many days (the per-user index serves a bounded range). */
  ads_window_days: number;
  usage_label: string | null;
  consent_version: string | null;
  consented_on: string | null;
  emails_unsubscribed: boolean;
};

/** Plain-English names for user_usage_labels.primary_use (keys: infra/classify-usage.ts). */
export const USAGE_LABELS: Record<string, string> = {
  web_app: "Web development",
  backend_api: "Backend and APIs",
  data_scripts: "Data and scripts",
  devops_infra: "DevOps and infrastructure",
  mobile: "Mobile apps",
  ai_agents: "AI and agents",
  learning: "Learning",
  games: "Games",
  security: "Security",
  general_questions: "General questions",
  trying_out: "Trying it out",
  other: "Other",
};

/** Inference suppliers are never named in user-facing copy; model makers are fine. Strip these from any model display name. */
export const SUPPLIER_SUFFIX = /\s*\((?:darkbloom|surplus|openrouter|venice)\)/gi;
