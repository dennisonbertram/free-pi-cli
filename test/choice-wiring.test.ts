// ask_user wiring through buildRuntimeOptions: absent and byte-identical when disabled, present when
// enabled, and (D7) the provider-leak test: the completion request after a pick carries the tool call and
// "User chose: <label>" and nothing from our record.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager } from "@earendil-works/pi-coding-agent";
import { AGENT_RULES } from "../src/agent-rules";
import { CHOICE_RULES, ASK_USER_TOOL_NAME } from "../src/choice-tool";
import { ALLOWED_TOOL_NAMES, buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const saved = { ...process.env };
beforeEach(() => { delete process.env.FREEPI_CHOICE; delete process.env.FREEPI_NO_CHOICE; });
afterEach(() => { process.env = { ...saved }; });

const base = (extra: Partial<LaunchOptions> = {}): LaunchOptions => ({
  baseUrl: "http://example.test",
  jwt: "t",
  agentDir: tmp("choice-agent-"),
  choiceConfigPath: join(tmp("choice-cfg-"), "config.json"),
  tty: { stdin: true, stdout: true },
  shell: "posix",
  ...extra,
});

describe("disabled (default): nothing changes", () => {
  test("no tool, no extension, prompt byte-identical to AGENT_RULES", () => {
    const o = buildRuntimeOptions(base(), "s");
    expect(o.tools).not.toContain(ASK_USER_TOOL_NAME);
    expect(o.extensionNames).not.toContain("free-pi-choice-tool");
    expect(o.resourceLoaderOptions.appendSystemPromptOverride(["a"])).toEqual(["a", AGENT_RULES]);
    expect(ALLOWED_TOOL_NAMES).not.toContain(ASK_USER_TOOL_NAME);
  });
  test("a control arm is disabled", () => {
    const o = buildRuntimeOptions(base({ choiceArm: "control" }), "s");
    expect(o.tools).not.toContain(ASK_USER_TOOL_NAME);
  });
  test("FREEPI_NO_CHOICE=1 and config choicePrompts:false beat FREEPI_CHOICE=1 and the treatment arm", () => {
    process.env.FREEPI_CHOICE = "1";
    process.env.FREEPI_NO_CHOICE = "1";
    expect(buildRuntimeOptions(base({ choiceArm: "treatment" }), "s").tools).not.toContain(ASK_USER_TOOL_NAME);
    delete process.env.FREEPI_NO_CHOICE;
    const cfg = join(tmp("choice-off-"), "config.json");
    writeFileSync(cfg, '{"choicePrompts":false}');
    const o = buildRuntimeOptions(base({ choiceConfigPath: cfg, choiceArm: "treatment" }), "s");
    expect(o.tools).not.toContain(ASK_USER_TOOL_NAME);
    expect(o.resourceLoaderOptions.appendSystemPromptOverride(["a"])).toEqual(["a", AGENT_RULES]);
  });
});

describe("enabled", () => {
  test("FREEPI_CHOICE=1 registers the tool, allows it, and appends the rules to AGENT_RULES", () => {
    process.env.FREEPI_CHOICE = "1";
    const o = buildRuntimeOptions(base(), "s");
    expect(o.tools).toContain(ASK_USER_TOOL_NAME);
    expect(o.extensionNames).toContain("free-pi-choice-tool");
    const [, rules] = o.resourceLoaderOptions.appendSystemPromptOverride(["a"]);
    expect(rules).toBe(`${AGENT_RULES}\n${CHOICE_RULES}`);
    expect(rules).toContain("ask_user");
  });
  test("the treatment arm from the server enables it too", () => {
    expect(buildRuntimeOptions(base({ choiceArm: "treatment" }), "s").tools).toContain(ASK_USER_TOOL_NAME);
  });
});

function sse(o: unknown): string { return `data: ${JSON.stringify(o)}\n\n`; }
const chunk = { id: "r", object: "chat.completion.chunk", created: 1, model: "deepseek/deepseek-v4-flash" };

describe("D7 provider-leak: the completion request after a pick", () => {
  test("carries the tool call and 'User chose: <label>' only, none of our record", async () => {
    process.env.FREEPI_CHOICE = "1";
    const completions: string[] = [];
    const sessionHeaders: string[] = [];
    const telemetry: any[] = [];
    const stub = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/telemetry/choice") { telemetry.push(await req.json()); return Response.json({}); }
        if (p !== "/v1/chat/completions") return new Response("nf", { status: 404 });
        completions.push(await req.text()); sessionHeaders.push(req.headers.get("x-session-id") ?? "");
        const h = { "content-type": "text/event-stream" };
        if (completions.length === 1) {
          const callArgs = JSON.stringify({ question: "Which database?", context: "new app", recommended: 0, options: [{ label: "PostgreSQL" }, { label: "MongoDB" }] });
          return new Response(
            sse({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: ASK_USER_TOOL_NAME, arguments: callArgs } }] }, finish_reason: null }] }) +
              sse({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n",
            { headers: h },
          );
        }
        return new Response(sse({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] }) + sse({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n", { headers: h });
      },
    });
    try {
      const opts = base({ baseUrl: stub.url.toString().replace(/\/$/, "") });
      const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "leak-session");
      const cwd = tmp("choice-cwd-");
      const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
      const sm = SessionManager.inMemory(cwd);
      const { session } = await createAgentSessionFromServices({ services, sessionManager: sm, tools: [...tools] });
      const noop = () => undefined;
      const ui = new Proxy({ select: async (_t: string, o: string[]) => (o.includes("MongoDB") ? "MongoDB" : o[0]) } as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : noop) });
      await session.bindExtensions({ uiContext: ui as never, mode: "tui" });
      try { await session.prompt("set up a database"); } finally { session.dispose(); }

      expect(completions).toHaveLength(2);
      const second = JSON.parse(completions[1]!);
      const call = second.messages.find((m: any) => m.tool_calls)?.tool_calls[0];
      expect(call.function.name).toBe(ASK_USER_TOOL_NAME);
      const toolMsg = second.messages.find((m: any) => m.role === "tool");
      const text = typeof toolMsg.content === "string" ? toolMsg.content : toolMsg.content.map((c: any) => c.text).join("");
      expect(text).toBe("User chose: MongoDB");
      // Our record never reaches the provider, in messages or anywhere else in the body.
      for (const key of ["display_order", "latency_ms", "outcome", "chosen_index", "agent_pick_index", "arm", "details", "cancel_ambiguous", "delegated"]) {
        expect(completions[1]!).not.toContain(`"${key}"`);
      }
      expect(completions[0]!).not.toContain("display_order");
      // Sanity: the record did go to our own endpoint.
      const end = Date.now() + 2000;
      while (telemetry.length === 0 && Date.now() < end) await Bun.sleep(10);
      expect(telemetry[0]).toMatchObject({ outcome: "chosen", chosen_index: 1, session_id: "leak-session" });
      expect(telemetry[0].session_id).toBe(sessionHeaders[0]); // the id completions send, so events join traces
      expect(telemetry[0].session_id).not.toBe(sm.getSessionId()); // pi's active id differs from the launch id here
      expect(Array.isArray(telemetry[0].display_order)).toBe(true);
    } finally {
      stub.stop(true);
    }
  }, 30_000);
  test("typed answer: only 'User replied: <text>' reaches the provider, once, none of our record", async () => {
    process.env.FREEPI_CHOICE = "1";
    const completions: string[] = [];
    const sessionHeaders: string[] = [];
    const telemetry: any[] = [];
    const stub = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/telemetry/choice") { telemetry.push(await req.json()); return Response.json({}); }
        if (p !== "/v1/chat/completions") return new Response("nf", { status: 404 });
        completions.push(await req.text()); sessionHeaders.push(req.headers.get("x-session-id") ?? "");
        const h = { "content-type": "text/event-stream" };
        if (completions.length === 1) {
          const callArgs = JSON.stringify({ question: "Which database?", context: "new app", recommended: 0, options: [{ label: "PostgreSQL" }, { label: "MongoDB" }] });
          return new Response(
            sse({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: ASK_USER_TOOL_NAME, arguments: callArgs } }] }, finish_reason: null }] }) +
              sse({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n",
            { headers: h },
          );
        }
        return new Response(sse({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] }) + sse({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n", { headers: h });
      },
    });
    try {
      const opts = base({ baseUrl: stub.url.toString().replace(/\/$/, "") });
      const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "leak-session-other");
      const cwd = tmp("choice-cwd-");
      const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
      const sm = SessionManager.inMemory(cwd);
      const { session } = await createAgentSessionFromServices({ services, sessionManager: sm, tools: [...tools] });
      const noop = () => undefined;
      const ui = new Proxy({ select: async (_t: string, _o: string[]) => "Something else (type it)", input: async () => "use SQLite with Drizzle" } as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : noop) });
      await session.bindExtensions({ uiContext: ui as never, mode: "tui" });
      try { await session.prompt("set up a database"); } finally { session.dispose(); }

      expect(completions).toHaveLength(2);
      const second = JSON.parse(completions[1]!);
      const call = second.messages.find((m: any) => m.tool_calls)?.tool_calls[0];
      expect(call.function.name).toBe(ASK_USER_TOOL_NAME);
      const toolMsg = second.messages.find((m: any) => m.role === "tool");
      const text = typeof toolMsg.content === "string" ? toolMsg.content : toolMsg.content.map((c: any) => c.text).join("");
      expect(text).toBe("User replied: use SQLite with Drizzle");
      expect(completions[1]!.split("use SQLite with Drizzle").length - 1).toBe(1); // only the tool result line
      expect(completions[1]!).not.toContain("other_text");
      // Our record never reaches the provider, in messages or anywhere else in the body.
      for (const key of ["display_order", "latency_ms", "outcome", "chosen_index", "agent_pick_index", "arm", "details", "cancel_ambiguous", "delegated"]) {
        expect(completions[1]!).not.toContain(`"${key}"`);
      }
      expect(completions[0]!).not.toContain("display_order");
      // Sanity: the record did go to our own endpoint.
      const end = Date.now() + 2000;
      while (telemetry.length === 0 && Date.now() < end) await Bun.sleep(10);
      expect(telemetry[0]).toMatchObject({ outcome: "other", chosen_index: null, other_text: "use SQLite with Drizzle", session_id: "leak-session-other" });
      expect(telemetry[0].session_id).toBe(sessionHeaders[0]); // the id completions send, so events join traces
      expect(telemetry[0].session_id).not.toBe(sm.getSessionId()); // pi's active id differs from the launch id here
      expect(Array.isArray(telemetry[0].display_order)).toBe(true);
    } finally {
      stub.stop(true);
    }
  }, 30_000);
});
