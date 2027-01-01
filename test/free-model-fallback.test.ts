import { describe, expect, test } from "bun:test";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  PREMIUM_MODEL_NOTICE,
  createErrorNoticeExtension,
  freeOfferSwitched,
  isDailyExhaustionRefusal,
  isFreeOfferEligible,
  isPaidModelRefusal,
  nonInteractiveFreeHint,
  PAID_OFFER_ACCEPT,
  paidOfferTitle,
  parseErrorEnvelope,
  selectFreeFallbackTarget,
} from "../src/error-notice";
import { createFreeFallbackPromptComponent, renderFreeFallbackPrompt } from "../src/free-fallback-prompt";
import { allowanceCatalogModels, buildSettingsManager, freeCatalogModels } from "../src/pi-launch";
import { PROVIDER_NAME } from "../src/provider";

const envelope = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  `${status}: ${JSON.stringify({ code, message, ...extra })}`;

describe("paid-model / credit-only refusal detection", () => {
  test.each([
    ["spend_rule:free-credits-three-models (403 model_requires_credits)", 403, "model_requires_credits", "This model needs premium credits.", { limit: "free-credits-three-models" }],
    ["402 insufficient_credits", 402, "insufficient_credits", "No free allowance or premium credits left. Buy credits to continue.", {}],
    ["402 credits_required", 402, "credits_required", "Credits required for this model.", {}],
    ["403 premium_only", 403, "premium_only", "This model is for credit users.", {}],
    ["409 premium_allowance", 409, "premium_allowance", "You've used today's premium allowance.", {}],
    ["429 credit-required spend_rule", 429, "rate_limited", "This model requires credits.", { limit: "free-credits-three-models" }],
    ["429 spend_breaker", 429, "premium_allowance", "Temporarily requires credits.", { limit: "spend_breaker" }],
  ])("detects %s as a paid-model refusal eligible for free fallback", (_label, status, code, message, extra) => {
    const env = parseErrorEnvelope(envelope(status, code, message, extra))!;
    expect(isPaidModelRefusal(env)).toBe(true);
    expect(isFreeOfferEligible(env)).toBe(true);
  });

  test.each([
    [403, "ads_required", "Ads required"],
    [403, "account_review", "Account under review"],
    [403, "region_unavailable", "Region unavailable"],
    [409, "concurrent_session", "Another session is active"],
    [429, "hourly_ceiling", "Hourly ceiling reached"],
    [429, "guest_allowance", "Guest limit reached"],
    [503, "global_cap", "Global cap reached"],
  ])("never treats account/global block %i %s as a paid-model refusal", (status, code, message) => {
    const env = parseErrorEnvelope(envelope(status, code, message))!;
    expect(isPaidModelRefusal(env)).toBe(false);
    expect(isFreeOfferEligible(env)).toBe(false);
  });

  test("queue_wait mentioning /buy-credits is never classified as a paid-model refusal and stays retryable", () => {
    const raw = envelope(429, "queue_wait", "Freepi is busy right now. Try again soon, or keep going with /buy-credits.");
    const env = parseErrorEnvelope(raw)!;
    expect(isPaidModelRefusal(env)).toBe(false);

    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const ext = createErrorNoticeExtension({ now: () => 0 });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (e: unknown, c: unknown) => unknown) => {
        handlers[name] = h;
      },
    } as unknown as ExtensionAPI);
    const out = handlers["message_end"]!(
      { type: "message_end", message: { role: "assistant", provider: PROVIDER_NAME, stopReason: "error", errorMessage: raw } },
      {},
    ) as { message: { errorMessage: string } };
    expect(isRetryableAssistantError(out.message as never)).toBe(true);
  });

  test("429 paid-model refusal whose friendly text looks transient falls back to PREMIUM_MODEL_NOTICE, not CAP_LIMIT_FALLBACK", () => {
    const raw = envelope(429, "credits_required", "Rate limit: try again after adding credits.");
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const ext = createErrorNoticeExtension({ now: () => 0 });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (e: unknown, c: unknown) => unknown) => {
        handlers[name] = h;
      },
    } as unknown as ExtensionAPI);
    const out = handlers["message_end"]!(
      { type: "message_end", message: { role: "assistant", provider: PROVIDER_NAME, stopReason: "error", errorMessage: raw } },
      {},
    ) as { message: { errorMessage: string } };
    expect(out.message.errorMessage).toBe(PREMIUM_MODEL_NOTICE);
    expect(isRetryableAssistantError(out.message as never)).toBe(false);
  });
});

