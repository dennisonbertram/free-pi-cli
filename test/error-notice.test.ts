import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PROVIDER_NAME } from "../src/provider";
import { ULTRAFAST_PICKER_ID } from "../src/ultrafast";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
  rawErrorMessage,
  PROVIDER_FAILING_NOTICE,
  SIGNIN_EXPIRED_NOTICE,
  UPSTREAM_ERROR_FRAME_MESSAGE,
  createActiveLimitTracker,
  createErrorNoticeExtension,
  createHourlyNoRetryExtension,
  createNoRetryLimitExtension,
  formatLimitEnvelope,
  HOURLY_LIMIT_FALLBACK,
  IMAGE_SCREEN_UNAVAILABLE_FALLBACK,
  CAP_LIMIT_FALLBACK,
  CONCURRENT_SESSION_FALLBACK,
  NON_RETRYABLE_LIMIT_CODES,
  UPSTREAM_THROTTLED_FALLBACK,
  TERMINAL_RETRY_AFTER_SECONDS,
  isNonRetryableTerminalEnvelope,
  PREMIUM_MODEL_NOTICE,
  NOTICE_DEDUPE_MS,
  parseErrorEnvelope,
  INTERRUPTED_NOTICE,
  friendlyRawText,
} from "../src/error-notice";

import { friendlyStatus } from "../src/friendly-error";

const MSG = "out of free usage today (young tier). Buy more at https://api.test/buy/t — $5 or $10, card or USDC. Free usage resets at 00:00 UTC.";
// Exactly the shape pi 0.84.4 puts in message.errorMessage for a free-pi 429 (observed live 2026-09-01).
const ERR = `429: ${JSON.stringify({ message: MSG, code: "daily_cap", error: { message: MSG, code: "daily_cap", type: "free_pi_error" } })}`;

describe("parseErrorEnvelope", () => {
  test("parses pi's '<status>: {envelope}' into status/code/message", () => {
    expect(parseErrorEnvelope(ERR)).toEqual({ status: 429, code: "daily_cap", message: MSG });
  });
  test("tolerates an envelope with only error.message, and rejects everything else", () => {
    expect(parseErrorEnvelope('502: {"error":{"message":"upstream responded 401","code":"upstream_error"}}')).toEqual({ status: 502, code: "upstream_error", message: "upstream responded 401" });
    expect(parseErrorEnvelope("429: not json")).toBeUndefined();
    expect(parseErrorEnvelope("socket hang up")).toBeUndefined();
    expect(parseErrorEnvelope(undefined)).toBeUndefined();
    expect(parseErrorEnvelope('429: {"code":"x"}')).toBeUndefined();
  });
});

