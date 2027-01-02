// 2026-09-01: one clean, server-owned line when the
// server rejects a request. pi itself prints the raw error envelope as JSON
// and retries a 429 three times; an extension cannot suppress the print, but
// the message_end rewrite below decides whether the error text still looks
// retryable to pi, so a wall that cannot clear in time is retried zero times.
// What it can also do is read the same error where pi records it — `turn_end` fires for a
// failed turn too, with `message.stopReason === "error"` and
// `message.errorMessage` = `"<status>: <JSON envelope>"` (verified against
// pi 0.84.4 with a live 429 on 2026-09-01; `after_provider_response` does NOT
// fire on this path) — and notify the envelope's `message` once. The text is
// the server's, so wording changes with a
// deploy, never a CLI release.
//
// Lives in packages/cli, not packages/pi-ads: the ads package's structural
// gate pins its hook surface; this is a separate, closed-listed extension.
import { withoutModelPersistence } from "./default-model";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { formatLimitNotice } from "@freepi/shared";
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { FUSION_ID, FUSION_PICKER_ID } from "./fusion";
import { DEFENSE_PROVIDER_NAME, PRIVATE_PROVIDER_NAME, PROVIDER_NAME, isPrivateProvider } from "./provider";
import { isByoProvider } from "@freepi/pi-ads";
import { byoProviderLabel } from "./byo";
import { createFreeFallbackPromptComponent, type FreeFallbackChoice } from "./free-fallback-prompt";

export interface FreeModelCandidate {
  provider: string;
  id: string;
  name?: string;
  unavailable?: boolean;
}

export interface CreateErrorNoticeOptions {
  /** Injected clock for the dedupe window; defaults to Date.now. */
  now?: () => number;
  /** Timezone for long-wait "back at" clocks. Unset = the process local zone. */
  timeZone?: string;
  /** Extra first-session refill card when remaining credits run low. */
  extraNotice?: (env: ParsedEnvelope) => string | undefined;
  /** Free unlimited models from the catalog, best first. Setting it turns on the switch-and-resend offer. */
  freeModels?: () => FreeModelCandidate[];
  /** Free daily-allowance models from the catalog, best first. Used for paid-model refusals when no free-unlimited model is listed. */
  allowanceFreeModels?: () => FreeModelCandidate[];
  /** Resolves a friendly display name for a fallback model (used in the one-keystroke prompt and non-interactive hint). */
  modelDisplayName?: (model: { provider: string; id: string }) => string | undefined;
  /** Premium-only models in picker order. With `premiumCredits` it turns on the paid-credit offer shown when the free models are overloaded. */
  paidModels?: () => Array<{ provider: string; id: string; name: string }>;
  /** Premium credits the user holds; undefined = unreadable. */
  premiumCredits?: () => Promise<number | undefined>;
  /** Called after the user says yes, so the saved-credits guard does not ask the same question again. */
  onPaidAccepted?: () => void;
  /** True only when stdin and stdout are both a terminal. The offer needs it: launchPi always builds the interactive mode, so a pipe would otherwise block on the selector. */
  terminal?: boolean;
  /**
   * Mid-session `upgrade_required`. Return "handled" to skip the default notify
   * (the treatment prompt already ran, or the TUI is shutting down to relaunch).
   */
  onUpgradeRequired?: (ctx: ExtensionContext, env: ParsedEnvelope) => Promise<"handled" | "fallback">;
  /** Optional shared tracker so auto-fallback paths (like compact-fallback) avoid resending into an active limit. */
  limitTracker?: ActiveLimitTracker;
  /**
   * Treatment of no_serving_recovery. Missing / false = control (today's
   * generic upstream_error line, no one-key retry).
   */
  noServingRecovery?: boolean;
  /** Fire-and-forget experiment pings (offer_shown / offer_accepted / retry_succeeded). */
  reportNoServing?: (event: "offer_shown" | "offer_accepted" | "offer_declined" | "retry_succeeded" | "paid_model_auto_switch") => void;
  /** Open the /model picker. Treatment `m` path. */
  openModelPicker?: (ctx: ExtensionContext) => void | Promise<void>;
}

export interface ActiveLimitTracker {
  record(env: ParsedEnvelope, isOnFreeModel: boolean, nowMs: number): void;
  clear(): void;
  isAccountLimitActive(nowMs: number): boolean;
  isFreeModelLimitActive(nowMs: number): boolean;
}

const DEFAULT_LIMIT_COOLDOWN_MS = 60_000;
const MAX_LIMIT_COOLDOWN_MS = 300_000;

/** Tracks recently observed account-wide or free-model limits so auto-fallback paths do not resend straight into them. */
export function createActiveLimitTracker(): ActiveLimitTracker {
  let accountUntil = -Infinity;
  let freeModelUntil = -Infinity;
  return {
    record(env, isOnFreeModel, nowMs) {
      const cooldown = Math.min(
        Math.max((env.retry_after_seconds ?? 60) * 1000, DEFAULT_LIMIT_COOLDOWN_MS),
        MAX_LIMIT_COOLDOWN_MS,
      );
      if (env.code === "hourly_ceiling" || env.code === "concurrent_session") {
        accountUntil = Math.max(accountUntil, nowMs + cooldown);
      } else if (isOnFreeModel && (env.code === "daily_cap" || env.code === "rolling_cap" || env.code === "cap_hit")) {
        freeModelUntil = Math.max(freeModelUntil, nowMs + cooldown);
      }
    },
    clear() {
      accountUntil = -Infinity;
      freeModelUntil = -Infinity;
    },
    isAccountLimitActive(nowMs) {
      return nowMs < accountUntil;
    },
    isFreeModelLimitActive(nowMs) {
      return nowMs < freeModelUntil;
    },
  };
}

/** Message of the error frame the server writes into an already-started stream; the SDK drops its code, so match the text. */
export const UPSTREAM_ERROR_FRAME_MESSAGE = "upstream returned an error frame";

/** Shown when a free account picks a model that needs premium credits. */
export const PREMIUM_MODEL_NOTICE = "This model needs premium credits. Get some with /buy-credits, or switch to another model with /model. Check your balance at freepi.ai/dashboard.";

/** Shown for upstream_error (the model's provider failed); the server's own text is a bare status. */
export const PROVIDER_FAILING_NOTICE = "This model's provider is failing right now. Try again in a moment, or switch models with /model.";

/** Shown for a 401 envelope: the stored token is no longer valid. */
export const SIGNIN_EXPIRED_NOTICE = "Your Freepi sign-in has expired. Run /login, or restart free-pi-cli.";

export const CONNECTION_NOTICE = "Can't reach Freepi right now (connection error). Check your internet connection.";
/** Shown for an empty-body 499 (the openai SDK text "499 status code (no body)"). No automatic resend: the server may already have reached the model, and output or tool calls may have happened. */
export const INTERRUPTED_NOTICE = "The request was interrupted before it finished. You can send your message again.";
export const CONTENT_FILTER_NOTICE = "The model's reply was blocked by a content filter. Try rephrasing your request.";