describe("free fallback model selection", () => {
  const base = { baseUrl: "https://api.test", jwt: "jwt", agentDir: "/tmp/a" };

  test("freeCatalogModels preserves unavailable rows for membership checks while selectFreeFallbackTarget skips them", () => {
    const models = [
      { id: "down-free", name: "Down · 🔥 Free Unlimited: limited time", access: "free_unlimited" as const, unavailable: true },
      { id: "def-free", name: "Defense · 🔥 Free Unlimited: limited time", access: "free_unlimited" as const, section: "defense" },
      { id: "particle", name: "Particle · 🔥 Free Unlimited: limited time", access: "free_unlimited" as const },
      { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash · 🔥 Free Unlimited: limited time", access: "free_unlimited" as const },
      { id: "hy4-flash", name: "Hy4 Flash", access: "free" as const },
      { id: "claude-opus-4-6", name: "Claude Opus 4.6", access: "premium_only" as const },
    ];
    const freeList = freeCatalogModels({ ...base, models });
    expect(freeList).toEqual([
      { provider: PROVIDER_NAME, id: "down-free", unavailable: true },
      { provider: PROVIDER_NAME, id: "particle" },
      { provider: PROVIDER_NAME, id: "deepseek-v4.1-flash" },
      { provider: "free-pi-defense", id: "def-free" },
    ]);
    expect(allowanceCatalogModels({ ...base, models })).toEqual([{ provider: PROVIDER_NAME, id: "hy4-flash" }]);

    const registry = { find: (provider: string, id: string) => ({ provider, id }) };
    const env = parseErrorEnvelope(envelope(403, "model_requires_credits", "Needs credits"))!;
    expect(selectFreeFallbackTarget(env, { provider: PROVIDER_NAME, id: "claude-opus-4-6" }, registry, { freeModels: () => freeList })).toEqual({
      target: { provider: PROVIDER_NAME, id: "particle" },
      isUnlimited: true,
    });
    // Membership check: if current model is an unavailable free_unlimited model, do not suggest switching.
    expect(selectFreeFallbackTarget(env, { provider: PROVIDER_NAME, id: "down-free" }, registry, { freeModels: () => freeList })).toBeUndefined();
  });

  test("route health: a model the server reports healthy is preferred, an unhealthy one is a last resort (#65)", () => {
    const models = [
      { id: "busy", name: "Busy · 🔥 Free Unlimited: limited time", access: "free_unlimited" as const, healthy: false },
      { id: "ok", name: "Ok · 🔥 Free Unlimited: limited time", access: "free_unlimited" as const, healthy: true },
      { id: "hy4-flash", name: "Hy4 Flash", access: "free" as const, healthy: false },
    ];
    const freeList = freeCatalogModels({ ...base, models });
    expect(freeList).toEqual([
      { provider: PROVIDER_NAME, id: "busy", healthy: false },
      { provider: PROVIDER_NAME, id: "ok", healthy: true },
    ]);
    expect(allowanceCatalogModels({ ...base, models })).toEqual([{ provider: PROVIDER_NAME, id: "hy4-flash", healthy: false }]);
    const registry = { find: (provider: string, id: string) => ({ provider, id }) };
    const env = parseErrorEnvelope(envelope(403, "model_requires_credits", "Needs credits"))!;
    expect(selectFreeFallbackTarget(env, { provider: PROVIDER_NAME, id: "claude-opus-4-6" }, registry, { freeModels: () => freeList })).toEqual({
      target: { provider: PROVIDER_NAME, id: "ok", healthy: true },
      isUnlimited: true,
    });
    // all routes unhealthy: still a target (last resort), never "no fallback"
    const allBad = [{ provider: PROVIDER_NAME, id: "busy", healthy: false }];
    expect(selectFreeFallbackTarget(env, { provider: PROVIDER_NAME, id: "claude-opus-4-6" }, registry, { freeModels: () => allBad })).toEqual({
      target: { provider: PROVIDER_NAME, id: "busy", healthy: false },
      isUnlimited: true,
    });
    // default model selection also prefers a healthy route
    const { mkdtempSync } = require("node:fs");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    const sm = buildSettingsManager({ agentDir: mkdtempSync(join(tmpdir(), "health-default-")) } as never, models as never, false);
    expect(sm.getGlobalSettings().defaultModel).toBe("ok");
  });

  test("selectFreeFallbackTarget falls back to free daily-allowance model for credit-only refusals when no unlimited model exists, but not on daily_cap or free-allowance exhaustion", () => {
    const opts = {
      freeModels: () => [],
      allowanceFreeModels: () => [{ provider: PROVIDER_NAME, id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }],
    };
    const registry = { find: (provider: string, id: string) => ({ provider, id }) };
    const paidRefusal = parseErrorEnvelope(envelope(403, "model_requires_credits", "Requires credits"))!;
    expect(isDailyExhaustionRefusal(paidRefusal)).toBe(false);
    expect(selectFreeFallbackTarget(paidRefusal, { provider: PROVIDER_NAME, id: "claude-opus-4-6" }, registry, opts)).toEqual({
      target: { provider: PROVIDER_NAME, id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
      isUnlimited: false,
    });

    const dailyCap = parseErrorEnvelope(envelope(429, "daily_cap", "Out of daily credits", { remaining_credits_today: 0 }))!;
    expect(isDailyExhaustionRefusal(dailyCap)).toBe(true);
    expect(selectFreeFallbackTarget(dailyCap, { provider: PROVIDER_NAME, id: "claude-opus-4-6" }, registry, opts)).toBeUndefined();

    const allowanceExhausted = parseErrorEnvelope(
      envelope(402, "insufficient_credits", "No free allowance or premium credits left. Buy credits to continue."),
    )!;
    expect(isDailyExhaustionRefusal(allowanceExhausted)).toBe(true);
    expect(selectFreeFallbackTarget(allowanceExhausted, { provider: PROVIDER_NAME, id: "claude-opus-4-6" }, registry, opts)).toBeUndefined();

    // Paid refusal with remaining_credits_today === 0 must not fall back to a daily-allowance model either.
    const zeroRemainingPaidRefusal = parseErrorEnvelope(
      envelope(403, "model_requires_credits", "Requires credits", { remaining_credits_today: 0 }),
    )!;
    expect(selectFreeFallbackTarget(zeroRemainingPaidRefusal, { provider: PROVIDER_NAME, id: "claude-opus-4-6" }, registry, opts)).toBeUndefined();
  });

  test("regression: user on Particle hitting 409 model_at_capacity sees the paid offer when premiumCredits > 0, never allowance fallback", async () => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const selects: Array<{ title: string; options: string[] }> = [];
    let customCalls = 0;
    const ext = createErrorNoticeExtension({
      now: () => 0,
      terminal: true,
      freeModels: () => [{ provider: PROVIDER_NAME, id: "particle" }],
      allowanceFreeModels: () => [{ provider: PROVIDER_NAME, id: "hy4-flash", name: "Hy4 Flash" }],
      paidModels: () => [{ provider: PROVIDER_NAME, id: "gpt-6.2-astra", name: "GPT-6.2 Astra" }],
      premiumCredits: async () => 100,
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (e: unknown, c: unknown) => unknown) => {
        handlers[name] = h;
      },
      setModel: async () => true,
    } as unknown as ExtensionAPI);

    const ctx = {
      mode: "tui",
      hasUI: true,
      model: { provider: PROVIDER_NAME, id: "particle" },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
      sessionManager: { getBranch: () => [{ type: "message", id: "user-1", message: { role: "user" } }] },
      ui: {
        notify: () => {},
        custom: async () => {
          customCalls++;
          return undefined;
        },
        select: async (title: string, options: string[]) => {
          selects.push({ title, options });
          return PAID_OFFER_ACCEPT;
        },
      },
    };

    await handlers["turn_end"]!(
      {
        type: "turn_end",
        messageEntryId: "err-1",
        message: { stopReason: "error", errorMessage: envelope(409, "model_at_capacity", "The free models are overloaded right now.") },
      },
      ctx,
    );
    expect(customCalls).toBe(0);
    expect(selects).toHaveLength(1);
    expect(selects[0]!.title).toBe(paidOfferTitle("GPT-6.2 Astra", 100));
    expect(selects[0]!.options).toContain(PAID_OFFER_ACCEPT);
  });
});

