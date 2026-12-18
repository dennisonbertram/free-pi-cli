// Regression for #1943: a compaction summary that stops at the output token cap used to fail
// overflow recovery and leave the session stuck. A REAL AgentSession (production extension
// wiring) runs against a stub upstream that records every request, so the test sees what pi
// itself sends: the retry must go through pi's request path (login credential, x-turn-id), carry
// the brevity instruction, and be bounded to one extra model call.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager } from "@earendil-works/pi-coding-agent";
import { BRIEF_INSTRUCTIONS, MAX_SUMMARY_CHUNKS, TIGHT_RESERVE_TOKENS, buildDeterministicCheckpoint, splitMessagesIntoChunks } from "../src/compact-fallback";
import { buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";
import { PROVIDER_NAME } from "../src/provider";

// CLI tests run against a throwaway HOME.
const previousHome = process.env.HOME;
process.env.HOME = mkdtempSync(join(tmpdir(), "compact-fallback-home-"));
afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const frame = (c: unknown) => `data: ${JSON.stringify(c)}\n\n`;
function reply(finish: "stop" | "length", text: string, promptTokens = 100): Response {
  const base = { id: "r", object: "chat.completion.chunk", created: 1, model: "particle" };
  const body =
    frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) +
    frame({ ...base, usage: { prompt_tokens: promptTokens, completion_tokens: 50, total_tokens: promptTokens + 50 }, choices: [{ index: 0, delta: {}, finish_reason: finish }] }) +
    "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

function makeUiContext(notices: Array<{ message: string; level?: string }>) {
  return {
    notify: (message: string, level?: string) => notices.push({ message, level }),
    setWidget: () => {},
    setStatus: () => {},
    setHeader: () => {},
    setHiddenThinkingLabel: () => {},
    onTerminalInput: () => () => {},
  } as never;
}

/** Session with a long history; the stub answers each summary request with the scripted responses in order. */
type ScriptedReply = "stop" | "length" | { finish: "stop" | "length"; text: string } | { status: number; body: unknown };
async function setup(script: Array<ScriptedReply>) {
  const requests: Array<{ raw: string; parsed: Record<string, unknown>; headers: Headers }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
      const raw = await req.text();
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      requests.push({ raw, parsed, headers: req.headers });
      const entry = script[requests.length - 1] ?? "length";
      if (typeof entry === "string") return reply(entry, "SUMMARY TEXT");
      if ("status" in entry) return Response.json(entry.body, { status: entry.status });
      return reply(entry.finish, entry.text);
    },
  });
  cleanup.push(() => void server.stop(true));
  const opts: LaunchOptions = { baseUrl: server.url.toString().replace(/\/$/, ""), jwt: "test-jwt", agentDir: tmp("fp-cf-agentdir-"), models: [{ id: "particle", name: "Particle" }] };
  const cwd = tmp("fp-cf-cwd-");
  const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-1");
  const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
  const sessionManager = SessionManager.inMemory(cwd);
  const model = services.modelRuntime.getModel(PROVIDER_NAME, "particle")!;
  const { session } = await createAgentSessionFromServices({ services, sessionManager, tools: [...tools], model });
  const notices: Array<{ message: string; level?: string }> = [];
  await session.bindExtensions({
    uiContext: makeUiContext(notices),
  });
  cleanup.push(() => session.dispose());
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const big = "word ".repeat(1_600); // ~2k tokens per message; 40 turns are well past pi's keep-recent window
  for (let i = 0; i < 40; i++) {
    sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: `request ${i} ${big}` }], timestamp: Date.now() });
    sessionManager.appendMessage({
      role: "assistant", content: [{ type: "text", text: `answer ${i} ${big}` }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: Date.now(),
    } as never);
  }
  const compactionEntries = () => sessionManager.getEntries().filter((e) => e.type === "compaction");
  const waitFor = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(25);
  };
  return { session, requests, notices, compactionEntries, waitFor };
}

