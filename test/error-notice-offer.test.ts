import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { FREE_OFFER_ACCEPT, FREE_OFFER_CODES, FREE_OFFER_DECLINE, FREE_OFFER_SWITCHED, FREE_OFFER_TITLE, createErrorNoticeExtension } from "../src/error-notice";
import { buildSettingsManager, installModelAndThinkingPersistence } from "../src/pi-launch";

// A refused prompt is a pause, not a dead end: for limits the free model would not hit, offer to switch and resend. The extension continues at most once per offer; pi's normal retries still apply to the resent request.
const FREE = { provider: "free-pi", id: "particle" };
const PAID = { provider: "free-pi", id: "deepseek-v4-pro" };
const CATALOG = [{ id: "particle", name: "Particle-1" }, { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }, { id: "premium-model", name: "Premium" }];
const envFor = (code: string, status: number) =>
  `${status}: ${JSON.stringify({ code, message: `refused: ${code}`, ...(status === 429 ? { remaining_credits_today: 0, allowance_credits: 6000 } : {}) })}`;
const errTurn = (code: string, entryId: string, status = 409) => ({ type: "turn_end", messageEntryId: entryId, message: { stopReason: "error", errorMessage: envFor(code, status) } });
const settleEvent = (outcome: string) => ({ type: "agent_before_settle", outcome });

interface HarnessOptions {
  choice?: string | undefined;
  free?: Array<{ provider: string; id: string }>;
  model?: { provider: string; id: string };
  mode?: string;
  hasUI?: boolean;
  /** Whether stdin and stdout are both a terminal; the test default is yes. */
  terminal?: boolean;
  setModelOk?: boolean;
}

function harness(o: HarnessOptions = {}) {
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const notes: Array<{ m: string; t?: string }> = [];
  const selects: Array<{ title: string; options: string[] }> = [];
  const setModels: unknown[] = [];
  let userEntryId = "user-1";
  const choice = "choice" in o ? o.choice : FREE_OFFER_ACCEPT;
  const ext = createErrorNoticeExtension({ now: () => 0, freeModels: () => o.free ?? [FREE], ...("terminal" in o ? { terminal: o.terminal } : { terminal: true }) });
  (ext as { factory: (pi: ExtensionAPI) => void }).factory({
    on: (name: string, h: (event: unknown, ctx: unknown) => unknown) => { handlers[name] = h; },
    setModel: async (m: unknown) => { setModels.push(m); return o.setModelOk ?? true; },
  } as unknown as ExtensionAPI);
  const ctx = {
    mode: o.mode ?? "tui",
    hasUI: o.hasUI ?? true,
    model: o.model ?? PAID,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id, found: true }) },
    sessionManager: {
      getBranch: () => [
        { type: "message", id: userEntryId, message: { role: "user" } },
        { type: "message", id: "assistant-entry", message: { role: "assistant" } },
      ],
    },
    ui: {
      notify: (m: string, t?: string) => void notes.push({ m, t }),
      select: async (title: string, options: string[]) => { selects.push({ title, options }); return choice; },
    },
  };
  return { handlers, notes, selects, setModels, ctx, newPrompt: (id: string) => { userEntryId = id; } };
}

