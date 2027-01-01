import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BUY_TOOL_NAME } from "../src/buy-tool";
import { SEND_MESSAGE_TOOL, SUBAGENT_TOOL } from "../src/subagents";
import { freePiRequestScope } from "@freepi/pi-ads";
import { createRemoteExtension } from "../src/remote";

const previousRemote = process.env.FREEPI_REMOTE;
const previousHome = process.env.HOME;
process.env.HOME = mkdtempSync(join(tmpdir(), "remote-test-home-"));
afterAll(() => {
  if (previousRemote === undefined) delete process.env.FREEPI_REMOTE;
  else process.env.FREEPI_REMOTE = previousRemote;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

type Json = Record<string, any>;
type Handler = (event: any, ctx: any) => any;

let closes = 0;
const mode: { reject?: boolean; closeAfterReject?: boolean; errorOnClose?: boolean; closeReason?: string } = {};
function makeFakeWebSocket() {
  const instances: FakeWebSocket[] = [];
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 0;
    sent: Json[] = [];
    onopen: ((e: unknown) => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { reason?: string }) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    constructor(public url: string) {
      instances.push(this);
      // Node 22 sends only error for a refused handshake; Node 24 sends error, then close.
      if (mode.reject) queueMicrotask(() => { this.onerror?.({}); if (mode.closeAfterReject) this.onclose?.({}); });
      else queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.({});
      });
    }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() {
      closes++;
      // Node 22: close() while CONNECTING fires error again, synchronously.
      if (this.readyState === 0 && mode.errorOnClose) this.onerror?.({});
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.({ reason: mode.closeReason }));
    }
    receive(frame: Json) { this.onmessage?.({ data: JSON.stringify(frame) }); }
    of(type: string): Json[] { return this.sent.filter((frame) => frame.type === type); }
  }
  return { Impl: FakeWebSocket as unknown as typeof WebSocket, instances };
}

function makeFakePi(sendUserMessageImpl?: (text: string, options?: unknown) => void | Promise<void>) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const userMessages: Array<{ text: string; options: unknown }> = [];
  const pi = {
    on(event: string, handler: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerCommand(name: string, options: { handler: (args: string, ctx: any) => Promise<void> }) { commands.set(name, options); },
    sendUserMessage(text: string, options?: unknown) {
      userMessages.push({ text, options });
      return sendUserMessageImpl?.(text, options);
    },
  } as unknown as ExtensionAPI;
  return { pi, handlers, commands, userMessages };
}

test("/remote does not attach while a Hive room is open", async () => {
  const sockets = makeFakeWebSocket();
  const fake = makeFakePi();
  const state = { remoteTurn: false, attached: false };
  const notes: string[] = [];
  (createRemoteExtension({
    baseUrl: "http://localhost:1", getToken: async () => "jwt", sessionId: "s1", state,
    WebSocketImpl: sockets.Impl, isHiveOpen: () => true,
  }) as { factory: (pi: ExtensionAPI) => void }).factory(fake.pi);
  const ctx = { cwd: "/tmp/project", isIdle: () => true, hasUI: true, abort() {}, ui: { notify: (m: string) => notes.push(m), setStatus() {} } };
  await fake.commands.get("remote")!.handler("", ctx);
  expect(sockets.instances).toHaveLength(0);
  expect(state.attached).toBe(false);
  expect(notes.join(" ")).toContain("Hive");
});

async function until(check: () => boolean, ms = 1000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await Bun.sleep(1);
  }
}

let idle: boolean;
let h: ReturnType<typeof setup>;