describe("free-pi-error-notice extension", () => {
  function harness(nowValues: number[]) {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const notes: Array<{ m: string; t?: string }> = [];
    let i = 0;
    const ext = createErrorNoticeExtension({ now: () => nowValues[Math.min(i++, nowValues.length - 1)]! });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (name: string, h: (event: unknown, ctx: unknown) => unknown) => { handlers[name] = h; } } as unknown as ExtensionAPI);
    const ctx = { ui: { notify: (m: string, t?: string) => void notes.push({ m, t }) } };
    return { handlers, notes, ctx };
  }
  test("registers its handlers; an error turn notifies the server's message once per dedupe window (pi retries 3x); normal turns and non-envelope errors are ignored", () => {
    const { handlers, notes, ctx } = harness([0, 1000, 2000, NOTICE_DEDUPE_MS + 1]);
    expect(Object.keys(handlers).sort()).toEqual(["agent_settled", "message_end", "session_compact_failed", "turn_end"]);
    const h = handlers["turn_end"]!;
    h({ type: "turn_end", message: { role: "assistant", stopReason: "stop" } }, ctx);
    h({ type: "turn_end", message: { role: "assistant", provider: "free-pi", stopReason: "error", errorMessage: "socket hang up" } }, ctx);
    h({ type: "turn_end", message: { stopReason: "error", errorMessage: ERR } }, ctx);
    h({ type: "turn_end", message: { stopReason: "error", errorMessage: ERR } }, ctx);
    h({ type: "turn_end", message: { stopReason: "error", errorMessage: ERR } }, ctx);
    expect(notes).toEqual([{ m: MSG, t: "info" }]);
    h({ type: "turn_end", message: { stopReason: "error", errorMessage: ERR } }, ctx);
    expect(notes).toHaveLength(2);
  });
  test("upstream_error shows the provider-failing text with /model, not the raw upstream message", () => {
    const { handlers, notes, ctx } = harness([0]);
    handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage: '502: {"error":{"message":"upstream responded 401","code":"upstream_error"}}' } }, ctx);
    expect(notes).toEqual([{ m: PROVIDER_FAILING_NOTICE, t: "error" }]);
    expect(PROVIDER_FAILING_NOTICE).toContain("/model");
  });
  test("upstream_error with the server's overloaded text shows that text", () => {
    const { handlers, notes, ctx } = harness([0]);
    const msg = "The free model is overloaded right now. Please try again in a minute.";
    handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage: `502: {"error":{"message":"${msg}","code":"upstream_error"}}` } }, ctx);
    expect(notes).toEqual([{ m: msg, t: "error" }]);
    // 2026-12-14 text, with the buy command and the free_overloaded marker: shown as sent, so released CLIs need no change.
    const now = "The free model is overloaded right now. Try again in a minute, or get credits with /buy-credits to use the premium fallback.";
    const h2 = harness([0]);
    h2.handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage: `502: {"code":"upstream_error","message":"${now}","error":{"message":"${now}","code":"upstream_error"},"limit":"free_overloaded"}` } }, h2.ctx);
    expect(h2.notes).toEqual([{ m: now, t: "error" }]);
  });
  test("a paid Ultrafast virtual model remains eligible for the normal free-model limit offer", async () => {
    const handlers: Record<string, (event: any, ctx: any) => unknown> = {};
    let selected = 0;
    const ext = createErrorNoticeExtension({
      terminal: true,
      freeModels: () => [{ provider: PROVIDER_NAME, id: "particle" }],
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (event: any, ctx: any) => unknown) => (handlers[name] = h),
    } as unknown as ExtensionAPI);
    const ctx = {
      mode: "tui",
      hasUI: true,
      model: { provider: PROVIDER_NAME, id: ULTRAFAST_PICKER_ID },
      sessionManager: { getBranch: () => [{ type: "message", id: "user-1", message: { role: "user" } }] },
      ui: { notify: () => {}, select: async () => { selected++; return undefined; } },
      modelRegistry: { find: () => undefined },
    };
    await handlers.turn_end!({ messageEntryId: "entry-1", message: { stopReason: "error", errorMessage: `409: ${JSON.stringify({ code: "premium_allowance", message: "premium credits required" })}` } }, ctx);
    expect(selected).toBe(1);
  });
  test("a mid-stream error frame, formatted by the installed SDK and pi, gets the provider-failing text", async () => {
    const parent = import.meta.resolve("@earendil-works/pi-coding-agent");
    let piAi: string, openaiUrl: string;
    try {
      // A file path parent, not a file URL: bun on Windows fails to resolve dependencies of an installed package from a URL parent.
      piAi = import.meta.resolve("@earendil-works/pi-ai", fileURLToPath(parent));
      openaiUrl = import.meta.resolve("openai", fileURLToPath(piAi));
    } catch (err) {
      // Windows CI only: bun cannot resolve these packages from the installed SDK there. Every other platform must resolve them.
      if (process.platform === "win32") return;
      throw err;
    }
    // The ./utils/* wildcard export is not resolvable with a parent on Windows either, so build the file URL from the package entry (dist/index.js).
    const { formatProviderError, normalizeProviderError } = await import(new URL("./utils/error-body.js", piAi).href);
    const { APIError } = await import(openaiUrl);
    // The frame the server writes in an HTTP 200 stream (terminalErrorFrame in routes/completions.ts).
    const frame = { message: UPSTREAM_ERROR_FRAME_MESSAGE, code: "upstream_error", type: "free_pi_error" };
    const errorMessage = formatProviderError(normalizeProviderError(new APIError(undefined, frame, undefined, new Headers())));
    const { handlers, notes, ctx } = harness([0]);
    handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage } }, ctx);
    expect(notes).toEqual([{ m: PROVIDER_FAILING_NOTICE, t: "error" }]);
  });
  test("extraNotice appends one info line after the limit notice", () => {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const notes: Array<{ m: string; t?: string }> = [];
    const ext = createErrorNoticeExtension({
      now: () => 0,
      extraNotice: (env) => (env.remaining_credits_today === 0 ? "Come back tomorrow for a one-time bonus." : undefined),
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (name: string, h: (event: unknown, ctx: unknown) => unknown) => { handlers[name] = h; } } as unknown as ExtensionAPI);
    const ctx = { ui: { notify: (m: string, t?: string) => void notes.push({ m, t }) } };
    const low = `429: ${JSON.stringify({
      code: "daily_cap",
      message: "daily limit",
      remaining_credits_today: 0,
      allowance_credits: 6000,
    })}`;
    handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage: low } }, ctx);
    // pi's info status replaces the previous info line, so the limit notice and the extra are ONE notify.
    expect(notes).toHaveLength(1);
    expect(notes[0]!.t).toBe("info");
    expect(notes[0]!.m).toContain("/buy-credits");
    expect(notes[0]!.m.endsWith("\nCome back tomorrow for a one-time bonus.")).toBe(true);
  });

  test("a 5xx envelope is an error-level notice", () => {
    const { handlers, notes, ctx } = harness([0]);
    handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage: '502: {"message":"boom","code":"internal_error"}' } }, ctx);
    expect(notes).toEqual([{ m: "boom", t: "error" }]);
  });

  test("a limit envelope with remaining credits formats a plain local-time line", () => {
    const hourly = `429: ${JSON.stringify({
      code: "hourly_ceiling",
      message: "hourly limit, back in 12 min, 4,200 credits left today",
      limit: "hourly_ceiling",
      retry_after_seconds: 720,
      remaining_credits_today: 4200,
      allowance_credits: 15000,
    })}`;
    const { handlers, notes, ctx } = harness([0]);
    handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage: hourly } }, ctx);
    expect(notes).toEqual([{ m: "hourly limit, back in 12 min, 4,200 credits left today", t: "info" }]);
  });
});

describe("slow-lane hourly notice", () => {
  const base = { status: 429, code: "hourly_ceiling", message: "server text", limit: "hourly_ceiling", retry_after_seconds: 720, remaining_credits_today: 0, allowance_credits: 15000 };
  test("says spare capacity is busy and points to /buy-credits, with no wait time", () => {
    const env = parseErrorEnvelope(`429: ${JSON.stringify({ ...base, lane: "slow", hourly_ceiling: 10 })}`)!;
    const text = formatLimitEnvelope(env);
    expect(text).toBe(
      "Our spare capacity is busy right now. Try again in a little while, or use /buy-credits to keep going at full speed.",
    );
  });
  test("the regular hourly line names the wait from the server extras", () => {
    expect(formatLimitEnvelope(base)).toBe("hourly limit, back in 12 min, 0 credits left today");
  });

  test.each(["premium_allowance", "model_at_capacity", "context_too_long_for_fallback"])(
    "%s shows the server's own message (it is edited in the rules table, not in the CLI)",
    (code) => {
      const env = { ...base, status: 409, code, limit: code, message: "Edited in the database.", remaining_credits_today: 4200 };
      expect(formatLimitEnvelope(env)).toBe("Edited in the database.");
    },
  );

  test("treatment copy_variant keeps the server message", () => {
    const msg = "daily limit, back in 45 min · resets 8:00 PM ET, 0 credits left today";
    expect(
      formatLimitEnvelope({
        ...base,
        code: "daily_cap",
        limit: "daily_cap",
        message: msg,
        remaining_credits_today: 0,
        copy_variant: "treatment",
      }),
    ).toBe(msg);
  });

  test("a guest hourly_ceiling keeps the GitHub sign-in prompt", () => {
    const msg = "Sign in with GitHub to get up to 15,000 free credits a day and unlock a one-time comeback bonus. Run /login.";
    const env = {
      ...base,
      message: msg,
      remaining_credits_today: 400,
      allowance_credits: 400,
      prompt: "github_signin" as const,
    };
    expect(formatLimitEnvelope(env)).toBe(msg);
  });
});