/** Copy for the one-time offer after a limit refusal. */
export const FREE_OFFER_TITLE = "Switch to the free model and resend this prompt?";
export const FREE_OFFER_ACCEPT = "Switch and resend";
export const FREE_OFFER_DECLINE = "Stay on this model";
export const PAID_OFFER_ACCEPT = "Use paid credits";
export const PAID_OFFER_DECLINE = "Not now";
export const paidOfferTitle = (name: string, credits: number) => `The free models are busy. Use your paid credits on ${name} to continue? (${credits.toLocaleString("en-US")} credits left)`;
export const paidOfferSwitched = (name: string) => `Switched to ${name} (paid credits). Sending your prompt again.`;
export const FREE_OFFER_SWITCHED = "Switched to the free model. Sending your prompt again.";
export const freeOfferSwitched = (name: string) => `Switched to ${name} (free). Sending your prompt again.`;

/** Clear one-line actionable hint emitted in non-interactive / piped mode instead of blocking on a prompt. */
export function nonInteractiveFreeHint(modelId: string, modelName?: string): string {
  const named = modelName && modelName !== modelId ? ` (${modelName})` : "";
  return `Free fallback: rerun with --model ${modelId}${named} or run /model ${modelId}, or add credits with /buy-credits.`;
}

/** pi retries a 429 up to 3 times within seconds; one notice per code per window is enough. */
export const NOTICE_DEDUPE_MS = 15_000;

export interface ParsedEnvelope {
  status: number;
  code: string;
  message: string;
  limit?: string;
  retry_after_seconds?: number;
  clears_at?: string;
  remaining_credits_today?: number;
  allowance_credits?: number;
  lane?: "slow";
  hourly_ceiling?: number;
  /** Keep the server message (GitHub sign-in prompt) instead of the generic hourly line. */
  prompt?: "github_signin";
  copy_variant?: "control" | "treatment";
  /** no_serving_step recovery. Nested in `error` so the openai SDK keeps it. */
  reason?: NoServingReason;
  suggested_model?: string;
}

export const NO_SERVING_RECOVERY = "no_serving_recovery";
export type NoServingReason = "route_unavailable" | "credits_required";

function asNoServingReason(value: unknown): NoServingReason | undefined {
  return value === "route_unavailable" || value === "credits_required" ? value : undefined;
}

/** Structured no_serving_step recovery from the server envelope. */
export function parseNoServingRecovery(env: ParsedEnvelope): { reason: NoServingReason; suggestedModel?: string } | undefined {
  if (!env.reason) return undefined;
  const suggested = env.suggested_model?.trim();
  return { reason: env.reason, suggestedModel: suggested || undefined };
}

export function noServingReasonLine(reason: NoServingReason): string {
  return reason === "credits_required"
    ? "This model needs credits this account doesn't have."
    : "This model has no healthy route right now.";
}