describe("regression: the resend never duplicates the user's message", () => {
  test("applying the continuation's context_edit to a real pi session leaves one user message and drops the failed reply", async () => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const sm = SessionManager.inMemory("/tmp/limit-pause-test");
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "write a haiku" }], timestamp: 1 });
    const failedReply = sm.appendMessage({
      role: "assistant", content: [], api: "openai-completions", provider: "free-pi", model: "deepseek-v4-pro",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "error", errorMessage: envFor("daily_cap", 429), timestamp: 2,
    } as never);

    // The extension's own output for that failed reply, applied the way pi applies boundary drafts.
    const h = harness();
    await h.handlers["turn_end"]!(errTurn("daily_cap", failedReply, 429), h.ctx);
    const result = (await h.handlers["agent_before_settle"]!(settleEvent("error"), h.ctx)) as { entries: Array<{ targetId: string; replacement: null }>; continue: boolean };
    expect(result.continue).toBe(true);
    for (const edit of result.entries) sm.appendContextEdit(edit.targetId, edit.replacement);

    const roles = sm.buildSessionProjection().messages.map((m) => (m as { role: string }).role);
    expect(roles).toEqual(["user"]);
  });

  test("only the six limits the free model is admitted past can open the offer; account and global limits never can", () => {
    expect([...FREE_OFFER_CODES].sort()).toEqual(["daily_cap", "model_at_capacity", "model_requires_credits", "premium_allowance", "queue_wait", "rolling_cap"]);
    for (const code of ["ads_required", "account_review", "region_unavailable", "concurrent_session", "guest_allowance", "github_signin", "global_cap"]) {
      expect(FREE_OFFER_CODES.has(code)).toBe(false);
    }
  });
});

describe("which model counts as the free one", () => {
  test("comes from the catalog labels the server sends, in server order, and is empty when none is labelled", async () => {
    const { freeCatalogModels } = await import("../src/pi-launch");
    const base = { baseUrl: "x", jwt: "t", agentDir: "x" };
    const models = [
      { id: "particle", name: "Particle · 🔥 Free Unlimited: limited time" },
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
      { id: "glm-5.3-flash", name: "GLM 5.3 Flash · 🔥 Free Unlimited: limited time" },
    ];
    expect(freeCatalogModels({ ...base, models })).toEqual([
      { provider: "free-pi", id: "particle" },
      { provider: "free-pi", id: "glm-5.3-flash" },
    ]);
    expect(freeCatalogModels({ ...base, models: [models[1]!] })).toEqual([]);
    expect(freeCatalogModels(base)).toEqual([]);
  });
});