describe("concurrent_session notice", () => {
  test("keeps the server's recovery hint instead of the generic limit line", () => {
    const msg = "another session is active. Run /close-other-session to take over.";
    const env = { status: 409, code: "concurrent_session", message: msg, limit: "concurrent_session", remaining_credits_today: 4200, allowance_credits: 15000 };
    expect(formatLimitEnvelope(env)).toBe(msg);
  });
});

describe("concurrent notice", () => {
  test("shows the server's one-stream explanation, not the generic allowance line", () => {
    const msg = "Ultrafast uses premium credits, which run one request at a time across all your Freepi sessions.";
    const env = { status: 429, code: "concurrent", message: msg, limit: "concurrent", remaining_credits_today: 19985, allowance_credits: 20000 };
    expect(formatLimitEnvelope(env)).toBe(msg);
  });
});

describe("formatLimitEnvelope", () => {
  test("falls back to the server message when extras are missing", () => {
    expect(formatLimitEnvelope({ status: 429, code: "daily_cap", message: MSG })).toBe(MSG);
  });

  test("uses local time for a long wait", () => {
    expect(
      formatLimitEnvelope(
        {
          status: 429,
          code: "daily_cap",
          message: "daily limit, back in 240 min, 0 credits left today",
          limit: "daily_cap",
          retry_after_seconds: 4 * 60 * 60,
          clears_at: "2026-10-15T00:00:00.000Z",
          remaining_credits_today: 0,
          allowance_credits: 15000,
        },
        { timeZone: "America/New_York" },
      ),
    ).toBe("You've used today's free credits. Credits refill at 8:00 PM, or keep going with /buy-credits.");
  });
});

describe("limit notices are information, not warnings", () => {
  const level = (status: number, code: string, extra: Record<string, unknown> = {}) => {
    const { handlers, notes, ctx } = (() => {
      const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
      const notes: Array<{ m: string; t?: string }> = [];
      const ext = createErrorNoticeExtension({ now: () => 0 });
      (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (name: string, h: (event: unknown, ctx: unknown) => unknown) => { handlers[name] = h; } } as unknown as ExtensionAPI);
      return { handlers, notes, ctx: { ui: { notify: (m: string, t?: string) => void notes.push({ m, t }) } } };
    })();
    handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage: `${status}: ${JSON.stringify({ code, message: "server text", ...extra })}` } }, ctx);
    return notes.map((n) => n.t);
  };

  test.each([
    [429, "guest_allowance"], [429, "daily_cap"], [429, "queue_wait"], [429, "rolling_cap"], [429, "hourly_ceiling"],
    [429, "concurrent"], [409, "concurrent_session"], [402, "model_requires_credits"], [503, "global_cap"],
    [426, "upgrade_required"], [403, "guest_unavailable"], [403, "account_review"], [403, "ads_required"], [451, "region_unavailable"], [409, "premium_allowance"], [409, "model_at_capacity"], [413, "context_too_long_for_fallback"], [403, "reward_required"],
  ])("%i %s notifies at info", (status, code) => {
    expect(level(status, code)).toEqual(["info"]);
  });

  test("a slow-lane hourly_ceiling is info too", () => {
    expect(level(429, "hourly_ceiling", { lane: "slow", hourly_ceiling: 10, remaining_credits_today: 0 })).toEqual(["info"]);
  });

  test("upstream_error and unknown 5xx stay error; an unknown 4xx stays warning", () => {
    expect(level(502, "upstream_error")).toEqual(["error"]);
    expect(level(500, "something_new")).toEqual(["error"]);
    expect(level(400, "something_new")).toEqual(["warning"]);
  });
});

test("context_too_long (server prompt-size-cap) shows the server message as an info notice", () => {
  const text = formatLimitEnvelope(
    { code: "context_too_long", message: "This conversation is too long. Run /compact or start a new session with /new.", status: 413 } as never,
    {},
  );
  expect(text).toContain("Run /compact or start a new session with /new.");
});

test("reward_required shows the server message", () => {
  const message = "This model is only for reward holders. Finish an EARN task from your terminal to unlock it, or switch models with /model.";
  expect(formatLimitEnvelope({ code: "reward_required", message, status: 403 } as never, {})).toBe(message);
});

describe("premium model refusal", () => {
  const env = (message: string) => ({ status: 402, code: "model_requires_credits", message });
  test("the credit-only wall names premium credits and /buy-credits", () => {
    const line = formatLimitEnvelope(env("This model is for credit users. Switch models with /model, or /buy-credits."));
    expect(line).toBe(PREMIUM_MODEL_NOTICE);
    expect(line).toContain("premium credits");
    expect(line).toContain("/buy-credits");
    expect(line).not.toContain("\n");
  });
  test("a server message that already says premium credits is kept", () => {
    const msg = "DeepSeek V4.1 Flash Ultrafast uses premium credits only. Get some with /buy-credits, or switch models with /model.";
    expect(formatLimitEnvelope(env(msg))).toBe(msg);
  });
});