describe("one-keystroke recovery prompt and prompt replay without loss", () => {
  test.each([
    ["y", "accept"],
    ["Y", "accept"],
    ["\r", "accept"],
    ["\n", "accept"],
    ["n", "decline"],
    ["N", "decline"],
    ["\x1b", "decline"],
    ["\x03", "decline"],
    ["\x1b[121u", "accept"], // Kitty CSI-u 'y'
    ["\x1b[110u", "decline"], // Kitty CSI-u 'n'
  ])("single keystroke %j resolves to %s immediately", (key, expected) => {
    let result: string | undefined;
    const comp = createFreeFallbackPromptComponent(
      { targetLabel: "DeepSeek V4.1 Flash", isUnlimited: true },
      { requestRender() {} },
      { fg: (_c, t) => t, bold: (t) => t },
      (choice) => {
        result = choice;
      },
    );
    comp.handleInput(key);
    expect(result).toBe(expected);
  });

  test("arrow down + Enter selects decline, and lines always fit narrow terminals", () => {
    let result: string | undefined;
    let renders = 0;
    const comp = createFreeFallbackPromptComponent(
      { targetLabel: "Particle", isUnlimited: true },
      { requestRender: () => void renders++ },
      { fg: (_c, t) => t, bold: (t) => t },
      (choice) => {
        result = choice;
      },
    );
    comp.handleInput("\x1b[B"); // down arrow
    expect(renders).toBe(1);
    comp.handleInput("\r");
    expect(result).toBe("decline");

    for (const width of [40, 80, 120]) {
      const lines = renderFreeFallbackPrompt(
        { targetLabel: "DeepSeek V4.1 Flash", isUnlimited: true, selected: 0 },
        width,
        { accent: (s) => s, dim: (s) => s, bold: (s) => s, text: (s) => s },
      );
      expect(lines.length).toBeGreaterThan(3);
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  test("interactive one-keystroke accept switches to best free model and replays the exact user prompt without duplication or loss", async () => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const notes: Array<{ m: string; t?: string }> = [];
    const setModels: Array<{ provider: string; id: string }> = [];

    const sm = SessionManager.inMemory("/tmp/p03-replay-test");
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "refactor my router" }], timestamp: 1 });
    const failedId = sm.appendMessage({
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: PROVIDER_NAME,
      model: "claude-opus-4-6",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "error",
      errorMessage: envelope(402, "insufficient_credits", "No credits left."),
      timestamp: 2,
    } as never);

    const ext = createErrorNoticeExtension({
      now: () => 0,
      terminal: true,
      freeModels: () => [{ provider: PROVIDER_NAME, id: "deepseek-v4.1-flash" }],
      modelDisplayName: (m) => (m.id === "deepseek-v4.1-flash" ? "DeepSeek V4.1 Flash" : undefined),
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (e: unknown, c: unknown) => unknown) => {
        handlers[name] = h;
      },
      setModel: async (m: { provider: string; id: string }) => {
        setModels.push(m);
        return true;
      },
    } as unknown as ExtensionAPI);

    const ctx = {
      mode: "tui",
      hasUI: true,
      model: { provider: PROVIDER_NAME, id: "claude-opus-4-6" },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
      sessionManager: sm,
      ui: {
        notify: (m: string, t?: string) => void notes.push({ m, t }),
        custom: async (factory: (tui: { requestRender(): void }, theme: { fg(c: string, t: string): string; bold(t: string): string }, kb: unknown, done: (r: unknown) => void) => { handleInput(d: string): void }) => {
          let resolved: unknown;
          const comp = factory({ requestRender() {} }, { fg: (_c, t) => t, bold: (t) => t }, {}, (r) => {
            resolved = r;
          });
          comp.handleInput("y");
          return resolved;
        },
      },
    };

    const msg = {
      role: "assistant",
      provider: PROVIDER_NAME,
      stopReason: "error",
      errorMessage: envelope(402, "insufficient_credits", "No credits left."),
    };
    const rewritten = (handlers["message_end"]!({ type: "message_end", message: msg }, ctx) as { message: typeof msg } | undefined)?.message ?? msg;
    await handlers["turn_end"]!({ type: "turn_end", messageEntryId: failedId, message: rewritten }, ctx);

    expect(setModels).toEqual([{ provider: PROVIDER_NAME, id: "deepseek-v4.1-flash" }]);
    expect(notes.some((n) => n.m === freeOfferSwitched("DeepSeek V4.1 Flash"))).toBe(true);

    const settle = (await handlers["agent_before_settle"]!({ type: "agent_before_settle", outcome: "error" }, ctx)) as {
      entries: Array<{ type: string; targetId: string; replacement: null }>;
      continue: boolean;
    };
    expect(settle).toEqual({
      entries: [{ type: "context_edit", targetId: failedId, replacement: null }],
      continue: true,
    });
    for (const edit of settle.entries) sm.appendContextEdit(edit.targetId, edit.replacement);

    const projected = sm.buildSessionProjection().messages as Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
    expect(projected).toHaveLength(1);
    expect(projected[0]!.role).toBe("user");
    expect(projected[0]!.content[0]!.text).toBe("refactor my router");
  });

  test("Escape / N cancels cleanly without switching model or replaying", async () => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const setModels: unknown[] = [];
    const ext = createErrorNoticeExtension({
      now: () => 0,
      terminal: true,
      freeModels: () => [{ provider: PROVIDER_NAME, id: "particle" }],
      modelDisplayName: () => "Particle",
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (e: unknown, c: unknown) => unknown) => {
        handlers[name] = h;
      },
      setModel: async (m: unknown) => {
        setModels.push(m);
        return true;
      },
    } as unknown as ExtensionAPI);

    const ctx = {
      mode: "tui",
      hasUI: true,
      model: { provider: PROVIDER_NAME, id: "claude-opus-4-6" },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
      sessionManager: { getBranch: () => [{ type: "message", id: "user-1", message: { role: "user" } }] },
      ui: {
        notify: () => {},
        custom: async (factory: (tui: { requestRender(): void }, theme: { fg(c: string, t: string): string; bold(t: string): string }, kb: unknown, done: (r: unknown) => void) => { handleInput(d: string): void }) => {
          let resolved: unknown;
          const comp = factory({ requestRender() {} }, { fg: (_c, t) => t, bold: (t) => t }, {}, (r) => {
            resolved = r;
          });
          comp.handleInput("\x1b"); // Escape
          return resolved;
        },
      },
    };

    await handlers["turn_end"]!(
      { type: "turn_end", messageEntryId: "err-1", message: { stopReason: "error", errorMessage: envelope(403, "model_requires_credits", "Needs credits.") } },
      ctx,
    );
    expect(setModels).toEqual([]);
    expect(await handlers["agent_before_settle"]!({ type: "agent_before_settle", outcome: "error" }, ctx)).toBeUndefined();
  });
});

