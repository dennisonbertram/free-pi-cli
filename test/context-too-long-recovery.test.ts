// A size refusal from the server (413 context_too_long and its siblings) must compact the conversation once and resend, through pi's
// own overflow recovery. A REAL AgentSession with the production extension wiring runs against a stub server.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager, type AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createNoRetryLimitExtension } from "../src/error-notice";
import { buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";
import { PROVIDER_NAME } from "../src/provider";

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
// CLI tests run against a throwaway HOME.
const previousHome = process.env.HOME;
process.env.HOME = tmp("too-long-home-");
let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});
afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const TOO_LONG = "This conversation is too long. Run /compact or start a new session with /new.";
const refusal = (code = "context_too_long", message = TOO_LONG) =>
  Response.json({ code, message, limit: code, error: { message, code, type: "free_pi_error" } }, { status: 413 });
const frame = (c: unknown) => `data: ${JSON.stringify(c)}\n\n`;
function reply(text: string, promptTokens = 100): Response {
  const base = { id: "r", object: "chat.completion.chunk", created: 1, model: "particle" };
  return new Response(
    frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) +
      frame({ ...base, usage: { prompt_tokens: promptTokens, completion_tokens: 50, total_tokens: promptTokens + 50 }, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** A model turn that reads one of the big files `setup` puts in the working directory. */
function readsFile(n: number): Response {
  const base = { id: "r", object: "chat.completion.chunk", created: 1, model: "particle" };
  const call = { index: 0, id: `call_${n}`, type: "function", function: { name: "read", arguments: JSON.stringify({ path: `big${n}.txt` }) } };
  return new Response(
    frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: null }] }) +
      frame({ ...base, usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** `turn(n)` answers the n-th request of the conversation itself (from 1); `summary(n)` the n-th summary request. */
async function setup(o: { turn: (n: number) => Response; summary?: (n: number) => Response; history?: number }): Promise<{
  session: AgentSession;
  count: { turns: number; summaries: number };
  notices: string[];
  compactions: () => number;
  /** Bodies of the conversation requests, in order. */
  bodies: string[];
  /** What pi reported when a compaction failed. */
  errors: string[];
  lastSummary: () => string;
}> {
  const count = { turns: 0, summaries: 0 };
  const bodies: string[] = [];
  const errors: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
      const raw = await req.text();
      // pi's summary system prompt. A compaction that cuts inside a turn sends two summary requests: the history and the start of that turn.
      if (raw.includes("context summarization assistant")) return (o.summary ?? (() => reply("SUMMARY")))(++count.summaries);
      bodies.push(raw);
      return o.turn(++count.turns);
    },
  });
  cleanup.push(() => void server.stop(true));
  const opts: LaunchOptions = { baseUrl: server.url.toString().replace(/\/$/, ""), jwt: "test-jwt", agentDir: tmp("too-long-agent-"), models: [{ id: "particle", name: "Particle", vision: true }] };
  const cwd = tmp("too-long-cwd-");
  for (const n of [1, 2, 3]) writeFileSync(join(cwd, `big${n}.txt`), `line of file ${n} ${"x".repeat(80)}\n`.repeat(480)); // ~12k tokens a read
  const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-too-long");
  const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
  const sessionManager = SessionManager.inMemory(cwd);
  const model = services.modelRuntime.getModel(PROVIDER_NAME, "particle")!;
  const { session } = await createAgentSessionFromServices({ services, sessionManager, tools: [...tools], model });
  cleanup.push(() => session.dispose());
  session.subscribe((e) => {
    if (e.type === "compaction_end" && e.errorMessage) errors.push(e.errorMessage);
  });
  const notices: string[] = [];
  const noop = () => {};
  await session.bindExtensions({
    uiContext: { notify: (m: string) => void notices.push(m), setWidget: noop, setStatus: noop, setHeader: noop, setHiddenThinkingLabel: noop, onTerminalInput: () => noop } as never,
  });
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const big = "word ".repeat(1_600); // ~2k tokens a message: 40 turns are well past the part pi keeps
  for (let i = 0; i < (o.history ?? 40); i++) {
    sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: `request ${i} ${big}` }], timestamp: Date.now() });
    sessionManager.appendMessage({
      role: "assistant", content: [{ type: "text", text: `answer ${i} ${big}` }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: Date.now(),
    } as never);
  }
  const compacted = () => sessionManager.getEntries().filter((e) => e.type === "compaction");
  return { session, count, notices, bodies, errors, compactions: () => compacted().length, lastSummary: () => compacted().at(-1)?.summary ?? "" };
}