describe("inline error rewrite (message_end)", () => {
  function setup(extra?: (e: unknown) => string | undefined) {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const notes: Array<{ m: string; t?: string }> = [];
    const ext = createErrorNoticeExtension({ now: () => 0, extraNotice: extra as never });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
    return { handlers, notes, ctx: { ui: { notify: (m: string, t?: string) => void notes.push({ m, t }) } } };
  }
  const err = (code: string, message: string, status = 429, extra: object = {}) => ({
    role: "assistant", provider: "free-pi", stopReason: "error", errorMessage: `${status}: ${JSON.stringify({ message, code, type: "free_pi_error", ...extra })}`,
  });
  const rewrite = (h: ReturnType<typeof setup>, msg: object) =>
    (h.handlers["message_end"]!({ type: "message_end", message: msg }, h.ctx) as { message: { errorMessage: string } } | undefined)?.message;

  test("concurrent 429: inline text is the friendly message, no JSON, still retryable", () => {
    const h = setup();
    const msg = err("concurrent", "one request at a time, 19,676 credits left today");
    const out = rewrite(h, msg)!;
    expect(out.errorMessage).toContain("one request at a time, 19,676 credits left today");
    expect(out.errorMessage).not.toContain("{");
    expect(isRetryableAssistantError(out as never)).toBe(isRetryableAssistantError(msg as never));
  });
  test("every transient envelope keeps pi's retry decision, or is left raw", () => {
    const h = setup();
    for (const [code, m, s] of [["queue_wait", "Freepi is busy right now", 429], ["guest_allowance", "guest limit", 429], ["upstream_error", "upstream responded 401", 502], ["model_requires_credits", "needs credits", 403], ["context_too_long", "too long", 400]] as const) {
      const msg = err(code, m, s);
      const out = rewrite(h, msg);
      if (out) expect(isRetryableAssistantError(out as never)).toBe(isRetryableAssistantError(msg as never));
    }
    // a retryable 429 whose friendly text lost the number gets the status appended
    const out = rewrite(h, err("queue_wait", "Freepi is busy right now"))!;
    expect(isRetryableAssistantError(out as never)).toBe(true);
  });
  test("hourly_ceiling 429: the rewrite flips pi's retry decision so the wall prints once and stops (#1959)", () => {
    const h = setup();
    const msg = err("hourly_ceiling", "server text", 429, {
      limit: "hourly_ceiling",
      retry_after_seconds: 2700,
      remaining_credits_today: 12000,
      allowance_credits: 15000,
    });
    expect(isRetryableAssistantError(msg as never)).toBe(true);
    const out = rewrite(h, msg)!;
    expect(out.errorMessage).toBe("hourly limit, back in 45 min, 12,000 credits left today");
    expect(out.errorMessage).not.toContain("429");
    expect(isRetryableAssistantError(out as never)).toBe(false);
  });
  test("hourly_ceiling 429: every refusal variant ends non-retryable (#1959)", () => {
    const h = setup();
    const variants: Array<object> = [
      // guest: the GitHub sign-in prompt
      { limit: "hourly_ceiling", prompt: "github_signin", remaining_credits_today: 400, allowance_credits: 400 },
      // slow tier: the server's own refusal sentence (treatment copy keeps env.message)
      { limit: "hourly_ceiling", remaining_credits_today: 0, allowance_credits: 15000, copy_variant: "treatment" },
      // slow fallback lane
      { limit: "hourly_ceiling", lane: "slow", hourly_ceiling: 10, remaining_credits_today: 0, allowance_credits: 15000 },
    ];
    for (const extra of variants) {
      const msg = err("hourly_ceiling", "server text", 429, extra);
      expect(isRetryableAssistantError(msg as never)).toBe(true);
      const out = rewrite(h, msg)!;
      expect(isRetryableAssistantError(out as never), JSON.stringify(extra)).toBe(false);
    }
  });
  test("hourly_ceiling 429: server wording that itself looks transient falls back to a fixed non-retryable line", () => {
    const h = setup();
    const msg = err("hourly_ceiling", "server busy, try your request again", 429, { limit: "hourly_ceiling" });
    const out = rewrite(h, msg)!;
    expect(out.errorMessage).toBe(HOURLY_LIMIT_FALLBACK);
    expect(isRetryableAssistantError(out as never)).toBe(false);
  });
  test("other 429 envelopes stay retryable: concurrent, guest_allowance, and queue_wait keep their retries", () => {
    const h = setup();
    for (const code of ["concurrent", "guest_allowance", "queue_wait"]) {
      const msg = err(code, "server text", 429, { limit: code, remaining_credits_today: 4200, allowance_credits: 15000 });
      const out = rewrite(h, msg)!;
      expect(isRetryableAssistantError(out as never), code).toBe(true);
    }
  });
  test("non-retryable limit codes (hourly_ceiling, daily_cap, rolling_cap, cap_hit, concurrent_session) flip retryable to false in main sessions", () => {
    const h = setup();
    for (const code of ["hourly_ceiling", "daily_cap", "rolling_cap", "cap_hit", "concurrent_session"]) {
      expect(NON_RETRYABLE_LIMIT_CODES.has(code)).toBe(true);
      const msg = err(code, "rate limit exceeded", 429, { limit: code, remaining_credits_today: 0, allowance_credits: 15000 });
      expect(isRetryableAssistantError(msg as never), code).toBe(true);
      const out = rewrite(h, msg)!;
      expect(isRetryableAssistantError(out as never), code).toBe(false);
    }
    expect(rewrite(h, err("daily_cap", "server busy, try your request again", 429))!.errorMessage).toBe(CAP_LIMIT_FALLBACK);
    expect(rewrite(h, err("concurrent_session", "rate limit, try your request again", 429))!.errorMessage).toBe(CONCURRENT_SESSION_FALLBACK);
  });
  test("long-wait walls flip to non-retryable: every pi retry lands before the stated reset (#65)", () => {
    const h = setup();
    const walls: Array<[string, number, object]> = [
      ["upstream_rate_limited", 429, { retry_after_seconds: 720 }],
      ["rate_limited", 429, { retry_after_seconds: 720 }],
      ["global_cap", 503, { retry_after_seconds: 43_200 }],
      ["queue_wait", 429, { retry_after_seconds: 120, remaining_credits_today: 100, allowance_credits: 4000 }],
      ["guest_allowance", 429, { retry_after_seconds: 3600 }],
      ["concurrent", 429, { retry_after_seconds: 300 }],
    ];
    for (const [code, status, extra] of walls) {
      const msg = err(code, "rate limit exceeded, try your request again", status, extra);
      expect(isRetryableAssistantError(msg as never), code).toBe(true);
      const out = rewrite(h, msg)!;
      expect(out, code).toBeDefined();
      expect(isRetryableAssistantError(out as never), code).toBe(false);
      expect(isContextOverflow(out as never, 0), code).toBe(isContextOverflow(msg as never, 0));
    }
    // wording that still reads transient falls back to the fixed upstream line
    expect(rewrite(h, err("upstream_rate_limited", "rate limit exceeded, try your request again", 429, { retry_after_seconds: 720 }))!.errorMessage).toBe(UPSTREAM_THROTTLED_FALLBACK);
  });
  test("short waits keep pi's retries: a queue_wait under the terminal floor stays retryable", () => {
    const h = setup();
    const msg = err("queue_wait", "Freepi is busy right now", 429, { retry_after_seconds: TERMINAL_RETRY_AFTER_SECONDS - 30, remaining_credits_today: 100, allowance_credits: 4000 });
    expect(isNonRetryableTerminalEnvelope(parseErrorEnvelope(msg.errorMessage)!)).toBe(false);
    expect(isRetryableAssistantError(rewrite(h, msg)! as never)).toBe(true);
    const longMsg = err("queue_wait", "Freepi is busy right now", 429, { retry_after_seconds: TERMINAL_RETRY_AFTER_SECONDS, remaining_credits_today: 100, allowance_credits: 4000 });
    expect(isNonRetryableTerminalEnvelope(parseErrorEnvelope(longMsg.errorMessage)!)).toBe(true);
  });
  test("502 route_unavailable flips to non-retryable in control and treatment (#65)", () => {
    const raw = err("upstream_error", "The free model is overloaded right now. Wait a moment and try again.", 502, { reason: "route_unavailable", suggested_model: "particle" });
    const h = setup();
    expect(isRetryableAssistantError(raw as never)).toBe(true);
    const out = rewrite(h, raw)!;
    expect(out.errorMessage).toBe(PROVIDER_FAILING_NOTICE);
    expect(isRetryableAssistantError(out as never)).toBe(false);

    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const ext = createErrorNoticeExtension({ now: () => 0, noServingRecovery: true, terminal: true });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, fn: (event: unknown, ctx: unknown) => unknown) => { handlers[n] = fn; } } as unknown as ExtensionAPI);
    const tout = (handlers["message_end"]!({ type: "message_end", message: raw }, { mode: "tui", hasUI: true }) as { message: { errorMessage: string } }).message;
    // the server's overloaded wording is transient-looking, so treatment uses the non-retryable provider notice too
    expect(tout.errorMessage).toBe(PROVIDER_FAILING_NOTICE);
    expect(tout.errorMessage).not.toContain("(HTTP 502)");
    expect(isRetryableAssistantError(tout as never)).toBe(false);
  });
  test("treatment shows the server's specific no-serving message instead of the generic route line, and stays non-retryable", () => {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const ext = createErrorNoticeExtension({ now: () => 0, noServingRecovery: true, terminal: true });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, fn: (event: unknown, ctx: unknown) => unknown) => { handlers[n] = fn; } } as unknown as ExtensionAPI);
    const rewrite = (msg: object) =>
      (handlers["message_end"]!({ type: "message_end", message: msg }, { mode: "tui", hasUI: true }) as { message: { errorMessage: string } }).message;
    // overloaded wording that looks transient to pi -> fixed non-retryable provider notice
    const overloaded = err("upstream_error", "The free model is overloaded right now. Wait a moment and try again.", 502, { reason: "route_unavailable" });
    const out1 = rewrite(overloaded);
    expect(out1.errorMessage).toBe(PROVIDER_FAILING_NOTICE);
    expect(isRetryableAssistantError(out1 as never)).toBe(false);
    // model_at_capacity with a specific server message -> that message is shown, still non-retryable
    const busy = err("model_at_capacity", "This model is busy right now. Try again in a few minutes, or switch models with /model.", 409, { reason: "route_unavailable" });
    const out2 = rewrite(busy);
    expect(out2.errorMessage).toBe("This model is busy right now. Try again in a few minutes, or switch models with /model.");
    expect(isRetryableAssistantError(out2 as never)).toBe(false);
  });
  test("subagent no-retry extension flips the same long-wait and route_unavailable walls", () => {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    (createHourlyNoRetryExtension() as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, fn: (event: unknown, ctx: unknown) => unknown) => { handlers[n] = fn; } } as unknown as ExtensionAPI);
    const walls = [
      err("upstream_error", "The free model is overloaded right now. Wait a moment and try again.", 502, { reason: "route_unavailable" }),
      err("upstream_rate_limited", "upstream is rate limited; retry after the Retry-After header", 429, { retry_after_seconds: 720 }),
      err("global_cap", "global capacity reached, back in 720 min", 503, { retry_after_seconds: 43_200 }),
    ];
    for (const msg of walls) {
      const out = (handlers["message_end"]!({ type: "message_end", message: msg }, {}) as { message: { errorMessage: string } } | undefined)?.message;
      expect(out, msg.errorMessage).toBeDefined();
      expect(isRetryableAssistantError(out! as never)).toBe(false);
    }
  });
  test("non-envelope errors and non-errors are untouched", () => {
    const h = setup();
    expect(rewrite(h, { role: "assistant", provider: "free-pi", stopReason: "error", errorMessage: "401: Unauthorized" })).toBeUndefined();
    expect(rewrite(h, { role: "assistant", provider: "free-pi", stopReason: "error", errorMessage: "something odd happened" })).toBeUndefined();
    expect(rewrite(h, { role: "assistant", stopReason: "stop" })).toBeUndefined();
    expect(rewrite(h, { role: "toolResult" })).toBeUndefined();
  });
  test("known raw shapes get friendly text, keep retry/overflow decisions, and keep the raw text", () => {
    const h = setup();
    const html = "502 <html><head><title>502 Bad Gateway</title></head><body>" + "x".repeat(2000) + "</body></html>";
    const cases: Array<[string, string]> = [
      ["Connection error.", "Can't reach Freepi right now"],
      ["Request timed out.", "Can't reach Freepi right now"],
      ["fetch failed", "Can't reach Freepi right now"],
      ["terminated", "Can't reach Freepi right now"],
      ["503 status code (no body)", "(HTTP 503)"],
      [html, "(HTTP 502)"],
      ["Provider finish_reason: content_filter", "content filter"],
      ["Provider finish_reason: network_error", PROVIDER_FAILING_NOTICE],
      ["Provider finish_reason: weird", PROVIDER_FAILING_NOTICE],
    ];
    for (const [raw, want] of cases) {
      const msg = { role: "assistant", provider: "free-pi", stopReason: "error", errorMessage: raw };
      const out = rewrite(h, msg) as { errorMessage: string; freePiRawError?: string } | undefined;
      expect(out, raw).toBeDefined();
      expect(out!.errorMessage).toContain(want);
      expect(out!.errorMessage).not.toContain("<html>");
      expect(out!.freePiRawError).toBe(raw);
      expect(isRetryableAssistantError(out as never)).toBe(isRetryableAssistantError(msg as never));
      expect(isContextOverflow(out as never, 0)).toBe(isContextOverflow(msg as never, 0));
    }
  });
  test("another provider's errors stay raw, envelope or not (the five BYO providers get their own text: byo.test.ts)", () => {
    const h = setup();
    for (const errorMessage of ["Connection error.", `401: ${JSON.stringify({ code: "unauthorized", message: "bad key" })}`]) {
      expect(rewrite(h, { role: "assistant", provider: "google", stopReason: "error", errorMessage })).toBeUndefined();
    }
  });
  test("5xx matcher: XML bodies and trailing text after the bodyless form stay raw; HTML is rewritten", () => {
    const h = setup();
    for (const errorMessage of ["503 <Error><Message>Use the regional endpoint</Message></Error>", "503 status code (no body) - use the regional endpoint"]) {
      expect(rewrite(h, { role: "assistant", provider: "free-pi", stopReason: "error", errorMessage }), errorMessage).toBeUndefined();
    }
    expect(rewrite(h, { role: "assistant", provider: "free-pi", stopReason: "error", errorMessage: "502 <!DOCTYPE html><html></html>" })!.errorMessage).toContain("(HTTP 502)");
  });
  test("a 401 unauthorized envelope tells the user to sign in again", () => {
    const h = setup();
    const out = rewrite(h, err("unauthorized", "invalid or expired token", 401))!;
    expect(out.errorMessage).toBe(SIGNIN_EXPIRED_NOTICE);
  });
  test("upstream error frame becomes the provider-failing notice", () => {
    const h = setup();
    const out = rewrite(h, { role: "assistant", provider: "free-pi", stopReason: "error", errorMessage: UPSTREAM_ERROR_FRAME_MESSAGE })!;
    expect(out.errorMessage).toContain(PROVIDER_FAILING_NOTICE);
  });
  test("context-overflow errors reach pi as an overflow (compaction)", () => {
    const h = setup();
    for (const [code, m, s] of [["context_length_exceeded", "Please shorten the conversation.", 400], ["context_too_long", "This conversation is too long for the model. Start a new session or run /compact.", 400]] as const) {
      const msg = err(code, m, s);
      const out = rewrite(h, msg);
      const next = (out ?? msg) as never;
      // Both must reach pi as an overflow. pi does not recognise the server's own context_too_long text, so the rewrite makes it one.
      expect(isContextOverflow(next, 0)).toBe(true);
      expect(isRetryableAssistantError(next)).toBe(isRetryableAssistantError(msg as never));
    }
    expect(isContextOverflow(err("context_length_exceeded", "Please shorten the conversation.", 400) as never, 0)).toBe(true);
    expect(rewrite(h, err("context_length_exceeded", "Please shorten the conversation.", 400))).toBeUndefined();
  });
  test("an earlier extension's clone before ours: Object.assign onto the original still carries the raw envelope", () => {
    const h = setup();
    const original = err("concurrent", "one request at a time, 19,676 credits left today") as { errorMessage: string };
    const raw = original.errorMessage;
    const clone = { ...original }; // another extension's replacement; ours receives it
    const out = rewrite(h, clone)!;
    Object.assign(original, out); // what pi does with the final replacement
    expect(original.errorMessage).not.toBe(raw);
    expect(rawErrorMessage(original)).toBe(raw);
  });
  test("turn_end still sees the envelope via rawErrorMessage; it does not notify the text already shown inline, but still sends the extra card", () => {
    const h = setup((e) => ((e as { code: string }).code === "concurrent" ? "REFILL" : undefined));
    const msg = err("concurrent", "one request at a time, 19,676 credits left today") as { errorMessage: string };
    const raw = msg.errorMessage;
    const out = rewrite(h, msg)!;
    Object.assign(msg, out); // pi replaces the message in place
    expect(msg.errorMessage).not.toBe(raw);
    expect(rawErrorMessage(msg)).toBe(raw);
    expect(parseErrorEnvelope(rawErrorMessage(msg))?.code).toBe("concurrent");
    h.handlers["turn_end"]!({ type: "turn_end", message: msg }, h.ctx);
    expect(h.notes).toEqual([{ m: "REFILL", t: "info" }]);
  });
  test("turn_end on a rewritten message with no extra card sends no duplicate notice", () => {
    const h = setup();
    const msg = err("daily_cap", "out of free usage today") as { errorMessage: string };
    Object.assign(msg, rewrite(h, msg));
    h.handlers["turn_end"]!({ type: "turn_end", message: msg }, h.ctx);
    expect(h.notes).toEqual([]);
  });
});