describe("free-model offer on a refused prompt", () => {
  test.each(["free-pi-private", "timp"])("%s: never offers to resend a private chat on another model", async (provider) => {
    const h = harness({ model: { provider, id: "private-model" } });
    await h.handlers["turn_end"]!(errTurn("model_requires_credits", "err-1"), h.ctx);
    expect(h.selects).toEqual([]);
    expect(h.setModels).toEqual([]);
  });

  test.each(["daily_cap", "queue_wait", "rolling_cap", "premium_allowance", "model_at_capacity", "model_requires_credits"])(
    "%s: shows the limit message, then one choice to switch to the free model",
    async (code) => {
      const h = harness();
      await h.handlers["turn_end"]!(errTurn(code, "err-1", ["daily_cap", "queue_wait", "rolling_cap"].includes(code) ? 429 : 409), h.ctx);
      // The limit message comes first; after the accepted choice, one line says the model changed.
      expect(h.notes[0]!.t).toBe("info");
      expect(h.notes[0]!.m).not.toBe(FREE_OFFER_SWITCHED);
      expect(h.notes.map((n) => n.m)).toEqual([h.notes[0]!.m, FREE_OFFER_SWITCHED]);
      expect(h.selects).toEqual([{ title: FREE_OFFER_TITLE, options: [FREE_OFFER_ACCEPT, FREE_OFFER_DECLINE] }]);
    },
  );

  test.each(["ads_required", "account_review", "region_unavailable", "concurrent_session", "guest_allowance", "guest_unavailable", "global_cap", "hourly_ceiling", "upstream_error", "upgrade_required"])(
    "%s: today's notice only, no offer",
    async (code) => {
      const h = harness();
      await h.handlers["turn_end"]!(errTurn(code, "err-1", 429), h.ctx);
      expect(h.notes).toHaveLength(1);
      expect(h.selects).toEqual([]);
    },
  );

  test.each<[string, HarnessOptions]>([
    ["print mode", { mode: "print", hasUI: false }],
    ["rpc mode", { mode: "rpc", hasUI: true }],
    // launchPi always builds the interactive mode, so mode "tui" alone does not mean a terminal: a piped stdin/stdout would block on the selector forever.
    ["piped stdin or stdout (no terminal)", { terminal: false }],
    ["terminal availability not provided", { terminal: undefined }],
    ["no free model in the catalog", { free: [] }],
    ["already on the free model", { model: FREE }],
    ["already on another free model", { free: [FREE, { provider: "free-pi", id: "glm-5.3-flash" }], model: { provider: "free-pi", id: "glm-5.3-flash" } }],
    ["Fusion selected", { model: { provider: "free-pi", id: "🧨 fusion" } }],
    ["legacy Fusion id selected", { model: { provider: "free-pi", id: "fusion" } }],
  ])("no offer in %s; the notice still shows", async (_label, o) => {
    const h = harness(o);
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-1", 429), h.ctx);
    expect(h.notes).toHaveLength(1);
    expect(h.selects).toEqual([]);
    expect(h.setModels).toEqual([]);
  });

  test("without the freeModels option no offer handler is registered", () => {
    const handlers: Record<string, unknown> = {};
    const ext = createErrorNoticeExtension({ now: () => 0 });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (name: string, h: unknown) => { handlers[name] = h; } } as unknown as ExtensionAPI);
    expect(Object.keys(handlers).sort()).toEqual(["agent_settled", "context", "message_end", "session_compact_failed", "turn_end"]);
  });

  test("accept: switches to the catalog's free model, then the extension makes one continuation from the same user message (the failed reply is dropped, no new user message)", async () => {
    const h = harness();
    await h.handlers["turn_end"]!(errTurn("premium_allowance", "err-1"), h.ctx);
    expect(h.setModels).toEqual([{ provider: "free-pi", id: "particle", found: true }]);
    const settle = h.handlers["agent_before_settle"]!;
    expect(await settle(settleEvent("error"), h.ctx)).toEqual({
      entries: [{ type: "context_edit", targetId: "err-1", replacement: null }],
      continue: true,
    });
    // Asked again, the extension does not continue a second time.
    expect(await settle(settleEvent("error"), h.ctx)).toBeUndefined();
  });

  test("a failed resend does not loop: no second offer, no second continuation", async () => {
    const h = harness();
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-1", 429), h.ctx);
    const settle = h.handlers["agent_before_settle"]!;
    expect(await settle(settleEvent("error"), h.ctx)).toMatchObject({ continue: true });
    // The resent request is refused too (pi's own retries of it may follow). Even if the model were still a paid one, the same prompt is never offered twice.
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-2", 429), h.ctx);
    await h.handlers["turn_end"]!(errTurn("model_at_capacity", "err-3"), h.ctx);
    expect(h.selects).toHaveLength(1);
    expect(await settle(settleEvent("error"), h.ctx)).toBeUndefined();
  });

  test("when pi's own retry already re-ran the prompt on the free model, nothing is resent", async () => {
    const h = harness();
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-1", 429), h.ctx); // accept
    await h.handlers["turn_end"]!({ type: "turn_end", messageEntryId: "ok-2", message: { stopReason: "stop" } }, h.ctx); // the retry succeeded
    expect(await h.handlers["agent_before_settle"]!(settleEvent("completed"), h.ctx)).toBeUndefined();
  });

  test("when pi's own retry on the free model fails too, nothing is resent", async () => {
    const h = harness();
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-1", 429), h.ctx); // accept
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-2", 429), h.ctx); // pi's retry, refused again
    expect(await h.handlers["agent_before_settle"]!(settleEvent("error"), h.ctx)).toBeUndefined();
  });

  test.each([FREE_OFFER_DECLINE, undefined])("decline (%s): no model change, no resend, and pi's retries of the same prompt are not offered again", async (choice) => {
    const h = harness({ choice });
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-1", 429), h.ctx);
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-2", 429), h.ctx);
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-3", 429), h.ctx);
    expect(h.selects).toHaveLength(1);
    expect(h.setModels).toEqual([]);
    expect(await h.handlers["agent_before_settle"]!(settleEvent("error"), h.ctx)).toBeUndefined();
  });

  test("a declined offer does not silence the next refused prompt, and the 15 s notice dedupe still holds", async () => {
    const h = harness({ choice: FREE_OFFER_DECLINE });
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-1", 429), h.ctx);
    h.newPrompt("user-2");
    await h.handlers["turn_end"]!(errTurn("daily_cap", "err-2", 429), h.ctx);
    expect(h.selects).toHaveLength(2);
    expect(h.notes).toHaveLength(1);
  });

  test("setModel refusing the switch (no auth for the model) means no resend", async () => {
    const h = harness({ setModelOk: false });
    await h.handlers["turn_end"]!(errTurn("model_at_capacity", "err-1"), h.ctx);
    expect(await h.handlers["agent_before_settle"]!(settleEvent("error"), h.ctx)).toBeUndefined();
  });

  test("an error that is not a limit envelope never opens the dialog", async () => {
    const h = harness();
    await h.handlers["turn_end"]!({ type: "turn_end", messageEntryId: "e", message: { stopReason: "error", errorMessage: "socket hang up" } }, h.ctx);
    expect(h.selects).toEqual([]);
  });
});

