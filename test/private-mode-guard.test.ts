import { describe, expect, test } from "bun:test";
import {
  createPrivateModeGuardExtension,
  LEAVE_CLEAR_AND_SWITCH_OPTION,
  LEAVE_KEEP_AND_SWITCH_OPTION,
  LEAVE_STAY_OPTION,
  ULTRA_PRIVATE_BUY_CREDITS_OPTION,
  ULTRA_PRIVATE_CONFIRM_OPTION,
  type PrivateModeGuardOptions,
} from "../src/private-mode-guard";
import { PRIVATE_PROVIDER_NAME, PROVIDER_NAME, TIMP_PROVIDER_NAME } from "../src/provider";

const FREE_MODEL = { provider: PROVIDER_NAME, id: "particle", name: "Particle-1" };
const ULTRA_PRIVATE = { provider: PRIVATE_PROVIDER_NAME, id: "private/qwen4-35b-uncensored", name: "🔒 Ultra Private" };
const DIRECT_TIMP = { provider: TIMP_PROVIDER_NAME, id: "Jaython/Qwen4-35B-A3B-FP8-Uncensored", name: "🔒 Qwen4-35B" };

function harness(opts: {
  hasUI?: boolean;
  messages?: boolean;
  selectReply?: string | undefined;
  clearResult?: boolean | "throw";
  guardOpts?: PrivateModeGuardOptions;
} = {}) {
  let handler: ((event: unknown, ctx: unknown) => Promise<void> | void) | undefined;
  const setModelCalls: unknown[] = [];
  const selectCalls: Array<{ title: string; options: string[] }> = [];
  const notifyCalls: Array<{ msg: string; level: string }> = [];
  const clearCalls: Array<{ target: unknown; notice?: string }> = [];
  const pi = {
    appendEntry() {},
    on(event: string, fn: (e: unknown, ctx: unknown) => Promise<void> | void) {
      if (event === "model_select") handler = fn;
    },
    async setModel(m: unknown) {
      setModelCalls.push(m);
      // Simulate pi emitting model_select on setModel so we test re-entrancy suppression too.
      await handler?.({ type: "model_select", model: m, previousModel: ULTRA_PRIVATE, source: "set" }, ctx);
      return true;
    },
  };

  const ctx = {
    hasUI: opts.hasUI ?? true,
    sessionManager: {
      getBranch: () => (opts.messages ? [{ type: "message", id: "m1" }] : []),
    },
    ui: {
      async select(title: string, options: string[]) {
        selectCalls.push({ title, options });
        return opts.selectReply;
      },
      notify(msg: string, level: string) {
        notifyCalls.push({ msg, level });
      },
    },
  };

  const ext = createPrivateModeGuardExtension({
    deferDialog: (fn) => fn(),
    clearSessionAndSelectModel: async (target, notice) => {
      clearCalls.push({ target, notice });
      if (opts.clearResult === "throw") throw new Error("boom");
      return opts.clearResult ?? true;
    },
    ...opts.guardOpts,
  });
  (ext as { factory: (pi: never) => void }).factory(pi as never);

  const emit = (model: unknown, previousModel: unknown, source: "set" | "cycle" | "restore" = "set") =>
    handler?.({ type: "model_select", model, previousModel, source }, ctx);

  return { emit, setModelCalls, selectCalls, notifyCalls, clearCalls };
}

