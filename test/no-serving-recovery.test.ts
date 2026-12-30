import { describe, expect, test } from "bun:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createErrorNoticeExtension,
  freeOfferSwitched,
  noServingNonInteractiveHint,
  noServingReasonLine,
  parseErrorEnvelope,
  parseNoServingRecovery,
  PROVIDER_FAILING_NOTICE,
  selectNoServingTarget,
} from "../src/error-notice";
import { createFreeFallbackPromptComponent } from "../src/free-fallback-prompt";
import {
  cachedModelHealth,
  refreshModelHealthInBackground,
  resetModelHealthCacheForTests,
  seedModelHealthCache,
} from "../src/model-health-cache";
import { pickerCard } from "../src/model-picker";
import { PROVIDER_NAME } from "../src/provider";

const envelope = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  `${status}: ${JSON.stringify({ code, message, error: { message, code, type: "free_pi_error", ...extra }, ...extra })}`;

const noServingRaw = envelope(502, "upstream_error", "This model has no healthy route right now.", {
  reason: "route_unavailable",
  suggested_model: "particle",
});

describe("parse no_serving recovery from the server envelope", () => {
  test("reads reason and suggested_model from the nested error object", () => {
    const env = parseErrorEnvelope(noServingRaw)!;
    expect(parseNoServingRecovery(env)).toEqual({ reason: "route_unavailable", suggestedModel: "particle" });
    expect(noServingReasonLine("route_unavailable")).toBe("This model has no healthy route right now.");
    expect(noServingReasonLine("credits_required")).toBe("This model needs credits this account doesn't have.");
  });

  test("selectNoServingTarget only returns a listed free model", () => {
    const env = parseErrorEnvelope(noServingRaw)!;
    const registry = { find: (provider: string, id: string) => ({ provider, id }) };
    expect(
      selectNoServingTarget(env, { provider: PROVIDER_NAME, id: "gemini-4-hydrogen" }, registry, {
        freeModels: () => [{ provider: PROVIDER_NAME, id: "particle" }],
      }),
    ).toEqual({
      target: { provider: PROVIDER_NAME, id: "particle" },
      isUnlimited: true,
    });
    const paidSuggested = parseErrorEnvelope(
      envelope(502, "upstream_error", "This model needs credits this account doesn't have.", {
        reason: "credits_required",
        suggested_model: "gemini-4-hydrogen",
      }),
    )!;
    expect(
      selectNoServingTarget(paidSuggested, { provider: PROVIDER_NAME, id: "kimi" }, registry, {
        freeModels: () => [{ provider: PROVIDER_NAME, id: "particle" }],
      }),
    ).toBeUndefined();
  });
});