function setup(options: {
  questionTimeoutMs?: number;
  reconnectDelaysMs?: number[];
  injectGraceMs?: number;
  sendUserMessage?: (text: string, options?: unknown) => void | Promise<void>;
  isGuest?: () => boolean;
} = {}) {
  idle = true;
  closes = 0;
  delete mode.reject; delete mode.closeAfterReject; delete mode.errorOnClose; delete mode.closeReason;
  const ws = makeFakeWebSocket();
  const fake = makeFakePi(options.sendUserMessage);
  const state = { remoteTurn: false, attached: false };
  const noted: string[] = [];
  const statuses: Array<string | undefined> = [];
  const aborts: number[] = [];
  const abortController = new AbortController();
  const fetches: Array<{ url: string; init?: RequestInit }> = [];
  const extension = createRemoteExtension({
    baseUrl: "https://api.test", getToken: async () => "jwt-secret", sessionId: "session-1", state,
    WebSocketImpl: ws.Impl,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      fetches.push({ url: String(url), init });
      return Response.json({});
    }) as typeof fetch,
    questionTimeoutMs: options.questionTimeoutMs,
    reconnectDelaysMs: options.reconnectDelaysMs,
    injectGraceMs: options.injectGraceMs,
    isGuest: options.isGuest,
  }) as { factory: (pi: ExtensionAPI) => void };
  extension.factory(fake.pi);
  const ctx = {
    cwd: "/work/example-project",
    isIdle: () => idle,
    signal: abortController.signal,
    abort: () => { aborts.push(Date.now()); abortController.abort(); },
    ui: { notify: (message: string) => noted.push(message), setStatus: (_key: string, status: string | undefined) => statuses.push(status) },
  };
  const run = (args = "", context: any = ctx) => fake.commands.get("remote")!.handler(args, context);
  const emit = async (event: string, payload: Json, context: any = ctx) => {
    let result: any;
    for (const handler of fake.handlers.get(event) ?? []) result = (await handler(payload, context)) ?? result;
    return result;
  };
  const attach = async () => {
    const done = run();
    await until(() => ws.instances.length > 0 && ws.instances[0]!.sent.length >= 2);
    return { sock: ws.instances[0]!, done };
  };
  return { ...fake, extension, ws, state, noted, statuses, aborts, fetches, ctx, run, emit, attach };
}

beforeEach(() => { h = setup(); });

