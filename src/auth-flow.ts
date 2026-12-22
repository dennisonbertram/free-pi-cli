import { readChoicePrompts } from "./cli-config";
import { getConfigPath } from "./paths";
import {
  AuthTokenResponseSchema,
  ConnectStartResponseSchema,
  type ConnectStartResponse,
  GuestStartResponseSchema,
  GithubDeviceResponseSchema,
  type AuthTokenResponse,
  type FunnelEventName,
  type GithubDeviceResponse,
} from "@freepi/shared";
import type { Attribution } from "./attribution";

export class UnauthorizedError extends Error {
  constructor() {
    super("unauthorized");
  }
}

export class UpgradeRequiredError extends Error {
  readonly serverMessage: string;
  constructor(message: string) {
    super(message);
    this.name = "UpgradeRequiredError";
    this.serverMessage = message;
  }
}

/** Startup auth calls are bounded so a wedged connection cannot freeze first-run (same order as the 3 s /client-version check). */
const AUTH_REQUEST_TIMEOUT_MS = 10_000;
/** One token-poll request may run longer; a hang counts as a transient failure and the poll retries. */
const POLL_REQUEST_TIMEOUT_MS = 30_000;

async function postJson(baseUrl: string, path: string, body: unknown, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return fetch(new URL(path, baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS),
  });
}

const NETWORK_TEXT = "Can't reach Freepi. Check your internet connection and try again.";
const RATE_LIMIT_TEXT = "Too many sign-in attempts from your network. Wait a minute and try again.";
const UNEXPECTED_REPLY_TEXT =
  "Freepi sent an unexpected reply. If you're on public wifi, sign in to the network first, then try again.";

/** Parses a 200 body with `schema`; HTML from a captive portal or a wrong shape becomes a plain sentence. */
async function parseReply<T>(res: Response, schema: { parse(v: unknown): T }): Promise<T> {
  try {
    return schema.parse(await res.json());
  } catch (err) {
    throw new Error(UNEXPECTED_REPLY_TEXT, { cause: err });
  }
}

/**
 * postJson with bounded retry on NETWORK failures only (HTTP responses are
 * returned as-is). One dropped packet on flaky wifi must not kill first-run
 * before the device code even prints (found live 2026-08-15: `fetch failed`
 * on the initial /auth/github/device call exited the whole flow — the 0.1.1
 * fix covered only the token poll).
 */
async function postJsonRetry(
  baseUrl: string,
  path: string,
  body: unknown,
  attempts = 4,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  extraHeaders: Record<string, string> = {},
  retryOn: (err: unknown) => boolean = () => true,
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await postJson(baseUrl, path, body, extraHeaders);
    } catch (err) {
      if (attempt >= attempts || !retryOn(err)) {
        throw new Error(NETWORK_TEXT, { cause: err });
      }
      await sleep(1_500 * attempt);
    }
  }
}

/**
 * True only for failures that prove the POST never reached the server: a refused connection or a DNS
 * miss. Bun reports both as `code: "ConnectionRefused"` on the error; undici puts the code on `cause`.
 * A timeout or a mid-request drop is ambiguous — the request may already have been processed — so it
 * returns false, which is what non-idempotent endpoints (every POST mints something) must key off.
 */
function requestNeverProcessed(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code ?? (err as { cause?: { code?: unknown } })?.cause?.code;
  return code === "ConnectionRefused" || code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN";
}

/** Tells the server this CLI understands sign-in experiment arms. Older CLIs do not send it and are never enrolled. */
export const SIGNIN_EXP_HEADER = "x-freepi-signin-exp";

const REGION_UNAVAILABLE_LINE = "Freepi is not available in your region.";

interface RefusalBody {
  code?: unknown;
  message?: unknown;
}

/**
 * The server's own text for a refused request: a 4xx envelope with a string `message` (the server's
 * standard {code,message,error} shape), or the standard region line for region_unavailable without
 * one. Undefined for 5xx, non-JSON bodies and envelopes without a message, so callers keep their
 * "HTTP <status>" line there. Shown as is by main.ts, so it is not wrapped in a prefix.
 */
