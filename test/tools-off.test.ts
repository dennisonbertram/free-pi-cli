// `/private-tools off`: a real pi session with free-pi's production extensions against a stub upstream that asks for a
// tool call. Nothing runs, and no tool definition is sent.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildRuntimeOptions } from "../src/pi-launch";
import { PROVIDER_NAME } from "../src/provider";
import {
  createSubagentToolsOffExtension,
  createToolsOffPromptExtension,
  createToolsOffExtension,
  TOOLS_BLOCKED,
  TOOLS_OFF_ENTRY,
  TOOLS_OFF_NOTICE,
  TOOLS_OFF_PROMPT,
  TOOLS_ON_NOTICE,
  TOOLS_ON_STATUS,
  withoutToolDefinitions,
} from "../src/tools-off";

// CLI tests run against a throwaway HOME.
const previousHome = process.env.HOME;
process.env.HOME = mkdtempSync(join(tmpdir(), "tools-off-home-"));
afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

const sse = (delta: unknown, finish: string) => {
  const base = { id: "r", object: "chat.completion.chunk", created: 1, model: "particle" };
  const frame = (c: unknown) => `data: ${JSON.stringify(c)}\n\n`;
  return new Response(
    frame({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) +
      frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] }) +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
};

type Body = { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> };

describe("tools off in a real session", () => {
  test("no definitions go out, a call to an added tool is refused, and on restores the set", async () => {
    const bodies: Body[] = [];
    let callTool = false;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
        bodies.push((await req.json()) as Body);
        if (!callTool) return sse({ role: "assistant", content: "ok" }, "stop");
        callTool = false;
        return sse({ role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "user_tool", arguments: "{}" } }] }, "tool_calls");
      },
    });
    cleanup.push(() => void server.stop(true));
    const opts = { baseUrl: server.url.toString().replace(/\/$/, ""), jwt: "t", agentDir: tmp("tools-off-agent-"), models: [{ id: "particle", name: "Particle" }] };
    const cwd = tmp("tools-off-cwd-");
    const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-off");
    let ran = 0;
    let api!: ExtensionAPI;
    // A user extension that registers a tool and puts it in the active set, as MCP, fusion and subagents do.
    resourceLoaderOptions.extensionFactories.push({
      name: "user-ext",
      factory(pi: ExtensionAPI) {
        api = pi;
        pi.registerTool({
          name: "user_tool",
          label: "User tool",
          description: "d",
          parameters: Type.Object({}),
          async execute() {
            ran++;
            return { content: [{ type: "text" as const, text: "ran" }], details: {} };
          },
        });
      },
    });
    const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
    const model = services.modelRuntime.getModel(PROVIDER_NAME, "particle")!;
    const sessionManager = SessionManager.inMemory(cwd);
    const { session } = await createAgentSessionFromServices({ services, sessionManager, tools: [...tools, "user_tool"], model });
    cleanup.push(() => session.dispose());
    const notices: string[] = [];
    await session.bindExtensions({ uiContext: { notify: (m: string) => notices.push(m), setStatus() {}, setWidget() {} } as never });

    await session.prompt("one");
    const before = bodies.at(-1)!.tools!.map((t) => t.function.name);
    expect(before.length).toBeGreaterThan(0);
    expect(JSON.stringify(bodies.at(-1)!.messages)).not.toContain(TOOLS_OFF_PROMPT);

    await session.prompt("/private-tools off");
    expect(notices).toContain(TOOLS_OFF_NOTICE);
    api.setActiveTools([...api.getActiveTools(), "user_tool"]);
    bodies.length = 0;
    callTool = true;
    await session.prompt("two");
    expect(ran).toBe(0);
    for (const body of bodies) {
      expect(body.tools ?? []).toEqual([]);
      expect(JSON.stringify(body.messages.filter((m) => m.role !== "user" && m.role !== "tool"))).toContain(TOOLS_OFF_PROMPT);
    }
    // Sent with the request only, never written into the chat.
    expect(JSON.stringify(sessionManager.getEntries())).not.toContain(TOOLS_OFF_PROMPT);
    expect(JSON.stringify(bodies.at(-1)!.messages.filter((m) => m.role === "tool"))).toContain(TOOLS_BLOCKED);

    await session.prompt("/private-tools on");
    expect(notices).toContain(TOOLS_ON_NOTICE);
    await session.prompt("three");
    expect(JSON.stringify(bodies.at(-1)!.messages)).not.toContain(TOOLS_OFF_PROMPT);
    expect(bodies.at(-1)!.tools!.map((t) => t.function.name)).toEqual(expect.arrayContaining(before));
  });
});

