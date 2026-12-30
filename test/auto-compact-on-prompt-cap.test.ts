import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createErrorNoticeExtension } from "../src/error-notice";
import { buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTO_COMPACT_EXTENSION_NAME,
  AUTO_COMPACT_FAILED_NOTICE,
  AUTO_COMPACT_ON_PROMPT_CAP,
  AUTO_COMPACT_RETRYING_NOTICE,
  createAutoCompactOnPromptCapExtension,
  createAutoCompactState,
  handleAutoCompactTurnError,
  lastUserPromptText,
  promptCapTriggerOf,
  type AutoCompactEvent,
  type AutoCompactReportExtra,
  type AutoCompactState,
} from "../src/auto-compact-on-prompt-cap";

const CAP_ENV = {
  status: 413,
  code: "context_too_long",
  message: "This conversation is too long. Run /compact or start a new session with /new.",
} as const;

const OVERFLOW_ENV = {
  status: 400,
  code: "context_length_exceeded",
  message: "Please shorten the conversation.",
} as const;

const USER_TEXT = "please keep going on the refactor";

function envelope(status: number, body: object): string {
  return `${status}: ${JSON.stringify(body)}`;
}

function harness(opts: { variant: "control" | "treatment"; compactError?: string; sendThrows?: boolean }) {
  const reports: Array<{ event: AutoCompactEvent; extra?: AutoCompactReportExtra }> = [];
  const state = createAutoCompactState({
    variant: opts.variant,
    report: (event, extra) => reports.push({ event, extra }),
  });
  const notes: Array<{ m: string; t?: string }> = [];
  const sent: string[] = [];
  let compactCalls = 0;
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const ext = createAutoCompactOnPromptCapExtension({ state, now: () => 1_000, maxAutoCompactions: 3 });
  (ext as { factory: (pi: ExtensionAPI) => void }).factory({
    on: (name: string, h: (event: unknown, ctx: unknown) => unknown) => {
      handlers[name] = h;
    },
    sendUserMessage: (text: string) => {
      if (opts.sendThrows) throw new Error("send failed");
      sent.push(text);
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    sessionManager: {
      getBranch: () => [{ type: "message", id: "u1", message: { role: "user", content: USER_TEXT } }],
    },
    compact: ({ onComplete, onError }: { onComplete?: () => void; onError?: (err: Error) => void }) => {
      compactCalls += 1;
      if (opts.compactError) onError?.(new Error(opts.compactError));
      else onComplete?.();
    },
    ui: { notify: (m: string, t?: string) => void notes.push({ m, t }) },
  } as unknown as ExtensionContext;
  return { state, reports, notes, sent, compactCalls: () => compactCalls, handlers, ctx };
}

async function settle(h: ReturnType<typeof harness>) {
  h.handlers["agent_settled"]!({}, h.ctx);
  await Bun.sleep(15);
}

describe("promptCapTriggerOf", () => {
  test("413 context_too_long is prompt_cap; 400 overflow is overflow", () => {
    expect(promptCapTriggerOf(CAP_ENV)).toBe("prompt_cap");
    expect(promptCapTriggerOf(OVERFLOW_ENV)).toBe("overflow");
    expect(promptCapTriggerOf({ status: 400, code: "context_too_long", message: "too long" })).toBe("overflow");
    expect(promptCapTriggerOf({ status: 429, code: "hourly_ceiling", message: "wait" })).toBeNull();
  });

  test("the server's other prompt-cap codes trigger too, at 413 and at overflow statuses (#60, #65)", () => {
    for (const code of ["context_too_long_for_fallback", "context_ceiling"]) {
      expect(promptCapTriggerOf({ status: 413, code, message: "This conversation is too long. Run /compact or start a new session with /new." }), code).toBe("prompt_cap");
      expect(promptCapTriggerOf({ status: 400, code, message: "This conversation is too long. Run /compact or start a new session with /new." }), code).toBe("overflow");
    }
    // a single oversized first prompt has no history to compact: not a trigger
    expect(promptCapTriggerOf({ status: 413, code: "first_prompt_too_long", message: "too long" })).toBeNull();
  });
});

describe("lastUserPromptText", () => {
  test("reads string and text-part content from the newest user message", () => {
    expect(
      lastUserPromptText({
        sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: " hello " } }] },
      } as never),
    ).toBe(" hello ");
    expect(
      lastUserPromptText({
        sessionManager: {
          getBranch: () => [
            { type: "message", message: { role: "user", content: [{ type: "text", text: "part a" }, { type: "text", text: "part b" }] } },
          ],
        },
      } as never),
    ).toBe("part a\npart b");
  });
});