describe("non-interactive / piped mode fallback hint", () => {
  test("hint text stays non-retryable and does not trigger context overflow", () => {
    const hint = nonInteractiveFreeHint("deepseek-v4.1-flash", "DeepSeek V4.1 Flash");
    expect(hint).toContain("--model deepseek-v4.1-flash");
    expect(hint).toContain("/model deepseek-v4.1-flash");
    expect(hint).toContain("/buy-credits");
    expect(hint).not.toContain("\n");
    const msg = { role: "assistant", stopReason: "error", errorMessage: hint } as never;
    expect(isRetryableAssistantError(msg)).toBe(false);
    expect(isContextOverflow(msg, 0)).toBe(false);
  });

  test.each([
    ["piped stdin/stdout", { mode: "tui", hasUI: true, terminal: false }],
    ["print mode", { mode: "print", hasUI: false, terminal: false }],
    ["rpc mode", { mode: "rpc", hasUI: true, terminal: false }],
  ])("in %s emits one-line actionable hint without hanging on ui.custom or ui.select", async (_label, modeOpts) => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const notes: Array<{ m: string; t?: string }> = [];
    let promptCalls = 0;

    const ext = createErrorNoticeExtension({
      now: () => 0,
      terminal: modeOpts.terminal,
      freeModels: () => [{ provider: PROVIDER_NAME, id: "particle" }],
      modelDisplayName: () => "Particle",
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (e: unknown, c: unknown) => unknown) => {
        handlers[name] = h;
      },
      setModel: async () => true,
    } as unknown as ExtensionAPI);

    const ctx = {
      mode: modeOpts.mode,
      hasUI: modeOpts.hasUI,
      model: { provider: PROVIDER_NAME, id: "claude-opus-4-6" },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
      sessionManager: { getBranch: () => [{ type: "message", id: "user-1", message: { role: "user" } }] },
      ui: {
        notify: (m: string, t?: string) => void notes.push({ m, t }),
        select: async () => {
          promptCalls++;
          return undefined;
        },
        custom: async () => {
          promptCalls++;
          return undefined;
        },
      },
    };

    const raw = {
      role: "assistant",
      provider: PROVIDER_NAME,
      stopReason: "error",
      errorMessage: envelope(429, "rate_limited", "This model requires credits.", { limit: "free-credits-three-models" }),
    };
    const out = handlers["message_end"]!({ type: "message_end", message: raw }, ctx) as { message: { errorMessage: string } };
    expect(out.message.errorMessage).toContain("--model particle");
    expect(out.message.errorMessage).toContain("/model particle");
    expect(isRetryableAssistantError(out.message as never)).toBe(false);

    await handlers["turn_end"]!({ type: "turn_end", messageEntryId: "err-1", message: out.message }, ctx);
    expect(promptCalls).toBe(0);
    // Hint was already attached inline by message_end, so turn_end does not duplicate it.
    expect(notes).toEqual([]);
  });
});