describe("treatment one-key retry", () => {
  test("Enter switches to the suggested free model and replays the same prompt exactly once", async () => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const notes: Array<{ m: string; t?: string }> = [];
    const setModels: Array<{ provider: string; id: string }> = [];
    const reports: string[] = [];

    const sm = SessionManager.inMemory("/tmp/nsr-replay-test");
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "fix the router" }], timestamp: 1 });
    const failedId = sm.appendMessage({
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: PROVIDER_NAME,
      model: "gemini-4-hydrogen",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "error",
      errorMessage: noServingRaw,
      timestamp: 2,
    } as never);

    const ext = createErrorNoticeExtension({
      now: () => 0,
      terminal: true,
      noServingRecovery: true,
      reportNoServing: (event) => void reports.push(event),
      freeModels: () => [{ provider: PROVIDER_NAME, id: "particle", name: "Particle-1" }],
      modelDisplayName: (m) => (m.id === "particle" ? "Particle-1" : undefined),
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
      model: { provider: PROVIDER_NAME, id: "gemini-4-hydrogen" },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
      sessionManager: sm,
      ui: {
        notify: (m: string, t?: string) => void notes.push({ m, t }),
        custom: async (factory: (tui: { requestRender(): void }, theme: { fg(c: string, t: string): string; bold(t: string): string }, kb: unknown, done: (r: unknown) => void) => { handleInput(d: string): void }) => {
          let resolved: unknown;
          const comp = factory({ requestRender() {} }, { fg: (_c, t) => t, bold: (t) => t }, {}, (r) => {
            resolved = r;
          });
          comp.handleInput("\r");
          return resolved;
        },
      },
    };

    const msg = {
      role: "assistant",
      provider: PROVIDER_NAME,
      stopReason: "error",
      errorMessage: noServingRaw,
    };
    const rewritten = (handlers["message_end"]!({ type: "message_end", message: msg }, ctx) as { message: typeof msg } | undefined)?.message ?? msg;
    await handlers["turn_end"]!({ type: "turn_end", messageEntryId: failedId, message: rewritten }, ctx);

    expect(setModels).toEqual([{ provider: PROVIDER_NAME, id: "particle" }]);
    expect(notes.some((n) => n.m === freeOfferSwitched("Particle-1"))).toBe(true);
    expect(reports).toEqual(["offer_shown", "offer_accepted"]);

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
    expect(projected[0]!.content[0]!.text).toBe("fix the router");

    const settleAgain = await handlers["agent_before_settle"]!({ type: "agent_before_settle", outcome: "error" }, ctx);
    expect(settleAgain).toBeUndefined();
  });

  test("a successful turn on the free-model recovery route keeps that route for the session (no auto-restore)", async () => {
    const harness = async () => {
      const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
      const setModels: Array<{ provider: string; id: string }> = [];
      const sm = SessionManager.inMemory("/tmp/nsr-restore-test");
      sm.appendMessage({ role: "user", content: [{ type: "text", text: "fix the router" }], timestamp: 1 });
      const failedId = sm.appendMessage({
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: PROVIDER_NAME,
        model: "gemini-4-hydrogen",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "error",
        errorMessage: noServingRaw,
        timestamp: 2,
      } as never);
      const ext = createErrorNoticeExtension({
        now: () => 0,
        terminal: true,
        noServingRecovery: true,
        freeModels: () => [{ provider: PROVIDER_NAME, id: "particle", name: "Particle-1" }],
        modelDisplayName: (m) => (m.id === "particle" ? "Particle-1" : undefined),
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
      const ctx: { mode: string; hasUI: boolean; model: { provider: string; id: string }; modelRegistry: { find(provider: string, id: string): { provider: string; id: string } }; sessionManager: typeof sm; ui: Record<string, unknown> } = {
        mode: "tui",
        hasUI: true,
        model: { provider: PROVIDER_NAME, id: "gemini-4-hydrogen" },
        modelRegistry: { find: (provider, id) => ({ provider, id }) },
        sessionManager: sm,
        ui: {
          notify: () => {},
          custom: async (factory: (tui: { requestRender(): void }, theme: { fg(c: string, t: string): string; bold(t: string): string }, kb: unknown, done: (r: unknown) => void) => { handleInput(d: string): void }) => {
            let resolved: unknown;
            const comp = factory({ requestRender() {} }, { fg: (_c, t) => t, bold: (t) => t }, {}, (r) => {
              resolved = r;
            });
            comp.handleInput("\r");
            return resolved;
          },
        },
      };
      const msg = { role: "assistant", provider: PROVIDER_NAME, stopReason: "error", errorMessage: noServingRaw };
      const rewritten = (handlers["message_end"]!({ type: "message_end", message: msg }, ctx) as { message: typeof msg } | undefined)?.message ?? msg;
      await handlers["turn_end"]!({ type: "turn_end", messageEntryId: failedId, message: rewritten }, ctx);
      return { handlers, setModels, ctx };
    };

    const restored = await harness();
    expect(restored.setModels).toEqual([{ provider: PROVIDER_NAME, id: "particle" }]);
    restored.ctx.model = { provider: PROVIDER_NAME, id: "particle" };
    await restored.handlers["turn_end"]!(
      { type: "turn_end", messageEntryId: "retry-ok", message: { role: "assistant", provider: PROVIDER_NAME, stopReason: "stop" } },
      restored.ctx,
    );
    // The recovery route stays selected: restoring the dead/limited model would fail again next turn.
    expect(restored.setModels).toEqual([{ provider: PROVIDER_NAME, id: "particle" }]);
  });

  test("m opens the picker without switching models", async () => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const setModels: unknown[] = [];
    let opened = 0;
    const ext = createErrorNoticeExtension({
      now: () => 0,
      terminal: true,
      noServingRecovery: true,
      freeModels: () => [{ provider: PROVIDER_NAME, id: "particle" }],
      openModelPicker: () => {
        opened++;
      },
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
      model: { provider: PROVIDER_NAME, id: "gemini-4-hydrogen" },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
      sessionManager: { getBranch: () => [{ type: "message", id: "user-1", message: { role: "user" } }] },
      ui: {
        notify: () => {},
        custom: async (factory: (tui: { requestRender(): void }, theme: { fg(c: string, t: string): string; bold(t: string): string }, kb: unknown, done: (r: unknown) => void) => { handleInput(d: string): void }) => {
          let resolved: unknown;
          const comp = factory({ requestRender() {} }, { fg: (_c, t) => t, bold: (t) => t }, {}, (r) => {
            resolved = r;
          });
          comp.handleInput("m");
          return resolved;
        },
      },
    };
    await handlers["turn_end"]!(
      { type: "turn_end", messageEntryId: "err-1", message: { stopReason: "error", errorMessage: noServingRaw } },
      ctx,
    );
    expect(opened).toBe(1);
    expect(setModels).toEqual([]);
  });

  test("non-interactive / print mode prints a one-line hint and does not hang", async () => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    let customCalls = 0;
    const ext = createErrorNoticeExtension({
      now: () => 0,
      terminal: false,
      noServingRecovery: true,
      freeModels: () => [{ provider: PROVIDER_NAME, id: "particle", name: "Particle-1" }],
      modelDisplayName: () => "Particle-1",
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (e: unknown, c: unknown) => unknown) => {
        handlers[name] = h;
      },
    } as unknown as ExtensionAPI);
    const hung = new Promise((resolve) => {
      const timer = setTimeout(() => resolve("hung"), 200);
      const msg = { role: "assistant", provider: PROVIDER_NAME, stopReason: "error", errorMessage: noServingRaw };
      const out = handlers["message_end"]!({ type: "message_end", message: msg }, { mode: "print", hasUI: false }) as {
        message: { errorMessage: string };
      };
      clearTimeout(timer);
      resolve(out);
    });
    const out = (await hung) as { message: { errorMessage: string } };
    expect(out).not.toBe("hung");
    expect(out.message.errorMessage).toContain("This model has no healthy route right now.");
    expect(out.message.errorMessage).toContain(noServingNonInteractiveHint("particle", "Particle-1"));
    expect(customCalls).toBe(0);

    await handlers["turn_end"]!(
      { type: "turn_end", messageEntryId: "err-1", message: { stopReason: "error", errorMessage: noServingRaw } },
      { mode: "print", hasUI: false, model: { provider: PROVIDER_NAME, id: "gemini-4-hydrogen" }, modelRegistry: { find: () => undefined }, sessionManager: { getBranch: () => [] }, ui: { notify: () => {}, custom: async () => { customCalls++; } } },
    );
    expect(customCalls).toBe(0);
  });

  test("flag off / FORCE_CONTROL (missing treatment) keeps today's generic line and does not prompt", async () => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    let customCalls = 0;
    const ext = createErrorNoticeExtension({
      now: () => 0,
      terminal: true,
      noServingRecovery: false,
      freeModels: () => [{ provider: PROVIDER_NAME, id: "particle" }],
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (e: unknown, c: unknown) => unknown) => {
        handlers[name] = h;
      },
    } as unknown as ExtensionAPI);
    const ctx = {
      mode: "tui",
      hasUI: true,
      model: { provider: PROVIDER_NAME, id: "gemini-4-hydrogen" },
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
      sessionManager: { getBranch: () => [{ type: "message", id: "user-1", message: { role: "user" } }] },
      ui: {
        notify: () => {},
        custom: async () => {
          customCalls++;
          return "accept";
        },
      },
    };
    const msg = { role: "assistant", provider: PROVIDER_NAME, stopReason: "error", errorMessage: noServingRaw };
    const out = handlers["message_end"]!({ type: "message_end", message: msg }, ctx) as { message: { errorMessage: string } };
    expect(out.message.errorMessage).toContain(PROVIDER_FAILING_NOTICE);
    expect(out.message.errorMessage).not.toContain("This model has no healthy route");
    expect(out.message.errorMessage).not.toContain("Switch to");
    await handlers["turn_end"]!({ type: "turn_end", messageEntryId: "err-1", message: out.message }, ctx);
    expect(customCalls).toBe(0);
  });
});