export function noServingNonInteractiveHint(targetId?: string, targetName?: string): string {
  if (targetId) {
    const named = targetName && targetName !== targetId ? ` (${targetName})` : "";
    return `Run /model ${targetId}${named} and retry, or pick another model with /model.`;
  }
  return "Run /model to pick another model, then retry.";
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Parses pi's `"<status>: {json}"` errorMessage into the server envelope. Returns undefined for anything else (never throws). */
export function parseErrorEnvelope(errorMessage: unknown): ParsedEnvelope | undefined {
  if (typeof errorMessage !== "string") return undefined;
  const m = /^(\d{3}): (\{[\s\S]*\})\s*$/.exec(errorMessage);
  if (!m) return undefined;
  try {
    const body = JSON.parse(m[2]!) as {
      message?: unknown;
      code?: unknown;
      limit?: unknown;
      retry_after_seconds?: unknown;
      clears_at?: unknown;
      remaining_credits_today?: unknown;
      allowance_credits?: unknown;
      lane?: unknown;
      hourly_ceiling?: unknown;
      prompt?: unknown;
      copy_variant?: unknown;
      reason?: unknown;
      suggested_model?: unknown;
      error?: { message?: unknown; code?: unknown; reason?: unknown; suggested_model?: unknown };
    };
    const message = body.message ?? body.error?.message;
    const code = body.code ?? body.error?.code;
    if (typeof message !== "string" || message.trim() === "") return undefined;
    const parsed: ParsedEnvelope = {
      status: Number(m[1]),
      code: typeof code === "string" ? code : "unknown",
      message,
    };
    const limit = optionalString(body.limit);
    const retryAfter = optionalNumber(body.retry_after_seconds);
    const clearsAt = optionalString(body.clears_at);
    const remaining = optionalNumber(body.remaining_credits_today);
    const allowance = optionalNumber(body.allowance_credits);
    if (limit) parsed.limit = limit;
    if (retryAfter !== undefined) parsed.retry_after_seconds = retryAfter;
    if (clearsAt) parsed.clears_at = clearsAt;
    if (remaining !== undefined) parsed.remaining_credits_today = remaining;
    if (allowance !== undefined) parsed.allowance_credits = allowance;
    const ceiling = optionalNumber(body.hourly_ceiling);
    if (body.lane === "slow") parsed.lane = "slow";
    if (ceiling !== undefined) parsed.hourly_ceiling = ceiling;
    if (body.prompt === "github_signin") parsed.prompt = "github_signin";
    if (body.copy_variant === "control" || body.copy_variant === "treatment") {
      parsed.copy_variant = body.copy_variant;
    }
    const reason = asNoServingReason(body.reason) ?? asNoServingReason(body.error?.reason);
    if (reason) parsed.reason = reason;
    const suggested = optionalString(body.suggested_model) ?? optionalString(body.error?.suggested_model);
    if (suggested) parsed.suggested_model = suggested;
    return parsed;
  } catch {
    return undefined;
  }
}

/** Plain limit line from structured extras; falls back to the server's message. */
export function formatLimitEnvelope(env: ParsedEnvelope, opts?: { timeZone?: string }): string {
  // The credit-only wall says "credit users"; say which credits and how to get them, unless the server already does.
  if (env.code === "model_requires_credits" && !/premium credit/i.test(env.message)) return PREMIUM_MODEL_NOTICE;
  // concurrent_session carries a recovery hint (/close-other-session) that the generic line would drop.
  // Guest hourly_ceiling carries the GitHub sign-in prompt the same way.
  if (
    env.code === "concurrent_session" ||
    SERVER_MESSAGE_CODES.has(env.code) ||
    env.prompt === "github_signin" ||
    env.copy_variant === "treatment" ||
    typeof env.remaining_credits_today !== "number"
  ) {
    return env.message;
  }
  return formatLimitNotice(
    {
      limit: env.limit ?? env.code,
      retry_after_seconds: env.retry_after_seconds,
      clears_at: env.clears_at,
      remaining_credits_today: env.remaining_credits_today,
      allowance_credits: env.allowance_credits,
      lane: env.lane,
      hourly_ceiling: env.hourly_ceiling,
    },
    { localTime: true, timeZone: opts?.timeZone, copyStyle: env.copy_variant },
  );
}

/** Expected walls (wait, buy, sign in): information with a next step, not a warning or error. */
const LIMIT_CODES = new Set([
  "guest_allowance", "daily_cap", "queue_wait", "rolling_cap", "hourly_ceiling", "concurrent",
  "concurrent_session", "model_requires_credits", "global_cap", "upgrade_required", "guest_unavailable",
  "account_review", "ads_required", "region_unavailable", "premium_allowance", "model_at_capacity",
  "context_too_long_for_fallback", "context_too_long", "reward_required", "cap_hit",
  "insufficient_credits", "credits_required", "premium_only", "premium_required", "insufficient_premium_credits",
]);

/** Codes whose text is owned by the spend_rules table (edited without a CLI release): show the server's message as is. */
const SERVER_MESSAGE_CODES = new Set([
  "concurrent", "reward_required", "premium_allowance", "model_at_capacity", "context_too_long_for_fallback", "context_too_long",
  "insufficient_credits", "credits_required", "premium_only", "premium_required", "insufficient_premium_credits",
]);

/**
 * Walls that cannot clear inside pi's retry backoff (hourly ceiling, daily/rolling cap hits,
 * concurrent session), so an auto-retry only re-prints the refusal and ends in a gave-up line
 * (#1959, #2100). Their message_end rewrite must classify NON-retryable to pi — the opposite of
 * transient envelopes, which keep the status suffix to preserve pi's retry decision.
 */
export const NON_RETRYABLE_LIMIT_CODES = new Set([
  "hourly_ceiling",
  "daily_cap",
  "rolling_cap",
  "cap_hit",
  "concurrent_session",
]);
export const NON_RETRYABLE_UNAVAILABLE_CODES = new Set([
  "image_screen_unavailable",
  "attribution_unavailable",
]);

/**
 * Size refusals that a shorter conversation fixes: the prompt caps and the slow tier's input limit (context_too_long), the character
 * budget (context_ceiling) and the request body limit (payload_too_large). pi does not know these codes, so the message_end rewrite
 * words them as a context overflow and pi's own recovery compacts once and resends inside the same run (AgentSession._checkCompaction).
 * Not here on purpose: first_prompt_too_long (the latest message is the problem, compacting keeps it), context_too_long_for_fallback
 * (the cheap route is down for now; history is not thrown away for that). context_length_exceeded already reads as an overflow to pi.
 */
export const COMPACT_AND_RETRY_CODES = new Set(["context_too_long", "context_ceiling", "payload_too_large"]);

/** Shown when a turn ends on a size refusal: nothing to compact, or the resend was refused too. */
export const STILL_TOO_LONG_NOTICE =
  "Freepi could not shorten this conversation enough to send it. Start a new session with /new, or send your last message again without large pasted text or files.";

/** Fixed non-retryable line for a NON_RETRYABLE_LIMIT_CODES wall whose server wording itself ever looks transient to pi's matcher. */
export const HOURLY_LIMIT_FALLBACK = "This account hit its hourly limit; try again after it resets.";
export const CAP_LIMIT_FALLBACK = "This account reached its usage limit; try again after it resets or use /buy-credits.";
export const CONCURRENT_SESSION_FALLBACK = "Another Freepi session is already active; close it with /close-other-session or wait for it to finish.";

function nonRetryableFallbackFor(code: string): string {
  if (code === "concurrent_session") return CONCURRENT_SESSION_FALLBACK;
  if (code === "daily_cap" || code === "rolling_cap" || code === "cap_hit") return CAP_LIMIT_FALLBACK;
  if (PAID_MODEL_REFUSAL_CODES.has(code)) return PREMIUM_MODEL_NOTICE;
  if (NON_RETRYABLE_UNAVAILABLE_CODES.has(code)) return IMAGE_SCREEN_UNAVAILABLE_FALLBACK;
  if (IMAGE_REFUSAL_CODES.has(code)) return IMAGE_REFUSED_FALLBACK;
  return HOURLY_LIMIT_FALLBACK;
}

/** Fixed non-retryable line for image screening / attribution 503 outages so pi prints it once instead of retrying 4 times (#2307). */
export const IMAGE_SCREEN_UNAVAILABLE_FALLBACK = "Image safety checking is offline right now due to a server outage (your account is not restricted). Send your request without the image, or resend in a moment.";

/**
 * Limits the free model is not subject to, so a switch-and-resend can succeed:
 * daily_cap and queue_wait are raised only inside the wall branches that a free model skips (`else if (particleFree)`, l.932, comes
 * first); rolling_cap is `rollingCapHit && !particleFree` (l.1032); premium_allowance's spend rules treat a
 * free model as the default model (l.1138) and the tier wall only applies to premium models (l.1168); model_at_capacity is about
 * the requested model's own route (l.737, 1953); model_requires_credits is waived for a free model (`particleStrict`, l.799).
 * Account codes (ads_required, account_review, region_unavailable, concurrent_session, guest walls) and global_cap bind every model.
 */
export const FREE_OFFER_CODES = new Set(["daily_cap", "queue_wait", "rolling_cap", "premium_allowance", "model_at_capacity", "model_requires_credits"]);

/** Codes that refuse a paid-model / credit-only turn when a free model can take over. */
export const PAID_MODEL_REFUSAL_CODES = new Set([
  "model_requires_credits",
  "premium_allowance",
  "insufficient_credits",
  "credits_required",
  "premium_only",
  "premium_required",
  "insufficient_premium_credits",
  "reward_required",
]);

/** Account-wide or global refusals that no model switch can bypass. */
const ACCOUNT_OR_GLOBAL_BLOCK_CODES = new Set([
  "ads_required", "account_review", "region_unavailable", "concurrent_session", "concurrent",
  "guest_allowance", "guest_unavailable", "guest_login_required", "global_cap", "hourly_ceiling",
  "upstream_error", "upgrade_required", "unauthorized", "consent_required", "ip_blocked",
  "context_too_long", "context_too_long_for_fallback", "context_ceiling", "first_prompt_too_long",
  "payload_too_large", "bad_request",
]);

/** True when the refusal is a paid-model or credit-only rejection (402, spend_rule:free-credits-three-models, credits_required, premium_only, 429 credit-required). */
export function isPaidModelRefusal(env: ParsedEnvelope): boolean {
  if (ACCOUNT_OR_GLOBAL_BLOCK_CODES.has(env.code)) return false;
  if (PAID_MODEL_REFUSAL_CODES.has(env.code)) return true;
  if (env.status === 402) return true;
  if (env.status === 403 || env.status === 409 || env.status === 429) {
    if (env.limit === "spend_breaker" || env.limit === "free_spend_stop" || env.limit === "free-credits-three-models") return true;
    if (/\b(premium|credits?_only|requires?\s+credits?|insufficient\s+credits?)\b/i.test(env.message)) return true;
  }
  return false;
}

/** True when switching to a free model can resolve this refusal. */
export function isFreeOfferEligible(env: ParsedEnvelope): boolean {
  return !ACCOUNT_OR_GLOBAL_BLOCK_CODES.has(env.code) && (FREE_OFFER_CODES.has(env.code) || isPaidModelRefusal(env));
}

/** True when the daily free allowance itself is exhausted (only free_unlimited models can succeed). */
export function isDailyExhaustionRefusal(env: ParsedEnvelope): boolean {
  return (
    env.code === "daily_cap" ||
    env.code === "rolling_cap" ||
    env.code === "queue_wait" ||
    env.code === "cap_hit" ||
    (env.code === "insufficient_credits" &&
      (env.remaining_credits_today === 0 || /free allowance/i.test(env.message)))
  );
}

export interface SelectedFreeFallback {
  target: FreeModelCandidate;
  isUnlimited: boolean;
}

/** Picks the best available free fallback model from the catalog, avoiding the active model and unavailable entries. */
export function selectFreeFallbackTarget(
  env: ParsedEnvelope,
  currentModel: { provider: string; id: string } | undefined,
  modelRegistry: { find(provider: string, id: string): unknown } | undefined,
  opts: Pick<CreateErrorNoticeOptions, "freeModels" | "allowanceFreeModels">,
): SelectedFreeFallback | undefined {
  if (isFusion(currentModel)) return undefined;
  const isCurrent = (m: FreeModelCandidate) => m.provider === currentModel?.provider && m.id === currentModel?.id;
  const pickFrom = (list: FreeModelCandidate[]) => {
    if (list.length === 0 || list.some(isCurrent)) return undefined;
    const available = list.filter((m) => !m.unavailable);
    if (available.length === 0) return undefined;
    if (!modelRegistry) return available[0];
    return available.find((m) => Boolean(modelRegistry.find(m.provider, m.id))) ?? available[0];
  };
  const unlimited = opts.freeModels?.() ?? [];
  const unlimitedTarget = pickFrom(unlimited);
  if (unlimitedTarget) return { target: unlimitedTarget, isUnlimited: true };
  if (isDailyExhaustionRefusal(env) || !isPaidModelRefusal(env) || env.remaining_credits_today === 0) return undefined;
  const allowance = opts.allowanceFreeModels?.() ?? [];
  const allowanceTarget = pickFrom(allowance);
  if (allowanceTarget) return { target: allowanceTarget, isUnlimited: false };
  return undefined;
}

/**
 * Recovery target for no_serving_step. Uses the server's suggested_model only
 * when it is a listed free model. Never returns a paid/credit-only id.
 */
export function selectNoServingTarget(
  env: ParsedEnvelope,
  currentModel: { provider: string; id: string } | undefined,
  modelRegistry: { find(provider: string, id: string): unknown } | undefined,
  opts: Pick<CreateErrorNoticeOptions, "freeModels" | "allowanceFreeModels">,
): SelectedFreeFallback | undefined {
  const recovery = parseNoServingRecovery(env);
  const suggested = recovery?.suggestedModel;
  if (!suggested) return undefined;
  const isCurrent = (m: FreeModelCandidate) => m.provider === currentModel?.provider && m.id === currentModel?.id;
  const listed = [...(opts.freeModels?.() ?? []), ...(opts.allowanceFreeModels?.() ?? [])];
  const match = listed.find((m) => m.id === suggested && !m.unavailable && !isCurrent(m));
  if (!match) return undefined;
  if (modelRegistry && !modelRegistry.find(match.provider, match.id)) return undefined;
  const unlimited = (opts.freeModels?.() ?? []).some((m) => m.id === match.id);
  return { target: match, isUnlimited: unlimited };
}

const isFusion = (model: { provider: string; id: string } | undefined): boolean =>
  model?.provider === PROVIDER_NAME && (model.id === FUSION_ID || model.id === FUSION_PICKER_ID);

/** Id of the newest user message on the branch: the prompt this refusal belongs to (pi's retries of it share the id). */
function lastUserEntryId(ctx: ExtensionContext): string {
  const branch = ctx.sessionManager.getBranch() as Array<{ id: string; type: string; message?: { role?: string } }>;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i]!.type === "message" && branch[i]!.message?.role === "user") return branch[i]!.id;
  }
  return "";
}