describe("the setting is per chat", () => {
  async function start(state: { off: boolean }, entries: unknown[]) {
    const handlers: Record<string, (e: unknown, ctx: unknown) => unknown> = {};
    let command!: (args: string, ctx: unknown) => Promise<void>;
    const notices: string[] = [];
    (createToolsOffExtension(state) as { factory: (pi: never) => void }).factory({
      on: (n: string, h: (e: unknown, ctx: unknown) => unknown) => { handlers[n] = h; },
      appendEntry: (customType: string, data: unknown) => void entries.push({ type: "custom", customType, data }),
      registerCommand: (_n: string, def: { handler: typeof command }) => { command = def.handler; },
    } as never);
    const ctx = { sessionManager: { getEntries: () => entries }, ui: { notify: (m: string) => notices.push(m) } };
    await handlers["session_start"]!({}, ctx);
    return { handlers, notices, run: (a: string) => command(a, ctx) };
  }

  test("resume keeps off; a new chat is on", async () => {
    const state = { off: false };
    const saved: unknown[] = [{ type: "custom", customType: TOOLS_OFF_ENTRY, data: { off: true } }];
    const resumed = await start(state, saved);
    expect(state.off).toBe(true);
    await resumed.run("");
    expect(resumed.notices).toEqual([TOOLS_OFF_NOTICE]);
    const fresh = await start(state, []);
    expect(state.off).toBe(false);
    await fresh.run("");
    expect(fresh.notices).toEqual([TOOLS_ON_STATUS]);
  });

  test("a subagent obeys the lead's switch, at the next call", () => {
    const state = { off: false };
    const handlers: Record<string, (e: unknown) => unknown> = {};
    (createSubagentToolsOffExtension(state) as { factory: (pi: never) => void }).factory({
      on: (n: string, h: (e: unknown) => unknown) => { handlers[n] = h; },
    } as never);
    expect(handlers["tool_call"]!({ toolName: "bash" })).toBeUndefined();
    state.off = true;
    expect(handlers["tool_call"]!({ toolName: "bash" })).toEqual({ block: true, reason: TOOLS_BLOCKED });
  });
});

describe("the model is told tools are off", () => {
  test("a subagent gets the line while off, and not once tools are on", () => {
    const state = { off: true };
    let handler!: (e: { systemPrompt: string }) => unknown;
    (createToolsOffPromptExtension(state) as { factory: (pi: never) => void }).factory({
      on: (_n: string, h: typeof handler) => { handler = h; },
    } as never);
    expect(handler({ systemPrompt: "base" })).toEqual({ systemPrompt: `base\n\n${TOOLS_OFF_PROMPT}` });
    state.off = false;
    expect(handler({ systemPrompt: "base" })).toBeUndefined();

    const { subagentExtensionsFor } = buildRuntimeOptions({ baseUrl: "http://127.0.0.1:1", jwt: "t", agentDir: tmp("tools-off-sub-"), models: [{ id: "particle", name: "Particle" }] }, "sid");
    // Last, so it appends to whatever the earlier extensions wrote.
    expect((subagentExtensionsFor("sid~sub-1").at(-1) as { name?: string }).name).toBe("free-pi-tools-off-prompt");
  });
});

test("a call approved after tools were turned off is still refused", () => {
  // The last tool_call handler: a Telegram approval can wait in an earlier one while the user turns tools off.
  const state = { off: false };
  const handlers: Record<string, (e: unknown) => unknown> = {};
  (createToolsOffPromptExtension(state) as { factory: (pi: never) => void }).factory({ on: (n: string, h: (e: unknown) => unknown) => { handlers[n] = h; } } as never);
  expect(handlers["tool_call"]!({ toolName: "bash" })).toBeUndefined();
  state.off = true;
  expect(handlers["tool_call"]!({ toolName: "bash" })).toEqual({ block: true, reason: TOOLS_BLOCKED });
});

describe("withoutToolDefinitions", () => {
  test("removes definitions everywhere a provider carries them", () => {
    const out = withoutToolDefinitions({
      model: "m",
      tools: [{ name: "a" }],
      tool_choice: "auto",
      messages: [{ role: "system", tools: [{ name: "b" }] }, { role: "system", content: [{ type: "tool_addition" }] }, { role: "user", content: "hi" }],
      input: [{ type: "additional_tools", tools: [{ name: "c" }] }, { type: "tool_search_output", tools: [{ name: "d" }] }],
      config: { tools: [{ name: "e" }], temperature: 1 },
    });
    expect(out).toEqual({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      input: [{ type: "tool_search_output", tools: [] }],
      config: { temperature: 1 },
    });
  });

  test("keeps an empty tools list when the history has tool calls", () => {
    const messages = [{ role: "tool", content: "x" }];
    expect(withoutToolDefinitions({ tools: [{ name: "a" }], messages })).toEqual({ tools: [], messages });
  });
});