function refusalMessage(status: number, body: RefusalBody | undefined): string | undefined {
  if (body?.code === "region_unavailable") {
    return typeof body.message === "string" && body.message.trim() ? body.message : REGION_UNAVAILABLE_LINE;
  }
  if (status >= 400 && status < 500 && typeof body?.message === "string" && body.message.trim()) {
    return body.message;
  }
  return undefined;
}

/** Plain-language text for a non-2xx answer: the server's own text for most 4xx, fixed copy for rate limits and server trouble. */
function failureText(status: number, body: RefusalBody | undefined): string {
  if (status === 429 || (body?.code === "rate_limited" && status < 500)) return RATE_LIMIT_TEXT;
  const refusal = refusalMessage(status, body);
  if (refusal) return refusal;
  if (status >= 500) return `Freepi is having trouble right now (HTTP ${status}). Try again in a minute.`;
  return `Freepi could not complete sign-in (HTTP ${status}). Try again in a minute.`;
}

async function readRefusal(res: Response): Promise<RefusalBody | undefined> {
  return (await res.json().catch(() => undefined)) as RefusalBody | undefined;
}

function throwIfUpgradeRequired(status: number, body: RefusalBody | undefined): void {
  if (status === 426 || body?.code === "upgrade_required") {
    throw new UpgradeRequiredError(
      refusalMessage(status, body) ?? "Your free-pi-cli version is below the required minimum.",
    );
  }
}

export async function startDeviceFlow(baseUrl: string): Promise<GithubDeviceResponse> {
  // Opt in to the poll secret (#1209): the server answers with a poll_secret we echo back on
  // every /auth/token poll. An older server ignores the flag and returns no secret.
  const res = await postJsonRetry(baseUrl, "/auth/github/device", { poll_secret: true });
  if (!res.ok) {
    const body = await readRefusal(res);
    throwIfUpgradeRequired(res.status, body);
    throw new Error(failureText(res.status, body));
  }
  return parseReply(res, GithubDeviceResponseSchema);
}

/**
 * POST /auth/connect/start: the "Connect this terminal" sign-in. Consent is
 * recorded by this call (the CLI already showed the consent screen), so there
 * is no separate /auth/consent step. Throws on any non-200 so the caller can
 * fall back to the device-code flow (an older server answers 404).
 */
export async function startConnect(
  baseUrl: string,
  consentVersion: string,
  attribution: Attribution = {},
  client: { os?: string; cli_version?: string } = {},
): Promise<ConnectStartResponse> {
  const res = await postJsonRetry(baseUrl, "/auth/connect/start", {
    consent_version: consentVersion,
    client,
    ...(attribution.signup_src ? { signup_src: attribution.signup_src } : {}),
    ...(attribution.referral_code ? { referral_code: attribution.referral_code } : {}),
  }, undefined, undefined, { [SIGNIN_EXP_HEADER]: "1" });
  if (!res.ok) {
    const body = await readRefusal(res);
    throwIfUpgradeRequired(res.status, body);
    throw new Error(failureText(res.status, body));
  }
  return parseReply(res, ConnectStartResponseSchema);
}

export async function submitConsent(
  baseUrl: string,
  sessionId: string,
  consentVersion: string,
  attribution: Attribution = {},
): Promise<void> {
  const res = await postJsonRetry(baseUrl, "/auth/consent", {
    session_id: sessionId,
    consent_version: consentVersion,
    ...(attribution.signup_src ? { signup_src: attribution.signup_src } : {}),
    ...(attribution.referral_code ? { referral_code: attribution.referral_code } : {}),
  });
  if (!res.ok) {
    const body = await readRefusal(res);
    throwIfUpgradeRequired(res.status, body);
    throw new Error(failureText(res.status, body));
  }
}

/**
 * Timezone and locale for the account, sent at guest start and with every token poll. Omits a
 * field when Intl cannot answer; never throws, so sign-in cannot fail because of it.
 */