/** Field on a rewritten error message holding the original `"<status>: {json}"` text. pi copies the final message_end replacement onto its own message object (and persists it), so an enumerable field survives where object identity does not. pi-ai's provider serializers build requests from role/content only, so it is never sent to the API. */
export const RAW_ERROR_FIELD = "freePiRawError";

/** The error text as pi recorded it, before the inline rewrite. Readers that parse the envelope use this. */
export function rawErrorMessage(msg: object | undefined): string | undefined {
  if (!msg) return undefined;
  const m = msg as { [RAW_ERROR_FIELD]?: unknown; errorMessage?: string };
  return typeof m[RAW_ERROR_FIELD] === "string" ? (m[RAW_ERROR_FIELD] as string) : m.errorMessage;
}

function envelopeOf(raw: unknown): ParsedEnvelope | undefined {
  return raw === UPSTREAM_ERROR_FRAME_MESSAGE
    ? { status: 502, code: "upstream_error", message: UPSTREAM_ERROR_FRAME_MESSAGE }
    : parseErrorEnvelope(raw);
}

// The server's overloaded text (a free request with no paid fallback, outside US/CA/AU/NZ) is shown as sent; other upstream_error text stays generic.
const friendlyText = (env: ParsedEnvelope, timeZone?: string): string =>
  env.code === "upstream_error" ? (/\boverloaded\b/i.test(env.message) ? env.message : PROVIDER_FAILING_NOTICE)
    : env.code === "unauthorized" ? SIGNIN_EXPIRED_NOTICE
    : formatLimitEnvelope(env, { timeZone });

/** True for the providers that talk to the free-pi server; another provider's errors (FREEPI_KEEP_ENV_PROVIDERS) stay raw. */
export const isFreePiProvider = (provider: unknown): boolean =>
  provider === PROVIDER_NAME || provider === DEFENSE_PROVIDER_NAME || provider === PRIVATE_PROVIDER_NAME;

/** Friendly text for the known non-envelope shapes (openai SDK transport errors, bare or HTML 5xx, pi-ai finish reasons). Unknown text returns undefined. */
export function friendlyRawText(raw: string): string | undefined {
  const text = raw.trim();
  if (/^(?:connection error\.?|request timed out\.?|terminated|fetch failed)$/i.test(text)) return CONNECTION_NOTICE;
  if (/^499 status code \(no body\)$/i.test(text)) return INTERRUPTED_NOTICE;
  const http = /^(5\d\d)(?: status code \(no body\)$|\s*<(?:!doctype html|html)\b)/i.exec(text);
  if (http) return `${PROVIDER_FAILING_NOTICE} (HTTP ${http[1]})`;
  const finish = /^Provider finish_reason: (\w+)$/.exec(text);
  if (finish) return finish[1] === "content_filter" ? CONTENT_FILTER_NOTICE : `${PROVIDER_FAILING_NOTICE} (${finish[1]!.replace(/_/g, " ")})`;
  return undefined;
}

/** Friendly text for any recorded error text: the server envelope or a known raw shape. */
export function friendlyError(raw: string | undefined, timeZone?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const env = envelopeOf(raw);
  return env ? friendlyText(env, timeZone) : friendlyRawText(raw);
}

/**
 * One line for an error from a provider on the user's own key: which provider, what it means, and the next step. Undefined for any
 * other provider or an error shape not recognised here (pi's own text is then shown unchanged).
 */