describe("handleAutoCompactTurnError", () => {
  test("control reports the hit and falls back without compacting", async () => {
    const h = harness({ variant: "control" });
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("fallback");
    expect(h.reports).toEqual([{ event: "prompt_cap_hit", extra: { trigger: "prompt_cap" } }]);
    await settle(h);
    expect(h.compactCalls()).toBe(0);
    expect(h.sent).toEqual([]);
    expect(h.notes).toEqual([]);
  });

  test("treatment compact+retries once on prompt-size-cap and shows the notice", async () => {
    const h = harness({ variant: "treatment" });
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("handled");
    expect(h.notes).toEqual([{ m: AUTO_COMPACT_RETRYING_NOTICE, t: "info" }]);
    await settle(h);
    expect(h.compactCalls()).toBe(1);
    expect(h.sent).toEqual([USER_TEXT]);
    expect(h.reports.map((r) => r.event)).toEqual([
      "prompt_cap_hit",
      "compact_attempted",
      "compact_succeeded",
      "retry_attempted",
    ]);
    expect(h.reports.find((r) => r.event === "compact_succeeded")?.extra?.latency_ms).toBe(0);
  });

  test("treatment compact+retries on a context-overflow 400 when pi has not already compacted", async () => {
    const h = harness({ variant: "treatment" });
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: OVERFLOW_ENV, state: h.state })).toBe("handled");
    await settle(h);
    expect(h.compactCalls()).toBe(1);
    expect(h.sent).toEqual([USER_TEXT]);
    expect(h.reports[0]).toEqual({ event: "overflow_hit", extra: { trigger: "overflow" } });
  });

  test("a second hit in the same human turn is not retried", async () => {
    const h = harness({ variant: "treatment" });
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("handled");
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("fallback");
    expect(h.reports.some((r) => r.event === "skipped" && r.extra?.reason === "compact_in_progress")).toBe(true);
    await settle(h);
    expect(h.compactCalls()).toBe(1);
    expect(h.sent).toEqual([USER_TEXT]);
  });

  test("agent_start does not reset the one-shot (sendUserMessage must not loop)", async () => {
    const h = harness({ variant: "treatment" });
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("handled");
    await settle(h);
    h.handlers["input"]!({ type: "input", text: USER_TEXT, source: "extension" }, h.ctx);
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("fallback");
    expect(h.compactCalls()).toBe(1);
  });

  test("interactive input resets the one-shot for the next human turn", async () => {
    const h = harness({ variant: "treatment" });
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("handled");
    await settle(h);
    h.handlers["input"]!({ type: "input", text: "new question", source: "interactive" }, h.ctx);
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("handled");
    await settle(h);
    expect(h.compactCalls()).toBe(2);
  });

  test("compaction failure surfaces a short next-step notice and does not retry", async () => {
    const h = harness({ variant: "treatment", compactError: "Compaction failed: boom" });
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("handled");
    await settle(h);
    expect(h.sent).toEqual([]);
    expect(h.notes.some((n) => n.m === AUTO_COMPACT_FAILED_NOTICE && n.t === "warning")).toBe(true);
    expect(h.reports.some((r) => r.event === "compact_failed")).toBe(true);
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("fallback");
    expect(h.compactCalls()).toBe(1);
  });

  test("an automatic compact already this human turn skips (pi overflow used the one retry)", async () => {
    const h = harness({ variant: "treatment" });
    await h.handlers["session_compact"]!({ type: "session_compact", reason: "overflow" }, h.ctx);
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: OVERFLOW_ENV, state: h.state })).toBe("fallback");
    expect(h.reports.some((r) => r.event === "skipped" && r.extra?.reason === "already_used")).toBe(true);
    await settle(h);
    expect(h.compactCalls()).toBe(0);
  });

  test("extension-injected input (Telegram/Hive) skips compact+retry", async () => {
    const h = harness({ variant: "treatment" });
    h.handlers["input"]!({ type: "input", text: USER_TEXT, source: "extension" }, h.ctx);
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("fallback");
    expect(h.reports.some((r) => r.event === "skipped" && r.extra?.reason === "extension_input")).toBe(true);
    await settle(h);
    expect(h.compactCalls()).toBe(0);
    expect(h.sent).toEqual([]);
  });

  test("loop-guard: three automatic compacts skip with loop_guard", async () => {
    const h = harness({ variant: "treatment" });
    for (let i = 0; i < 3; i++) {
      await h.handlers["session_compact"]!({ type: "session_compact", reason: "overflow" }, h.ctx);
    }
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("fallback");
    expect(h.reports.some((r) => r.event === "skipped" && r.extra?.reason === "loop_guard")).toBe(true);
    await settle(h);
    expect(h.compactCalls()).toBe(0);
  });

  test("session_before_compact cancels further automatic compacts after treatment used the one-shot", async () => {
    const h = harness({ variant: "treatment" });
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("handled");
    expect(h.handlers["session_before_compact"]!({ type: "session_before_compact", reason: "overflow" }, h.ctx)).toEqual({
      cancel: true,
    });
    expect(h.handlers["session_before_compact"]!({ type: "session_before_compact", reason: "manual" }, h.ctx)).toBeUndefined();
  });

  test("control does not cancel loop-guard Continue at the auto-compact cap", async () => {
    const h = harness({ variant: "control" });
    for (let i = 0; i < 3; i++) {
      await h.handlers["session_compact"]!({ type: "session_compact", reason: "overflow" }, h.ctx);
    }
    expect(h.handlers["session_before_compact"]!({ type: "session_before_compact", reason: "overflow" }, h.ctx)).toBeUndefined();
  });

  test("retried turn that still hits the cap reports retry_failed and falls back", async () => {
    const h = harness({ variant: "treatment" });
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("handled");
    await settle(h);
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("fallback");
    expect(h.reports.some((r) => r.event === "retry_failed")).toBe(true);
    expect(h.compactCalls()).toBe(1);
  });

  test("successful retried turn reports retry_succeeded", async () => {
    const h = harness({ variant: "treatment" });
    expect(await handleAutoCompactTurnError({ ctx: h.ctx, envelope: CAP_ENV, state: h.state })).toBe("handled");
    await settle(h);
    h.handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "stop" } }, h.ctx);
    expect(h.reports.some((r) => r.event === "retry_succeeded")).toBe(true);
  });

  test("missing user text fails closed with the compact-failed notice", async () => {
    const h = harness({ variant: "treatment" });
    const ctx = { ...h.ctx, sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;
    expect(await handleAutoCompactTurnError({ ctx, envelope: CAP_ENV, state: h.state })).toBe("handled");
    expect(h.notes.some((n) => n.m === AUTO_COMPACT_FAILED_NOTICE)).toBe(true);
    await settle(h);
    expect(h.compactCalls()).toBe(0);
  });
});