describe("private-mode-guard", () => {
  test("entering Ultra Private shows expectations dialog and stays when confirmed", async () => {
    const h = harness({ selectReply: ULTRA_PRIVATE_CONFIRM_OPTION });
    await h.emit(ULTRA_PRIVATE, FREE_MODEL, "set");
    expect(h.selectCalls).toHaveLength(1);
    expect(h.selectCalls[0]!.title).toContain("Ultra Private");
    expect(h.selectCalls[0]!.title).toContain("Premium credits");
    expect(h.selectCalls[0]!.title).toContain("/proof");
    expect(h.selectCalls[0]!.title).toContain("For the most privacy, turn off tools with /private-tools off.");
    expect(h.selectCalls[0]!.options).toContain(ULTRA_PRIVATE_BUY_CREDITS_OPTION);
    expect(h.setModelCalls).toHaveLength(0);
    expect(h.notifyCalls.at(-1)?.msg).toContain("Ultra Private active");
  });

  test("entering Ultra Private opens buy-credits when user picks Buy more Premium credits", async () => {
    let buyCalled = 0;
    const h = harness({
      selectReply: ULTRA_PRIVATE_BUY_CREDITS_OPTION,
      guardOpts: {
        buyCredits: async (ctx) => {
          buyCalled++;
          ctx.ui.notify("Opening buy page", "info");
        },
      },
    });
    await h.emit(ULTRA_PRIVATE, FREE_MODEL, "set");
    expect(buyCalled).toBe(1);
    expect(h.setModelCalls).toHaveLength(0);
    expect(h.notifyCalls.at(-1)?.msg).toBe("Opening buy page");
  });

  test("entering Ultra Private reverts to previous model on cancel or Escape without re-prompting", async () => {
    const h = harness({ selectReply: undefined });
    await h.emit(ULTRA_PRIVATE, FREE_MODEL, "set");
    expect(h.selectCalls).toHaveLength(1);
    expect(h.setModelCalls).toEqual([FREE_MODEL]);
  });

  test("leaving Ultra Private with empty chat history switches without prompting", async () => {
    const h = harness({ messages: false });
    await h.emit(FREE_MODEL, ULTRA_PRIVATE, "set");
    expect(h.selectCalls).toHaveLength(0);
    expect(h.clearCalls).toHaveLength(0);
    expect(h.setModelCalls).toHaveLength(0);
  });

  test("leaving Ultra Private with chat history clears session and switches when user chooses clear", async () => {
    const h = harness({ messages: true, selectReply: LEAVE_CLEAR_AND_SWITCH_OPTION });
    await h.emit(FREE_MODEL, ULTRA_PRIVATE, "set");
    expect(h.selectCalls).toHaveLength(1);
    expect(h.selectCalls[0]!.title).toContain("Leaving Ultra Private");
    expect(h.selectCalls[0]!.title).toContain("plaintext");
    expect(h.clearCalls).toEqual([{ target: FREE_MODEL, notice: "Chat history cleared — switched to Particle-1." }]);
    expect(h.setModelCalls).toHaveLength(0);
    // Must not touch stale pre-replacement ctx.ui.notify after clearSessionAndSelectModel succeeds.
    expect(h.notifyCalls).toHaveLength(0);
  });

  test("leaving Ultra Private fails safe (reverts to Ultra Private) if clearing session fails", async () => {
    const h = harness({ messages: true, selectReply: LEAVE_CLEAR_AND_SWITCH_OPTION, clearResult: false });
    await h.emit(FREE_MODEL, ULTRA_PRIVATE, "set");
    expect(h.clearCalls).toEqual([{ target: FREE_MODEL, notice: "Chat history cleared — switched to Particle-1." }]);
    expect(h.setModelCalls).toEqual([ULTRA_PRIVATE]);
    expect(h.notifyCalls.at(-1)?.msg).toContain("stayed on Ultra Private");
  });

  test("leaving Ultra Private with chat history allows keeping history with warning", async () => {
    const h = harness({ messages: true, selectReply: LEAVE_KEEP_AND_SWITCH_OPTION });
    await h.emit(FREE_MODEL, ULTRA_PRIVATE, "set");
    expect(h.selectCalls).toHaveLength(1);
    expect(h.clearCalls).toHaveLength(0);
    expect(h.setModelCalls).toHaveLength(0);
    expect(h.notifyCalls.at(-1)?.level).toBe("warning");
  });

  test("leaving Ultra Private reverts to Ultra Private when user chooses Stay or presses Escape", async () => {
    for (const reply of [LEAVE_STAY_OPTION, undefined]) {
      const h = harness({ messages: true, selectReply: reply });
      await h.emit(FREE_MODEL, ULTRA_PRIVATE, "set");
      expect(h.selectCalls).toHaveLength(1);
      expect(h.clearCalls).toHaveLength(0);
      expect(h.setModelCalls).toEqual([ULTRA_PRIVATE]);
    }
  });

  test("leaving direct TIMP with chat history also prompts for privacy choice", async () => {
    const h = harness({ messages: true, selectReply: LEAVE_CLEAR_AND_SWITCH_OPTION });
    await h.emit(FREE_MODEL, DIRECT_TIMP, "cycle");
    expect(h.selectCalls).toHaveLength(1);
    expect(h.clearCalls).toEqual([{ target: FREE_MODEL, notice: "Chat history cleared — switched to Particle-1." }]);
  });

  test("restore source and non-UI contexts never show dialogs", async () => {
    const h1 = harness({ messages: true });
    await h1.emit(ULTRA_PRIVATE, FREE_MODEL, "restore");
    await h1.emit(FREE_MODEL, ULTRA_PRIVATE, "restore");
    expect(h1.selectCalls).toHaveLength(0);

    const h2 = harness({ hasUI: false, messages: true });
    await h2.emit(ULTRA_PRIVATE, FREE_MODEL, "set");
    await h2.emit(FREE_MODEL, ULTRA_PRIVATE, "set");
    expect(h2.selectCalls).toHaveLength(0);
  });
});