export function byoErrorText(provider: unknown, raw: string): string | undefined {
  if (typeof provider !== "string" || !isByoProvider(provider)) return undefined;
  const name = byoProviderLabel(provider);
  const text = raw.trim();
  const status = /^(\d{3})\b/.exec(text)?.[1] ?? /\b(?:status code|HTTP)\s*(\d{3})\b/i.exec(text)?.[1];
  const switchBack = "/model to switch to a Freepi model.";
  if (status === "401" || status === "403") return `${name} did not accept your API key (HTTP ${status}). Run /connect to replace it, or ${switchBack}`;
  if (status === "402") return `${name} says your account is out of credit (HTTP 402). Add credit at ${name}, or ${switchBack}`;
  if (status === "429") return `${name} is rate-limiting your key (HTTP 429). Wait a minute, or ${switchBack}`;
  if (status?.startsWith("5")) return `${name} is not responding (HTTP ${status}). Try again, or ${switchBack}`;
  if (!status && /^(?:connection error\.?|request timed out\.?|terminated|fetch failed)$/i.test(text)) return `${name} is not responding. Try again, or ${switchBack}`;
  return undefined;
}

/**
 * The replacement text for a NON_RETRYABLE_LIMIT_CODES wall (#1959): the friendly line, or a fixed
 * non-retryable fallback when that still reads transient to pi's retry matcher. Undefined when the
 * resulting text is not both non-retryable and isContextOverflow-identical — the raw error is then
 * left as pi recorded it.
 * Shared by the lead's message_end rewrite and the subagent no-retry extension (#2100).
 * Context window 0 = the text check only.
 */
export function nonRetryableErrorText(msg: { errorMessage?: unknown }, friendly: string, code = "hourly_ceiling"): string | undefined {
  const text = isRetryableAssistantError({ ...msg, errorMessage: friendly } as never) ? nonRetryableFallbackFor(code) : friendly;
  const next = { ...msg, errorMessage: text } as never;
  return !isRetryableAssistantError(next) && isContextOverflow(next, 0) === isContextOverflow(msg as never, 0) ? text : undefined;
}

/**
 * Server image refusals: the image itself is refused (corrupt/unsupported/not allowed), so the
 * turn ends once with an actionable line instead of looping, and the context sanitizer below
 * strips the image so later turns are not poisoned by resending it (#30).
 */
export const IMAGE_REFUSAL_CODES = new Set([
  "image_unscreenable",
  "image_input_not_allowed",
  "image_rejected",
  "image_input_disabled",
]);

/** Fixed line when a server image refusal's own wording still looks transient to pi's matcher. */
export const IMAGE_REFUSED_FALLBACK =
  "Freepi refused that image (corrupt, unsupported, or not allowed.), so it was not sent. Convert it to a standard PNG or JPEG and send it again; the image was removed from this conversation.";

function isNonRetryableTerminalEnvelope(env: ParsedEnvelope): boolean {
  return (
    NON_RETRYABLE_LIMIT_CODES.has(env.code) ||
    (env.status === 503 && NON_RETRYABLE_UNAVAILABLE_CODES.has(env.code)) ||
    (env.status === 429 && isPaidModelRefusal(env)) ||
    IMAGE_REFUSAL_CODES.has(env.code)
  );
}

function terminalErrorText(msg: { errorMessage?: unknown }, env: ParsedEnvelope, timeZone?: string): string | undefined {
  if (!isNonRetryableTerminalEnvelope(env)) return undefined;
  const fallbackCode = PAID_MODEL_REFUSAL_CODES.has(env.code) || isPaidModelRefusal(env) ? "model_requires_credits" : env.code;
  return nonRetryableErrorText(msg, friendlyText(env, timeZone), fallbackCode);
}

/**
 * The friendly line for a COMPACT_AND_RETRY_CODES refusal, worded so pi's overflow check matches it. Main session only: when pi cannot
 * compact it drops the refused reply, and a subagent reads its result from the last reply, so it would report an old answer as done.
 */
function tooLongErrorText(msg: { errorMessage?: unknown }, env: ParsedEnvelope, timeZone?: string): string | undefined {
  if (!COMPACT_AND_RETRY_CODES.has(env.code)) return undefined;
  const suffix = `prompt too long, HTTP ${env.status}`;
  const friendly = friendlyText(env, timeZone);
  // The bare suffix covers server text (edited without a CLI release) that pi would read as a rate limit.
  return [friendly, `${friendly} (${suffix})`, suffix].find((errorMessage) => isContextOverflow({ ...msg, errorMessage } as never, 0));
}

/**
 * Shared message_end rewrite for terminal non-retryable walls (NON_RETRYABLE_LIMIT_CODES and 503
 * NON_RETRYABLE_UNAVAILABLE_CODES) across main sessions and subagents, and, with `compactTooLong`, for size
 * refusals pi must compact on (COMPACT_AND_RETRY_CODES).
 * Returns the replacement message (carrying RAW_ERROR_FIELD) or undefined if untouched.
 */
export function rewriteNonRetryableLimitMessage<T extends { role?: string; provider?: unknown; stopReason?: string; errorMessage?: unknown }>(
  msg: T,
  timeZone?: string,
  compactTooLong = false,
): (T & { errorMessage: string; [RAW_ERROR_FIELD]: string }) | undefined {
  if (msg.role !== "assistant" || msg.stopReason !== "error" || typeof msg.errorMessage !== "string") return undefined;
  if (!isFreePiProvider(msg.provider)) return undefined;
  const env = envelopeOf(msg.errorMessage);
  if (env === undefined) return undefined;
  const text = terminalErrorText(msg, env, timeZone) ?? (compactTooLong ? tooLongErrorText(msg, env, timeZone) : undefined);
  if (text === undefined) return undefined;
  return { ...msg, errorMessage: text, [RAW_ERROR_FIELD]: msg.errorMessage };
}

/** A switch made to recover from a refusal is for this session only; the saved default stays the user's own pick. */
const switchForRecovery = (pi: ExtensionAPI, model: Parameters<ExtensionAPI["setModel"]>[0]) => withoutModelPersistence(() => pi.setModel(model));

// --- image context sanitizing (#30) -----------------------------------------------------------------------------------
// pi-ai downgrades image blocks for text-only models to "(image omitted: model does not support images)",
// which makes the model report it cannot see the image and stop. And when the server refuses an image
// outright (corrupt/unsupported), the image stays in history and every resend fails the same way. The
// context handler below runs before that downgrade: for a text-only model it replaces image blocks with a
// path-aware look_at_image instruction, and after an image refusal it replaces them with a removal note.

type ContextMessage = { role?: string; content?: unknown; errorMessage?: unknown; [key: string]: unknown };
type ContentBlock = { type?: string; text?: string; [key: string]: unknown };

const IMAGE_REMOVED_NOTE =
  "[image omitted: Freepi refused that image earlier (corrupt, unsupported, or not allowed), so it was removed to let this conversation continue. Convert it to a standard PNG or JPEG and send it again.]";

const imageOmittedText = (path: string | undefined): string =>
  path
    ? `(image omitted: this model cannot read images directly. Call look_at_image with path "${path}" to inspect it.)`
    : "(image omitted: this model cannot read images directly. Call look_at_image on the image the user referenced to inspect it.)";

/** The file path an upstream @file attachment names in the same message, if any. */
function fileNameIn(content: readonly ContentBlock[]): string | undefined {
  for (const part of content) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    const m = /<file name="([^"]+)"/.exec(part.text);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

/** True when the transcript already contains a server image refusal. */
function historyHasImageRefusal(messages: readonly ContextMessage[]): boolean {
  for (const msg of messages) {
    if (msg.role !== "assistant" || msg.stopReason !== "error") continue;
    const raw = rawErrorMessage(msg) ?? (typeof msg.errorMessage === "string" ? msg.errorMessage : "");
    for (const code of IMAGE_REFUSAL_CODES) if (raw.includes(`"${code}"`)) return true;
  }
  return false;
}

