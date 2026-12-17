// Characterization tests for the big-turn input handler in commands.ts:
// covers "compact" (model switch -> compact -> restore on complete/error, mid-compaction
// user model change, !isIdle abort), "fresh" (deferred startFresh + editor text restore),
// "cancel" (editor text restore), and slash-command skipping vs /skill: checking.
import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { BigTurnGuard } from "../src/big-turn";
import { createFreePiCommandsExtension } from "../src/commands";

interface ModelRef {
  provider: string;
  id: string;
}

type InputHandler = (event: { source?: string; text?: string }, ctx: unknown) => Promise<{ action: "continue" | "handled" }>;

function setupBigTurnHandler(opts: {
  decision: "send" | "compact" | "fresh" | "cancel";
  setModelResult?: boolean;
  startFreshReject?: boolean;
  freeModels?: ModelRef[];
}) {
  let inputHandler: InputHandler | undefined;
  let compactHandler: ((event: unknown, ctx: unknown) => void) | undefined;
  const setModelCalls: ModelRef[] = [];
  const checkCalls: unknown[] = [];
  let startFreshCalls = 0;
  const resetLongContextCalls: string[] = [];

  const premiumModel: ModelRef = { provider: "free-pi", id: "savant-1.4" };
  const freeModel: ModelRef = { provider: "free-pi", id: "deepseek-v4-flash" };
  let activeModel: ModelRef = premiumModel;
  let idle = true;
  const notifications: Array<{ msg: string; type?: string }> = [];
  const editorTexts: string[] = [];
  let compactCallbacks: { onComplete?: () => void; onError?: (err: Error) => void } | undefined;

  const pi = {
    registerCommand() {},
    on(event: string, fn: InputHandler) {
      if (event === "input") inputHandler = fn;
      else if (event === "session_compact") compactHandler = fn as (event: unknown, ctx: unknown) => void;
    },
    setModel: async (m: ModelRef) => {
      setModelCalls.push(m);
      if (opts.setModelResult === false) return false;
      activeModel = m;
      return true;
    },
  } as unknown as ExtensionAPI;

  const bigTurn: BigTurnGuard = {
    attach() {},
    check: async (req) => {
      checkCalls.push(req);
      return opts.decision;
    },
    resetLongContext: (sid) => resetLongContextCalls.push(sid),
    startFresh: async () => {
      startFreshCalls++;
      if (opts.startFreshReject) throw new Error("boom");
    },
  };

  const ext = createFreePiCommandsExtension({
    baseUrl: "http://127.0.0.1:1",
    getToken: () => "jwt",
    bigTurn,
    freeModels: () => opts.freeModels ?? [freeModel],
  }) as InlineExtension & { factory: (pi: ExtensionAPI) => void };
  ext.factory(pi);
  if (!inputHandler) throw new Error("expected bigTurn input handler to register");

  const ctx = {
    get model() {
      return activeModel;
    },
    setModelManually(m: ModelRef) {
      activeModel = m;
    },
    setIdle(v: boolean) {
      idle = v;
    },
    isIdle: () => idle,
    getContextUsage: () => ({ tokens: 20_000 }),
    sessionManager: { getSessionId: () => "sess-1" },
    modelRegistry: {
      find: (provider: string, id: string) =>
        provider === freeModel.provider && id === freeModel.id ? freeModel : undefined,
    },
    ui: {
      select: async () => undefined,
      notify: (msg: string, type?: string) => notifications.push({ msg, type }),
      setEditorText: (t: string) => editorTexts.push(t),
    },
    compact: (cbs: { onComplete?: () => void; onError?: (err: Error) => void }) => {
      compactCallbacks = cbs;
    },
  };

  return {
    run: (text: string, source = "user") => inputHandler!({ source, text }, ctx),
    triggerCompact: () => compactHandler?.({}, ctx),
    ctx,
    premiumModel,
    freeModel,
    setModelCalls,
    checkCalls,
    resetLongContextCalls,
    notifications,
    editorTexts,
    getCompactCallbacks: () => compactCallbacks,
    getStartFreshCalls: () => startFreshCalls,
    getActiveModel: () => activeModel,
  };
}