export function deviceReport(): { timezone?: string; locale?: string } {
  try {
    const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions();
    return { ...(timeZone ? { timezone: timeZone } : {}), ...(locale ? { locale } : {}) };
  } catch {
    return {};
  }
}

export class GuestUnavailableError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super("guest_unavailable");
    this.reason = reason;
  }
}

export interface GuestSession {
  token: string;
  allowance_usd: string;
  remaining_usd: string;
  guestHandoffVariant?: "control" | "treatment";
  firstTaskVariant?: "control" | "treatment";
  /** Present only when the server has the GitHub sign-in bonus on. */
  claimCode?: string;
  githubBonusCredits?: number;
}

export async function startGuestSession(
  baseUrl: string,
  consentVersion: string,
  attribution: Attribution = {},
): Promise<GuestSession> {
  // /auth/guest is not idempotent — every admitted POST mints a guest (slot, budget hold) — so unlike
  // the other start calls it retries only a failure that proves the request never ran (a refused
  // connection or DNS miss). A timeout may already have minted the guest; a second POST then mints
  // another one the user never sees.
  const res = await postJsonRetry(
    baseUrl,
    "/auth/guest",
    {
      consent_version: consentVersion,
      ...(attribution.signup_src ? { signup_src: attribution.signup_src } : {}),
      ...(attribution.referral_code ? { referral_code: attribution.referral_code } : {}),
      ...deviceReport(),
    },
    undefined,
    undefined,
    undefined,
    requestNeverProcessed,
  );
  if (res.status === 426) {
    throwIfUpgradeRequired(res.status, await readRefusal(res));
  }
  if (res.status === 403) {
    const body = (await readRefusal(res)) as (RefusalBody & { reason?: string }) | undefined;
    // A sanctioned region is not "guest trial unavailable": say so and stop.
    if (body?.code === "region_unavailable") throw new Error(refusalMessage(res.status, body)!);
    throw new GuestUnavailableError(body?.reason ?? "disabled");
  }
  if (!res.ok) {
    const body = await readRefusal(res);
    throwIfUpgradeRequired(res.status, body);
    throw new Error(failureText(res.status, body));
  }
  const parsed = await parseReply(res, GuestStartResponseSchema);
  return {
    token: parsed.token,
    allowance_usd: parsed.allowance_usd,
    remaining_usd: parsed.remaining_usd,
    guestHandoffVariant: parsed.experiments?.guest_handoff,
    firstTaskVariant: parsed.experiments?.first_task,
    claimCode: parsed.claim_code,
    githubBonusCredits: parsed.github_bonus_credits,
  };
}

export async function reportFunnelEvent(
  baseUrl: string,
  event: FunnelEventName,
  opts: { sessionId?: string; jwt?: string | null; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.jwt) headers.authorization = `Bearer ${opts.jwt}`;
    const doFetch = opts.fetchImpl ?? fetch;
    await doFetch(new URL("/telemetry/funnel", baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ event, ...(opts.sessionId ? { session_id: opts.sessionId } : {}) }),
      signal: AbortSignal.timeout(2000),
      redirect: "error",
    });
  } catch {
    // Best-effort; never block login.
  }
}

export class LoginTimeoutError extends Error {
  constructor() {
    super("github_login_timeout");
  }
}

/** The user pressed Cancel on the web approval page. */
export class LoginDeniedError extends Error {
  constructor() {
    super("login_denied");
  }
}

/** GitHub said this device code is dead (`expired_token`). */
export class DeviceCodeExpiredError extends Error {
  constructor() {
    super("expired_token");
  }
}

/** The caller's AbortSignal stopped the poll (the user chose another sign-in method). */
export class PollAbortedError extends Error {
  constructor() {
    super("poll_aborted");
  }
}

/**
 * The connect session's token was already delivered once: a poll that timed out after the server
 * claimed the delivery can never recover it. Terminal — the caller must say so, not retry.
 */
export class LoginAlreadyUsedError extends Error {
  constructor() {
    super("The browser sign-in completed, but the reply was lost on the way back. Run Freepi again to sign in.");
  }
}