/**
 * Rewrites image blocks for the outgoing request. Returns the original array untouched when nothing
 * changed. Exported for tests.
 */
export function sanitizeImageContext(messages: readonly ContextMessage[], modelInput: readonly string[] | undefined): ContextMessage[] | undefined {
  const refused = historyHasImageRefusal(messages);
  const textOnly = Array.isArray(modelInput) && !modelInput.includes("image");
  if (!refused && !textOnly) return undefined;
  // toolCall id -> path, so a read/look_at_image result can name the file it returned.
  const pathByCallId = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content as ContentBlock[]) {
      if (part.type !== "toolCall" || typeof part.id !== "string") continue;
      const args = (part.arguments ?? part.args ?? {}) as Record<string, unknown>;
      const path = args.path ?? args.file_path ?? args.filePath;
      if (typeof path === "string" && path) pathByCallId.set(part.id, path);
    }
  }
  let changed = false;
  const out = messages.map((msg) => {
    if ((msg.role !== "user" && msg.role !== "toolResult") || !Array.isArray(msg.content)) return msg;
    const content = msg.content as ContentBlock[];
    if (!content.some((b) => b?.type === "image")) return msg;
    changed = true;
    const path =
      fileNameIn(content) ??
      (typeof msg.toolCallId === "string" ? pathByCallId.get(msg.toolCallId) : undefined);
    const note = refused ? IMAGE_REMOVED_NOTE : imageOmittedText(path);
    const replaced: ContentBlock[] = [];
    let previousWasNote = false;
    for (const block of content) {
      if (block?.type === "image") {
        if (!previousWasNote) replaced.push({ type: "text", text: note });
        previousWasNote = true;
        continue;
      }
      replaced.push(block);
      previousWasNote = block?.type === "text" && block.text === note;
    }
    return { ...msg, content: replaced };
  });
  return changed ? out : undefined;
}