describe("error-notice prompt-cap hook", () => {
  function noticeHarness(state: AutoCompactState) {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const notes: Array<{ m: string; t?: string }> = [];
    const ext = createErrorNoticeExtension({
      now: () => 0,
      onPromptCapOrOverflow: (ctx, env) => handleAutoCompactTurnError({ ctx: ctx as never, envelope: env, state }),
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (event: unknown, ctx: unknown) => unknown) => {
        handlers[name] = h;
      },
    } as unknown as ExtensionAPI);
    const ctx = {
      mode: "tui",
      hasUI: true,
      isIdle: () => true,
      sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: USER_TEXT } }] },
      compact: () => {},
      ui: { notify: (m: string, t?: string) => void notes.push({ m, t }) },
    };
    return { handlers, notes, ctx };
  }

  test("control still shows today's server prompt-size-cap message", async () => {
    const state = createAutoCompactState({ variant: "control" });
    const h = noticeHarness(state);
    await h.handlers["turn_end"]!(
      { type: "turn_end", message: { stopReason: "error", errorMessage: envelope(413, { code: "context_too_long", message: CAP_ENV.message }) } },
      h.ctx,
    );
    expect(h.notes).toEqual([{ m: CAP_ENV.message, t: "info" }]);
  });

  test("treatment does not print the default cap notice", async () => {
    const state = createAutoCompactState({ variant: "treatment" });
    const h = noticeHarness(state);
    await h.handlers["turn_end"]!(
      { type: "turn_end", message: { stopReason: "error", errorMessage: envelope(413, { code: "context_too_long", message: CAP_ENV.message }) } },
      h.ctx,
    );
    expect(h.notes).toEqual([{ m: AUTO_COMPACT_RETRYING_NOTICE, t: "info" }]);
    expect(h.notes.some((n) => n.m === CAP_ENV.message)).toBe(false);
  });

  test("context_ceiling in treatment routes to compact instead of bricking the session (#60)", async () => {
    const state = createAutoCompactState({ variant: "treatment" });
    const h = noticeHarness(state);
    await h.handlers["turn_end"]!(
      { type: "turn_end", message: { stopReason: "error", errorMessage: envelope(413, { code: "context_ceiling", message: CAP_ENV.message }) } },
      h.ctx,
    );
    expect(h.notes).toEqual([{ m: AUTO_COMPACT_RETRYING_NOTICE, t: "info" }]);
  });

  test("overflow 400 in treatment is handled when no auto-compact has run", async () => {
    const state = createAutoCompactState({ variant: "treatment" });
    const h = noticeHarness(state);
    await h.handlers["turn_end"]!(
      {
        type: "turn_end",
        message: {
          stopReason: "error",
          errorMessage: envelope(400, { error: { code: "context_length_exceeded", message: OVERFLOW_ENV.message } }),
        },
      },
      h.ctx,
    );
    expect(h.notes).toEqual([{ m: AUTO_COMPACT_RETRYING_NOTICE, t: "info" }]);
  });
});