describe("free-pi-hourly-no-retry extension (subagent sessions, #2100)", () => {
  function setup() {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const ext = createHourlyNoRetryExtension();
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
    return handlers;
  }
  const err = (code: string, message: string, status = 429, extra: object = {}, provider = "free-pi") => ({
    role: "assistant", provider, stopReason: "error", errorMessage: `${status}: ${JSON.stringify({ message, code, type: "free_pi_error", ...extra })}`,
  });
  const rewrite = (h: ReturnType<typeof setup>, msg: object) =>
    (h["message_end"]!({ type: "message_end", message: msg }, {}) as { message: { errorMessage: string; freePiRawError?: string } } | undefined)?.message;

  test("registers only message_end under its own name — no turn_end, no notices, no UI", () => {
    const ext = createHourlyNoRetryExtension();
    expect(ext.name).toBe("free-pi-hourly-no-retry");
    expect(Object.keys(setup())).toEqual(["message_end"]);
  });

  test("a free-pi 429 hourly_ceiling is rewritten to the same friendly non-retryable text as the lead, raw kept", () => {
    const h = setup();
    const msg = err("hourly_ceiling", "server text", 429, {
      limit: "hourly_ceiling",
      retry_after_seconds: 2700,
      remaining_credits_today: 12000,
      allowance_credits: 15000,
    });
    expect(isRetryableAssistantError(msg as never)).toBe(true);
    const out = rewrite(h, msg)!;
    expect(out.errorMessage).toBe("hourly limit, back in 45 min, 12,000 credits left today");
    expect(out.errorMessage).not.toContain("429");
    expect(isRetryableAssistantError(out as never)).toBe(false);
    expect(out.freePiRawError).toBe(msg.errorMessage);
    expect(isContextOverflow(out as never, 0)).toBe(isContextOverflow(msg as never, 0));
  });

  test("server wording that itself looks transient falls back to the fixed non-retryable line", () => {
    const h = setup();
    const out = rewrite(h, err("hourly_ceiling", "server busy, try your request again", 429, { limit: "hourly_ceiling" }))!;
    expect(out.errorMessage).toBe(HOURLY_LIMIT_FALLBACK);
    expect(isRetryableAssistantError(out as never)).toBe(false);
  });

  test("non-retryable 429/409 limit codes (daily_cap, rolling_cap, cap_hit, concurrent_session) are also rewritten to non-retryable in subagents", () => {
    const h = setup();
    expect(createNoRetryLimitExtension().name).toBe("free-pi-hourly-no-retry");
    for (const [code, status] of [["daily_cap", 429], ["rolling_cap", 429], ["cap_hit", 429], ["concurrent_session", 429], ["concurrent_session", 409]] as const) {
      const msg = err(code, "rate limit exceeded", status, { limit: code, remaining_credits_today: 0, allowance_credits: 15000 });
      const out = rewrite(h, msg)!;
      expect(out, `${code}:${status}`).toBeDefined();
      expect(isRetryableAssistantError(out as never), `${code}:${status}`).toBe(false);
      expect(out.freePiRawError).toBe(msg.errorMessage);
    }
  });

  test("transient 429 codes, a 503, a raw 5xx body and non-errors are untouched", () => {
    const h = setup();
    for (const m of [
      err("concurrent", "one request at a time", 429, { limit: "concurrent" }),
      err("guest_allowance", "guest trial spent", 429, { limit: "guest_allowance" }),
      err("internal_error", "boom", 503),
      { role: "assistant", provider: "free-pi", stopReason: "error", errorMessage: "503 status code (no body)" },
      { role: "assistant", provider: "free-pi", stopReason: "error", errorMessage: "something odd happened" },
      { role: "assistant", provider: "free-pi", stopReason: "stop" },
      { role: "toolResult" },
    ]) {
      expect(rewrite(h, m)).toBeUndefined();
    }
  });

  test("another provider's 429 hourly_ceiling-shaped error stays raw", () => {
    const h = setup();
    const msg = err("hourly_ceiling", "server text", 429, { limit: "hourly_ceiling" }, "google");
    expect(rewrite(h, msg)).toBeUndefined();
  });
});

