import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  compactContinueOption,
  createLoopGuardExtension,
  DEFAULT_MAX_AUTONOMOUS_COMPACTIONS,
  DEFAULT_MAX_AUTONOMOUS_TURNS,
  DEFAULT_MAX_SUBAGENT_TURNS,
  LOOP_BYPASS_OPTION,
  LOOP_GUARD_ENV_COMPACTIONS,
  LOOP_GUARD_ENV_DISABLE,
  LOOP_GUARD_ENV_TURNS,
  LOOP_GUARD_EXTENSION_NAME,
  LOOP_STOP_OPTION,
  loopContinueOption,
  resolveLoopLimits,
  SUBAGENT_WRAP_UP_REASON,
  SUBAGENT_WRAP_UP_TURNS,
  type LoopGuardOptions,
  type LoopTripInfo,
} from "../src/loop-guard";
import { buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function setup(opts: LoopGuardOptions = {}, ctxOverrides: Record<string, unknown> = {}) {
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const notices: Array<{ message: string; level?: string }> = [];
  const selects: Array<{ title: string; options: string[] }> = [];
  const trips: LoopTripInfo[] = [];
  let aborts = 0;
  let selectImpl: (title: string, options: string[]) => Promise<string | undefined> = async () => LOOP_STOP_OPTION;

  const ext = createLoopGuardExtension({
    ...opts,
    onTrip: (t) => {
      trips.push(t);
      opts.onTrip?.(t);
    },
  });
  (ext as { factory: (pi: ExtensionAPI) => void }).factory({
    on: (name: string, h: (event: unknown, ctx: unknown) => unknown) => {
      handlers[name] = h;
    },
  } as unknown as ExtensionAPI);

  const ctx = {
    mode: "tui",
    hasUI: true,
    hasPendingMessages: () => false,
    abort: () => {
      aborts += 1;
    },
    ui: {
      notify: (message: string, level?: string) => void notices.push({ message, level }),
      select: async (title: string, options: string[]) => {
        selects.push({ title, options });
        return await selectImpl(title, options);
      },
    },
    ...ctxOverrides,
  };

  return {
    ext,
    handlers,
    notices,
    selects,
    trips,
    aborts: () => aborts,
    setSelect: (fn: (title: string, options: string[]) => Promise<string | undefined>) => {
      selectImpl = fn;
    },
    ctx,
  };
}

const toolTurn = () => ({
  type: "turn_end",
  message: { role: "assistant", stopReason: "toolUse" },
  toolResults: [{ role: "toolResult", toolName: "ls" }],
});

const stopTurn = () => ({
  type: "turn_end",
  message: { role: "assistant", stopReason: "stop" },
  toolResults: [],
});

describe("resolveLoopLimits", () => {
  test("defaults to 40 turns and 3 compactions", () => {
    expect(resolveLoopLimits({ env: {} })).toEqual({
      maxTurns: DEFAULT_MAX_AUTONOMOUS_TURNS,
      maxCompactions: DEFAULT_MAX_AUTONOMOUS_COMPACTIONS,
    });
    expect(DEFAULT_MAX_AUTONOMOUS_TURNS).toBe(40);
    expect(DEFAULT_MAX_AUTONOMOUS_COMPACTIONS).toBe(3);
  });

  test("reads env overrides and supports disabling via 0/off or FREEPI_NO_LOOP_GUARD=1", () => {
    expect(
      resolveLoopLimits({
        env: { [LOOP_GUARD_ENV_TURNS]: "12", [LOOP_GUARD_ENV_COMPACTIONS]: "5" },
      }),
    ).toEqual({ maxTurns: 12, maxCompactions: 5 });

    expect(
      resolveLoopLimits({
        env: { [LOOP_GUARD_ENV_TURNS]: "off", [LOOP_GUARD_ENV_COMPACTIONS]: "0" },
      }),
    ).toEqual({ maxTurns: null, maxCompactions: null });

    expect(
      resolveLoopLimits({
        env: { [LOOP_GUARD_ENV_DISABLE]: "1", [LOOP_GUARD_ENV_TURNS]: "10" },
      }),
    ).toEqual({ maxTurns: null, maxCompactions: null });
  });
});

describe("free-pi-loop-guard extension: consecutive turns circuit-breaker", () => {
  test("trips at threshold when tool calls continue, notifies and aborts in non-TTY, and blocks further tool calls", async () => {
    const h = setup({ maxTurns: 3, terminal: false });
    expect(h.ext.name).toBe(LOOP_GUARD_EXTENSION_NAME);

    await h.handlers["input"]!({ type: "input", text: "go", source: "interactive" }, h.ctx);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.aborts()).toBe(0);
    expect(h.trips).toEqual([]);

    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.aborts()).toBe(1);
    expect(h.selects).toEqual([]);
    expect(h.trips).toEqual([{ kind: "turns", count: 3, action: "stop" }]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]!.level).toBe("warning");
    expect(h.notices[0]!.message).toContain("3 consecutive turns");

    // Subsequent tool_call in the same aborted run is blocked with terminate: true.
    expect(h.handlers["tool_call"]!({ type: "tool_call", toolName: "bash" }, h.ctx)).toMatchObject({
      block: true,
      terminate: true,
    });
  });

  test("a subagent gets 100 turns, not 40, and the turns setting still applies to it", () => {
    expect(resolveLoopLimits({ subagent: true, env: {} }).maxTurns).toBe(DEFAULT_MAX_SUBAGENT_TURNS);
    expect(DEFAULT_MAX_SUBAGENT_TURNS).toBe(100);
    expect(resolveLoopLimits({ subagent: true, env: { [LOOP_GUARD_ENV_TURNS]: "12" } }).maxTurns).toBe(12);
  });

  test("a subagent at the limit is told to report, not aborted, and is aborted only if it keeps calling tools", async () => {
    const h = setup({ maxTurns: 3, subagent: true, terminal: false });
    const call = () => h.handlers["tool_call"]!({ type: "tool_call", toolName: "bash" }, h.ctx);
    for (let i = 0; i < 2; i++) await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(call()).toBeUndefined();

    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.aborts()).toBe(0);
    // Blocked without terminate: the model reads the reason and writes its report.
    expect(call()).toEqual({ block: true, reason: SUBAGENT_WRAP_UP_REASON });
    await h.handlers["turn_end"]!(stopTurn(), h.ctx);
    expect(h.aborts()).toBe(0);

    for (let i = 0; i < SUBAGENT_WRAP_UP_TURNS - 1; i++) await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.aborts()).toBe(1);

    // A new task starts clean.
    await h.handlers["message_start"]!({ type: "message_start", message: { role: "user" } }, h.ctx);
    expect(call()).toBeUndefined();
  });

  test("does not trip on a normal final stop turn with no tool calls, unless agent_before_settle continues", async () => {
    const h = setup({ maxTurns: 2, terminal: false });
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    await h.handlers["turn_end"]!(stopTurn(), h.ctx);
    expect(h.aborts()).toBe(0);
    expect(h.trips).toEqual([]);

    // If another extension (e.g. Fusion) tries to continue past the threshold, agent_before_settle stops it.
    const settle = await h.handlers["agent_before_settle"]!({ type: "agent_before_settle", continue: true, outcome: "completed" }, h.ctx);
    expect(settle).toEqual({ continue: false });
    expect(h.trips).toEqual([{ kind: "turns", count: 2, action: "stop" }]);
  });

  test("interactive prompt supports Continue (+N turns), Bypass (unlimited this session), and Stop", async () => {
    const h = setup({ maxTurns: 2, terminal: true });
    h.setSelect(async () => loopContinueOption(2));

    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.selects).toHaveLength(1);
    expect(h.aborts()).toBe(0);

    // 3rd turn is allowed; 4th trips again.
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.selects).toHaveLength(1);
    h.setSelect(async () => LOOP_BYPASS_OPTION);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.selects).toHaveLength(2);
    expect(h.aborts()).toBe(0);

    // Bypassed: turns 5 and 6 do not pause.
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.selects).toHaveLength(2);

    // New session (/new) clears the session bypass.
    await h.handlers["session_start"]!({ type: "session_start", reason: "new" }, h.ctx);
    h.setSelect(async () => LOOP_STOP_OPTION);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.selects).toHaveLength(3);
    expect(h.aborts()).toBe(1);
  });

  test("resets consecutive turn counter on human input (input and message_start user)", async () => {
    const h = setup({ maxTurns: 3, terminal: false });

    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    // Human sends a new message before turn 3.
    await h.handlers["input"]!({ type: "input", text: "keep going", source: "interactive" }, h.ctx);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.aborts()).toBe(0);

    // message_start with role: "user" also resets the counter.
    await h.handlers["message_start"]!({ type: "message_start", message: { role: "user" } }, h.ctx);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.aborts()).toBe(0);

    // 3rd consecutive turn without human input now trips.
    await h.handlers["turn_end"]!(toolTurn(), h.ctx);
    expect(h.aborts()).toBe(1);
  });
});

