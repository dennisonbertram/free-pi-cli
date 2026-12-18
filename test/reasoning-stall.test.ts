import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager } from "@earendil-works/pi-coding-agent";
import { buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";
import { PROVIDER_NAME } from "../src/provider";
import {
  EMPTY_REPLY_NOTICE,
  REASONING_STALL_NOTICE,
  REASONING_STALL_NUDGE,
  REASONING_STALL_RETRY_TYPE,
  classifySilentTurn,
  findTrailingStalledAssistantEntry,
  hasRetriedStallInTurn,
} from "../src/reasoning-stall";

const tempDirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};

const prevHome = process.env.HOME;
process.env.HOME = tmp("reasoning-stall-home-");
afterAll(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
function sseReply(opts: { content?: string; reasoning?: string; toolCall?: boolean; finish?: "stop" | "tool_calls" }): Response {
  const base = { id: "r-rs", object: "chat.completion.chunk", created: 1, model: "deepseek-v4.1-flash" };
  const delta: Record<string, unknown> = { role: "assistant" };
  if (opts.reasoning !== undefined) delta.reasoning_content = opts.reasoning;
  if (opts.content !== undefined) delta.content = opts.content;
  if (opts.toolCall) {
    delta.tool_calls = [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"echo ok"}' } }];
  }
  const body =
    frame({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) +
    frame({ ...base, usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }, choices: [{ index: 0, delta: {}, finish_reason: opts.finish ?? "stop" }] }) +
    "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe("reasoning-stall helpers (#2216)", () => {
  test("classifySilentTurn detects reasoning-only and empty replies, and ignores normal/tool/error turns", () => {
    expect(classifySilentTurn({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "hmm" }] })).toBe("reasoning_only");
    expect(
      classifySilentTurn({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "   \n" }],
      }),
    ).toBe("reasoning_only");
    expect(classifySilentTurn({ role: "assistant", stopReason: "stop", content: [] })).toBe("empty_reply");
    expect(classifySilentTurn({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "done" }] })).toBeUndefined();
    expect(
      classifySilentTurn({
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "thinking", thinking: "hmm" }, { type: "toolCall" }],
      }),
    ).toBeUndefined();
    expect(classifySilentTurn({ role: "assistant", stopReason: "error", content: [{ type: "thinking", thinking: "hmm" }] })).toBeUndefined();
    expect(classifySilentTurn({ role: "assistant", stopReason: "aborted", content: [] })).toBeUndefined();
  });

  test("findTrailingStalledAssistantEntry and hasRetriedStallInTurn track branch state per user turn", () => {
    const branch1 = [
      { id: "u1", type: "message", message: { role: "user" } },
      { id: "a1", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "plan" }] } },
    ];
    expect(findTrailingStalledAssistantEntry(branch1)).toEqual({ entryId: "a1", kind: "reasoning_only" });
    expect(hasRetriedStallInTurn(branch1)).toBe(false);

    const branch2 = [
      ...branch1,
      { id: "ce1", type: "context_edit", targetId: "a1", replacement: null },
      { id: "cm1", type: "custom_message", customType: REASONING_STALL_RETRY_TYPE },
      { id: "a2", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "still thinking" }] } },
    ];
    expect(findTrailingStalledAssistantEntry(branch2)).toEqual({ entryId: "a2", kind: "reasoning_only" });
    expect(hasRetriedStallInTurn(branch2)).toBe(true);

    const branchNextUser = [
      ...branch2,
      { id: "u2", type: "message", message: { role: "user" } },
      { id: "a3", type: "message", message: { role: "assistant", stopReason: "stop", content: [] } },
    ];
    expect(findTrailingStalledAssistantEntry(branchNextUser)).toEqual({ entryId: "a3", kind: "empty_reply" });
    expect(hasRetriedStallInTurn(branchNextUser)).toBe(false);
  });
});

describe("AgentSession reasoning-only stall recovery (#2216)", () => {
  async function createSession(script: Array<{ content?: string; reasoning?: string; toolCall?: boolean; finish?: "stop" | "tool_calls" }>) {
    const requests: Array<{ raw: string; parsed: { messages?: Array<{ role?: string; content?: unknown }> } }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
        const raw = await req.text();
        const parsed = JSON.parse(raw) as { messages?: Array<{ role?: string; content?: unknown }> };
        requests.push({ raw, parsed });
        const next = script[requests.length - 1] ?? { content: "fallback" };
        return sseReply(next);
      },
    });
    cleanup.push(() => void server.stop(true));

    const opts: LaunchOptions = {
      baseUrl: server.url.toString().replace(/\/$/, ""),
      jwt: "test-jwt",
      agentDir: tmp("fp-rs-agent-"),
      models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", access: "free_unlimited" }],
    };
    const cwd = tmp("fp-rs-cwd-");
    const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-rs");
    const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
    const sessionManager = SessionManager.inMemory(cwd);
    const model = services.modelRuntime.getModel(PROVIDER_NAME, "deepseek-v4.1-flash")!;
    const { session } = await createAgentSessionFromServices({ services, sessionManager, tools: [...tools], model });
    const notices: Array<{ message: string; level?: string }> = [];
    await session.bindExtensions({
      uiContext: {
        notify: (message: string, level?: string) => notices.push({ message, level }),
        setWidget: () => {},
        setStatus: () => {},
        setHeader: () => {},
        setHiddenThinkingLabel: () => {},
        onTerminalInput: () => () => {},
      } as never,
    });
    cleanup.push(() => session.dispose());
    return { session, sessionManager, requests, notices };
  }

  test("automatically retries once when a turn finishes with only reasoning and succeeds on retry", async () => {
    const t = await createSession([
      { reasoning: "I should answer hello", content: "", finish: "stop" },
      { reasoning: "Now replying", content: "Hello! Here is the answer.", finish: "stop" },
    ]);

    await t.session.prompt("Say hello");
    expect(t.requests).toHaveLength(2);
    expect(t.requests[1]!.raw).toContain(REASONING_STALL_NUDGE);
    // The stalled reasoning-only assistant entry was omitted before retrying.
    const retryMsgs = t.requests[1]!.parsed.messages ?? [];
    expect(retryMsgs.some((m) => m.role === "assistant")).toBe(false);
    expect(t.session.getLastAssistantText()).toBe("Hello! Here is the answer.");
    expect(t.notices).toHaveLength(0);
  });

  test("bounds retries to max 1 per turn and surfaces a recoverable warning notice if retry also stalls", async () => {
    const t = await createSession([
      { reasoning: "thought 1", content: "", finish: "stop" },
      { reasoning: "thought 2", content: "", finish: "stop" },
      { content: "Recovered on next user turn!" },
    ]);

    await t.session.prompt("First prompt");
    expect(t.requests).toHaveLength(2); // 1 initial + max 1 retry
    expect(t.notices.some((n) => n.level === "warning" && n.message === REASONING_STALL_NOTICE)).toBe(true);

    // Next user turn gets a fresh retry budget and completes normally.
    await t.session.prompt("Continue");
    expect(t.requests).toHaveLength(3);
    expect(t.session.getLastAssistantText()).toBe("Recovered on next user turn!");
  });

  test("empty reply without reasoning also retries once and surfaces EMPTY_REPLY_NOTICE if repeated", async () => {
    const t = await createSession([
      { content: "", finish: "stop" },
      { content: "", finish: "stop" },
    ]);

    await t.session.prompt("Hello");
    expect(t.requests).toHaveLength(2);
    expect(t.notices.some((n) => n.level === "warning" && n.message === EMPTY_REPLY_NOTICE)).toBe(true);
  });
});