describe("an empty-body 499 (request cut off, #1942)", () => {
  const SDK_TEXT = "499 status code (no body)";
  const mk = () => {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const ext = createErrorNoticeExtension({ now: () => 0 });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
    return handlers;
  };
  test("only the SDK's exact empty-body text is rewritten; a 499 with a body is left alone", () => {
    expect(friendlyRawText(SDK_TEXT)).toBe(INTERRUPTED_NOTICE);
    expect(friendlyRawText("499 request cancelled by policy")).toBeUndefined();
    expect(friendlyRawText("499")).toBeUndefined();
    expect(friendlyRawText('499: {"message":"x"}')).toBeUndefined();
    expect(INTERRUPTED_NOTICE).toContain("send your message again");
  });
  test("message_end rewrites it for free-pi but not for another provider", () => {
    const h = mk();
    const out = (h["message_end"]!({ type: "message_end", message: { role: "assistant", provider: "free-pi", stopReason: "error", errorMessage: SDK_TEXT } }, {}) as { message: Record<string, unknown> }).message;
    expect(out.errorMessage).toBe(INTERRUPTED_NOTICE);
    expect(h["message_end"]!({ type: "message_end", message: { role: "assistant", provider: "huggingface", stopReason: "error", errorMessage: SDK_TEXT } }, {})).toBeUndefined();
  });
  test("no automatic resend: agent_before_settle is not registered", () => {
    expect(Object.keys(mk())).not.toContain("agent_before_settle");
  });
  test("friendlyStatus: user is told to send again; the model is not told to retry", () => {
    expect(friendlyStatus(499)).toContain("send your message again");
    const m = friendlyStatus(499, "model");
    expect(m).toContain("interrupted");
    expect(m.toLowerCase()).not.toMatch(/retry|try again|resend/);
  });
});

