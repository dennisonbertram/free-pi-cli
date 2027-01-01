import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createCheckpointsExtension, type CheckpointsController } from "../src/checkpoints";
import { RAW_ERROR_FIELD } from "../src/error-notice";
import { footerLines } from "../src/footer-align";
import {
  buildGoalContinuationPrompt,
  buildGoalInitialPrompt,
  classifyGoalError,
  clampGoalMinutes,
  clampGoalSteps,
  createGoalModeBridge,
  DEFAULT_GOAL_MINUTES,
  DEFAULT_GOAL_STEPS,
  detectGoalSignal,
  formatGoalFooter,
  formatGoalStatus,
  formatGoalSummary,
  GOAL_DISPATCH_WATCHDOG_MS,
  GOAL_STATUS_KEY,
  MAX_GOAL_MINUTES,
  MAX_GOAL_STEPS,
  MIN_GOAL_MINUTES,
  MIN_GOAL_STEPS,
  parseGoalArgs,
  registerGoalMode,
  type GoalModeOptions,
  type GoalState,
} from "../src/goal-mode";
import { helpLines } from "../src/header";
import { createLoopGuardExtension } from "../src/loop-guard";

function setupGoalHarness(opts: GoalModeOptions = {}) {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const sentMessages: Array<{ content: unknown; options?: unknown }> = [];
  const notices: Array<{ message: string; level?: string }> = [];
  const statuses = new Map<string, string | undefined>();
  const statusHistory: Array<{ key: string; text: string | undefined }> = [];
  let idle = true;
  let aborts = 0;

  const pi = {
    on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      commands.set(name, def);
    },
    sendUserMessage(content: unknown, options?: unknown) {
      sentMessages.push({ content, options });
      return Promise.resolve();
    },
  } as unknown as ExtensionAPI;

  registerGoalMode(pi, opts);

  const ctx = {
    cwd: "/tmp/test-project",
    sessionManager: { getSessionId: () => "sess-goal-test" },
    isIdle: () => idle,
    hasPendingMessages: () => false,
    abort: () => {
      aborts += 1;
    },
    ui: {
      notify: (message: string, level?: string) => void notices.push({ message, level }),
      setStatus: (key: string, text: string | undefined) => {
        statuses.set(key, text);
        statusHistory.push({ key, text });
      },
    },
  };

  async function emit(name: string, event: unknown = {}): Promise<unknown> {
    let last: unknown;
    for (const fn of handlers.get(name) ?? []) {
      const res = await fn(event, ctx);
      if (res !== undefined) last = res;
    }
    return last;
  }

  async function runGoal(args: string): Promise<void> {
    await commands.get("goal")!.handler(args, ctx);
  }

  return {
    ctx,
    sentMessages,
    notices,
    statuses,
    statusHistory,
    aborts: () => aborts,
    setIdle: (v: boolean) => {
      idle = v;
    },
    emit,
    runGoal,
  };
}