describe("automatic compaction whose summary hits the output token cap", () => {
  test("is retried once through pi's own path with the brevity instruction and completes", async () => {
    const t = await setup(["length", "stop"]);
    await (t.session as any)._runAutoCompaction("overflow", false);
    await t.waitFor(() => t.compactionEntries().length > 0);

    expect(t.compactionEntries()).toHaveLength(1);
    expect(t.requests.length).toBe(2); // the capped attempt plus exactly one retry
    const retry = t.requests[1]!;
    expect(retry.raw).toContain(BRIEF_INSTRUCTIONS);
    expect((retry.parsed.max_tokens as number | undefined) ?? 0).toBeLessThanOrEqual(Math.floor(0.8 * TIGHT_RESERVE_TOKENS));
    expect(retry.parsed.reasoning).toBeUndefined();
    // pi's request path: the login credential and session headers are still attached.
    expect(retry.headers.get("authorization")).toBe("Bearer test-jwt");
    expect(retry.headers.get("x-session-id")).toBe("sess-1");
    expect(t.notices.some((n) => n.message === "Session compacted with a shorter summary.")).toBe(true);
  });

  test("threshold compaction shorter-summary retry includes resend hint", async () => {
    const t = await setup(["length", "stop"]);
    await (t.session as any)._runAutoCompaction("threshold", false);
    await t.waitFor(() => t.compactionEntries().length > 0);

    expect(t.compactionEntries()).toHaveLength(1);
    expect(t.notices.some((n) => n.message === "Session compacted with a shorter summary. Send your last message again to continue.")).toBe(true);
  });

  test("when the retry is capped too: recovers with usable partial summary instead of leaving the session stuck", async () => {
    const t = await setup(["length", "length", "length"]);
    await (t.session as any)._runAutoCompaction("overflow", false);
    await t.waitFor(() => t.compactionEntries().length > 0);
    await Bun.sleep(150);

    // Bounded calls (initial + tight retry + at most 1 failed chunk attempt) and session is compacted.
    expect(t.requests.length).toBeLessThanOrEqual(3);
    const entries = t.compactionEntries() as Array<{ summary: string }>;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.summary).toContain("SUMMARY TEXT");
    expect(entries[0]!.summary).toContain("truncated at the output limit");
    const warning = t.notices.filter((n) => n.level === "warning");
    expect(warning).toHaveLength(1);
    expect(warning[0]!.message).toContain("partial summary");
  });

  test("recovers via chunked summarization when single-shot retry fails with length and chunks succeed", async () => {
    const t = await setup([
      { finish: "length", text: "" },
      { finish: "length", text: "" },
      { finish: "stop", text: "CHUNK 1 SUMMARY" },
      { finish: "stop", text: "CHUNK 2 SUMMARY" },
      { finish: "stop", text: "CHUNK 3 SUMMARY" },
    ]);
    await (t.session as any)._runAutoCompaction("threshold", false);
    await t.waitFor(() => t.compactionEntries().length > 0);

    const entries = t.compactionEntries() as Array<{ summary: string }>;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.summary).toContain("CHUNK 3 SUMMARY");
    expect(t.requests.length).toBeLessThanOrEqual(2 + MAX_SUMMARY_CHUNKS);
    expect(t.notices.some((n) => /chunked summary/i.test(n.message))).toBe(true);
  });

  test("falls back to deterministic checkpoint dropping oldest messages when all summary calls return empty", async () => {
    const t = await setup([
      { finish: "length", text: "" },
      { finish: "length", text: "" },
      { finish: "length", text: "" },
    ]);
    await (t.session as any)._runAutoCompaction("overflow", false);
    await t.waitFor(() => t.compactionEntries().length > 0);

    const entries = t.compactionEntries() as Array<{ summary: string }>;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.summary).toContain("## Checkpoint");
    expect(entries[0]!.summary).toContain("dropped");
    expect(t.notices.some((n) => n.level === "warning" && /dropping older messages/i.test(n.message))).toBe(true);
  });

  test("full overflow recovery inside prompt() compacts via fallback and continues the interrupted turn", async () => {
    const requests: Array<{ isSummary: boolean }> = [];
    let call = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
        const raw = await req.text();
        const isSummary = raw.includes("conversation to summarize");
        requests.push({ isSummary });
        call++;
        if (call === 1) {
          return Response.json({ error: { message: "prompt is too long: 430000 tokens > 420000 maximum" } }, { status: 400 });
        }
        if (isSummary) {
          // First summary hits length; retry with brevity instruction succeeds.
          const isBrief = raw.includes(BRIEF_INSTRUCTIONS);
          return reply(isBrief ? "stop" : "length", isBrief ? "SHORT RECOVERY SUMMARY" : "TOO LONG");
        }
        return reply("stop", "CONTINUED ANSWER AFTER COMPACT");
      },
    });
    cleanup.push(() => void server.stop(true));

    const opts: LaunchOptions = { baseUrl: server.url.toString().replace(/\/$/, ""), jwt: "test-jwt", agentDir: tmp("fp-cf-ov-agentdir-"), models: [{ id: "particle", name: "Particle" }] };
    const cwd = tmp("fp-cf-ov-cwd-");
    const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-ov");
    const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
    const sessionManager = SessionManager.inMemory(cwd);
    const model = services.modelRuntime.getModel(PROVIDER_NAME, "particle")!;
    const { session } = await createAgentSessionFromServices({ services, sessionManager, tools: [...tools], model });
    const notices: Array<{ message: string; level?: string }> = [];
    await session.bindExtensions({ uiContext: makeUiContext(notices) });
    cleanup.push(() => session.dispose());

    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const big = "word ".repeat(1_600);
    for (let i = 0; i < 40; i++) {
      sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: `request ${i} ${big}` }], timestamp: Date.now() });
      sessionManager.appendMessage({
        role: "assistant", content: [{ type: "text", text: `answer ${i} ${big}` }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: Date.now(),
      } as never);
    }

    await session.prompt("please finish the task");
    const compactions = sessionManager.getEntries().filter((e) => e.type === "compaction");
    expect(compactions).toHaveLength(1);
    expect(session.getLastAssistantText()).toContain("CONTINUED ANSWER AFTER COMPACT");
    expect(requests.filter((r) => r.isSummary)).toHaveLength(2);
    expect(notices.some((n) => n.message === "Session compacted with a shorter summary.")).toBe(true);
  }, 20_000);

  test("splitMessagesIntoChunks and buildDeterministicCheckpoint helpers behave cleanly", () => {
    const msgs = Array.from({ length: 7 }, (_, i) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text: `prompt ${i}` }],
      timestamp: i,
    }));
    const chunks = splitMessagesIntoChunks(msgs, 3);
    expect(chunks.length).toBe(3);
    expect(chunks.flat()).toHaveLength(7);

    const cp = buildDeterministicCheckpoint({
      firstKeptEntryId: "entry-9",
      messagesToSummarize: msgs,
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 50_000,
      fileOps: { read: new Set(["a.ts"]), edited: new Set(["b.ts"]), written: new Set() },
      settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    } as never);
    expect(cp.firstKeptEntryId).toBe("entry-9");
    expect(cp.summary).toContain("prompt 6");
    expect(cp.summary).toContain("a.ts");
    expect(cp.summary).toContain("b.ts");
  });
});