describe("free-pi-loop-guard extension: consecutive compactions circuit-breaker", () => {
  test("trips at 3 automatic compactions without human input, cancels 4th session_before_compact, and resets on human input", async () => {
    const h = setup({ maxCompactions: 3, terminal: false });

    for (let i = 0; i < 2; i++) {
      expect(await h.handlers["session_before_compact"]!({ type: "session_before_compact", reason: "threshold" }, h.ctx)).toBeUndefined();
      await h.handlers["session_compact"]!({ type: "session_compact", reason: "threshold" }, h.ctx);
    }
    expect(h.aborts()).toBe(0);

    // 3rd compaction trips and aborts.
    expect(await h.handlers["session_before_compact"]!({ type: "session_before_compact", reason: "overflow" }, h.ctx)).toBeUndefined();
    await h.handlers["session_compact"]!({ type: "session_compact", reason: "overflow" }, h.ctx);
    expect(h.aborts()).toBe(1);
    expect(h.trips).toEqual([{ kind: "compactions", count: 3, action: "stop" }]);
    expect(h.notices[0]!.message).toContain("3 consecutive automatic compactions");

    // Any 4th auto-compaction attempt before human input is cancelled immediately.
    expect(await h.handlers["session_before_compact"]!({ type: "session_before_compact", reason: "threshold" }, h.ctx)).toEqual({ cancel: true });

    // Human input resets the compaction counter.
    await h.handlers["input"]!({ type: "input", text: "ok continue", source: "interactive" }, h.ctx);
    expect(await h.handlers["session_before_compact"]!({ type: "session_before_compact", reason: "threshold" }, h.ctx)).toBeUndefined();
    await h.handlers["session_compact"]!({ type: "session_compact", reason: "threshold" }, h.ctx);
    expect(h.aborts()).toBe(1);
  });

  test("manual /compact is never blocked and resets the auto-compaction counter", async () => {
    const h = setup({ maxCompactions: 2, terminal: false });
    await h.handlers["session_compact"]!({ type: "session_compact", reason: "threshold" }, h.ctx);
    expect(await h.handlers["session_before_compact"]!({ type: "session_before_compact", reason: "manual" }, h.ctx)).toBeUndefined();
    await h.handlers["session_compact"]!({ type: "session_compact", reason: "manual" }, h.ctx);
    await h.handlers["session_compact"]!({ type: "session_compact", reason: "threshold" }, h.ctx);
    expect(h.aborts()).toBe(0);
  });

  test("non-aborted failed auto-compactions also count toward the compaction limit", async () => {
    const h = setup({ maxCompactions: 2, terminal: false });
    await h.handlers["session_compact_failed"]!({ type: "session_compact_failed", reason: "overflow", aborted: false }, h.ctx);
    expect(h.aborts()).toBe(0);
    await h.handlers["session_compact_failed"]!({ type: "session_compact_failed", reason: "overflow", aborted: false }, h.ctx);
    expect(h.aborts()).toBe(1);
    expect(h.trips).toEqual([{ kind: "compactions", count: 2, action: "stop" }]);
  });

  test("interactive Continue on compaction trip allows another N compactions", async () => {
    const h = setup({ maxCompactions: 2, terminal: true });
    h.setSelect(async () => compactContinueOption(2));
    await h.handlers["session_compact"]!({ type: "session_compact", reason: "threshold" }, h.ctx);
    await h.handlers["session_compact"]!({ type: "session_compact", reason: "threshold" }, h.ctx);
    expect(h.selects).toHaveLength(1);
    expect(h.aborts()).toBe(0);
    await h.handlers["session_compact"]!({ type: "session_compact", reason: "threshold" }, h.ctx);
    expect(h.selects).toHaveLength(1);
  });
});