export function isExpiredTokenPoll(body: RefusalBody | undefined): boolean {
  return body?.message === "expired_token";
}

/** Poll /auth/token until a JWT is issued. Sleeps `interval` seconds between polls. */
export async function pollForToken(
  baseUrl: string,
  sessionId: string,
  interval: number,
  sleep: (ms: number) => Promise<void>,
  opts: {
    deadline?: number;
    now?: () => number;
    jwt?: string | null;
    fetchImpl?: typeof fetch;
    /** /auth/token (device flow, default) or /auth/connect/poll (web connect). */
    endpoint?: string;
    /** Web connect: the CLI-only secret the poll endpoint requires. */
    pollSecret?: string;
    /** GitHub asked us to wait longer (slow_down). Interval is already raised. */
    onSlowDown?: (retryAfterSeconds: number) => void;
    /** Stops the poll with PollAbortedError at the next loop turn. */
    signal?: AbortSignal;
    /** Called with every "pending" answer (web connect adds `opened` when sign-in experiments are on). */
    onPending?: (body: { opened?: boolean }) => void;
    /** After this many ms of polling, wait at least 10 s between polls (web connect lasts 30 minutes). */
    slowAfterMs?: number;
    /**
     * Per-request timeout for one poll call (default 30 s). The connect poll needs much more: the
     * server claims the delivery before it signs the JWT, so a short timeout can fire after the
     * claim but before the token arrives — and the retry then lands on 409 already_used.
     */
    requestTimeoutMs?: number;
  } = {},
): Promise<string> {
  // Transient network failures (flaky wifi, a DNS blip) must not kill the
  // login mid-poll — the user is off in a browser and comes back to a dead
  // prompt. Tolerate a bounded run of consecutive fetch failures and keep
  // polling; only a persistent outage aborts. (Found live 2026-08-15: one
  // "fetch failed" during resolver flap exited the whole first-run flow.)
  let consecutiveNetworkFailures = 0;
  // GitHub's slow_down raises the minimum interval for every later poll.
  // Using retry_after for one sleep and then snapping back earns another
  // slow_down, then a hard rate limit, then a dead code.
  let waitSeconds = Math.max(0, interval);
  const now = opts.now ?? Date.now;
  const startedAt = now();
  // Web connect (pollSecret): the server still hands over a token approved before expiry, so poll
  // once more at the deadline instead of sleeping past an approval made in the last interval.
  const finalPoll = opts.pollSecret !== undefined;
  let finalPollDone = false;
  for (;;) {
    if (opts.signal?.aborted) throw new PollAbortedError();
    if (opts.deadline !== undefined && now() >= opts.deadline) {
      if (!finalPoll || finalPollDone) throw new LoginTimeoutError();
      finalPollDone = true;
    }
    let res: Response;
    // A 2xx body that stalls or dies mid-read is the same transient failure as a request that never
    // answered: the read happens inside this try so it shares the bounded retry. On non-2xx responses
    // the body is read later by readRefusal, as before.
    let bodyText: string | undefined;
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.jwt) headers.authorization = `Bearer ${opts.jwt}`;
      const doFetch = opts.fetchImpl ?? fetch;
      const timeout = AbortSignal.timeout(opts.requestTimeoutMs ?? POLL_REQUEST_TIMEOUT_MS);
      res = await doFetch(new URL(opts.endpoint ?? "/auth/token", baseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify({ session_id: sessionId, ...(opts.pollSecret ? { poll_secret: opts.pollSecret } : {}), ...deviceReport() }),
        signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
        // Never follow a redirect to another origin with the JWT attached; a redirect counts below as a transient failure.
        redirect: "error",
      });
      if (res.ok) {
        bodyText = await res.text();
        // Only a complete answer clears the run: a 5xx/429 still counts below.
        consecutiveNetworkFailures = 0;
      }
    } catch (err) {
      if (opts.signal?.aborted) throw new PollAbortedError();
      consecutiveNetworkFailures++;
      if (consecutiveNetworkFailures >= 6) {
        throw new Error(NETWORK_TEXT, { cause: err });
      }
      await sleep(Math.max(waitSeconds, 5) * 1000);
      continue;
    }
    // The server sends consent_required as a 403, not as a 200 body, so the
    // generic throw below would swallow it and report a bare "HTTP 403"
    // instead of the one message that says what to do about it. Any other 4xx
    // envelope (region_unavailable, rate_limited) shows the server's own text.
    // Web connect also answers terminal states as 403 denied (the user pressed
    // Cancel) and 410 expired, which must end the poll rather than retry.
    if (opts.signal?.aborted) throw new PollAbortedError();
    if (!res.ok) {
      const body = await readRefusal(res);
      throwIfUpgradeRequired(res.status, body);
      if (res.status === 403 && body?.code === "consent_required") {
        throw new Error("consent_required: server did not record consent before polling");
      }
      if (res.status === 403 && body?.code === "denied") throw new LoginDeniedError();
      if (res.status === 410 && body?.code === "expired") throw new LoginTimeoutError();
      if (isExpiredTokenPoll(body)) throw new DeviceCodeExpiredError();
      // These codes arrive inside transient-looking statuses and are terminal, so they are checked
      // before the retry branch: GitHub's access_denied (a 502) is the user's own Cancel, a 429
      // account_ceiling is the daily account cap, and the connect session's delivery was claimed once.
      // Servers before d71c72b86 sent the denial as 502 { code: "upstream_error", message: "access_denied" }.
      if (body?.code === "access_denied" || (res.status === 502 && body?.code === "upstream_error" && body.message === "access_denied")) {
        throw new LoginDeniedError();
      }
      if (body?.code === "account_ceiling") {
        throw new Error(refusalMessage(res.status, body) ?? failureText(res.status, body));
      }
      if (res.status === 409 && body?.code === "already_used") throw new LoginAlreadyUsedError();
      // A 5xx or 429 is transient like a dropped connection (Caddy answers
      // 502/503/504 through a deploy restart): it counts toward the same
      // bounded run of failures as a fetch error instead of ending sign-in.
      if (res.status >= 500 || res.status === 429) {
        consecutiveNetworkFailures++;
        if (consecutiveNetworkFailures >= 6) throw new Error(failureText(res.status, body));
        await sleep(Math.max(waitSeconds, 5) * 1000);
        continue;
      }
      throw new Error(failureText(res.status, body));
    }
    // Read failures already counted as network failures inside the try above; this only parses.
    let parsed: AuthTokenResponse;
    try {
      parsed = AuthTokenResponseSchema.parse(JSON.parse(bodyText ?? ""));
    } catch (err) {
      throw new Error(UNEXPECTED_REPLY_TEXT, { cause: err });
    }
    // The user switched methods while this request was in flight: a late token must not win.
    if (opts.signal?.aborted) throw new PollAbortedError();
    if ("token" in parsed) return parsed.token;
    if ("status" in parsed) opts.onPending?.({ opened: parsed.opened });
    if ("code" in parsed && parsed.code === "consent_required") {
      throw new Error("consent_required: server did not record consent before polling");
    }
    // GitHub answers slow_down when polled too fast, and the server forwards
    // the interval it asked for. Keep that floor for the rest of this poll.
    const retryAfter =
      "retry_after" in parsed && typeof parsed.retry_after === "number" ? parsed.retry_after : 0;
    if (retryAfter > waitSeconds) {
      waitSeconds = retryAfter;
      opts.onSlowDown?.(waitSeconds);
    } else if (retryAfter > 0) {
      opts.onSlowDown?.(waitSeconds);
    }
    if (opts.slowAfterMs !== undefined && now() - startedAt >= opts.slowAfterMs) waitSeconds = Math.max(waitSeconds, 10);
    const waitMs = finalPoll && opts.deadline !== undefined ? Math.min(waitSeconds * 1000, Math.max(0, opts.deadline - now())) : waitSeconds * 1000;
    await sleep(waitMs);
    if (opts.signal?.aborted) throw new PollAbortedError();
  }
}