describe("image screening 503 does not retry 4 times (#2307)", () => {
  const err503 = (code: string, message: string) => ({
    role: "assistant",
    provider: "free-pi",
    stopReason: "error",
    errorMessage: `503: ${JSON.stringify({ message, code, type: "free_pi_error" })}`,
  });

  test("lead error-notice rewrites 503 image_screen_unavailable and attribution_unavailable to non-retryable without printing 4 times", () => {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const notes: Array<{ m: string; t?: string }> = [];
    const ext = createErrorNoticeExtension({ now: () => 0 });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
    const ctx = { ui: { notify: (m: string, t?: string) => void notes.push({ m, t }) } };
    for (const code of ["image_screen_unavailable", "attribution_unavailable"]) {
      const msg = err503(code, "Image safety checking is temporarily unavailable due to a server outage (your account is not restricted).");
      expect(isRetryableAssistantError(msg as never)).toBe(true);
      const out = (handlers["message_end"]!({ type: "message_end", message: msg }, ctx) as { message: { errorMessage: string; freePiRawError?: string } } | undefined)?.message;
      expect(out).toBeDefined();
      expect(isRetryableAssistantError(out as never)).toBe(false);
      expect(out!.errorMessage).not.toContain("503");
      expect(out!.errorMessage).toContain("not restricted");
      expect(out!.freePiRawError).toBe(msg.errorMessage);
    }
    expect(IMAGE_SCREEN_UNAVAILABLE_FALLBACK).toContain("not restricted");
  });

  test("subagent no-retry extension also flips 503 image_screen_unavailable to non-retryable", () => {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const ext = createHourlyNoRetryExtension();
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
    const msg = err503("image_screen_unavailable", "Image safety checking is temporarily unavailable due to a server outage (your account is not restricted).");
    const out = (handlers["message_end"]!({ type: "message_end", message: msg }, {}) as { message: { errorMessage: string; freePiRawError?: string } } | undefined)?.message;
    expect(out).toBeDefined();
    expect(isRetryableAssistantError(out as never)).toBe(false);
    expect(out!.freePiRawError).toBe(msg.errorMessage);
  });
});