describe("parseGoalArgs and bounds clamping", () => {
  test("recognizes usage, status, and stop subcommands", () => {
    expect(parseGoalArgs("")).toEqual({ kind: "usage" });
    expect(parseGoalArgs("   ")).toEqual({ kind: "usage" });
    expect(parseGoalArgs("help")).toEqual({ kind: "usage" });
    expect(parseGoalArgs("--help")).toEqual({ kind: "usage" });
    expect(parseGoalArgs("status")).toEqual({ kind: "status" });
    expect(parseGoalArgs("  STATUS ")).toEqual({ kind: "status" });
    expect(parseGoalArgs("stop")).toEqual({ kind: "stop" });
    expect(parseGoalArgs("STOP")).toEqual({ kind: "stop" });
  });

  test("applies defaults and parses flags before, after, or with '='", () => {
    expect(parseGoalArgs("fix failing tests")).toEqual({
      kind: "start",
      objective: "fix failing tests",
      maxSteps: DEFAULT_GOAL_STEPS,
      maxMinutes: DEFAULT_GOAL_MINUTES,
    });

    expect(parseGoalArgs('--steps 10 --minutes=25 "refactor the auth module"')).toEqual({
      kind: "start",
      objective: "refactor the auth module",
      maxSteps: 10,
      maxMinutes: 25,
    });

    expect(parseGoalArgs("fix user's login bug --steps=8 --minutes 12")).toEqual({
      kind: "start",
      objective: "fix user's login bug",
      maxSteps: 8,
      maxMinutes: 12,
    });

    // Unknown flags inside objective text are preserved, and `--` stops flag parsing
    expect(parseGoalArgs("fix --watch mode -- --steps 5")).toEqual({
      kind: "start",
      objective: "fix --watch mode --steps 5",
      maxSteps: DEFAULT_GOAL_STEPS,
      maxMinutes: DEFAULT_GOAL_MINUTES,
    });
  });

  test("clamps --steps to [1, 50] and --minutes to [1, 60]", () => {
    expect(clampGoalSteps(0)).toBe(MIN_GOAL_STEPS);
    expect(clampGoalSteps(-10)).toBe(MIN_GOAL_STEPS);
    expect(clampGoalSteps(100)).toBe(MAX_GOAL_STEPS);
    expect(clampGoalSteps(12.9)).toBe(12);

    expect(clampGoalMinutes(0)).toBe(MIN_GOAL_MINUTES);
    expect(clampGoalMinutes(-3)).toBe(MIN_GOAL_MINUTES);
    expect(clampGoalMinutes(180)).toBe(MAX_GOAL_MINUTES);
    expect(clampGoalMinutes(15.7)).toBe(15);

    const parsed = parseGoalArgs("big task --steps 99 --minutes 0");
    expect(parsed).toEqual({
      kind: "start",
      objective: "big task",
      maxSteps: 50,
      maxMinutes: 1,
      clampedSteps: { requested: 99, applied: 50 },
      clampedMinutes: { requested: 0, applied: 1 },
    });
  });

  test("rejects missing objective or invalid flag values", () => {
    expect(parseGoalArgs("--steps 10").kind).toBe("error");
    expect(parseGoalArgs("--steps").kind).toBe("error");
    expect(parseGoalArgs("--steps abc fix tests").kind).toBe("error");
    expect(parseGoalArgs("--minutes").kind).toBe("error");
    expect(parseGoalArgs("--minutes 12x fix tests").kind).toBe("error");
  });
});

describe("footer formatting and /help documentation", () => {
  test("formatGoalFooter formats active step counter and hides when inactive", () => {
    expect(formatGoalFooter({ active: true, stepsUsed: 3, maxSteps: 15 })).toBe("goal: 3/15");
    expect(formatGoalFooter({ active: false, stepsUsed: 3, maxSteps: 15 })).toBeUndefined();

    const line = footerLines(["~/proj", "stats", ""], 90, {
      model: "DeepSeek V4 Flash",
      statuses: [formatGoalFooter({ active: true, stepsUsed: 3, maxSteps: 15 })!],
    })[0]!;
    expect(line).toContain("goal: 3/15");
  });

  test("/help documents /goal", () => {
    expect(helpLines().join("\n")).toContain("/goal");
  });
});

describe("signal detection and error classification", () => {
  test("detectGoalSignal detects <goal_complete> and <goal_blocked> outside code blocks", () => {
    expect(detectGoalSignal("All checks pass.\n<goal_complete>")).toEqual({ kind: "complete" });
    expect(detectGoalSignal("<goal_complete>Fixed 3 tests</goal_complete>")).toEqual({
      kind: "complete",
      summary: "Fixed 3 tests",
    });
    expect(detectGoalSignal("Need credentials.\n<goal_blocked>Missing API key</goal_blocked>")).toEqual({
      kind: "blocked",
      reason: "Missing API key",
    });
    // Backticked mentions or code fences should not falsely complete
    expect(detectGoalSignal("Do not emit `<goal_complete>` prematurely.")).toBeUndefined();
    expect(detectGoalSignal("```xml\n<goal_complete>\n```")).toBeUndefined();
  });

  test("classifyGoalError detects 429 and 402 refusals including rewritten error envelopes", () => {
    expect(
      classifyGoalError({
        role: "assistant",
        stopReason: "error",
        errorMessage: "Friendly limit text",
        [RAW_ERROR_FIELD]: '429: {"code":"daily_cap","message":"Daily allowance reached."}',
      }),
    ).toEqual({
      kind: "refusal",
      status: 429,
      code: "daily_cap",
      message: "Daily allowance reached.",
    });

    expect(
      classifyGoalError({
        role: "assistant",
        stopReason: "error",
        errorMessage: '402: {"code":"model_requires_credits","message":"Out of credits."}',
      }),
    ).toEqual({
      kind: "refusal",
      status: 402,
      code: "model_requires_credits",
      message: "Out of credits.",
    });

    expect(
      classifyGoalError({
        role: "assistant",
        stopReason: "error",
        errorMessage: "402 Payment Required",
      }),
    ).toMatchObject({ kind: "refusal", status: 402 });

    expect(
      classifyGoalError({
        role: "assistant",
        stopReason: "error",
        errorMessage: '502: {"code":"upstream_error","message":"upstream failed"}',
      }),
    ).toMatchObject({ kind: "error", status: 502 });
  });
});