describe("big-turn input handler (commands.ts)", () => {
  test("skips extension input, blank text, and /commands, but checks /skill: prompts", async () => {
    const h = setupBigTurnHandler({ decision: "send" });
    expect(await h.run("hello", "extension")).toEqual({ action: "continue" });
    expect(await h.run("   ")).toEqual({ action: "continue" });
    expect(await h.run("/model")).toEqual({ action: "continue" });
    expect(h.checkCalls).toHaveLength(0);

    expect(await h.run("/skill:audit check auth")).toEqual({ action: "continue" });
    expect(h.checkCalls).toHaveLength(1);
  });

  test("compact: switches to free model, compacts, restores original model onComplete, and notifies", async () => {
    const h = setupBigTurnHandler({ decision: "compact" });
    const res = await h.run("refactor the auth module");
    expect(res).toEqual({ action: "handled" });
    expect(h.editorTexts).toEqual(["refactor the auth module"]);
    expect(h.setModelCalls).toEqual([h.freeModel]);
    expect(h.getActiveModel()).toEqual(h.freeModel);

    h.getCompactCallbacks()!.onComplete!();
    await new Promise((r) => setTimeout(r, 10));
    expect(h.getActiveModel()).toEqual(h.premiumModel);
    expect(h.notifications.some((n) => n.msg.includes("Session compacted with deepseek-v4-flash"))).toBe(true);
  });

  test("compact: restores original model onError and suppresses warning on cancel", async () => {
    const h = setupBigTurnHandler({ decision: "compact" });
    await h.run("prompt");
    h.getCompactCallbacks()!.onError!(new Error("upstream 500"));
    await new Promise((r) => setTimeout(r, 10));
    expect(h.getActiveModel()).toEqual(h.premiumModel);
    expect(h.notifications.some((n) => n.msg.includes("Could not compact the session"))).toBe(true);

    const h2 = setupBigTurnHandler({ decision: "compact" });
    await h2.run("prompt");
    h2.getCompactCallbacks()!.onError!(new Error("Compaction cancelled"));
    await new Promise((r) => setTimeout(r, 10));
    expect(h2.getActiveModel()).toEqual(h2.premiumModel);
    expect(h2.notifications).toHaveLength(0);
  });

  test("compact: does not overwrite a model the user manually picked mid-compaction", async () => {
    const h = setupBigTurnHandler({ decision: "compact" });
    await h.run("prompt");
    const userPicked: ModelRef = { provider: "free-pi", id: "claude-haiku-5-5" };
    h.ctx.setModelManually(userPicked);
    h.getCompactCallbacks()!.onComplete!();
    await new Promise((r) => setTimeout(r, 10));
    expect(h.getActiveModel()).toEqual(userPicked);
  });

  test("compact: if session becomes busy after model switch, restores model and aborts compaction", async () => {
    const h = setupBigTurnHandler({ decision: "compact" });
    // Turn starts right as setModel resolves
    const origSetModel = h.setModelCalls;
    h.ctx.setIdle(false);
    const res = await h.run("prompt");
    expect(res).toEqual({ action: "handled" });
    expect(origSetModel).toEqual([h.freeModel, h.premiumModel]);
    expect(h.getCompactCallbacks()).toBeUndefined();
    expect(h.notifications.some((n) => n.msg.includes("while a turn is running"))).toBe(true);
  });

  test("compact: handles setModel failure cleanly with warning", async () => {
    const h = setupBigTurnHandler({ decision: "compact", setModelResult: false });
    const res = await h.run("prompt");
    expect(res).toEqual({ action: "handled" });
    expect(h.getCompactCallbacks()).toBeUndefined();
    expect(h.notifications.some((n) => n.msg.includes("Could not switch to the free model"))).toBe(true);
  });

  test("fresh: defers startFresh() via setTimeout and restores editor text on success and failure", async () => {
    const h = setupBigTurnHandler({ decision: "fresh" });
    expect(await h.run("keep my draft")).toEqual({ action: "handled" });
    expect(h.getStartFreshCalls()).toBe(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.getStartFreshCalls()).toBe(1);
    expect(h.editorTexts).toEqual(["keep my draft"]);

    const hErr = setupBigTurnHandler({ decision: "fresh", startFreshReject: true });
    expect(await hErr.run("still keep draft")).toEqual({ action: "handled" });
    await new Promise((r) => setTimeout(r, 20));
    expect(hErr.getStartFreshCalls()).toBe(1);
    expect(hErr.editorTexts).toEqual(["still keep draft"]);
  });

  test("cancel: puts message back in editor and notifies", async () => {
    const h = setupBigTurnHandler({ decision: "cancel" });
    expect(await h.run("nevermind")).toEqual({ action: "handled" });
    expect(h.editorTexts).toEqual(["nevermind"]);
    expect(h.notifications.some((n) => n.msg.includes("Not sent"))).toBe(true);
  });

  test("forwards notification level and resets long-context warning on session_compact", async () => {
    const h = setupBigTurnHandler({ decision: "send" });
    await h.run("hello");
    const req = h.checkCalls[0] as { notify?: (m: string, level?: "info" | "warning") => void };
    req.notify?.("Long session warning", "warning");
    expect(h.notifications).toEqual([{ msg: "Long session warning", type: "warning" }]);
    h.triggerCompact();
    expect(h.resetLongContextCalls).toEqual(["sess-1"]);
  });
});