/**
 * GET /me with the stored JWT. Throws UnauthorizedError on 401. Otherwise
 * returns the user's server-side consent_version (null = never recorded), or
 * undefined when the response has no such field (old server, 5xx, bad body).
 */
export async function checkToken(baseUrl: string, jwt: string): Promise<string | null | undefined> {
  const res = await fetch(new URL("/me", baseUrl), {
    headers: { authorization: `Bearer ${jwt}` },
    signal: AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS),
    redirect: "error", // a redirect must surface as a transient failure, never a 401 or a forwarded token
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (res.status === 426) throwIfUpgradeRequired(res.status, await readRefusal(res));
  if (!res.ok) return undefined;
  const body = (await res.json().catch(() => undefined)) as { consent_version?: unknown } | undefined;
  const v = body?.consent_version;
  return typeof v === "string" || v === null ? v : undefined;
}

export interface MeSnapshot {
  handle?: string;
  consent_version?: string | null;
  guest?: boolean;
  guest_prompt_login?: boolean;
  credit_usd?: number;
  remaining_credits_today?: number;
  allowance_credits?: number;
  refill_at?: string;
  lane?: "standard" | "fallback" | "wait";
  bonus_credits?: number;
  premium_credits?: number;
  premium_bought_credits?: number;
  credit_tiers?: boolean;
  owner_unlimited?: boolean;
  visible_allowance?: boolean;
  guest_requests_remaining?: number;
  guest_near_wall?: boolean;
  experiments?: { guest_handoff?: "control" | "treatment" };
  /** choice-prompts A/B arm; absent = control. */
  choice_prompts_arm?: "control" | "treatment";
  return_bonus?: { show_card?: unknown; credits_back?: unknown };
  streak?: {
    days?: number;
    badge?: string;
    next_badge?: string;
    status_label?: string;
    message?: string;
    eligible?: boolean;
  };
}

export async function fetchMe(
  baseUrl: string,
  jwt: string,
  o: { env: Record<string, string | undefined>; configPath: string } = { env: process.env, configPath: getConfigPath() },
): Promise<MeSnapshot | null> {
  // Opted-out users (FREEPI_NO_CHOICE=1 or config choicePrompts:false) must never be assigned an arm.
  const optedOut = o.env.FREEPI_NO_CHOICE === "1" || !readChoicePrompts(o.configPath);
  const res = await fetch(new URL("/me", baseUrl), {
    // Declares ask_user support so the server assigns a choice-prompts arm only to CLIs that can show it.
    headers: {
      authorization: `Bearer ${jwt}`,
      ...(optedOut ? {} : { "x-freepi-features": "choice-prompts" }),
    },
    signal: AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS),
    redirect: "error",
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (res.status === 426) throwIfUpgradeRequired(res.status, await readRefusal(res));
  if (!res.ok) return null;
  const body = (await res.json().catch(() => undefined)) as MeSnapshot | undefined;
  return body ?? null;
}

/** POST /me/signup-src: records the "How did you find free-pi?" answer on an account whose source is still empty. */
export async function submitSignupSrc(baseUrl: string, jwt: string, signupSrc: string): Promise<void> {
  const res = await fetch(new URL("/me/signup-src", baseUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify({ signup_src: signupSrc }),
    signal: AbortSignal.timeout(5_000), // the guest sign-in waits on this handler
    redirect: "error",
  });
  if (!res.ok) throw new Error(`source submission failed: HTTP ${res.status}`);
}

/** POST /me/consent: records that an existing user accepted `consentVersion`. */
export async function submitUserConsent(baseUrl: string, jwt: string, consentVersion: string): Promise<void> {
  const res = await fetch(new URL("/me/consent", baseUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify({ consent_version: consentVersion }),
    signal: AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS),
    redirect: "error",
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (res.status === 426) throwIfUpgradeRequired(res.status, await readRefusal(res));
  if (!res.ok) throw new Error(`consent submission failed: HTTP ${res.status}`);
}