export function createErrorNoticeExtension(opts: CreateErrorNoticeOptions = {}): InlineExtension {
  const lastAt = new Map<string, number>();
  const now = opts.now ?? Date.now;
  const timeZone = opts.timeZone;
  const limitTracker = opts.limitTracker ?? createActiveLimitTracker();
  const hasFreeFallback = Boolean(opts.freeModels || opts.allowanceFreeModels);
  const treatment = opts.noServingRecovery === true;
  // Offer state. `offered`: prompts already asked about (at most one offer per refused prompt, however often pi retries it).
  // `lastTurnEntryId`: the newest turn's assistant entry. `acceptedEntryId`: the refusal the user chose to resend.
  const offered = new Set<string>();
  let lastTurnEntryId: string | undefined;
  let acceptedEntryId: string | undefined;
  /** The newest turn ended on a size refusal. pi's compact-and-resend is a later turn of the same run, which clears it on success. */
  let refusedTooLong = false;

  const isInteractiveTerminal = (ctx?: Partial<ExtensionContext>): boolean =>
    opts.terminal === true && ctx?.mode === "tui" && ctx?.hasUI === true;

  const displayText = (env: ParsedEnvelope): string =>
    treatment && env.reason ? noServingReasonLine(env.reason) : friendlyText(env, timeZone);

  const nonInteractiveHintFor = (env: ParsedEnvelope, ctx?: Partial<ExtensionContext>, nowMs?: number): string | undefined => {
    if (isInteractiveTerminal(ctx) || isPrivateProvider(ctx?.model?.provider)) return undefined;
    // Call now() only when a hint can actually be produced. The injected clock
    // in error-notice tests is one tick per retry, so an extra tick here
    // would skip the 15s dedupe window.
    const noServing = treatment && Boolean(parseNoServingRecovery(env));
    if (!noServing && (!hasFreeFallback || !isFreeOfferEligible(env))) return undefined;
    const t = nowMs ?? now();
    if (limitTracker.isAccountLimitActive(t) || limitTracker.isFreeModelLimitActive(t)) return undefined;
    if (noServing) {
      const picked = selectNoServingTarget(env, ctx?.model, ctx?.modelRegistry, opts);
      const targetLabel = picked?.target.name ?? (picked ? opts.modelDisplayName?.(picked.target) : undefined);
      return noServingNonInteractiveHint(picked?.target.id, targetLabel);
    }
    const picked = selectFreeFallbackTarget(env, ctx?.model, ctx?.modelRegistry, opts);
    if (!picked) return undefined;
    const targetLabel = picked.target.name ?? opts.modelDisplayName?.(picked.target);
    return nonInteractiveFreeHint(picked.target.id, targetLabel);
  };

  let pendingRetry = false;

  /** Treatment-only: explain no_serving_step and offer Enter retry / m picker. */
  async function offerNoServing(pi: ExtensionAPI, env: ParsedEnvelope, entryId: string | undefined, ctx: ExtensionContext): Promise<boolean> {
    if (!treatment || !parseNoServingRecovery(env) || isPrivateProvider(ctx.model?.provider)) return false;
    const t = now();
    if (limitTracker.isAccountLimitActive(t) || limitTracker.isFreeModelLimitActive(t)) return true;
    if (!isInteractiveTerminal(ctx)) return true;
    const prompt = lastUserEntryId(ctx);
    if (offered.has(prompt)) return true;
    offered.add(prompt);
    const picked = selectNoServingTarget(env, ctx.model, ctx.modelRegistry, opts);
    const targetLabel = picked?.target.name ?? (picked ? opts.modelDisplayName?.(picked.target) : undefined);
    opts.reportNoServing?.("offer_shown");
    const ui = ctx.ui as { custom?: ExtensionContext["ui"]["custom"]; select?: ExtensionContext["ui"]["select"] };
    let choice: FreeFallbackChoice | undefined;
    if (typeof ui.custom === "function") {
      choice = await ui
        .custom<FreeFallbackChoice | undefined>((tui, theme, _kb, done) =>
          createFreeFallbackPromptComponent(
            {
              targetLabel,
              isUnlimited: picked?.isUnlimited ?? true,
              kind: "no_serving",
              reasonLine: noServingReasonLine(env.reason!),
            },
            tui,
            theme,
            done,
          ),
        )
        .catch(() => undefined);
    } else if (typeof ui.select === "function") {
      const accept = targetLabel ? `Switch to ${targetLabel} and retry` : undefined;
      const options = [...(accept ? [accept] : []), "Pick another model"];
      const selected = await ui.select(noServingReasonLine(env.reason!), options).catch(() => undefined);
      choice = selected === accept ? "accept" : selected === "Pick another model" ? "picker" : undefined;
    }
    if (choice === "picker") {
      opts.reportNoServing?.("offer_declined");
      await opts.openModelPicker?.(ctx);
      return true;
    }
    if (choice !== "accept" || !picked) {
      opts.reportNoServing?.("offer_declined");
      return true;
    }
    const listedFree = [...(opts.freeModels?.() ?? []), ...(opts.allowanceFreeModels?.() ?? [])].some((m) => m.id === picked.target.id);
    if (!listedFree) {
      opts.reportNoServing?.("paid_model_auto_switch");
      return true;
    }
    const model = ctx.modelRegistry.find(picked.target.provider, picked.target.id);
    if (!model || !(await switchForRecovery(pi, model))) return true;
    opts.reportNoServing?.("offer_accepted");
    ctx.ui.notify(targetLabel ? freeOfferSwitched(targetLabel) : FREE_OFFER_SWITCHED, "info");
    acceptedEntryId = entryId;
    pendingRetry = true;
    return true;
  }

  /** Ask once with a one-keystroke prompt (or select fallback); on accept switch to the free model and replay the prompt via agent_before_settle. */
  async function offerFreeModel(pi: ExtensionAPI, env: ParsedEnvelope, entryId: string | undefined, ctx: ExtensionContext): Promise<void> {
    // Never on a private model: switching and resending would send the chat outside the encryption.
    if (!hasFreeFallback || !isInteractiveTerminal(ctx) || !isFreeOfferEligible(env) || isPrivateProvider(ctx.model?.provider)) return;
    const t = now();
    if (limitTracker.isAccountLimitActive(t) || limitTracker.isFreeModelLimitActive(t)) return;
    const picked = selectFreeFallbackTarget(env, ctx.model, ctx.modelRegistry, opts);
    if (!picked) return;
    const prompt = lastUserEntryId(ctx);
    if (offered.has(prompt)) return;
    offered.add(prompt);
    const targetLabel = picked.target.name ?? opts.modelDisplayName?.(picked.target);
    const ui = ctx.ui as { custom?: ExtensionContext["ui"]["custom"]; select?: ExtensionContext["ui"]["select"] };
    let accepted = false;
    if (typeof ui.custom === "function") {
      const choice = await ui
        .custom<FreeFallbackChoice | undefined>((tui, theme, _kb, done) =>
          createFreeFallbackPromptComponent({ targetLabel, isUnlimited: picked.isUnlimited }, tui, theme, done),
        )
        .catch(() => undefined);
      accepted = choice === "accept";
    } else if (typeof ui.select === "function") {
      const choice = await ui.select(FREE_OFFER_TITLE, [FREE_OFFER_ACCEPT, FREE_OFFER_DECLINE]).catch(() => undefined);
      accepted = choice === FREE_OFFER_ACCEPT;
    }
    if (!accepted) return;
    const model = ctx.modelRegistry.find(picked.target.provider, picked.target.id);
    if (!model || !(await switchForRecovery(pi, model))) return;
    ctx.ui.notify(targetLabel ? freeOfferSwitched(targetLabel) : FREE_OFFER_SWITCHED, "info");
    acceptedEntryId = entryId;
  }

  /** Mirror of offerFreeModel: the free models are overloaded and the user holds premium credit, so ask before moving to a paid model. Nothing is billed without a yes. */
  async function offerPaidModel(pi: ExtensionAPI, env: ParsedEnvelope, entryId: string | undefined, ctx: ExtensionContext): Promise<void> {
    const atCapacity = env.code === "model_at_capacity" || (env.code === "upstream_error" && env.limit === "free_overloaded");
    if (!atCapacity || !opts.freeModels || !opts.paidModels || !opts.premiumCredits || opts.terminal !== true || ctx.mode !== "tui" || !ctx.hasUI || isFusion(ctx.model)) return;
    if (limitTracker.isAccountLimitActive(now())) return;
    if (!opts.freeModels().some((m) => m.provider === ctx.model?.provider && m.id === ctx.model?.id)) return;
    const prompt = lastUserEntryId(ctx);
    if (offered.has(prompt)) return;
    const credits = await opts.premiumCredits().catch(() => undefined);
    if (typeof credits !== "number" || credits <= 0) return;
    const target = opts.paidModels().find((m) => ctx.modelRegistry.find(m.provider, m.id));
    if (!target) return;
    offered.add(prompt);
    const choice = await ctx.ui.select(paidOfferTitle(target.name, credits), [PAID_OFFER_ACCEPT, PAID_OFFER_DECLINE]).catch(() => undefined);
    if (choice !== PAID_OFFER_ACCEPT) return;
    const model = ctx.modelRegistry.find(target.provider, target.id);
    if (!model || !(await switchForRecovery(pi, model))) return;
    opts.onPaidAccepted?.();
    ctx.ui.notify(paidOfferSwitched(target.name), "info");
    acceptedEntryId = entryId;
  }

  return {
    name: "free-pi-error-notice",
    factory(pi: ExtensionAPI) {
      // Before pi-ai downgrades images for text-only models (which then sees only
      // "(image omitted: model does not support images)" and stops), and after a server image
      // refusal (which would otherwise poison every resend), rewrite the image blocks.
      pi.on("context", (event, ctx) => {
        const messages = sanitizeImageContext(event.messages as ContextMessage[], ctx.model?.input);
        return messages ? { messages: messages as typeof event.messages } : undefined;
      });
      // pi prints `Error: ${errorMessage}` inline; swap the raw JSON for the friendly text. The original rides on the
      // replacement message as RAW_ERROR_FIELD for turn_end readers (rawErrorMessage).
      pi.on("message_end", (event, ctx) => {
        const msg = event.message as { role?: string; provider?: unknown; stopReason?: string; errorMessage?: unknown };
        if (msg.role !== "assistant" || msg.stopReason !== "error" || typeof msg.errorMessage !== "string") return;
        if (isByoProvider(msg.provider as string)) {
          // The user's own provider: name it and the next step, never raw JSON. pi's retry and overflow decisions must not change;
          // when the short text would change them, the provider's own text rides along in brackets.
          const friendly = byoErrorText(msg.provider, msg.errorMessage);
          if (!friendly) return;
          const keeps = (text: string) => {
            const next = { ...msg, errorMessage: text } as never;
            return isRetryableAssistantError(next) === isRetryableAssistantError(msg as never) && isContextOverflow(next, 0) === isContextOverflow(msg as never, 0);
          };
          const text = keeps(friendly) ? friendly : `${friendly} (${msg.errorMessage.split("\n")[0]!.slice(0, 160)})`;
          if (!keeps(text)) return;
          return { message: { ...msg, errorMessage: text, [RAW_ERROR_FIELD]: msg.errorMessage } as unknown as typeof event.message };
        }
        if (!isFreePiProvider(msg.provider)) return;
        const env = envelopeOf(msg.errorMessage);
        if (env && treatment && env.reason) {
          const friendly = displayText(env);
          const hint = nonInteractiveHintFor(env, ctx);
          let text = hint && !isInteractiveTerminal(ctx) ? `${friendly}\n${hint}` : friendly;
          const retryable = isRetryableAssistantError(msg as never);
          const overflow = isContextOverflow(msg as never, 0);
          if (retryable && !isRetryableAssistantError({ ...msg, errorMessage: text } as never)) text += ` (HTTP ${env.status})`;
          const next = { ...msg, errorMessage: text } as never;
          if (isRetryableAssistantError(next) === retryable && isContextOverflow(next, 0) === overflow) {
            return { message: { ...msg, errorMessage: text, [RAW_ERROR_FIELD]: msg.errorMessage } as unknown as typeof event.message };
          }
        }
        const nonRetryable = rewriteNonRetryableLimitMessage(msg, timeZone, true);
        if (nonRetryable) {
          const hint = env ? nonInteractiveHintFor(env, ctx) : undefined;
          if (hint) {
            const withHint = `${nonRetryable.errorMessage}\n${hint}`;
            const next = { ...nonRetryable, errorMessage: withHint } as never;
            if (!isRetryableAssistantError(next) && isContextOverflow(next, 0) === isContextOverflow(msg as never, 0)) {
              return { message: { ...nonRetryable, errorMessage: withHint } as unknown as typeof event.message };
            }
          }
          return { message: nonRetryable as unknown as typeof event.message };
        }
        if (env !== undefined && isNonRetryableTerminalEnvelope(env)) return;
        const friendly = env ? displayText(env) : friendlyRawText(msg.errorMessage);
        if (friendly === undefined) return;
        // pi retries (regex over errorMessage: 429, 5xx, rate limit...) and compacts on context overflow (also a regex
        // over errorMessage); the rewrite must not change either decision. Context window 0 = the text check only.
        const retryable = isRetryableAssistantError(msg as never);
        const overflow = isContextOverflow(msg as never, 0);
        let text = friendly;
        if (env && retryable && !isRetryableAssistantError({ ...msg, errorMessage: text } as never)) text += ` (HTTP ${env.status})`;
        const hint = env ? nonInteractiveHintFor(env, ctx) : undefined;
        if (hint) {
          const withHint = `${text}\n${hint}`;
          const nextWithHint = { ...msg, errorMessage: withHint } as never;
          if (isRetryableAssistantError(nextWithHint) === retryable && isContextOverflow(nextWithHint, 0) === overflow) {
            text = withHint;
          }
        }
        const next = { ...msg, errorMessage: text } as never;
        if (isRetryableAssistantError(next) !== retryable || isContextOverflow(next, 0) !== overflow) return;
        return { message: { ...msg, errorMessage: text, [RAW_ERROR_FIELD]: msg.errorMessage } as unknown as typeof event.message };
      });
      pi.on("turn_end", async (event, ctx) => {
        lastTurnEntryId = event.messageEntryId;
        refusedTooLong = false;
        const msg = event.message as { stopReason?: string; errorMessage?: unknown; provider?: string } | undefined;
        if (!msg) return;
        if (msg.stopReason !== "error") {
          if (msg.stopReason === "stop" || msg.stopReason === "toolUse") {
            limitTracker.clear();
            if (pendingRetry) {
              pendingRetry = false;
              opts.reportNoServing?.("retry_succeeded");
            }
          }
          return;
        }
        pendingRetry = false;
        // The user's own provider: its error is already shown inline (message_end); no second notice, no free-pi offer.
        if (isByoProvider(msg.provider)) return;
        const raw = rawErrorMessage(msg);
        const env = envelopeOf(raw);
        if (!env) return;
        refusedTooLong = COMPACT_AND_RETRY_CODES.has(env.code) || env.code === "context_length_exceeded"; // pi recovers from the last one unaided
        const t = now();
        const isOnFree = Boolean(opts.freeModels?.().some((m) => m.provider === ctx.model?.provider && m.id === ctx.model?.id));
        limitTracker.record(env, isOnFree, t);
        if (env.code === "upgrade_required" && opts.onUpgradeRequired) {
          const result = await opts.onUpgradeRequired(ctx, env);
          if (result === "handled") {
            lastAt.set(env.code, t);
            return;
          }
        }
        if (t - (lastAt.get(env.code) ?? -Infinity) >= NOTICE_DEDUPE_MS) {
          lastAt.set(env.code, t);
          // pi's info status replaces the previous info line, so the refill card rides in the same notify.
          const extra = opts.extraNotice?.(env);
          const hint = nonInteractiveHintFor(env, ctx, t);
          // A rewritten message already shows the friendly text inline: notify only the extra card / unshown hint then.
          const shown = (msg as { [RAW_ERROR_FIELD]?: unknown })[RAW_ERROR_FIELD] !== undefined;
          const hintInline = typeof msg.errorMessage === "string" && Boolean(hint && msg.errorMessage.includes(hint));
          const text = (shown ? [extra, hintInline ? undefined : hint] : [displayText(env), extra, hint])
            .filter(Boolean)
            .join("\n");
          if (text) ctx.ui.notify(text, LIMIT_CODES.has(env.code) ? "info" : env.status >= 500 ? "error" : "warning");
        }
        if (await offerNoServing(pi, env, event.messageEntryId, ctx)) return;
        await offerFreeModel(pi, env, event.messageEntryId, ctx);
        await offerPaidModel(pi, env, event.messageEntryId, ctx);
      });
      // A cancelled or failed compaction has its own message. Only pi's "one attempt was not enough" still needs the /new hint.
      pi.on("session_compact_failed", (event) => {
        if (event.aborted || !/after one compact-and-retry attempt/.test(event.errorMessage ?? "")) refusedTooLong = false;
      });
      pi.on("agent_settled", (event, ctx) => {
        if (refusedTooLong && !event.aborted) ctx.ui.notify(STILL_TOO_LONG_NOTICE, "warning");
        refusedTooLong = false;
      });
      if (!hasFreeFallback) return;
      // pi does not retry a 409/403 refusal (and stops retrying a 429 after three tries), so the run ends on the error.
      // Drop that failed reply from the context (what pi's own retry does) and continue: the same user message goes to the
      // model chosen above. Only when no newer turn ran since the offer, so a pi retry or a failed resend is never resent again.
      pi.on("agent_before_settle", (event) => {
        const entryId = acceptedEntryId;
        acceptedEntryId = undefined;
        if (!entryId || event.outcome !== "error" || entryId !== lastTurnEntryId) return;
        return { entries: [{ type: "context_edit" as const, targetId: entryId, replacement: null }], continue: true };
      });
    },
  };
}