describe("registerGoalMode bounded execution lifecycle", () => {
  test("a fully typed subcommand has no suggestion, so Enter runs it", () => {
    let complete!: (prefix: string) => Array<{ value: string }> | null;
    registerGoalMode({ on() {}, registerCommand: (_n: string, o: { getArgumentCompletions: typeof complete }) => void (complete = o.getArgumentCompletions) } as unknown as ExtensionAPI);
    expect(complete("st")?.map((s) => s.value)).toEqual(["status", "stop"]);
    expect(complete("status")).toBeNull();
    expect(complete("stop ")).toBeNull();
    expect(complete("fix the build")).toBeNull();
  });
  test("creates pre-goal checkpoint, updates footer, continues across steps, and stops on <goal_complete>", async () => {
    let ckptCount = 2;
    let t = 1_000_000;
    const h = setupGoalHarness({
      now: () => t,
      getCheckpointCount: () => ckptCount,
      captureCheckpoint: async () => {
        ckptCount += 1;
        return {
          ok: true,
          entry: { seq: 3, sha: "abc1234", treeSha: "tree3", ref: "refs/freepi/checkpoints/s/0003", createdAt: t },
        };
      },
    });

    await h.runGoal("Fix unit tests --steps 5 --minutes 10");
    expect(h.statuses.get(GOAL_STATUS_KEY)).toBe("goal: 0/5");
    expect(h.sentMessages).toHaveLength(1);
    expect(String(h.sentMessages[0]!.content)).toContain("Fix unit tests");

    // Step 1: tool modification, no completion signal -> continues
    await h.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: t });
    expect(h.statuses.get(GOAL_STATUS_KEY)).toBe("goal: 1/5");
    await h.emit("tool_execution_start", { toolCallId: "tc-1", toolName: "edit", args: { path: "src/app.ts" } });
    await h.emit("tool_execution_end", { toolCallId: "tc-1", toolName: "edit", isError: false });
    await h.emit("tool_execution_start", { toolCallId: "tc-2", toolName: "write", args: { path: "src/bad.ts" } });
    await h.emit("tool_execution_end", { toolCallId: "tc-2", toolName: "write", isError: true });
    t += 5_000;
    await h.emit("turn_end", {
      type: "turn_end",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Updated app.ts, running tests next." }] },
      toolResults: [],
    });
    await h.emit("agent_settled", { type: "agent_settled", aborted: false });

    expect(h.sentMessages).toHaveLength(2);
    expect(String(h.sentMessages[1]!.content)).toContain("step 2/5");

    // Simulate checkpoint created during step 2
    ckptCount += 1;

    // /goal status while active
    await h.runGoal("status");
    const statusNotice = h.notices.at(-1)!.message;
    expect(statusNotice).toContain("Goal active: Fix unit tests");
    expect(statusNotice).toContain("Steps: 1/5");
    expect(statusNotice).toContain("Checkpoints: 2 (pre-goal #3)");

    // Step 2: assistant signals completion
    await h.emit("turn_start", { type: "turn_start", turnIndex: 1, timestamp: t });
    expect(h.statuses.get(GOAL_STATUS_KEY)).toBe("goal: 2/5");
    t += 10_000;
    await h.emit("turn_end", {
      type: "turn_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "All tests pass.\n<goal_complete>2 suites green</goal_complete>" }],
      },
      toolResults: [],
    });
    await h.emit("agent_settled", { type: "agent_settled", aborted: false });

    // Cleared footer, no extra step sent, structured summary printed
    expect(h.statuses.get(GOAL_STATUS_KEY)).toBeUndefined();
    expect(h.sentMessages).toHaveLength(2);
    const summary = h.notices.at(-1)!;
    expect(summary.level).toBe("info");
    expect(summary.message).toContain("Goal Completed");
    expect(summary.message).toContain("Steps:       2/5");
    expect(summary.message).toContain("Checkpoints: 2 created (pre-goal #3 — /undo 3 to revert)");
    expect(summary.message).toContain("Files:       src/app.ts");
    expect(summary.message).not.toContain("src/bad.ts");
    expect(summary.message).toContain("2 suites green");
    expect(summary.message).not.toContain("Next:");
  });

  test("stops at step budget and aborts pending tool continuation on max step", async () => {
    const h = setupGoalHarness({ captureCheckpoint: async () => ({ ok: false, reason: "not_a_git_repo" }) });
    await h.runGoal("Do bounded work --steps 2");

    await h.emit("turn_start");
    await h.emit("turn_end", {
      message: { role: "assistant", stopReason: "toolUse", content: [] },
      toolResults: [{ role: "toolResult" }],
    });
    expect(h.aborts()).toBe(0);

    await h.emit("turn_start");
    await h.emit("turn_end", {
      message: { role: "assistant", stopReason: "toolUse", content: [] },
      toolResults: [{ role: "toolResult" }],
    });
    // Step 2 reached maxSteps while toolResults want to continue -> aborts and blocks further tool calls
    expect(h.aborts()).toBe(1);
    const toolRes = await h.emit("tool_call", { type: "tool_call", toolName: "bash" });
    expect(toolRes).toMatchObject({ block: true, terminate: true });

    await h.emit("agent_settled", { type: "agent_settled", aborted: true });
    expect(h.statuses.get(GOAL_STATUS_KEY)).toBeUndefined();
    expect(h.sentMessages).toHaveLength(1);
    const summary = h.notices.at(-1)!.message;
    expect(summary).toContain("Goal Step budget reached");
    expect(summary).toContain("Steps:       2/2");
    expect(summary).toContain("Next:");
  });

  test("stops when time budget expires via clock or timer", async () => {
    let t = 50_000;
    let deadlineCb: (() => void) | undefined;
    let nextId = 1;
    const h = setupGoalHarness({
      now: () => t,
      setTimeoutImpl: ((fn: () => void, ms: number) => {
        if (ms >= 60_000) deadlineCb = fn;
        return nextId++ as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimeoutImpl: (() => {}) as typeof clearTimeout,
      captureCheckpoint: async () => ({ ok: false, reason: "not_a_git_repo" }),
    });

    await h.runGoal("Timed task --minutes 1 --steps 10");
    h.setIdle(false);
    t += 61_000;
    deadlineCb!();
    expect(h.aborts()).toBe(1);

    await h.emit("agent_settled", { type: "agent_settled", aborted: true });
    const summary = h.notices.at(-1)!.message;
    expect(summary).toContain("Goal Time budget reached");
    expect(h.statuses.get(GOAL_STATUS_KEY)).toBeUndefined();
  });

  test("stops immediately on non-retryable 429 and 402 refusals", async () => {
    for (const status of [429, 402]) {
      const h = setupGoalHarness({ captureCheckpoint: async () => ({ ok: false, reason: "not_a_git_repo" }) });
      await h.runGoal("Check API --steps 5");
      await h.emit("turn_start");
      await h.emit("turn_end", {
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: `${status}: {"code":"${status === 429 ? "daily_cap" : "model_requires_credits"}","message":"Refused (${status})."}`,
        },
        toolResults: [],
      });
      await h.emit("agent_settled", { type: "agent_settled", aborted: false });

      expect(h.sentMessages).toHaveLength(1);
      expect(h.statuses.get(GOAL_STATUS_KEY)).toBeUndefined();
      const summary = h.notices.at(-1)!.message;
      expect(summary).toContain("Goal Stopped on usage/credit limit (429/402)");
      expect(summary).toContain(`Refused (${status}).`);
      expect(summary).toContain("Next:");
    }
  });

  test("goal prompts keep the todo list reconciled and name open items on continuation", () => {
    expect(buildGoalInitialPrompt("ship it", 5, 10)).toContain("todo tool");
    const state = {
      active: true,
      objective: "ship it",
      maxSteps: 5,
      maxMinutes: 10,
      startedAt: 0,
      deadlineAt: 600_000,
      stepsUsed: 1,
      checkpointsCreated: 0,
      filesTouched: [],
    };
    const prompt = buildGoalContinuationPrompt(state, 60_000, [{ id: 2, text: "write tests", done: false }]);
    expect(prompt).toContain("#2 write tests");
    expect(prompt).toContain("Toggle each done");
  });

  test("stops cleanly on user interrupt (Ctrl+C / Esc) and /goal stop", async () => {
    // 1) User interrupt via Esc/Ctrl+C
    const h1 = setupGoalHarness({ captureCheckpoint: async () => ({ ok: false, reason: "not_a_git_repo" }) });
    await h1.runGoal("Long task --steps 5");
    await h1.emit("turn_start");
    await h1.emit("turn_end", {
      message: { role: "assistant", stopReason: "aborted" },
      toolResults: [],
    });
    await h1.emit("agent_settled", { type: "agent_settled", aborted: true });
    expect(h1.sentMessages).toHaveLength(1);
    expect(h1.notices.at(-1)!.message).toContain("Goal Interrupted by user");

    // 2) /goal stop while busy aborts, clears footer, prints summary once
    const h2 = setupGoalHarness({ captureCheckpoint: async () => ({ ok: false, reason: "not_a_git_repo" }) });
    await h2.runGoal("Another task --steps 5");
    h2.setIdle(false);
    await h2.emit("turn_start");
    const countBeforeStop = h2.notices.length;
    await h2.runGoal("stop");
    expect(h2.aborts()).toBe(1);
    expect(h2.statuses.get(GOAL_STATUS_KEY)).toBeUndefined();
    expect(h2.notices.length).toBe(countBeforeStop + 1);
    expect(h2.notices.at(-1)!.message).toContain("Goal Stopped by user (/goal stop)");

    // Late agent_settled after /goal stop is a clean no-op
    await h2.emit("agent_settled", { type: "agent_settled", aborted: true });
    expect(h2.notices.length).toBe(countBeforeStop + 1);
    expect(h2.sentMessages).toHaveLength(1);

    // /goal stop when nothing is active
    await h2.runGoal("stop");
    expect(h2.notices.at(-1)!.message).toContain("No active goal");
  });

  test("integrates with loop-guard: autonomous steps do not reset loop-guard and loop-guard stop halts goal", async () => {
    const bridge = createGoalModeBridge();
    const lgHandlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const lg = createLoopGuardExtension({
      maxTurns: 2,
      terminal: false,
      shouldResetOnInput: (e) => !bridge.consumeAutonomousInput(e),
      onTrip: (t) => bridge.onLoopGuardTrip(t),
    });
    (lg as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, fn: (e: unknown, c: unknown) => unknown) => {
        lgHandlers[name] = fn;
      },
    } as unknown as ExtensionAPI);

    const h = setupGoalHarness({
      bridge,
      captureCheckpoint: async () => ({ ok: false, reason: "not_a_git_repo" }),
    });

    await h.runGoal("Multi-step goal --steps 10");

    // Step 1 (initial prompt counts as human-initiated -> resets loop-guard)
    const p1 = String(h.sentMessages[0]!.content);
    await lgHandlers["input"]!({ type: "input", source: "extension", text: p1 }, h.ctx);
    await lgHandlers["message_start"]!({ type: "message_start", message: { role: "user" } }, h.ctx);
    await h.emit("turn_start");
    await lgHandlers["turn_end"]!({ type: "turn_end", message: { role: "assistant", stopReason: "stop" }, toolResults: [] }, h.ctx);
    await h.emit("turn_end", { message: { role: "assistant", stopReason: "stop", content: "step 1 done" }, toolResults: [] });
    await h.emit("agent_settled", { type: "agent_settled", aborted: false });

    // Step 2 (autonomous continuation -> must NOT reset loop-guard!)
    expect(h.sentMessages).toHaveLength(2);
    const p2 = String(h.sentMessages[1]!.content);
    await lgHandlers["input"]!({ type: "input", source: "extension", text: p2 }, h.ctx);
    await lgHandlers["message_start"]!({ type: "message_start", message: { role: "user" } }, h.ctx);
    await h.emit("turn_start");
    // Turn 2 triggers loop-guard (maxTurns=2) with toolResults continuing
    await lgHandlers["turn_end"]!(
      { type: "turn_end", message: { role: "assistant", stopReason: "toolUse" }, toolResults: [{ role: "toolResult" }] },
      h.ctx,
    );
    expect(h.aborts()).toBe(1);
    await h.emit("turn_end", { message: { role: "assistant", stopReason: "aborted" }, toolResults: [] });
    await h.emit("agent_settled", { type: "agent_settled", aborted: true });

    expect(h.sentMessages).toHaveLength(2);
    expect(h.notices.at(-1)!.message).toContain("Goal Stopped by loop guard");
    expect(h.statuses.get(GOAL_STATUS_KEY)).toBeUndefined();
  });

  test("rejects starting a goal while another is active or a turn is running", async () => {
    const h = setupGoalHarness({ captureCheckpoint: async () => ({ ok: false, reason: "not_a_git_repo" }) });
    h.setIdle(false);
    await h.runGoal("First task");
    expect(h.notices.at(-1)!.message).toContain("Wait for the current turn");
    expect(h.sentMessages).toHaveLength(0);

    h.setIdle(true);
    await h.runGoal("First task");
    expect(h.sentMessages).toHaveLength(1);

    await h.runGoal("Second task");
    expect(h.notices.at(-1)!.message).toContain("already running");
    expect(h.sentMessages).toHaveLength(1);
  });

  test("formatGoalStatus and formatGoalSummary handle edge cases cleanly", () => {
    expect(formatGoalStatus(undefined)).toContain("No active goal");
    const completed: GoalState = {
      active: false,
      objective: "Ship P3.1",
      maxSteps: 15,
      maxMinutes: 20,
      startedAt: 0,
      deadlineAt: 20 * 60_000,
      endedAt: 65_000,
      stepsUsed: 4,
      checkpointsCreated: 3,
      filesTouched: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts", "h.ts", "i.ts"],
      stopReason: "completed",
    };
    expect(formatGoalStatus(completed)).toContain("Last goal: Completed");
    const summary = formatGoalSummary(completed);
    expect(summary).toContain("1m 5s");
    expect(summary).toContain("(+1 more)");
    expect(summary).not.toContain("Next:");
  });

  test("pre-goal checkpoint integrates with createCheckpointsExtension and /undo restores clean state", async () => {
    const repo = mkdtempSync(join(tmpdir(), "freepi-goal-ckpt-"));
    try {
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: repo,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        }).trim();
      git(["init"]);
      writeFileSync(join(repo, "file.txt"), "before goal\n");
      git(["add", "file.txt"]);
      git(["commit", "-m", "init"]);

      let controller: CheckpointsController | undefined;
      let undoCmd: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
      const ckptHandlers = new Map<string, (e: unknown, c: unknown) => unknown>();
      const ckptExt = createCheckpointsExtension({
        sessionId: "sess-goal-undo",
        cwd: repo,
        onController: (c) => {
          controller = c;
        },
      });
      (ckptExt as { factory: (pi: ExtensionAPI) => void }).factory({
        on: (n: string, fn: (e: unknown, c: unknown) => unknown) => void ckptHandlers.set(n, fn),
        registerCommand: (_n: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
          undoCmd = def;
        },
      } as unknown as ExtensionAPI);

      const h = setupGoalHarness({
        captureCheckpoint: (cwd, sid) => controller!.captureNow(cwd, sid),
        getCheckpoints: () => controller!.list(),
      });
      h.ctx.cwd = repo;

      await h.runGoal("Edit file.txt --steps 3");
      expect(controller!.list()).toHaveLength(1);
      expect(controller!.list()[0]!.seq).toBe(1);

      // Simulate step 1 modifying file.txt
      await ckptHandlers.get("agent_start")!({}, h.ctx);
      writeFileSync(join(repo, "file.txt"), "modified by goal\n");
      await h.emit("turn_start");
      await h.emit("turn_end", {
        message: { role: "assistant", stopReason: "stop", content: "<goal_complete>" },
        toolResults: [],
      });
      ckptHandlers.get("agent_end")!({}, h.ctx);
      await h.emit("agent_settled", { type: "agent_settled", aborted: false });

      expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("modified by goal\n");
      expect(h.notices.at(-1)!.message).toContain("/undo 1");

      // Run /undo 1 to revert cleanly back to before the goal started
      await undoCmd!.handler("1", h.ctx);
      expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("before goal\n");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("post-dispatch watchdog stops goal if sendUserMessage fails to start a turn within 5s", async () => {
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let nextId = 1;
    const h = setupGoalHarness({
      setTimeoutImpl: ((fn: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, { fn, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimeoutImpl: ((id: unknown) => {
        timers.delete(id as number);
      }) as typeof clearTimeout,
    });

    await h.runGoal("Watchdog test --steps 3");
    const watchdog = [...timers.values()].find((t) => t.ms === GOAL_DISPATCH_WATCHDOG_MS);
    expect(watchdog).toBeDefined();

    // Simulate sendUserMessage silently failing (turn never started, ctx stays idle)
    watchdog!.fn();
    expect(h.statuses.get(GOAL_STATUS_KEY)).toBeUndefined();
    const summary = h.notices.at(-1)!.message;
    expect(summary).toContain("Goal Stopped on error");
    expect(summary).toContain("Could not start the next goal step.");
  });

  test("post-dispatch watchdog is cleared once turn_start fires", async () => {
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let nextId = 1;
    const h = setupGoalHarness({
      setTimeoutImpl: ((fn: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, { fn, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimeoutImpl: ((id: unknown) => {
        timers.delete(id as number);
      }) as typeof clearTimeout,
    });

    await h.runGoal("Watchdog cleared --steps 3");
    expect([...timers.values()].some((t) => t.ms === GOAL_DISPATCH_WATCHDOG_MS)).toBe(true);

    await h.emit("turn_start");
    expect([...timers.values()].some((t) => t.ms === GOAL_DISPATCH_WATCHDOG_MS)).toBe(false);
    expect(h.statuses.get(GOAL_STATUS_KEY)).toBe("goal: 1/3");
  });

  test("unchanged pre-goal checkpoint falls back to last recorded checkpoint seq for /undo hint", async () => {
    const existing = [
      { seq: 2, sha: "def5678", treeSha: "tree2", ref: "refs/freepi/checkpoints/s/0002", createdAt: 1000 },
    ];
    const h = setupGoalHarness({
      captureCheckpoint: async () => ({ ok: false, reason: "unchanged" }),
      getCheckpoints: () => existing,
    });

    await h.runGoal("Unchanged tree goal --steps 3");
    expect(h.notices.at(-1)!.message).toContain("checkpoint #2 (run /undo 2 to revert)");

    await h.emit("turn_start");
    await h.emit("turn_end", {
      message: { role: "assistant", stopReason: "stop", content: "<goal_complete>" },
      toolResults: [],
    });
    await h.emit("agent_settled", { type: "agent_settled", aborted: false });

    const summary = h.notices.at(-1)!.message;
    expect(summary).toContain("Checkpoints: 0 created (pre-goal #2 — /undo 2 to revert)");
  });

  test("missing checkpoint controller defaults safely to unavailable without overwriting checkpoint #1", async () => {
    const h = setupGoalHarness();
    await h.runGoal("No controller --steps 2");
    expect(h.notices.at(-1)!.message).toContain("Started goal");

    await h.emit("turn_start");
    await h.emit("turn_end", {
      message: { role: "assistant", stopReason: "stop", content: "<goal_complete>" },
      toolResults: [],
    });
    await h.emit("agent_settled", { type: "agent_settled", aborted: false });

    expect(h.notices.at(-1)!.message).toContain("Checkpoints: none");
  });
});