const NEW_SESSION_NOTICE = /could not shorten this conversation.*\/new/i;

describe("a size refusal compacts once and resends", () => {
  test.each(["context_too_long", "context_ceiling", "payload_too_large"])("%s: one compaction, one retry, the turn is answered", async (code) => {
    const t = await setup({ turn: (n) => (n === 1 ? refusal(code) : reply("ANSWER AFTER COMPACT")) });
    await t.session.prompt("please finish the task");
    expect(t.compactions()).toBe(1);
    expect(t.count.turns).toBe(2);
    expect(t.session.getLastAssistantText()).toContain("ANSWER AFTER COMPACT");
    expect(t.notices.some((n) => NEW_SESSION_NOTICE.test(n))).toBe(false);
  }, 20_000);

  test("a second refusal stops: no loop, and the user is told to start a new session", async () => {
    const t = await setup({ turn: () => refusal() });
    await t.session.prompt("please finish the task");
    expect(t.compactions()).toBe(1);
    expect(t.count.turns).toBe(2);
    expect(t.notices.filter((n) => NEW_SESSION_NOTICE.test(n))).toHaveLength(1);
    // The next message gets its own single attempt, never more.
    await t.session.prompt("try again");
    expect(t.count.turns).toBeLessThanOrEqual(4);
  }, 20_000);

  test("a session with nothing to compact is sent once and the user is told to start a new session", async () => {
    const t = await setup({ turn: () => refusal(), history: 0 });
    await t.session.prompt("hello");
    expect(t.compactions()).toBe(0);
    expect(t.count.turns).toBe(1);
    expect(t.notices.filter((n) => NEW_SESSION_NOTICE.test(n))).toHaveLength(1);
  }, 20_000);

  test("the summary request is refused as too long as well: the session is still compacted and the turn answered", async () => {
    const t = await setup({ turn: (n) => (n === 1 ? refusal() : reply("ANSWER AFTER COMPACT")), summary: () => refusal() });
    await t.session.prompt("please finish the task");
    expect(t.compactions()).toBe(1);
    expect(t.count.turns).toBe(2);
    expect(t.count.summaries).toBeLessThanOrEqual(3);
    expect(t.session.getLastAssistantText()).toContain("ANSWER AFTER COMPACT");
  }, 20_000);

  test("Esc during the compaction is not reported as a failure", async () => {
    const t = await setup({ turn: () => refusal(), summary: () => (t.session.abortCompaction(), reply("SUMMARY")) });
    await t.session.prompt("please finish the task");
    expect(t.compactions()).toBe(0);
    expect(t.count.turns).toBe(1);
    expect(t.notices.some((n) => NEW_SESSION_NOTICE.test(n))).toBe(false);
  }, 20_000);

  // Compacting cannot shorten the latest message, and a busy cheap route is no reason to throw history away.
  test.each(["first_prompt_too_long", "context_too_long_for_fallback"])("%s does not compact", async (code) => {
    const t = await setup({ turn: () => refusal(code, "Refused.") });
    await t.session.prompt("please finish the task");
    expect(t.compactions()).toBe(0);
    expect(t.count.turns).toBe(1);
  }, 20_000);
});