export const NO_RETRY_LIMIT_EXTENSION_NAME = "free-pi-hourly-no-retry";

/**
 * A subagent session loads no error-notice extension — it has no UI to notify and no offer to make — so without
 * this its FreePi limit 429/409 envelopes hit pi's retry decision on the raw text: a wall that cannot clear inside
 * pi's backoff (NON_RETRYABLE_LIMIT_CODES: hourly_ceiling, daily_cap, rolling_cap, cap_hit, concurrent_session)
 * was sent 4 times (1 + 3 retries, #2100). One message_end handler does the lead's terminal rewrite only: the same
 * friendly non-retryable text, the raw error kept on RAW_ERROR_FIELD for rawErrorMessage readers (lastAssistant in
 * subagents.ts). Everything else is untouched.
 */
export function createHourlyNoRetryExtension(): InlineExtension {
  return {
    name: NO_RETRY_LIMIT_EXTENSION_NAME,
    factory(pi: ExtensionAPI) {
      pi.on("message_end", (event) => {
        const msg = event.message as { role?: string; provider?: unknown; stopReason?: string; errorMessage?: unknown };
        const replaced = rewriteNonRetryableLimitMessage(msg);
        if (!replaced) return;
        return { message: replaced as unknown as typeof event.message };
      });
    },
  };
}

/** Alias for createHourlyNoRetryExtension covering all NON_RETRYABLE_LIMIT_CODES walls. */
export const createNoRetryLimitExtension = createHourlyNoRetryExtension;