describe("launch wiring", () => {
  test("flag off: the auto-compact extension is not registered and ads-tool-gate stays last", () => {
    const opts: LaunchOptions = {
      baseUrl: "http://example.test",
      jwt: "test-jwt",
      agentDir: mkdtempSync(join(tmpdir(), "acpc-off-")),
    };
    const built = buildRuntimeOptions(opts, "session-a");
    expect(built.extensionNames).not.toContain(AUTO_COMPACT_EXTENSION_NAME);
    expect(built.extensionNames.at(-1)).toBe("free-pi-ads-tool-gate");
  });

  test("treatment: the auto-compact extension is registered before the loop guard", () => {
    const opts: LaunchOptions = {
      baseUrl: "http://example.test",
      jwt: "test-jwt",
      agentDir: mkdtempSync(join(tmpdir(), "acpc-on-")),
      autoCompactOnPromptCap: createAutoCompactState({ variant: "treatment" }),
    };
    const names = buildRuntimeOptions(opts, "session-b").extensionNames;
    expect(names).toContain(AUTO_COMPACT_EXTENSION_NAME);
    expect(names.indexOf(AUTO_COMPACT_EXTENSION_NAME)).toBeLessThan(names.indexOf("free-pi-loop-guard"));
    expect(names.at(-1)).toBe("free-pi-ads-tool-gate");
  });

  test("experiment key is auto_compact_on_prompt_cap", () => {
    expect(AUTO_COMPACT_ON_PROMPT_CAP).toBe("auto_compact_on_prompt_cap");
  });
});