describe("/remote", () => {
  test("marks provider requests only during Telegram turns and preserves existing headers", async () => {
    const headers: Record<string, string> = { authorization: "Bearer existing", "x-existing": "kept", "x-client-version": "0" };
    await freePiRequestScope.run(true, () => h.emit("before_provider_headers", { headers }));
    expect(headers).toEqual({ authorization: "Bearer existing", "x-existing": "kept", "x-client-version": "0" });

    const { sock } = await h.attach();
    sock.receive({ type: "prompt", prompt_id: "p-header", text: "remote prompt" });
    await until(() => sock.of("prompt_result").length === 1);
    const remoteHeaders: Record<string, string> = { authorization: "Bearer existing", "x-existing": "kept", "x-client-version": "0" };
    // A request that carries x-client-version but is not free-pi's (models.json can add any header) gets nothing.
    const byoHeaders: Record<string, string> = { "x-client-version": "0" };
    await h.emit("before_provider_headers", { headers: byoHeaders });
    expect(byoHeaders).toEqual({ "x-client-version": "0" });
    await freePiRequestScope.run(true, () => h.emit("before_provider_headers", { headers: remoteHeaders }));
    expect(remoteHeaders).toEqual({
      authorization: "Bearer existing",
      "x-existing": "kept",
      "x-client-version": "0",
      "x-freepi-remote-turn": "1",
    });

    await h.emit("agent_settled", {});
    const settledHeaders: Record<string, string> = { authorization: "Bearer existing", "x-existing": "kept", "x-client-version": "0" };
    await freePiRequestScope.run(true, () => h.emit("before_provider_headers", { headers: settledHeaders }));
    expect(settledHeaders).toEqual({ authorization: "Bearer existing", "x-existing": "kept", "x-client-version": "0" });
  });

  test("sends auth then hello with the session and cwd title", async () => {
    const { sock } = await h.attach();
    expect(sock.url).toBe("wss://api.test/remote/ws");
    expect(sock.sent.slice(0, 2)).toEqual([
      { type: "auth", token: "jwt-secret" },
      { type: "hello", session_id: "session-1", title: "example-project" },
    ]);
  });

  test("an assistant response of 9,000 characters becomes three entries without loss", async () => {
    const { sock } = await h.attach();
    sock.receive({ type: "ready", linked: true });
    await h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "a".repeat(9000) }] } });
    const entries = sock.of("entry").map((frame) => frame.entry);
    expect(entries.map((entry) => entry.text.length)).toEqual([4096, 4096, 808]);
    expect(entries.map((entry) => entry.text).join("")).toBe("a".repeat(9000));
  });

  test("a prompt while the session is busy is refused", async () => {
    const { sock } = await h.attach();
    idle = false;
    await h.emit("agent_start", {});
    sock.receive({ type: "prompt", prompt_id: "p1", text: "do it" });
    await until(() => sock.of("prompt_result").length === 1);
    expect(sock.of("prompt_result")[0]).toEqual({ type: "prompt_result", prompt_id: "p1", accepted: false, reason: "busy" });
    expect(h.userMessages).toHaveLength(0);
  });

  test("an idle prompt is injected verbatim and marked as a remote turn", async () => {
    const { sock } = await h.attach();
    sock.receive({ type: "prompt", prompt_id: "p2", text: "/new {{literal}}" });
    await until(() => sock.of("prompt_result").length === 1);
    expect(h.userMessages).toEqual([{ text: "/new {{literal}}", options: { expandPromptTemplates: false } }]);
    expect(h.state.remoteTurn).toBe(true);
    expect(sock.of("prompt_result")[0]).toMatchObject({ accepted: true });
  });

  test("a second prompt before agent_start is refused and the server is told the session is busy", async () => {
    const { sock } = await h.attach();
    sock.receive({ type: "prompt", prompt_id: "p1", text: "first" });
    sock.receive({ type: "prompt", prompt_id: "p2", text: "second" });
    await until(() => sock.of("prompt_result").length === 2);
    expect(h.userMessages).toHaveLength(1);
    expect(sock.of("prompt_result")[1]).toMatchObject({ prompt_id: "p2", accepted: false, reason: "busy" });
    expect(sock.of("busy")).toContainEqual({ type: "busy", settled: false });
  });

  test("an async prompt injection failure restores idle state for the next prompt", async () => {
    let rejectNext = true;
    h = setup({
      sendUserMessage: () => {
        if (!rejectNext) return;
        rejectNext = false;
        return Promise.reject(new Error("send failed"));
      },
    });
    const { sock } = await h.attach();
    sock.receive({ type: "prompt", prompt_id: "p1", text: "first" });
    await until(() => sock.of("busy").some((frame) => frame.settled === true));
    expect(h.state.remoteTurn).toBe(false);
    sock.receive({ type: "prompt", prompt_id: "p2", text: "second" });
    await until(() => sock.of("prompt_result").length === 2);
    expect(sock.of("prompt_result")[1]).toMatchObject({ prompt_id: "p2", accepted: true });
    expect(sock.of("busy").at(-1)).toEqual({ type: "busy", settled: false });
  });

  test("a synchronous prompt injection failure restores idle state", async () => {
    h = setup({ sendUserMessage: () => { throw new Error("send failed"); } });
    const { sock } = await h.attach();
    sock.receive({ type: "prompt", prompt_id: "p1", text: "first" });
    await until(() => sock.of("prompt_result").length === 1);
    expect(sock.of("prompt_result")[0]).toMatchObject({ accepted: false, reason: "error" });
    expect(sock.of("busy").at(-1)).toEqual({ type: "busy", settled: true });
    expect(h.state.remoteTurn).toBe(false);
  });

  test("a remote bash tool call is blocked when Telegram denies it", async () => {
    const { sock } = await h.attach();
    h.state.remoteTurn = true;
    await h.emit("agent_start", {});
    let answer: any;
    const pending = h.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } }).then((value) => { answer = value; });
    await until(() => sock.of("question").length === 1);
    sock.receive({ type: "answer", question_id: sock.of("question")[0]!.id, choice: "deny" });
    await pending;
    expect(answer).toEqual({ block: true, reason: "Remote: denied from Telegram" });
  });

  test("a remote bash tool call is blocked when its approval times out", async () => {
    h = setup({ questionTimeoutMs: 10 });
    const { sock } = await h.attach();
    h.state.remoteTurn = true;
    await h.emit("agent_start", {});
    const result = await h.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } });
    expect(result).toMatchObject({ block: true });
    expect(sock.of("question_closed")).toHaveLength(1);
  });

  test("a pending approval is blocked when the socket disconnects", async () => {
    const { sock } = await h.attach();
    h.state.remoteTurn = true;
    await h.emit("agent_start", {});
    let result: any;
    const pending = h.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } }).then((value) => { result = value; });
    await until(() => sock.of("question").length === 1);
    sock.readyState = 3;
    sock.onclose?.({});
    await pending;
    expect(result).toMatchObject({ block: true });
  });

  test("a remote bash tool call passes after an allow once answer", async () => {
    const { sock } = await h.attach();
    h.state.remoteTurn = true;
    await h.emit("agent_start", {});
    let result: any;
    const pending = h.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } }).then((value) => { result = value; });
    await until(() => sock.of("question").length === 1);
    sock.receive({ type: "answer", question_id: sock.of("question")[0]!.id, choice: "once" });
    await pending;
    expect(result).toBeUndefined();
  });

  test("allow for this turn suppresses further questions until settle, then resets", async () => {
    const { sock } = await h.attach();
    h.state.remoteTurn = true;
    await h.emit("agent_start", {});
    const first = h.emit("tool_call", { toolName: "bash", input: { command: "echo 1" } });
    await until(() => sock.of("question").length === 1);
    sock.receive({ type: "answer", question_id: sock.of("question")[0]!.id, choice: "turn" });
    await first;
    expect(await h.emit("tool_call", { toolName: "bash", input: { command: "echo 2" } })).toBeUndefined();
    expect(sock.of("question")).toHaveLength(1);
    await h.emit("agent_settled", {});
    h.state.remoteTurn = true;
    await h.emit("agent_start", {});
    const next = h.emit("tool_call", { toolName: "bash", input: { command: "echo 3" } });
    await until(() => sock.of("question").length === 2);
    sock.receive({ type: "answer", question_id: sock.of("question")[1]!.id, choice: "deny" });
    await next;
  });

  test("a subagent tool call is blocked in a remote turn", async () => {
    await h.attach();
    h.state.remoteTurn = true;
    await h.emit("agent_start", {});
    expect(await h.emit("tool_call", { toolName: SUBAGENT_TOOL, input: {} })).toEqual({ block: true, reason: "Remote: this tool is not run for a prompt sent from Telegram" });
    expect(await h.emit("tool_call", { toolName: SEND_MESSAGE_TOOL, input: {} })).toMatchObject({ block: true });
    expect(await h.emit("tool_call", { toolName: BUY_TOOL_NAME, input: {} })).toMatchObject({ block: true });
  });

  test("a keyboard-started bash call is not asked about", async () => {
    const { sock } = await h.attach();
    h.state.remoteTurn = false;
    expect(await h.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } })).toBeUndefined();
    expect(sock.of("question")).toHaveLength(0);
  });

  test("stop aborts the running session", async () => {
    const { sock } = await h.attach();
    idle = false;
    await h.emit("agent_start", {});
    h.state.remoteTurn = true;
    sock.receive({ type: "stop" });
    expect(h.aborts).toHaveLength(1);
    expect(h.state.remoteTurn).toBe(true);
    await h.emit("agent_settled", {});
    expect(h.state.remoteTurn).toBe(false);
  });

  test("stop cancels a pending question as stopped and keeps the turn remote until settle", async () => {
    const { sock } = await h.attach();
    h.state.remoteTurn = true;
    await h.emit("agent_start", {});
    let result: any;
    const pending = h.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } }).then((value) => { result = value; });
    await until(() => sock.of("question").length === 1);
    sock.receive({ type: "stop" });
    await pending;
    expect(result).toEqual({ block: true, reason: "Remote: stopped" });
    expect(h.state.remoteTurn).toBe(true);
    await h.emit("agent_settled", {});
    expect(h.state.remoteTurn).toBe(false);
  });

  test("an aborted turn cancels its pending approval and stays remote until settle", async () => {
    const { sock } = await h.attach();
    h.state.remoteTurn = true;
    await h.emit("agent_start", {});
    let result: any;
    const pending = h.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } }).then((value) => { result = value; });
    await until(() => sock.of("question").length === 1);
    h.ctx.abort();
    await pending;
    expect(result).toEqual({ block: true, reason: "Remote: turn aborted" });
    expect(h.state.remoteTurn).toBe(true);
    await h.emit("agent_settled", {});
    expect(h.state.remoteTurn).toBe(false);
  });

  test("unlink cancels pending approval, deletes the link, and detaches after success", async () => {
    const { sock } = await h.attach();
    h.state.remoteTurn = true;
    await h.emit("agent_start", {});
    let result: any;
    const pending = h.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } }).then((value) => { result = value; });
    await until(() => sock.of("question").length === 1);
    await h.run("unlink");
    await pending;
    expect(result).toEqual({ block: true, reason: "Remote: unlinked" });
    expect(h.fetches[0]).toMatchObject({ url: "https://api.test/remote/link", init: { method: "DELETE" } });
    // The running turn stays restricted until it settles (review finding: a detach must not lift the gate).
    expect(h.state.remoteTurn).toBe(true);
    await h.emit("agent_settled", {});
    expect(h.state.remoteTurn).toBe(false);
    expect(h.noted).toContain("Remote account unlinked.");
  });

  test("turning the remote off mid-turn keeps the turn restricted: its shell call is blocked, not let through", async () => {
    const { sock } = await h.attach();
    sock.receive({ type: "prompt", prompt_id: "p1", text: "do it" });
    await h.emit("agent_start", {});
    await h.run("off");
    expect(h.state.remoteTurn).toBe(true);
    const result = await h.emit("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: "echo hi" } });
    expect(result?.block).toBe(true);
    const sub = await h.emit("tool_call", { toolName: SUBAGENT_TOOL, toolCallId: "t2", input: {} });
    expect(sub?.block).toBe(true);
    await h.emit("agent_settled", {});
    expect(h.state.remoteTurn).toBe(false);
  });

  test("a prompt that never starts a turn stops counting as busy after the grace period", async () => {
    h = setup({ injectGraceMs: 5 });
    const { sock } = await h.attach();
    sock.receive({ type: "prompt", prompt_id: "p1", text: "dropped by pi" });
    expect(h.state.remoteTurn).toBe(true);
    await until(() => h.state.remoteTurn === false);
    sock.receive({ type: "prompt", prompt_id: "p2", text: "again" });
    expect(sock.of("prompt_result").at(-1)).toEqual({ type: "prompt_result", prompt_id: "p2", accepted: true });
  });

  test("after the reconnect attempts run out, /remote attaches again", async () => {
    h = setup({ reconnectDelaysMs: [1] });
    const { sock } = await h.attach();
    sock.close();
    await until(() => h.ws.instances.length === 2);
    h.ws.instances[1]!.close();
    await until(() => h.noted.some((n) => n.includes("lost the connection")));
    await h.run();
    expect(h.ws.instances).toHaveLength(3);
    expect(h.noted.join(" ")).not.toContain("already attached");
  });

  test("a server shutdown reconnects instead of turning the remote off", async () => {
    h = setup({ reconnectDelaysMs: [1] });
    const { sock } = await h.attach();
    sock.receive({ type: "closed", reason: "shutdown" });
    expect(h.state.attached).toBe(true);
    sock.close();
    await until(() => h.ws.instances.length === 2);
    expect(h.noted.join(" ")).not.toContain("Remote closed.");
  });

  test("a folder change detaches while reconnecting", async () => {
    const { sock } = await h.attach();
    sock.readyState = 3;
    sock.onclose?.({});
    await h.emit("session_start", { reason: "resume" }, { ...h.ctx, cwd: "/work/other-project" });
    await h.run("", { ...h.ctx, cwd: "/work/other-project" });
    expect(h.ws.instances).toHaveLength(2);
  });

  test("the command is registered with no FREEPI_REMOTE set", () => {
    const previous = process.env.FREEPI_REMOTE;
    delete process.env.FREEPI_REMOTE;
    try {
      expect(setup().commands.has("remote")).toBe(true);
    } finally {
      if (previous !== undefined) process.env.FREEPI_REMOTE = previous;
    }
  });
});