describe("manual /compact whose summary hits the output token cap", () => {
  test("is not retried behind the user's back; the user is told the next step", async () => {
    const t = await setup(["length", "stop"]);
    await expect(t.session.compact()).rejects.toThrow();
    await Bun.sleep(300);

    expect(t.requests.length).toBe(1);
    const warning = t.notices.filter((n) => n.level === "warning");
    expect(warning).toHaveLength(1);
    expect(warning[0]!.message).toContain("/new");
  });
});

describe("compaction on a limit-blocked model falls back to a free model", () => {
  test("409 model_at_capacity on a premium model compacts via the free model and restores the selected model", async () => {
    const requestedModels: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
        const body = (await req.json()) as { model?: string };
        requestedModels.push(body.model ?? "");
        if (body.model === "deepseek-v4.1-flash-1017-ultrafast") {
          return Response.json(
            { code: "model_at_capacity", message: "You have reached today's limit for DeepSeek V4.1 Flash 600tps." },
            { status: 409 },
          );
        }
        return reply("stop", "COMPACTED SUMMARY");
      },
    });
    cleanup.push(() => void server.stop(true));
    const opts: LaunchOptions = {
      baseUrl: server.url.toString().replace(/\/$/, ""),
      jwt: "test-jwt",
      agentDir: tmp("fp-cf-limit-agentdir-"),
      models: [
        { id: "particle", name: "Particle", access: "free_unlimited" },
        { id: "deepseek-v4.1-flash-1017-ultrafast", name: "DeepSeek 600tps", access: "premium_only", tier: "premium" },
      ],
    };
    const cwd = tmp("fp-cf-limit-cwd-");
    const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-limit");
    const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
    const sessionManager = SessionManager.inMemory(cwd);
    const ultrafast = services.modelRuntime.getModel(PROVIDER_NAME, "deepseek-v4.1-flash-1017-ultrafast")!;
    const { session } = await createAgentSessionFromServices({ services, sessionManager, tools: [...tools], model: ultrafast });
    const notices: Array<{ message: string; level?: string }> = [];
    await session.bindExtensions({
      uiContext: { notify: (message: string, level?: string) => notices.push({ message, level }) } as never,
    });
    cleanup.push(() => session.dispose());
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const big = "word ".repeat(1_600);
    for (let i = 0; i < 40; i++) {
      sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: `req ${i} ${big}` }], timestamp: Date.now() });
      sessionManager.appendMessage({
        role: "assistant", content: [{ type: "text", text: `ans ${i} ${big}` }], api: ultrafast.api, provider: ultrafast.provider, model: ultrafast.id, usage, stopReason: "stop", timestamp: Date.now(),
      } as never);
    }

    await expect(session.compact()).rejects.toThrow();
    for (let i = 0; i < 200 && sessionManager.getEntries().filter((e) => e.type === "compaction").length === 0; i++) {
      await Bun.sleep(25);
    }
    for (let i = 0; i < 40 && session.model?.id !== "deepseek-v4.1-flash-1017-ultrafast"; i++) {
      await Bun.sleep(25);
    }

    expect(requestedModels).toEqual(["deepseek-v4.1-flash-1017-ultrafast", "particle"]);
    expect(sessionManager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(1);
    expect(session.model?.id).toBe("deepseek-v4.1-flash-1017-ultrafast");
    expect(notices.some((n) => /compacted using particle/i.test(n.message))).toBe(true);
  });

  test("auto-compaction refused with 403 model_requires_credits falls back via agent_settled to a regular free model and restores the premium model (#2523)", async () => {
    const requestedModels: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
        const body = (await req.json()) as { model?: string; messages?: Array<{ role?: string; content?: unknown }> };
        requestedModels.push(body.model ?? "");
        const isSummarization = JSON.stringify(body.messages ?? []).includes("conversation to summarize");
        if (body.model === "deepseek-v4-pro" && isSummarization) {
          return Response.json(
            {
              code: "model_requires_credits",
              message: "This model needs premium credits. Get premium credits with /buy-credits, or switch to Particle-1 with /model.",
            },
            { status: 403 },
          );
        }
        return reply("stop", isSummarization ? "COMPACTED SUMMARY" : "MAIN TURN OK", isSummarization ? 100 : 410_000);
      },
    });
    cleanup.push(() => void server.stop(true));
    const opts: LaunchOptions = {
      baseUrl: server.url.toString().replace(/\/$/, ""),
      jwt: "test-jwt",
      agentDir: tmp("fp-cf-auto-agentdir-"),
      models: [
        { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", access: "free", tier: "regular" },
        { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", access: "premium_only", tier: "premium" },
      ],
    };
    const cwd = tmp("fp-cf-auto-cwd-");
    const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-auto-403");
    const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
    const sessionManager = SessionManager.inMemory(cwd);
    const pro = services.modelRuntime.getModel(PROVIDER_NAME, "deepseek-v4-pro")!;
    const { session } = await createAgentSessionFromServices({ services, sessionManager, tools: [...tools], model: pro });
    const notices: Array<{ message: string; level?: string }> = [];
    await session.bindExtensions({
      uiContext: { notify: (message: string, level?: string) => notices.push({ message, level }) } as never,
    });
    cleanup.push(() => session.dispose());
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const big = "word ".repeat(1_600);
    for (let i = 0; i < 40; i++) {
      sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: `req ${i} ${big}` }], timestamp: Date.now() });
      sessionManager.appendMessage({
        role: "assistant", content: [{ type: "text", text: `ans ${i} ${big}` }], api: pro.api, provider: pro.provider, model: pro.id, usage, stopReason: "stop", timestamp: Date.now(),
      } as never);
    }

    await session.prompt("continue the task");
    for (let i = 0; i < 200 && sessionManager.getEntries().filter((e) => e.type === "compaction").length === 0; i++) {
      await Bun.sleep(25);
    }
    for (let i = 0; i < 40 && session.model?.id !== "deepseek-v4-pro"; i++) {
      await Bun.sleep(25);
    }

    expect(requestedModels).toContain("deepseek-v4-pro");
    expect(requestedModels).toContain("deepseek-v4.1-flash");
    expect(sessionManager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(1);
    expect(session.model?.id).toBe("deepseek-v4-pro");
    expect(notices.some((n) => /compacted using deepseek-v4\.1-flash/i.test(n.message))).toBe(true);
  }, 20_000);
});