describe("prompt keys", () => {
  test("no_serving Enter accepts and m opens picker", () => {
    const results: string[] = [];
    const make = () =>
      createFreeFallbackPromptComponent(
        { targetLabel: "Particle-1", isUnlimited: true, kind: "no_serving", reasonLine: "This model has no healthy route right now." },
        { requestRender() {} },
        { fg: (_c, t) => t, bold: (t) => t },
        (choice) => {
          results.push(String(choice));
        },
      );
    make().handleInput("\r");
    make().handleInput("m");
    make().handleInput("\x1b");
    expect(results).toEqual(["accept", "picker", "undefined"]);
  });
});

describe("picker health cache never blocks startup", () => {
  test("seed is sync; a hung refresh cannot stall the caller", () => {
    resetModelHealthCacheForTests();
    const started = Date.now();
    seedModelHealthCache([
      { id: "particle", healthy: true },
      { id: "kimi-k2.5", healthy: false },
    ]);
    expect(cachedModelHealth("particle")).toBe(true);
    expect(cachedModelHealth("kimi-k2.5")).toBe(false);
    expect(cachedModelHealth("unknown")).toBeUndefined();
    refreshModelHealthInBackground(() => new Promise(() => {}));
    expect(Date.now() - started).toBeLessThan(50);
    expect(pickerCard({ id: "kimi-k2.5", display_name: "Kimi", access: "premium_only" }, undefined).body.join(" ")).toContain("Not answering right now");
    resetModelHealthCacheForTests();
  });
});