describe("the request being answered survives the compaction", () => {
  const IMAGE = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" };
  // Three file reads, then a refusal: pi keeps only the last read, so the request at the start of the turn is summarized.
  const toolLoop = (n: number) => (n <= 3 ? readsFile(n) : n === 4 ? refusal() : reply("ANSWER AFTER COMPACT"));
  const times = (body: string, text: string) => body.split(text).length - 1;

  test("a 30,000-character request at the start of a tool loop is resent word for word when the summary succeeds", async () => {
    const t = await setup({ turn: toolLoop });
    const request = `START-OF-REQUEST ${"fix the parser ".repeat(2_000)}END-OF-REQUEST`;
    await t.session.prompt(request);
    expect(t.compactions()).toBe(1);
    expect(t.count.turns).toBe(5);
    expect(times(t.bodies[4]!, request)).toBe(1);
    expect(t.session.getLastAssistantText()).toContain("ANSWER AFTER COMPACT");
  }, 20_000);

  test("the same when the summary is refused, and an image the model already worked with is named as gone", async () => {
    const t = await setup({ turn: toolLoop, summary: () => refusal() });
    await t.session.prompt("match this screenshot exactly", { images: [IMAGE] });
    expect(t.count.turns).toBe(5);
    expect(times(t.bodies[4]!, "## Current Request")).toBe(1);
    expect(t.bodies[4]!.split("## Current Request")[1]).toContain("match this screenshot exactly");
    expect(t.bodies[4]).toContain("no longer attached");
    expect(t.notices.some((n) => /image/i.test(n) && /attach/i.test(n))).toBe(true);
  }, 20_000);

  test("a request too long to carry stops before any summary is paid for", async () => {
    const t = await setup({ turn: () => refusal() });
    await t.session.prompt("paste ".repeat(20_000)); // ~30k tokens: more than the part pi keeps
    expect(t.count).toEqual({ turns: 1, summaries: 0 });
    expect(t.compactions()).toBe(0);
    expect(t.errors.join()).toContain("/new");
  }, 20_000);

  test("unanswered images that cannot be kept stop the recovery instead of being dropped", async () => {
    const t = await setup({ turn: () => refusal() });
    await t.session.prompt("compare these", { images: Array.from({ length: 20 }, () => IMAGE) }); // pi counts ~1,200 tokens an image
    expect(t.count).toEqual({ turns: 1, summaries: 0 });
    expect(t.errors.join()).toMatch(/images.*\/new/);
  }, 20_000);

  // pi also compacts for "overflow" after a finished reply that reports more input than the window; it resends nothing then.
  test.each([
    ["succeeds", () => reply("SUMMARY")],
    ["is refused", () => refusal()],
  ])("an answered request is not marked as open when the summary %s", async (_, summary) => {
    const t = await setup({ turn: () => reply("done ".repeat(20_000), 50_000_000), summary });
    await t.session.prompt("please finish the task");
    expect(t.count.turns).toBe(1);
    expect(t.compactions()).toBe(1);
    expect(t.lastSummary()).not.toContain("## Current Request");
  }, 20_000);
});

test("Goal Mode: a refused step compacts, resends and finishes, and the refused attempt does not use up the step", async () => {
  const t = await setup({ turn: (n) => (n === 1 ? refusal() : reply("Done.\n<goal_complete>")) });
  await t.session.prompt("/goal finish the task --steps 1");
  for (let i = 0; i < 400 && !t.notices.some((n) => /^Goal /m.test(n)); i++) await Bun.sleep(25);
  expect(t.compactions()).toBe(1);
  expect(t.count.turns).toBe(2);
  expect(t.notices.find((n) => /^Goal /m.test(n))).toMatch(/Goal Completed/i);
}, 20_000);

test("a subagent keeps the server's error: pi would drop the refused reply, and the subagent would report an older answer as done", () => {
  let handler: ((e: unknown) => unknown) | undefined;
  (createNoRetryLimitExtension() as { factory: (pi: ExtensionAPI) => void }).factory({ on: (_: string, h: never) => void (handler = h) } as never);
  const errorMessage = `413: ${JSON.stringify({ code: "context_too_long", message: TOO_LONG })}`;
  expect(handler!({ message: { role: "assistant", provider: PROVIDER_NAME, stopReason: "error", errorMessage } })).toBeUndefined();
});