describe("main-session non-retryable 429 handling in real AgentSession", () => {
  test.each(["hourly_ceiling", "daily_cap", "rolling_cap", "cap_hit", "concurrent_session"])(
    "%s 429 stops after 1 request with 0 auto-retries",
    async (code) => {
      const { mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const { createAgentSessionFromServices, createAgentSessionServices, SessionManager } = await import("@earendil-works/pi-coding-agent");
      const { buildRuntimeOptions } = await import("../src/pi-launch");
      let requests = 0;
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
          requests += 1;
          return Response.json(
            {
              code,
              message: `limit hit: ${code}`,
              limit: code,
              retry_after_seconds: 1800,
              remaining_credits_today: 0,
              allowance_credits: 15000,
              type: "free_pi_error",
            },
            { status: 429 },
          );
        },
      });
      const agentDir = mkdtempSync(join(tmpdir(), "fp-err-agent-"));
      const cwd = mkdtempSync(join(tmpdir(), "fp-err-cwd-"));
      try {
        const opts = {
          baseUrl: server.url.toString().replace(/\/$/, ""),
          jwt: "test-jwt",
          agentDir,
          models: [{ id: "deepseek-v4-flash", name: "Flash" }],
        };
        const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, `sess-${code}`);
        const services = await createAgentSessionServices({ cwd, agentDir, settingsManager, resourceLoaderOptions });
        const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd), tools: [...tools] });
        try {
          await session.bindExtensions({});
          await session.prompt("hello");
        } finally {
          session.dispose();
        }
        expect(requests).toBe(1);
      } finally {
        server.stop(true);
        rmSync(agentDir, { recursive: true, force: true });
        rmSync(cwd, { recursive: true, force: true });
      }
    },
    15_000,
  );
});

describe("ActiveLimitTracker blocks offers from resending into an active limit", () => {
  test("an active account limit suppresses offerFreeModel until cleared by a successful turn", async () => {
    let t = 0;
    const tracker = createActiveLimitTracker();
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    let selects = 0;
    const ext = createErrorNoticeExtension({
      now: () => t,
      limitTracker: tracker,
      terminal: true,
      freeModels: () => [{ provider: PROVIDER_NAME, id: "particle" }],
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; },
      setModel: async () => true,
    } as unknown as ExtensionAPI);
    const ctx = {
      mode: "tui",
      hasUI: true,
      model: { provider: PROVIDER_NAME, id: "deepseek-v4-pro" },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
      sessionManager: { getBranch: () => [{ type: "message", id: "u1", message: { role: "user" } }] },
      ui: { notify: () => {}, select: async () => { selects++; return undefined; } },
    };
    await handlers["turn_end"]!(
      { type: "turn_end", messageEntryId: "e1", message: { stopReason: "error", errorMessage: `429: ${JSON.stringify({ code: "hourly_ceiling", message: "hourly", retry_after_seconds: 120 })}` } },
      ctx,
    );
    await handlers["turn_end"]!(
      { type: "turn_end", messageEntryId: "e2", message: { stopReason: "error", errorMessage: `429: ${JSON.stringify({ code: "daily_cap", message: "daily" })}` } },
      ctx,
    );
    expect(selects).toBe(0);

    // A successful turn clears the active limit, so a later daily_cap can offer the free model again.
    await handlers["turn_end"]!({ type: "turn_end", messageEntryId: "ok", message: { stopReason: "stop" } }, ctx);
    await handlers["turn_end"]!(
      { type: "turn_end", messageEntryId: "e3", message: { stopReason: "error", errorMessage: `429: ${JSON.stringify({ code: "daily_cap", message: "daily" })}` } },
      ctx,
    );
    expect(selects).toBe(1);
  });
});
