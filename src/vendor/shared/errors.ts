export const ERROR_CODES = [
  "daily_cap",
  // The request was refused for now: wait until Retry-After, then retry.
  "queue_wait",
  // The per-user ROLLING 5h spend cap (supplements daily_cap above).
  "rolling_cap",
  "concurrent",
  "concurrent_session",
  "context_ceiling",
  "upstream_error",
  "global_cap",
  "consent_required",
  "upgrade_required",
  // Too many requests started in the last hour.
  "hourly_ceiling",
  // The account is under review.
  "account_review",
  // Show the server-provided message; it carries the recovery action.
  "ads_required",
  // Guest trial allowance / global guest budget / per-IP guest cap exhausted.
  // Completions only; signed-in GitHub users never see this code.
  "guest_allowance",
  // Guest mode is off (GUEST_ENABLED=false) but this account is a guest: sign in.
  "guest_unavailable",
  // Guests may not use paid server tools (web search, docs lookup).
  "guest_login_required",
  // Legal block: the request IP resolves to an embargoed country (SANCTIONED_COUNTRIES).
  "region_unavailable",
  // Region-limited account with no purchased credit asked for a model pricier than the default.
  "model_requires_credits",
  // The free allowance does not cover this premium model right now.
  "premium_allowance",
  // The requested model could not serve the request right now.
  "model_at_capacity",
  // The prompt is too large for the fallback model.
  "context_too_long_for_fallback",
  // The prompt is too large; /compact or /new is the fix.
  "context_too_long",
  // Earn: a reward-only model was requested with no active reward for it.
  "reward_required",
  // A subagent request (x-freepi-subagent) on a paid model without purchased credit.
  "subagents_unavailable",
  // First-prompt guard: a guest or unverified account sent a latest user message over
  // FIRST_PROMPT_MAX_TOKENS on one of its first requests.
  "first_prompt_too_long",
  // Codes the server sends outside the plan's limit vocabulary above (sign-in, request validation, auth,
  // bug reports, completions). Each is sent with the one status listed in ERROR_HTTP_STATUS.
  "bad_request",
  "payload_too_large",
  "rate_limited",
  "unauthorized",
  // POST /auth/connect/poll: the sign-in was cancelled in the browser, or ran out of time.
  "denied",
  "expired",
  // Daily limit of new accounts reached (POST /auth/token).
  "account_ceiling",
  // GitHub device-code terminal responses that the bar distinguishes (CLI still keys expiry off message).
  "access_denied",
  "expired_token",
  // The website-side approval failed; the bar opts into this terminal poll result.
  "failed",
  // A different account still has a live bar lease on this install.
  "install_in_use",
  // GitHub sign-in is not configured on this server.
  "misconfigured",
  "bug_report_limit",
  // The request IP is on the block list.
  "ip_blocked",
  "request_aborted",
  // A premium-model request with no purchased credit left.
  "insufficient_credits",
  "upstream_rate_limited",
  // A video submit refused on account state: the account's tier cannot spend paid wallets
  // (the slow tier gives the gate no settle cap). Not a balance problem — buying credits
  // cannot resolve it, which is why it is not premium_required.
  "video_unavailable_for_account",
  // An unknown session, token, user or record. Always 404.
  "not_found",
  // A one-time sign-in or approval that was already completed. Always 409.
  "already_used",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorResponse {
  code: ErrorCode;
  message: string;
  /** Limit kind, same as `code` for quota/rate rejects. Optional so older servers stay parseable. */
  limit?: string;
  /** Seconds until this limit clears. Present only when the server knows a clock. */
  retry_after_seconds?: number;
  /** ISO instant when this limit clears. CLI formats this in local time for long waits. */
  clears_at?: string;
  /** Free-allowance credits still unused today (display-only; the account's real cap). */
  remaining_credits_today?: number;
  /** Today's free allowance in display credits (the account's real cap). */
  allowance_credits?: number;
}

// HTTP mapping per the plan's error contract (daily_cap/concurrent/context_ceiling/
// upstream_error/global_cap). consent_required has no server route yet (U3) and no
// mapping was specified upstream; 403 is a placeholder pending that unit.
export const ERROR_HTTP_STATUS = {
  daily_cap: 429,
  // Phase 0: same 429 + Retry-After shape as daily_cap / hourly_ceiling.
  queue_wait: 429,
  // Same shape as the other rate-based 429s (daily_cap/hourly_ceiling) —
  // a Retry-After header accompanies the response (routes/completions.ts).
  rolling_cap: 429,
  concurrent: 429,
  // A second session on the same JWT while the first's lease is
  // fresh. Deliberately a distinct code from "concurrent" (R11's one-live-
  // stream check). 409 Conflict, NOT 429 — this is a "you already hold a
  // session" state, not a rate limit, so the client must NOT auto-retry it
  // (a 429 made the pi SDK retry 3x and print the raw error 5 times — the
  // first real bug report, 2026-08-18). A 409 surfaces once.
  concurrent_session: 409,
  context_ceiling: 413,
  upstream_error: 502,
  global_cap: 503,
  consent_required: 403,
  // Below-minimum CLI on the completions gate. 426 Upgrade Required is
  // the RFC 7231 status made for exactly this.
  upgrade_required: 426,
  // Same shape as the other rate-based 429s (daily_cap/concurrent) —
  // a standard Retry-After header accompanies the response (routes/completions.ts).
  hourly_ceiling: 429,
  // Same status as consent_required — an access gate on account
  // state, not a rate limit.
  account_review: 403,
  // Same status as account_review/consent_required — an access gate
  // on account state, not a rate limit.
  ads_required: 403,
  // Guest trial spent: same 429 shape as daily_cap so the TUI surfaces the
  // sign-in prompt. Never applied to a GitHub-signed-in user.
  guest_allowance: 429,
  // Access gates on account state, like account_review.
  guest_unavailable: 403,
  guest_login_required: 403,
  // Access gates on where the request comes from / what the account may use, like account_review.
  // Not 402: nothing in this codebase answers 402 to a client (it is only read from upstream).
  region_unavailable: 403,
  model_requires_credits: 403,
  // 409, not 429: pi retries a 429 three times and prints the error each time. The user must
  // switch model or buy credits; waiting does not help before the daily refill.
  premium_allowance: 409,
  // 409 for the same reason (not a rate limit the client should hammer).
  model_at_capacity: 409,
  // 413 like context_ceiling: the conversation is too big; /compact is the fix.
  context_too_long_for_fallback: 413,
  context_too_long: 413,
  // Access gate on what the account holds, like model_requires_credits.
  reward_required: 403,
  // 403, not 429/5xx: the pi SDK retries those.
  subagents_unavailable: 403,
  // 413 like context_too_long: the latest message is too big for this account; shortening it is the fix.
  first_prompt_too_long: 413,
  // routes/index.ts, routes/auth.ts, routes/connect.ts, routes/bug-reports.ts, routes/completions.ts, auth/middleware.ts, ip-block.ts
  bad_request: 400,
  payload_too_large: 413,
  rate_limited: 429,
  unauthorized: 401,
  denied: 403,
  expired: 410,
  account_ceiling: 429,
  access_denied: 502,
  expired_token: 502,
  failed: 409,
  install_in_use: 409,
  misconfigured: 503,
  bug_report_limit: 429,
  ip_blocked: 403,
  request_aborted: 408,
  insufficient_credits: 402,
  upstream_rate_limited: 429,
  // An access gate on account state, like account_review — not 402: buying credits cannot lift it.
  video_unavailable_for_account: 403,
  not_found: 404,
  already_used: 409,
} satisfies Record<ErrorCode, number>;

export function assertExhaustiveErrorCode(code: never): never {
  throw new Error(`unhandled error code: ${String(code)}`);
}