describe("refusals", () => {
  test("a guest is refused with a plain message and no socket", async () => {
    h = setup({ isGuest: () => true });
    await h.run();
    expect(h.ws.instances).toHaveLength(0);
    expect(h.noted).toEqual(["Remote needs a Freepi account. Sign in with /login first."]);
    expect(h.state.attached).toBe(false);
  });
  test("a rejected handshake (404) shows one message, does not retry, and survives close() re-firing error", async () => {
    mode.reject = true; mode.errorOnClose = true;
    h = setup({ reconnectDelaysMs: [1, 1, 1] });
    mode.reject = true; mode.errorOnClose = true;
    await h.run();
    await Bun.sleep(30);
    expect(h.ws.instances).toHaveLength(1);
    expect(h.noted).toEqual(["Remote is not available right now."]);
    expect(h.state.attached).toBe(false);
  });
  test("an unauthorized close reason is permanent: one message, no retry", async () => {
    h = setup({ reconnectDelaysMs: [1, 1, 1] });
    const { sock } = await h.attach();
    mode.closeReason = "unauthorized";
    sock.close();
    await Bun.sleep(30);
    expect(h.ws.instances).toHaveLength(1);
    expect(h.noted).toEqual(["Remote is not available right now."]);
  });
  test("a transient drop after a good connection still retries", async () => {
    h = setup({ reconnectDelaysMs: [1, 1] });
    const { sock } = await h.attach();
    sock.close();
    await until(() => h.ws.instances.length === 2);
  });
  test.each([false, true])("refused handshakes during an outage are retried once each after attaching (close after error: %p)", async (closeAfter) => {
    h = setup({ reconnectDelaysMs: [1, 1, 1] });
    const { sock } = await h.attach();
    sock.receive({ type: "ready", linked: true });
    mode.reject = true; mode.errorOnClose = true; mode.closeAfterReject = closeAfter;
    sock.close();
    await until(() => h.ws.instances.length === 3);
    mode.reject = false;
    await until(() => h.ws.instances.length === 4);
    await until(() => h.ws.instances[3]!.of("hello").length === 1);
    expect(h.ws.instances[3]!.of("hello")[0]!.reconnect).toBe(true);
    h.ws.instances[3]!.receive({ type: "ready", linked: true });
    await Bun.sleep(20);
    expect(h.ws.instances).toHaveLength(4);
    expect(h.state.attached).toBe(true);
    expect(h.noted.join(" ")).not.toContain("not available");
  });
  test("no link from the server is reported and detaches instead of showing remote as on", async () => {
    h = setup();
    const { sock } = await h.attach();
    sock.receive({ type: "ready", linked: false });
    expect(h.noted.at(-1)).toContain("couldn't make a Telegram link");
    expect(h.state.attached).toBe(false);
  });
  test("/remote while still unlinked reconnects for a fresh link; once linked it says already attached", async () => {
    h = setup();
    const { sock } = await h.attach();
    sock.receive({ type: "ready", linked: false, link_url: "https://t.me/x?start=1" });
    await h.run();
    expect(h.ws.instances).toHaveLength(2);
    h.ws.instances[1]!.receive({ type: "ready", linked: true });
    await h.run();
    expect(h.ws.instances).toHaveLength(2);
    expect(h.noted.at(-1)).toBe("Remote is already attached.");
  });
  test("the next session, built by a second factory call, says once that the remote is off", async () => {
    h = setup();
    const { sock } = await h.attach();
    sock.receive({ type: "prompt", prompt_id: "p1", text: "hi" });
    await h.emit("session_shutdown", { reason: "fork" });
    expect(h.state).toEqual({ remoteTurn: false, attached: false });
    const next = makeFakePi();
    h.extension.factory(next.pi);
    const start = () => Promise.all((next.handlers.get("session_start") ?? []).map((fn) => fn({ reason: "fork" }, h.ctx)));
    await start();
    await start();
    expect(h.noted.filter((n) => n.includes("Remote is off for this session"))).toHaveLength(1);
  });
  test("run-all approval does not outlive a disconnect", async () => {
    h = setup({ reconnectDelaysMs: [1000] });
    const { sock } = await h.attach();
    sock.receive({ type: "prompt", prompt_id: "p1", text: "hi" });
    await h.emit("agent_start", {});
    const first = h.emit("tool_call", { toolName: "bash", input: { command: "echo 1" } });
    await until(() => sock.of("question").length === 1);
    sock.receive({ type: "answer", question_id: sock.of("question")[0]!.id, choice: "turn" });
    expect(await first).toBeUndefined();
    sock.close();
    expect(await h.emit("tool_call", { toolName: "bash", input: { command: "echo 2" } })).toMatchObject({ block: true });
  });
});
