// Error-code -> message mapping (R10 client half) plus the one live wiring
// this unit ships.
//
// Investigated mechanism: pi exposes provider HTTP responses to extensions
// only via the `after_provider_response` event, which carries `status`
// (number) and `headers` (Record<string,string>) — never the response body
// (confirmed against @earendil-works/pi-coding-agent 1.2.0's own
// dist/core/extensions/types.d.ts (AfterProviderResponseEvent) and its
// examples/extensions/provider-payload.ts, which
// logs exactly `[${event.status}] ${JSON.stringify(event.headers)}` and
// nothing else). The proxy's error contract puts the distinguishing `code`
// field in the JSON body (`{code, message}`), and two codes — daily_cap and
// concurrent — share HTTP 429, so status alone can't disambiguate them.
//
// U4 (the completions proxy) hasn't landed yet in this worktree, so there is
// no live error to wire against, and guessing at that wiring would be
// exactly the kind of unverified assumption this repo's rules forbid.
// Documented choice for this unit: use the one signal that already is real
// and already polled every turn — GET /me's `remaining_usd_today` — to
// detect the one code that's actually observable that way: daily_cap. The
// meter widget (meter.ts) renders this message in place of the normal
// "remaining: $X.XX" line whenever the budget is exhausted.
//
// The other four codes (concurrent, context_ceiling, upstream_error,
// global_cap) have no clean signal in the current pi extension API. When U4
// ships, the natural integration point is `after_provider_response`,
// combining `status` with the meter's last-known remaining budget to
// disambiguate the shared 429 (remaining <= 0 -> daily_cap, else ->
// concurrent). Deferred rather than guessed.
import { assertExhaustiveErrorCode, type ErrorCode } from "@freepi/shared";

export function mapErrorCode(code: ErrorCode): string {
  switch (code) {
    case "daily_cap":
      return "out of free credits today — refills at UTC midnight";
    case "queue_wait":
      return "free-pi is near its daily budget — wait and retry";
    case "rolling_cap":
      return "over the rolling spend cap on the free tier — wait for the Retry-After window";
    case "concurrent":
      return "only one request at a time on the free tier — wait for the current one to finish";
    case "concurrent_session":
      return "this account is already at its session limit — run /close-other-session or wait for a slot";
    case "context_ceiling":
      return "this conversation is too large for free-pi's context limit";
    case "upstream_error":
      return "upstream model provider had an issue — retry";
    case "global_cap":
      return "free-pi is over its daily budget — back tomorrow";
    case "consent_required":
      return "consent required — restart free-pi to review the terms";
    case "upgrade_required":
      return "your free-pi-cli is out of date — run `npx free-pi-cli@latest`";
    case "hourly_ceiling":
      return "daily allowance still applies — it refills at midnight UTC";
    case "account_review":
      return "this account is under review — contact support";
    case "ads_required":
      return "ads aren't displaying for this account, so free completions are paused — run free-pi through `npx free-pi-cli@latest`, then retry";
    case "guest_allowance":
      return "guest trial used up — run /login to sign in (GitHub recommended for the larger daily allowance)";
    case "guest_unavailable":
    case "guest_login_required":
      return "this needs a sign-in — run /login (GitHub recommended for the larger daily allowance)";
    case "region_unavailable":
      return "free-pi is not available in your region";
    case "model_requires_credits":
      return "this model needs purchased credits in your region — run /buy-credits, or switch to the default model";
    case "premium_allowance":
      return "premium allowance used up today — switch to the default model with /model, or run /buy-credits";
    case "model_at_capacity":
      return "this model is busy right now — try again in a few minutes, or switch models with /model";
    case "context_too_long_for_fallback":
      return "this conversation is too long for this model right now — run /compact, or switch to a cheaper model with /model";
    case "context_too_long":
      return "this conversation is too long — run /compact or start a new session with /new";
    case "reward_required":
      return "This model is only for reward holders. Finish an EARN task from your terminal to unlock it, or switch models with /model.";
    case "subagents_unavailable":
      return "Subagents run on the free Particle model, or with credits. Switch with /model or run /buy-credits.";
    case "first_prompt_too_long":
      return "new and guest accounts can send only short messages until they are verified — shorten your message, or sign in with GitHub to lift the limit";
    // Codes the server sends outside the limit vocabulary. This meter never maps them (it only infers daily_cap, see
    // inferErrorFromRemainingBudget), and before they were declared they also fell through to the throw below.
    case "bad_request":
    case "payload_too_large":
    case "rate_limited":
    case "unauthorized":
    case "denied":
    case "expired":
    case "account_ceiling":
    case "access_denied":
    case "expired_token":
    case "failed":
    case "install_in_use":
    case "misconfigured":
    case "bug_report_limit":
    case "ip_blocked":
    case "request_aborted":
    case "insufficient_credits":
    case "upstream_rate_limited":
    case "video_unavailable_for_account":
    case "not_found":
    case "already_used":
      throw new Error(`unhandled error code: ${code}`);
    default:
      return assertExhaustiveErrorCode(code);
  }
}

/**
 * The one error code this unit can honestly detect: GET /me is already
 * polled every turn (R7's meter), and a non-positive remaining budget means
 * the per-user daily cap is spent. See module comment above for why the
 * other four codes aren't wired here.
 */
export function inferErrorFromRemainingBudget(remainingUsdToday: number): ErrorCode | undefined {
  return remainingUsdToday <= 0 ? "daily_cap" : undefined;
}