describe("real AgentSession runaway loop integration", () => {
  test("stops a runaway tool-calling loop after configured turn threshold and resets on next human prompt", async () => {
    let calls = 0;
    let mode: "loop" | "stop" = "loop";
    const frame = (c: unknown) => `data: ${JSON.stringify(c)}\n\n`;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
        const body = (await req.json()) as { model: string };
        calls += 1;
        const base = { id: `r-${calls}`, object: "chat.completion.chunk", created: calls, model: body.model };
        const sse =
          mode === "loop"
            ? frame({
                ...base,
                choices: [{
                  index: 0,
                  delta: {
                    role: "assistant",
                    content: null,
                    tool_calls: [{ index: 0, id: `tc-${calls}`, type: "function", function: { name: "ls", arguments: JSON.stringify({ path: "." }) } }],
                  },
                  finish_reason: null,
                }],
              }) +
              frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) +
              "data: [DONE]\n\n"
            : frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "all good" }, finish_reason: null }] }) +
              frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
              "data: [DONE]\n\n";
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      },
    });
    cleanup.push(() => void server.stop(true));

    const prevEnv = process.env[LOOP_GUARD_ENV_TURNS];
    process.env[LOOP_GUARD_ENV_TURNS] = "3";
    const agentDir = mkdtempSync(join(tmpdir(), "fp-loop-agent-"));
    const cwd = mkdtempSync(join(tmpdir(), "fp-loop-cwd-"));
    cleanup.push(() => {
      if (prevEnv === undefined) delete process.env[LOOP_GUARD_ENV_TURNS];
      else process.env[LOOP_GUARD_ENV_TURNS] = prevEnv;
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    });

    const opts: LaunchOptions = {
      baseUrl: server.url.toString().replace(/\/$/, ""),
      jwt: "test-jwt",
      agentDir,
      models: [{ id: "particle", name: "Particle" }],
    };
    const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-loop-1");
    const services = await createAgentSessionServices({ cwd, agentDir, settingsManager, resourceLoaderOptions });
    const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd), tools: [...tools] });
    cleanup.push(() => session.dispose());
    const notices: Array<{ message: string; level?: string }> = [];
    const noop = () => undefined;
    const uiContext = {
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
      notify: (message: string, level?: string) => void notices.push({ message, level }),
      onTerminalInput: () => noop,
      setStatus: noop,
      setWorkingMessage: noop,
      setWorkingVisible: noop,
      setWorkingIndicator: noop,
      setHiddenThinkingLabel: noop,
      setWidget: noop,
      setFooter: noop,
      setHeader: noop,
      setTitle: noop,
      custom: async () => undefined,
      pasteToEditor: noop,
      setEditorText: noop,
      getEditorText: () => "",
      editor: async () => undefined,
      addAutocompleteProvider: noop,
      setEditorComponent: noop,
      getEditorComponent: () => undefined,
      theme: {},
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: true }),
      getToolsExpanded: () => false,
      setToolsExpanded: noop,
    };
    await session.bindExtensions({
      uiContext: uiContext as never,
    });

    await session.prompt("run forever");
    // Stopped cleanly after exactly 3 model calls (not 4, not infinite).
    expect(calls).toBe(3);
    expect(notices.some((n) => n.message.includes("3 consecutive turns"))).toBe(true);

    // Next human prompt resets the circuit-breaker and runs normally.
    mode = "stop";
    await session.prompt("now stop");
    expect(calls).toBe(4);
  }, 20_000);
});
