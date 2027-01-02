import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionFromServices, createAgentSessionServices, type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { createOutputLimitExtension, OUTPUT_LIMIT_MESSAGE } from "../src/output-limit";
import { buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";
import { type CatalogModel, MAX_OUTPUT_TOKENS, outputLimitFor, PROVIDER_NAME } from "../src/provider";

const MODELS: CatalogModel[] = [
  { id: "particle", name: "Particle-1", access: "free_unlimited", max_output_tokens: 131_072 },
  { id: "unknown-limit", name: "Unknown" },
];
/** A model on the user's own key, as pi's registry holds it. */
const registry = { find: (provider: string) => (provider === "openai" ? { maxTokens: 50_000 } : undefined) };

function handlersOf(provider = PROVIDER_NAME) {
  const handlers: Record<string, (event: unknown) => unknown> = {};
  const ext = createOutputLimitExtension(MODELS);
  (ext as { factory: (pi: ExtensionAPI) => void }).factory({
    on: (n: string, h: (e: unknown, ctx: unknown) => unknown) => { handlers[n] = (e) => h(e, { model: { provider }, modelRegistry: registry }); },
  } as unknown as ExtensionAPI);
  return handlers;
}
const harness = () => handlersOf()["message_end"]!;
const assistant = (stopReason: string, ids: string[]) => ({
  role: "assistant",
  stopReason,
  content: ids.map((id) => ({ type: "toolCall", id, name: "write", arguments: {} })),
});
const toolResult = (toolCallId: string, text: string, isError = true) => ({
  role: "toolResult", toolCallId, toolName: "write", isError, content: [{ type: "text", text }], timestamp: 1,
});

describe("free-pi-output-limit extension", () => {
  test("a tool result for a call cut off by the output limit tells the model to split the work", () => {
    const h = harness();
    expect(h({ type: "message_end", message: assistant("length", ["a", "b"]) })).toBeUndefined();
    const r = h({ type: "message_end", message: toolResult("a", "Tool call \"write\" was not executed: ...") }) as { message: { content: unknown[]; isError: boolean; toolCallId: string } };
    expect(r.message.content).toEqual([{ type: "text", text: OUTPUT_LIMIT_MESSAGE }] as never);
    expect(r.message.isError).toBe(true);
    expect(r.message.toolCallId).toBe("a");
    expect(OUTPUT_LIMIT_MESSAGE).toMatch(/cut off by the output limit.*smaller parts/);
  });
  test("results of calls from a normal assistant message, and unknown ids, are untouched", () => {
    const h = harness();
    h({ type: "message_end", message: assistant("toolUse", ["c"]) });
    expect(h({ type: "message_end", message: toolResult("c", "ok", false) })).toBeUndefined();
    expect(h({ type: "message_end", message: toolResult("zzz", "boom") })).toBeUndefined();
  });
  test("a truncated id is rewritten once, and a later normal message resets tracking", () => {
    const h = harness();
    h({ type: "message_end", message: assistant("length", ["a"]) });
    h({ type: "message_end", message: assistant("toolUse", ["d"]) });
    expect(h({ type: "message_end", message: toolResult("a", "x") })).toBeUndefined();
  });
  test("a toolUse message whose output usage hit the cap is treated as truncated (live shape)", () => {
    const h = harness();
    h({ type: "message_end", message: { ...assistant("toolUse", ["w"]), provider: PROVIDER_NAME, usage: { output: MAX_OUTPUT_TOKENS } } });
    const r = h({ type: "message_end", message: toolResult("w", "Successfully wrote to big.txt", false) }) as { message: { content: unknown[]; isError: boolean } };
    expect(r.message.content).toEqual([{ type: "text", text: OUTPUT_LIMIT_MESSAGE }] as never);
    expect(r.message.isError).toBe(true);
  });
  test("at the cap, only the final tool call is rewritten; earlier completed calls keep their results", () => {
    const h = harness();
    h({ type: "message_end", message: { ...assistant("toolUse", ["a", "b"]), usage: { output: MAX_OUTPUT_TOKENS } } });
    expect(h({ type: "message_end", message: toolResult("a", "ok", false) })).toBeUndefined();
    expect(h({ type: "message_end", message: toolResult("b", "ok", false) })).toBeDefined();
  });
  test("a toolUse message under the cap is untouched", () => {
    const h = harness();
    h({ type: "message_end", message: { ...assistant("toolUse", ["w"]), usage: { output: MAX_OUTPUT_TOKENS - 1 } } });
    expect(h({ type: "message_end", message: toolResult("w", "ok", false) })).toBeUndefined();
  });
});

describe("each model's own output limit", () => {
  /** True when the last call of a turn by this model with this many output tokens is treated as cut off. */
  const cut = (provider: string, model: string, output: number) => {
    const h = harness();
    h({ type: "message_end", message: { ...assistant("toolUse", ["w"]), provider, model, usage: { output } } });
    return h({ type: "message_end", message: toolResult("w", "ok", false) }) !== undefined;
  };

  test("a missing or invalid catalog limit falls back to 32,768", () => {
    expect(outputLimitFor(MODELS, "particle")).toBe(131_072);
    for (const bad of [undefined, null, 0, -1, 1.5, Number.NaN, "9"]) {
      expect(outputLimitFor([{ id: "m", name: "m", max_output_tokens: bad as number }], "m")).toBe(32_768);
    }
    expect(outputLimitFor(MODELS, "not-listed")).toBe(32_768);
  });
  test("the cut-off test uses the limit of the model that wrote the message", () => {
    expect(cut(PROVIDER_NAME, "particle", 60_000)).toBe(false); // complete: a call that used to be thrown away
    expect(cut(PROVIDER_NAME, "particle", 131_072)).toBe(true);
    expect(cut(PROVIDER_NAME, "particle", 32_768)).toBe(true); // a fallback route with its own 32,768 limit
    expect(cut(PROVIDER_NAME, "unknown-limit", 32_800)).toBe(true);
    expect(cut("openai", "particle", 32_768)).toBe(false); // the user's own key: that provider's model, not ours of the same name
    expect(cut("openai", "particle", 50_000)).toBe(true);
  });
  test("only a Freepi request pi left at 32,768 is raised", () => {
    const send = (payload: object, provider?: string) => handlersOf(provider)["before_provider_request"]!({ payload });
    expect(send({ model: "particle", max_completion_tokens: 32_768 })).toEqual({ model: "particle", max_completion_tokens: 131_072 });
    expect(send({ model: "particle", max_tokens: 32_768 })).toEqual({ model: "particle", max_tokens: 131_072 });
    expect(send({ model: "particle", max_completion_tokens: 900 })).toBeUndefined(); // pi fitted it to a nearly full window
    expect(send({ model: "unknown-limit", max_completion_tokens: 32_768 })).toBeUndefined();
    expect(send({ model: "particle", max_completion_tokens: 32_768 }, "openai")).toBeUndefined();
  });
});

describe("a real session", () => {
  const dirs: string[] = [];
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), "fp-ol-")); dirs.push(d); return d; };
  const prevHome = process.env.HOME;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR; // buildRuntimeOptions sets it
  afterAll(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test("sends the model's own limit, and a reply the server stops earlier stays in the chat", async () => {
    process.env.HOME = tmp();
    const sent: Array<{ max_tokens?: number; max_completion_tokens?: number }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
        sent.push((await req.json()) as never);
        // The server lowered the limit to 50,000 (low credits), and the reply reached it.
        const chunk = { id: "r", object: "chat.completion.chunk", created: 1, model: "particle" };
        const frames = [
          { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "A long answer" }, finish_reason: null }] },
          { ...chunk, usage: { prompt_tokens: 50, completion_tokens: 50_000, total_tokens: 50_050 }, choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
        ];
        return new Response(`${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const opts: LaunchOptions = { baseUrl: server.url.toString().replace(/\/$/, ""), jwt: "test-jwt", agentDir: tmp(), models: MODELS };
    const cwd = tmp();
    const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-ol");
    const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
    const model = services.modelRuntime.getModel(PROVIDER_NAME, "particle")!;
    const sessionManager = SessionManager.inMemory(cwd);
    const { session } = await createAgentSessionFromServices({ services, sessionManager, tools: [...tools], model });
    try {
      await session.bindExtensions({});
      await session.prompt("Write a lot");
      expect(sent.map((b) => b.max_tokens ?? b.max_completion_tokens)).toEqual([131_072]);
      expect(session.getLastAssistantText()).toBe("A long answer");
      // pi's recovery of a "recoverable" length stop first omits the reply, then compacts and asks again.
      expect(sessionManager.getBranch().filter((e) => e.type === "context_edit")).toEqual([]);
    } finally {
      session.dispose();
      void server.stop(true);
    }
  });
});