describe("a recovery switch after an error leaves the saved default alone", () => {
  const PREMIUM = { provider: "free-pi", id: "premium-model", name: "Premium" };

  test.each<[string, Record<string, unknown>, ReturnType<typeof errTurn> | Record<string, unknown>, string]>([
    ["free offer", { freeModels: () => [FREE] }, errTurn("daily_cap", "err-1", 429), FREE_OFFER_ACCEPT],
    ["paid offer", { freeModels: () => [PAID], paidModels: () => [PREMIUM], premiumCredits: async () => 100 }, errTurn("model_at_capacity", "err-1"), "accept"],
    [
      "no-serving offer",
      { freeModels: () => [FREE], noServingRecovery: true, modelDisplayName: () => "Particle-1" },
      { type: "turn_end", messageEntryId: "err-1", message: { stopReason: "error", errorMessage: `409: ${JSON.stringify({ code: "model_unavailable", message: "no seller", reason: "route_unavailable", suggested_model: "particle" })}` } },
      "accept",
    ],
  ])("%s: the session switches, the next start keeps the user's model; /model still saves", async (_label, extra, turn, choice) => {
    const dir = mkdtempSync(join(tmpdir(), "fp-recovery-"));
    const build = () => buildSettingsManager({ agentDir: dir, models: CATALOG } as never, CATALOG as never, false);
    const sm = build();
    sm.setDefaultModelAndProvider("free-pi", "deepseek-v4-pro");
    await sm.flush();

    const session = { model: PAID as { provider: string; id: string }, settingsManager: sm, async setModel(m: { provider: string; id: string }) { session.model = m; } };
    installModelAndThinkingPersistence({ session, settingsManager: sm }, { session }, dir);
    const h = harness();
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const ext = createErrorNoticeExtension({ now: () => 0, terminal: true, ...extra });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => { handlers[name] = fn; },
      // pi's own extension API calls session.setModel with no options, exactly like this.
      setModel: async (m: { provider: string; id: string }) => { await session.setModel(m); return true; },
    } as unknown as ExtensionAPI);
    let asked = 0;
    const ui = { notify: () => {}, select: async (_t: string, options: string[]) => { asked++; return choice === "accept" ? options[0] : choice; } };
    await handlers["turn_end"]!(turn, { ...h.ctx, ui });
    await sm.flush();

    expect(asked).toBe(1);
    expect(session.model.id).not.toBe("deepseek-v4-pro");
    expect(build().getDefaultModel()).toBe("deepseek-v4-pro");
    // A deliberate pick afterwards is saved as before.
    await session.setModel({ provider: "free-pi", id: "particle" });
    await sm.flush();
    expect(build().getDefaultModel()).toBe("particle");
  });
});
