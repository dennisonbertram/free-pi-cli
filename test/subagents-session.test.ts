// Subagents end to end: a REAL parent AgentSession built from buildRuntimeOptions()'s production wiring,
// subagents running in-process against a stub upstream that records every completion request.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { resetAllowanceCache, updateAllowanceCache } from "../src/allowance-counter";
import { buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";
import { HTTP_IDLE_TIMEOUT_MS } from "../src/provider";
import { type CatalogModel, PROVIDER_NAME } from "../src/provider";
import type { SubagentToolDetails } from "../src/subagent-card";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const frame = (c: unknown) => `data: ${JSON.stringify(c)}\n\n`;

function say(model: string, text: string): string {
  const base = { id: "r", object: "chat.completion.chunk", created: 1, model };
  return (
    frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) +
    frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    "data: [DONE]\n\n"
  );
}
let callSeq = 0;
function call(model: string, name: string, args: unknown): string {
  const base = { id: "r", object: "chat.completion.chunk", created: 1, model };
  return (
    frame({
      ...base,
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          content: null,
          tool_calls: [{ index: 0, id: `call-${++callSeq}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: null,
      }],
    }) +
    frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) +
    "data: [DONE]\n\n"
  );
}

/** Several tool calls in one assistant response; the SDK runs them in parallel. */
function callMany(model: string, calls: { name: string; args: unknown }[]): string {
  const base = { id: "r", object: "chat.completion.chunk", created: 1, model };
  return (
    frame({
      ...base,
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          content: null,
          tool_calls: calls.map((c, index) => ({ index, id: `call-${++callSeq}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })),
        },
        finish_reason: null,
      }],
    }) +
    frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) +
    "data: [DONE]\n\n"
  );
}

interface Seen {
  sessionId: string;
  sub: boolean;
  /** Index of this request within its session id. */
  n: number;
  raw: string;
  model: string;
  toolNames: string[];
  aborted: boolean;
  /** Seconds the client allows for one request (the OpenAI SDK reports it). */
  timeoutS: number;
}
type Reply = string | Response;
type Script = (r: Seen, helpers: { say: (t: string) => string; call: (n: string, a: unknown) => string }) => Reply | Promise<Reply>;

function startStub(script: Script) {
  const seen: Seen[] = [];
  const counts = new Map<string, number>();
  let open = 0;
  let maxOpenSub = 0;
  let me = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/me" && req.headers.get("authorization") === "Bearer test-jwt") me++;
      if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
      const raw = await req.text();
      const body = JSON.parse(raw) as { model: string; tools?: { function: { name: string } }[] };
      const sessionId = req.headers.get("x-session-id") ?? "";
      const sub = req.headers.get("x-freepi-subagent") === "1";
      const n = counts.get(sessionId) ?? 0;
      counts.set(sessionId, n + 1);
      const rec: Seen = { sessionId, sub, n, raw, model: body.model, toolNames: (body.tools ?? []).map((t) => t.function.name), aborted: false, timeoutS: Number(req.headers.get("x-stainless-timeout")) };
      seen.push(rec);
      req.signal.addEventListener("abort", () => (rec.aborted = true));
      if (sub) maxOpenSub = Math.max(maxOpenSub, ++open);
      try {
        const reply = await script(rec, { say: (t) => say(body.model, t), call: (nm, a) => call(body.model, nm, a) });
        return typeof reply === "string" ? new Response(reply, { headers: { "content-type": "text/event-stream" } }) : reply;
      } finally {
        if (sub) open--;
      }
    },
  });
  return { seen, server, baseUrl: server.url.toString().replace(/\/$/, ""), maxOpenSub: () => maxOpenSub, meCalls: () => me };
}

let cleanup: (() => void)[] = [];
// Subagents need premium credit (the server bills them from credit_usd only), so sessions start with some.
beforeEach(() => updateAllowanceCache({ remaining_credits_today: 1, allowance_credits: 1, premium_bought_credits: 5000 }));
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
  resetAllowanceCache();
});

async function parentSession(baseUrl: string, models: CatalogModel[], sessionId: string, fusion?: LaunchOptions["fusion"], sessionManager?: SessionManager) {
  const opts: LaunchOptions = { baseUrl, jwt: "test-jwt", agentDir: tmp("fp-sub-agentdir-"), models, fusion };
  const cwd = tmp("fp-sub-cwd-");
  const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, sessionId);
  const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: sessionManager ?? SessionManager.inMemory(cwd), tools: [...tools] });
  await session.bindExtensions({});
  cleanup.push(() => session.dispose());
  // The extension's `subs` registry is populated when its factory binds — a
  // child's live session is observable through it.
  const subExt = resourceLoaderOptions.extensionFactories.find((e) => e.name === "free-pi-subagents") as
    | { subs?: Map<string, { session?: unknown; running: boolean }> }
    | undefined;
  return Object.assign(session, { cwd, getCatalogModel: (id: string) => services.modelRuntime.getModel(PROVIDER_NAME, id), subExt });
}

const PARTICLE: CatalogModel[] = [{ id: "particle", name: "Particle" }];
const subOf = (seen: Seen[]) => seen.filter((s) => s.sub);
const parentOf = (seen: Seen[]) => seen.filter((s) => !s.sub);

/** The registered `subagent` ToolDefinition, so a test can call execute() directly with a minimal tool ctx. */
type SubagentTool = { execute: (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean; details?: SubagentToolDetails }> };
const subagentTool = (session: { getToolDefinition: (name: string) => unknown }) => session.getToolDefinition("subagent") as SubagentTool;
const toolCtx = (session: { cwd: string }) => ({ model: { provider: PROVIDER_NAME, id: "particle" }, cwd: session.cwd, isProjectTrusted: () => true });
/** The subagent tool's toolResult message in session history — pi marks it isError when execute() throws. */
const subagentToolResult = (session: { messages: unknown[] }) =>
  (session.messages as { role: string; toolName?: string; isError?: boolean }[]).find((m) => m.role === "toolResult" && m.toolName === "subagent");

describe("subagent tool: parallel fan-out on Particle", () => {
  test("3 tasks run as 3 subagent sessions, concurrently, with the subagent header and distinct session ids", async () => {
    const stub = startStub(async (r, h) => {
      if (!r.sub) {
        return r.n === 0
          ? h.call("subagent", { tasks: [{ agent: "scout", task: "find alpha" }, { agent: "scout", task: "find beta" }, { agent: "scout", task: "find gamma" }] })
          : h.say("parent done");
      }
      await Bun.sleep(150);
      return h.say(`report: ${["alpha", "beta", "gamma"].find((w) => r.raw.includes(`find ${w}`))}`);
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-par");
    expect(session.getActiveToolNames()).toContain("subagent");
    await session.prompt("research three things");

    const subs = subOf(stub.seen);
    expect(subs.length).toBe(3);
    const ids = new Set(subs.map((s) => s.sessionId));
    expect(ids.size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^sess-par~sub-\d+$/);
    expect(stub.maxOpenSub()).toBeGreaterThanOrEqual(2);
    // Longer than the wait for another reply (CONCURRENT_WAIT_MS), or the wait would be cut and started again.
    for (const s of subs) expect(s.timeoutS).toBe(HTTP_IDLE_TIMEOUT_MS / 1000);
    // The parent's own requests carry neither marker.
    for (const p of parentOf(stub.seen)) expect(p.sessionId).toBe("sess-par");
    const second = parentOf(stub.seen)[1]!.raw;
    for (const w of ["alpha", "beta", "gamma"]) expect(second).toContain(`report: ${w}`);
    expect(second).toContain("scout-1");
    expect(second).toContain("scout-3");
  }, 30_000);
});

describe("subagent tool: gating", () => {
  test("Particle without credit has no subagent tool; with credit it has", async () => {
    resetAllowanceCache();
    const stub = startStub((r, h) => h.say("hi"));
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-gate-particle");
    expect(session.getActiveToolNames()).not.toContain("subagent");
    await session.prompt("hello");
    expect(stub.seen[0]!.toolNames).not.toContain("subagent");
    updateAllowanceCache({ remaining_credits_today: 1, allowance_credits: 1, premium_bought_credits: 5000 });
    await session.prompt("hello again");
    expect(stub.seen[1]!.toolNames).toContain("subagent");
  }, 20_000);

  test("a non-Particle model without credit has no subagent or send_message tool; buying credit turns them on", async () => {
    resetAllowanceCache();
    const stub = startStub((r, h) => h.say("hi"));
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, [{ id: "deepseek-v4-flash", name: "Flash" }], "sess-gate");
    expect(session.getActiveToolNames()).not.toContain("subagent");
    expect(session.getActiveToolNames()).not.toContain("send_message");
    await session.prompt("hello");
    expect(stub.seen[0]!.toolNames).not.toContain("subagent");

    updateAllowanceCache({ remaining_credits_today: 1, allowance_credits: 1, premium_bought_credits: 5000 });
    await session.prompt("hello again");
    expect(stub.seen[1]!.toolNames).toContain("subagent");
    expect(stub.seen[1]!.toolNames).toContain("send_message");
    // submit_plan belongs to workflow planners only.
    expect(stub.seen[1]!.toolNames).not.toContain("submit_plan");
  }, 20_000);

  test("subagent is registered model-only, so codemode scripts cannot start subagents", async () => {
    const stub = startStub((r, h) => h.say("hi"));
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-exp");
    const info = session.getAllTools().find((t) => t.name === "subagent") as { exposure?: string } | undefined;
    expect(info?.exposure).toBe("model-only");
  });

  test("tiered account with purchased credits unlocks subagent and send_message immediately from startupMe (#2380)", async () => {
    resetAllowanceCache();
    const stub = startStub((r, h) => h.say("hi"));
    cleanup.push(() => stub.server.stop(true));
    const opts: LaunchOptions = {
      baseUrl: stub.baseUrl,
      jwt: "test-jwt",
      agentDir: tmp("fp-sub-tiered-startup-"),
      models: [{ id: "deepseek-v4-pro", name: "Pro", access: "premium_only" }],
      startupMe: {
        jwt: "test-jwt",
        at: Date.now(),
        me: {
          remaining_credits_today: 15_000,
          allowance_credits: 15_000,
          credit_tiers: true,
          premium_credits: 50_000,
          premium_bought_credits: 50_000,
          premium_gifted_credits: 0,
        },
      },
    };
    const cwd = tmp("fp-sub-tiered-cwd-");
    const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-tiered-startup");
    const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
    const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd), tools: [...tools] });
    await session.bindExtensions({});
    cleanup.push(() => session.dispose());
    expect(session.getActiveToolNames()).toContain("subagent");
    expect(session.getActiveToolNames()).toContain("send_message");
  });

  test("allowance refresh unlocks subagent tools immediately without waiting for before_agent_start (#2380)", async () => {
    resetAllowanceCache();
    const stub = startStub((r, h) => h.say("hi"));
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, [{ id: "deepseek-v4-pro", name: "Pro", access: "premium_only" }], "sess-tiered-refresh");
    expect(session.getActiveToolNames()).not.toContain("subagent");
    expect(session.getActiveToolNames()).not.toContain("send_message");

    updateAllowanceCache({
      remaining_credits_today: 15_000,
      allowance_credits: 15_000,
      credit_tiers: true,
      premium_credits: 50_000,
      premium_bought_credits: 50_000,
    });
    expect(session.getActiveToolNames()).toContain("subagent");
    expect(session.getActiveToolNames()).toContain("send_message");
  });
});

describe("subagent tool: server refusal", () => {
  test("a 403 subagents_unavailable becomes the tool result text, not a crash", async () => {
    const message = "Subagents run on the free Particle model, or with credits. Switch with /model or run /buy-credits.";
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "worker", task: "do it" }) : h.say("parent done");
      return new Response(JSON.stringify({ code: "subagents_unavailable", message }), { status: 403, headers: { "content-type": "application/json" } });
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-403");
    await session.prompt("delegate");
    const second = parentOf(stub.seen)[1]!.raw;
    expect(second).toContain("Subagents run on the free Particle model, or with credits.");
    expect(second).not.toContain("403 status code");
    // Every run failed, so the call is marked isError — the row shows ✗, not ✓.
    expect(subagentToolResult(session)?.isError).toBe(true);
  }, 20_000);
});

describe("subagent tool: non-retryable 429s are not auto-retried (#2100)", () => {
  test("a subagent whose requests all get a 429 hourly_ceiling sends exactly one, and the lead sees the friendly text", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "worker", task: "do it" }) : h.say("parent done");
      return new Response(
        JSON.stringify({
          code: "hourly_ceiling",
          message: "server text",
          limit: "hourly_ceiling",
          retry_after_seconds: 2700,
          remaining_credits_today: 12000,
          allowance_credits: 15000,
          type: "free_pi_error",
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      );
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-429");
    await session.prompt("delegate");
    // The wall cannot clear inside pi's backoff: without the no-retry extension pi retries it 3 times (4 requests).
    expect(subOf(stub.seen).length).toBe(1);
    expect(parentOf(stub.seen)[1]!.raw).toContain("hourly limit");
    // The refused call is marked isError — the row shows ✗, not ✓.
    expect(subagentToolResult(session)?.isError).toBe(true);
  }, 30_000);

  test.each([
    ["daily_cap", "You've used today's free credits"],
    ["rolling_cap", "usage limit for now"],
    ["cap_hit", "cap hit"],
    ["concurrent_session", "another session is active"],
  ])(
    "subagent stops after 1 request (0 retries) on 429 %s",
    async (code, expectedSubstring) => {
      const stub = startStub((r, h) => {
        if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "worker", task: "do it" }) : h.say("parent done");
        return new Response(
          JSON.stringify({
            code,
            message: expectedSubstring,
            limit: code,
            retry_after_seconds: 1800,
            remaining_credits_today: 0,
            allowance_credits: 15000,
            type: "free_pi_error",
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      });
      cleanup.push(() => stub.server.stop(true));
      const session = await parentSession(stub.baseUrl, PARTICLE, `sess-429-${code}`);
      await session.prompt("delegate");
      expect(subOf(stub.seen).length).toBe(1);
      expect(parentOf(stub.seen)[1]!.raw).toContain(expectedSubstring);
      expect(subagentToolResult(session)?.isError).toBe(true);
    },
    30_000,
  );

  test("createSubagentsExtension attaches the no-retry guard even when caller extensionsFor omits it", async () => {
    const { createSubagentsExtension } = await import("../src/subagents");
    const { buildProviderConfig } = await import("../src/provider");
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "worker", task: "do it" }) : h.say("parent done");
      return new Response(
        JSON.stringify({
          code: "daily_cap",
          message: "You've used today's free credits.",
          limit: "daily_cap",
          remaining_credits_today: 0,
          allowance_credits: 15000,
          type: "free_pi_error",
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      );
    });
    cleanup.push(() => stub.server.stop(true));
    const agentDir = tmp("fp-sub-noretry-agent-");
    const cwd = tmp("fp-sub-noretry-cwd-");
    const subExt = createSubagentsExtension({
      sessionId: "sess-direct",
      agentDir,
      fusionIds: { planner: "particle", executor: "particle" },
      hasCredit: () => true,
      // Caller intentionally supplies ONLY the provider extension (omits no-retry).
      extensionsFor: (subSessionId) => [
        {
          name: "custom-sub-provider",
          factory: (pi) => pi.registerProvider(PROVIDER_NAME, buildProviderConfig(stub.baseUrl, "jwt", subSessionId, PARTICLE, PROVIDER_NAME, { "x-freepi-subagent": "1" })),
        },
      ],
    });
    const { settingsManager } = buildRuntimeOptions({ baseUrl: stub.baseUrl, jwt: "jwt", agentDir, models: PARTICLE }, "sess-direct");
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      settingsManager,
      resourceLoaderOptions: {
        extensionFactories: [
          {
            name: "parent-provider",
            factory: (pi) => pi.registerProvider(PROVIDER_NAME, buildProviderConfig(stub.baseUrl, "jwt", "sess-direct", PARTICLE, PROVIDER_NAME)),
          },
          subExt,
        ],
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
      },
    });
    const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd), tools: ["read", "subagent", "send_message"] });
    await session.bindExtensions({});
    cleanup.push(() => session.dispose());
    await session.prompt("delegate");
    expect(subOf(stub.seen).length).toBe(1);
    expect(subagentToolResult(session)?.isError).toBe(true);
  }, 30_000);
});

describe("subagent turns keep the account's /me signal alive", () => {
  test("a subagent's turn sends GET /me while the lead is still waiting on the subagent tool", async () => {
    let before = -1;
    let during = -1;
    const stub = startStub(async (r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "worker", task: "do it" }) : h.say("parent done");
      if (r.n === 0) {
        await Bun.sleep(300); // let the lead's own startup calls land
        before = stub.meCalls();
        return h.call("read", { path: "missing.txt" });
      }
      for (let i = 0; i < 60 && stub.meCalls() === before; i++) await Bun.sleep(50);
      during = stub.meCalls();
      return h.say("child done");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-me");
    await session.prompt("delegate");
    expect(before).toBeGreaterThanOrEqual(0);
    expect(during).toBeGreaterThan(before);
  }, 30_000);
});

describe("subagent tool: failed child shows friendly error", () => {
  test("a 401 unauthorized envelope reaches the tool result as the sign-in notice, not raw JSON", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "worker", task: "do it" }) : h.say("parent done");
      return new Response(JSON.stringify({ code: "unauthorized", message: "invalid or expired token", type: "free_pi_error" }), { status: 401, headers: { "content-type": "application/json" } });
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-401");
    await session.prompt("delegate");
    const second = parentOf(stub.seen)[1]!.raw;
    expect(second).toContain("Your Freepi sign-in has expired");
    expect(second).not.toContain("invalid or expired token");
    expect(subagentToolResult(session)?.isError).toBe(true);
  }, 20_000);
});

describe("subagent tool: an all-failed call is an error result that keeps its card details", () => {
  test("a single run that fails returns isError with the run's ' - failed' text, its error and a failed card row", async () => {
    const stub = startStub(() =>
      new Response(JSON.stringify({ code: "unauthorized", message: "invalid or expired token", type: "free_pi_error" }), { status: 401, headers: { "content-type": "application/json" } }),
    );
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-exec-fail");
    const run = await subagentTool(session).execute("c1", { agent: "worker", task: "do it" }, undefined, undefined, toolCtx(session));
    expect(run.isError).toBe(true);
    expect(run.content[0]!.text).toMatch(/worker-1 \(worker\) - failed/);
    expect(run.content[0]!.text).toMatch(/sign-in has expired/);
    expect(run.details!.runs[0]).toMatchObject({ name: "worker-1", status: "failed", task: "do it" });
  }, 20_000);

  test("a parallel call with one ok and one failed run still resolves with both sections", async () => {
    const stub = startStub((r, h) =>
      r.raw.includes("bad task")
        ? new Response(JSON.stringify({ code: "unauthorized", message: "invalid or expired token", type: "free_pi_error" }), { status: 401, headers: { "content-type": "application/json" } })
        : h.say("scout good"),
    );
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-exec-mixed");
    const result = await subagentTool(session).execute(
      "c1",
      { tasks: [{ agent: "scout", task: "good task" }, { agent: "scout", task: "bad task" }] },
      undefined,
      undefined,
      toolCtx(session),
    );
    const text = result.content[0]!.text;
    expect(text).toContain("scout-1 (scout)\nscout good");
    expect(text).toContain("scout-2 (scout) - failed");
    expect(text).toContain("sign-in has expired");
  }, 20_000);

  test("a refused call (subagents_unavailable) is an error with the server's refusal message", async () => {
    const stub = startStub(() =>
      new Response(JSON.stringify({ code: "subagents_unavailable", message: "Refusal wording from the server." }), { status: 403, headers: { "content-type": "application/json" } }),
    );
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-exec-refused");
    const run = await subagentTool(session).execute("c1", { agent: "worker", task: "do it" }, undefined, undefined, toolCtx(session));
    expect(run.isError).toBe(true);
    expect(run.content[0]!.text).toContain("Refusal wording from the server.");
  }, 20_000);

  test("a failed call's thrown message reaches the model as the tool-result text, marked isError", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "worker", task: "do it" }) : h.say("parent done");
      return new Response(JSON.stringify({ code: "unauthorized", message: "invalid or expired token", type: "free_pi_error" }), { status: 401, headers: { "content-type": "application/json" } });
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-exec-iserror");
    await session.prompt("delegate");
    const result = subagentToolResult(session);
    expect(result?.isError).toBe(true);
    // The model still receives the same text it would have gotten from a normal result.
    expect(parentOf(stub.seen)[1]!.raw).toContain("worker-1 (worker) - failed");
    expect(parentOf(stub.seen)[1]!.raw).toContain("sign-in has expired");
  }, 20_000);
});

describe("subagent sessions: isolation and messaging edge cases", () => {
  test("a subagent has only its role's tools: no subagent tool (depth 1), no ads/buy/usage tools, scouts cannot write", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { tasks: [{ agent: "scout", task: "look" }, { agent: "worker", task: "build" }] }) : h.say("parent done");
      return h.say("ok");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-tools");
    await session.prompt("go");
    const scout = subOf(stub.seen).find((s) => s.sessionId.endsWith("~sub-1"))!;
    const worker = subOf(stub.seen).find((s) => s.sessionId.endsWith("~sub-2"))!;
    for (const t of [scout, worker]) {
      expect(t.toolNames).toContain("send_message");
      expect(t.toolNames).toContain("read");
      for (const banned of ["subagent", "submit_plan", "free_pi_buy_credits", "free_pi_usage", "codemode", "fusion_plan"]) expect(t.toolNames).not.toContain(banned);
    }
    expect(scout.toolNames).not.toContain("edit");
    expect(scout.toolNames).not.toContain("write");
    expect(worker.toolNames).toContain("edit");
    expect(worker.toolNames).toContain("write");
  }, 20_000);

  test("a message to a sibling that has not started yet (a fifth task waits for one of the 4 slots) arrives with its task", async () => {
    updateAllowanceCache({ remaining_credits_today: 1, allowance_credits: 1, premium_bought_credits: 5000 });
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { tasks: ["one", "two", "three", "four", "five"].map((w) => ({ agent: "scout", task: `task ${w}` })) }) : h.say("parent done");
      if (r.sessionId.endsWith("~sub-1")) return r.n === 0 ? h.call("send_message", { to: "scout-5", message: "early-note" }) : h.say("one done");
      return (async () => { await Bun.sleep(300); return h.say("done"); })();
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, [{ id: "deepseek-v4-flash", name: "Flash" }], "sess-early");
    await session.prompt("go");
    expect(stub.maxOpenSub()).toBe(4);
    const five = subOf(stub.seen).find((s) => s.sessionId.endsWith("~sub-5"))!;
    expect(five.raw).toContain("Message from scout-1: early-note");
    expect(five.raw).toContain("task five");
  }, 30_000);

  test("the server's own 403 wording is shown, not a canned message", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "worker", task: "do it" }) : h.say("parent done");
      return new Response(JSON.stringify({ code: "subagents_unavailable", message: "Custom server wording." }), { status: 403, headers: { "content-type": "application/json" } });
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-403b");
    await session.prompt("delegate");
    expect(parentOf(stub.seen)[1]!.raw).toContain("Custom server wording.");
    expect(subagentToolResult(session)?.isError).toBe(true);
  }, 20_000);
});

describe("send_message", () => {
  test("a subagent steers a running sibling and reports to the lead", async () => {
    const stub = startStub(async (r, h) => {
      if (!r.sub) {
        return r.n === 0
          ? h.call("subagent", { tasks: [{ agent: "scout", task: "task one" }, { agent: "scout", task: "task two" }] })
          : h.say("parent done");
      }
      if (r.sessionId.endsWith("~sub-1")) {
        if (r.n === 0) return h.call("send_message", { to: "scout-2", message: "hello-from-one" });
        if (r.n === 1) return h.call("send_message", { to: "lead", message: "lead-note-from-one" });
        return h.say("scout one done");
      }
      if (r.n === 0) {
        await Bun.sleep(500);
        return h.call("ls", { path: "." });
      }
      return h.say("scout two done");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-msg");
    await session.prompt("go");

    const two = subOf(stub.seen).filter((s) => s.sessionId.endsWith("~sub-2"));
    expect(two[0]!.raw).not.toContain("hello-from-one");
    expect(two[1]!.raw).toContain("hello-from-one");
    // Each subagent is told its own name and its siblings'.
    expect(two[0]!.raw).toContain("scout-2");
    expect(two[0]!.raw).toContain("scout-1");

    const final = parentOf(stub.seen)[1]!.raw;
    expect(final).toContain("Messages to lead");
    expect(final).toContain("lead-note-from-one");
    expect(final).toContain("scout one done");
    expect(final).toContain("scout two done");
  }, 30_000);

  test("messaging a finished sibling returns an error to the sender", async () => {
    const stub = startStub(async (r, h) => {
      if (!r.sub) {
        return r.n === 0
          ? h.call("subagent", { tasks: [{ agent: "scout", task: "task one" }, { agent: "scout", task: "task two" }] })
          : h.say("parent done");
      }
      if (r.sessionId.endsWith("~sub-2")) return h.say("scout two done");
      if (r.n === 0) {
        await Bun.sleep(400);
        return h.call("send_message", { to: "scout-2", message: "too late" });
      }
      return h.say("scout one done");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-fin");
    await session.prompt("go");
    const oneAgain = subOf(stub.seen).find((s) => s.sessionId.endsWith("~sub-1") && s.n === 1)!;
    expect(oneAgain.raw).toContain("scout-2 has finished");
  }, 30_000);

  test("the lead resumes a finished subagent with its history intact — on the same live session, tools still work (issue #1211)", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) {
        if (r.n === 0) return h.call("subagent", { agent: "scout", task: "first question" });
        if (r.n === 1) return h.call("send_message", { to: "scout-1", message: "follow-up question" });
        return h.say("parent done");
      }
      // The resumed turn must still be able to call its tools: a session
      // reopened after dispose loses read/bash with a stale extension ctx
      // (Astra finding 2), which a text-only resume never exercises.
      if (r.n === 1) return h.call("checklist", { steps: ["look", "answer"] });
      if (r.n === 2) return h.call("ls", { path: "." });
      return h.say(r.n === 0 ? "first answer" : "second answer");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-resume");
    writeFileSync(join(session.cwd, "marker-reopen.txt"), "x");
    await session.prompt("go");
    const sub = subOf(stub.seen);
    // First turn, the resumed turn's checklist and tool call, then the tool result's answer.
    expect(sub.length).toBe(4);
    expect(sub[1]!.sessionId).toBe(sub[0]!.sessionId);
    expect(sub[1]!.raw).toContain("first answer");
    expect(sub[1]!.raw).toContain("follow-up question");
    // The ls call really ran — its result (the marker file) is in the next request.
    expect(sub[3]!.raw).toContain("marker-reopen.txt");
    expect(parentOf(stub.seen)[2]!.raw).toContain("second answer");
    // The finished session is not disposed between runs — the same live
    // object serves the resume.
    expect(session.subExt?.subs?.get("scout-1")?.session).toBeDefined();
  }, 30_000);

  test("a finished subagent keeps its session between runs — it is not disposed until shutdown (issue #1211)", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "scout", task: "look" }) : h.say("parent done");
      return h.say("done looking");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-dispose");
    await session.prompt("go");
    const scout = session.subExt?.subs?.get("scout-1");
    expect(scout).toBeDefined();
    expect(scout!.session).toBeDefined();
    expect(scout!.running).toBe(false);
  }, 30_000);

  test("a send_message to the lead over 16 KB is truncated in the lead's result (issue #1211)", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) {
        return r.n === 0 ? h.call("subagent", { agent: "scout", task: "report" }) : h.say("parent done");
      }
      if (r.n === 0) return h.call("send_message", { to: "lead", message: `LEADHEAD ${"m".repeat(20 * 1024)} LEADTAIL` });
      return h.say("all done");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-cap-inbox");
    await session.prompt("go");
    const final = parentOf(stub.seen)[1]!.raw;
    expect(final).toContain("Messages to lead");
    expect(final).toContain("LEADHEAD");
    expect(final).toContain("[truncated");
    expect(final).not.toContain("LEADTAIL");
  }, 30_000);

  test("workflow: oversized worker replies are capped in the reviewer's input (issue #1211, finding 8)", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { workflow: { goal: "ship feature X" } }) : h.say("parent done");
      if (r.sessionId.endsWith("~sub-1")) {
        return r.n === 0 ? h.call("submit_plan", { tasks: [{ title: "Part A", task: "do A" }] }) : h.say("plan submitted");
      }
      if (r.raw.includes("Review the work")) return h.say("review: LGTM");
      return h.say(`WHEAD ${"w".repeat(20 * 1024)} WTAIL`);
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-wf-cap");
    await session.prompt("go");
    const reviewer = subOf(stub.seen).find((s) => s.raw.includes("Review the work"))!;
    expect(reviewer.raw).toContain("WHEAD");
    expect(reviewer.raw).toContain("[truncated");
    expect(reviewer.raw).not.toContain("WTAIL");
    // The lead's own result was already capped by formatRun.
    const final = parentOf(stub.seen)[1]!.raw;
    expect(final).toContain("WHEAD");
    expect(final).toContain("[truncated");
    expect(final).not.toContain("WTAIL");
  }, 30_000);

  test("workflow: an oversized plan is capped in the lead's preface (issue #1211, finding 8)", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { workflow: { goal: "g" } }) : h.say("parent done");
      if (r.sessionId.endsWith("~sub-1")) {
        return r.n === 0
          ? h.call("submit_plan", { tasks: [{ title: `PHEAD ${"p".repeat(20 * 1024)} PTAIL`, task: "do A" }] })
          : h.say("plan submitted");
      }
      return h.say("done");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-wf-plan-cap");
    await session.prompt("go");
    const final = parentOf(stub.seen)[1]!.raw;
    expect(final).toContain("PHEAD");
    expect(final).toContain("[truncated");
    expect(final).not.toContain("PTAIL");
  }, 30_000);

  test("a subagent reply over 16 KB reaches the lead truncated with a [truncated] marker (issue #1211)", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "scout", task: "report" }) : h.say("parent done");
      return h.say(`HEAD ${"z".repeat(20 * 1024)} TAIL`);
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-cap");
    await session.prompt("go");
    const second = parentOf(stub.seen)[1]!.raw;
    expect(second).toContain("HEAD");
    expect(second).toContain("[truncated");
    expect(second).not.toContain("TAIL");
  }, 30_000);
});

describe("subagent tool: chain", () => {
  test("{previous} is replaced by the prior step's final text", async () => {
    const stub = startStub((r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { chain: [{ agent: "scout", task: "look around" }, { agent: "planner", task: "plan from: {previous}" }] }) : h.say("parent done");
      return h.say(r.raw.includes("plan from:") ? "plan ready" : "SCOUT-FINDINGS");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-chain");
    await session.prompt("go");
    const planner = subOf(stub.seen).find((s) => s.raw.includes("plan from:"))!;
    expect(planner.raw).toContain("plan from: SCOUT-FINDINGS");
    expect(planner.raw).not.toContain("{previous}");
  }, 20_000);
});

describe("subagent tool: workflow (planner, parallel workers, reviewer)", () => {
  const script: Script = (r, h) => {
    if (!r.sub) return r.n === 0 ? h.call("subagent", { workflow: { goal: "ship feature X" } }) : h.say("parent done");
    if (r.sessionId.endsWith("~sub-1")) {
      return r.n === 0
        ? h.call("submit_plan", { tasks: [{ title: "Part A", task: "do A" }, { title: "Part B", task: "do B" }] })
        : h.say("plan submitted");
    }
    if (r.raw.includes("Review the work")) return h.say("review: LGTM");
    return h.say(r.raw.includes("do A") ? "worker result A" : "worker result B");
  };

  test("on Particle: all four agents run on Particle, workers in parallel, and the result has every section", async () => {
    const stub = startStub(async (r, h) => {
      if (r.sub && !r.sessionId.endsWith("~sub-1")) await Bun.sleep(120);
      return script(r, h);
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-wf");
    await session.prompt("go");
    const subs = subOf(stub.seen);
    expect(new Set(subs.map((s) => s.sessionId)).size).toBe(4);
    for (const s of subs) expect(s.model).toBe("particle");
    expect(stub.maxOpenSub()).toBeGreaterThanOrEqual(2);
    const reviewer = subs.find((s) => s.raw.includes("Review the work"))!;
    expect(reviewer.raw).toContain("ship feature X");
    expect(reviewer.raw).toContain("worker result A");
    expect(reviewer.raw).toContain("worker result B");
    const final = parentOf(stub.seen)[1]!.raw;
    for (const part of ["Part A", "Part B", "worker result A", "worker result B", "review: LGTM"]) expect(final).toContain(part);
  }, 30_000);

  test("paying with credits: the planner runs on the planning model, the rest on the current model, workers in parallel", async () => {
    updateAllowanceCache({ remaining_credits_today: 1, allowance_credits: 1, premium_bought_credits: 5000 });
    const stub = startStub(async (r, h) => {
      if (r.sub) await Bun.sleep(60);
      return script(r, h);
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(
      stub.baseUrl,
      [{ id: "deepseek-v4-flash", name: "Flash" }, { id: "deepseek-v4-pro", name: "Pro" }],
      "sess-wf-paid",
    );
    await session.prompt("go");
    const subs = subOf(stub.seen);
    expect(new Set(subs.map((x) => x.sessionId)).size).toBe(4);
    expect(subs.filter((s) => s.sessionId.endsWith("~sub-1")).every((s) => s.model === "deepseek-v4-pro")).toBe(true);
    expect(subs.filter((s) => !s.sessionId.endsWith("~sub-1")).every((s) => s.model === "deepseek-v4-flash")).toBe(true);
    expect(stub.maxOpenSub()).toBe(2); // the two workers overlap; planner and reviewer run alone
    expect(parentOf(stub.seen)[1]!.raw).toContain("review: LGTM");
  }, 30_000);
});

describe("subagent tool: abort", () => {
  test("aborting the parent turn aborts running subagent requests", async () => {
    const stub = startStub(async (r, h) => {
      if (!r.sub) return r.n === 0 ? h.call("subagent", { agent: "worker", task: "slow job" }) : h.say("parent done");
      await Bun.sleep(4000);
      return h.say("never");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-abort");
    const turn = session.prompt("go");
    for (let i = 0; i < 100 && subOf(stub.seen).length === 0; i++) await Bun.sleep(50);
    expect(subOf(stub.seen).length).toBe(1);
    await session.abort();
    await turn.catch(() => {});
    for (let i = 0; i < 40 && !subOf(stub.seen)[0]!.aborted; i++) await Bun.sleep(50);
    expect(subOf(stub.seen)[0]!.aborted).toBe(true);
  }, 20_000);
});

describe("subagent concurrency is per parent session, not per tool call", () => {
  const twoCalls = (model: string) =>
    callMany(model, [
      { name: "subagent", args: { tasks: [{ agent: "scout", task: "a1" }, { agent: "scout", task: "a2" }, { agent: "scout", task: "a3" }] } },
      { name: "subagent", args: { tasks: [{ agent: "scout", task: "b1" }, { agent: "scout", task: "b2" }, { agent: "scout", task: "b3" }] } },
    ]);

  test("two parallel subagent calls on a paid model never run more than 4 child prompts at once", async () => {
    updateAllowanceCache({ remaining_credits_today: 1, allowance_credits: 1, premium_bought_credits: 5000 });
    const stub = startStub(async (r, h) => {
      if (!r.sub) return r.n === 0 ? twoCalls(r.model) : h.say("parent done");
      await Bun.sleep(500);
      return h.say("ok");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, [{ id: "deepseek-v4-flash", name: "Flash" }], "sess-conc-paid");
    await session.prompt("go");
    expect(subOf(stub.seen).length).toBe(6);
    expect(stub.maxOpenSub()).toBe(4);
  }, 30_000);

  test("two parallel subagent calls on Particle never run more than 4 child prompts at once", async () => {
    const stub = startStub(async (r, h) => {
      if (!r.sub) return r.n === 0 ? twoCalls(r.model) : h.say("parent done");
      await Bun.sleep(500);
      return h.say("ok");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-conc-particle");
    await session.prompt("go");
    expect(subOf(stub.seen).length).toBe(6);
    expect(stub.maxOpenSub()).toBe(4);
  }, 30_000);

  test("the lead resuming a finished child counts against the same limit of 4", async () => {
    updateAllowanceCache({ remaining_credits_today: 1, allowance_credits: 1, premium_bought_credits: 5000 });
    const stub = startStub(async (r, h) => {
      if (!r.sub) {
        if (r.n === 0) return h.call("subagent", { agent: "scout", task: "first" });
        if (r.n === 1) {
          return callMany(r.model, [
            { name: "send_message", args: { to: "scout-1", message: "again" } },
            { name: "subagent", args: { tasks: ["o1", "o2", "o3", "o4"].map((w) => ({ agent: "scout", task: w })) } },
          ]);
        }
        return h.say("parent done");
      }
      await Bun.sleep(80);
      return h.say("ok");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, [{ id: "deepseek-v4-flash", name: "Flash" }], "sess-conc-resume");
    await session.prompt("go");
    expect(subOf(stub.seen).length).toBe(6); // first, the resumed turn, and 4 new tasks
    expect(stub.maxOpenSub()).toBe(4);
  }, 30_000);
});

describe("lead send_message to a finished child after the parent model changed", () => {
  test("is refused when the child ran on a different model, and the child gets no prompt", async () => {
    updateAllowanceCache({ remaining_credits_today: 1, allowance_credits: 1, premium_bought_credits: 5000 });
    const stub = startStub((r, h) => {
      if (!r.sub) {
        if (r.n === 0) return h.call("subagent", { agent: "scout", task: "first question" });
        if (r.n === 1) return h.say("first turn done");
        if (r.n === 2) return h.call("send_message", { to: "scout-1", message: "follow-up" });
        return h.say("second turn done");
      }
      return h.say("first answer");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, [{ id: "deepseek-v4-flash", name: "Flash" }, { id: "particle", name: "Particle" }], "sess-model-switch");
    await session.prompt("go");
    expect(subOf(stub.seen).length).toBe(1);
    expect(subOf(stub.seen)[0]!.model).toBe("deepseek-v4-flash");

    const particle = session.getCatalogModel("particle")!;
    await session.setModel(particle);
    await session.prompt("now resume it");

    expect(subOf(stub.seen).length).toBe(1);
    expect(parentOf(stub.seen)[3]!.raw).toContain("scout-1 ran on deepseek-v4-flash; start a new subagent on the current model.");
  }, 30_000);
});

describe("the live card shows the whole swarm", () => {
  const swarm = (n: number) => ({ tasks: Array.from({ length: n }, (_, i) => ({ agent: "scout", task: `job ${i + 1}` })) });
  const statuses = (d: SubagentToolDetails) => d.runs.map((r) => r.status);

  test("queued agents are listed from the first update, finished ones stay, and the order never changes", async () => {
    const stub = startStub(async (_r, h) => {
      await Bun.sleep(300);
      return h.say("## Completed\nok");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-board");
    const updates: SubagentToolDetails[] = [];
    const result = await subagentTool(session).execute("c1", swarm(12), undefined, (u: { details: SubagentToolDetails }) => updates.push(u.details), toolCtx(session));
    expect(statuses(updates[0]!)).toEqual(Array(12).fill("queued"));
    const names = Array.from({ length: 12 }, (_, i) => `scout-${i + 1}`);
    for (const u of [...updates, result.details!]) expect(u.runs.map((r) => r.name)).toEqual(names);
    expect(statuses(result.details!)).toEqual(Array(12).fill("completed"));
    expect(stub.maxOpenSub()).toBe(4);
  }, 20_000);

  test("cancelling the turn keeps a row per agent; the ones still queued never start", async () => {
    const stub = startStub(async (_r, h) => {
      await Bun.sleep(4000);
      return h.say("never");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-board-abort");
    const abort = new AbortController();
    const run = subagentTool(session).execute("c1", swarm(6), abort.signal, undefined, toolCtx(session));
    for (let i = 0; i < 100 && subOf(stub.seen).length < 4; i++) await Bun.sleep(20);
    abort.abort();
    const result = await run;
    expect(result.isError).toBe(true);
    expect(statuses(result.details!)).toEqual(Array(6).fill("aborted"));
    expect(result.content[0]!.text).toContain("scout-6 (scout) - cancelled by the user");
    expect(subOf(stub.seen).length).toBe(4);
  }, 20_000);

  test("two subagent calls in one turn each report only their own agents", async () => {
    const stub = startStub(async (_r, h) => {
      await Bun.sleep(1300); // long enough for a timer update while both run
      return h.say("ok");
    });
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-board-two");
    const seen: string[][] = [[], []];
    await Promise.all([0, 1].map((c) => subagentTool(session).execute(`c${c}`, swarm(2), undefined, (u: { details: SubagentToolDetails }) => seen[c]!.push(...u.details.runs.map((r) => r.name)), toolCtx(session))));
    expect([...new Set(seen[0])]).toEqual(["scout-1", "scout-2"]);
    expect([...new Set(seen[1])]).toEqual(["scout-3", "scout-4"]);
  }, 20_000);

  test("a chain that fails marks the remaining steps as not started", async () => {
    const stub = startStub(() => new Response(JSON.stringify({ code: "unauthorized", message: "invalid or expired token", type: "free_pi_error" }), { status: 401, headers: { "content-type": "application/json" } }));
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-board-chain");
    const result = await subagentTool(session).execute("c1", { chain: [{ agent: "scout", task: "a" }, { agent: "worker", task: "b" }] }, undefined, undefined, toolCtx(session));
    expect(statuses(result.details!)).toEqual(["failed", "aborted"]);
    expect(result.details!.runs[1]!.error).toContain("not started");
  }, 20_000);

  test("a resumed session continues the agent numbers of its saved cards", async () => {
    const stub = startStub((_r, h) => h.say("ok"));
    cleanup.push(() => stub.server.stop(true));
    const saved = SessionManager.inMemory("/tmp");
    saved.appendMessage({ role: "toolResult", toolCallId: "old", toolName: "subagent", isError: false, timestamp: 1, content: [{ type: "text", text: "x" }], details: { kind: "freepi_subagent", mode: "single", runs: [{ name: "scout-7", agent: "scout", status: "completed" }] } } as never);
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-board-resume", undefined, saved);
    const result = await subagentTool(session).execute("c1", swarm(1), undefined, undefined, toolCtx(session));
    expect(result.details!.runs[0]!.name).toBe("scout-8");
  }, 20_000);

  type Sent = { execute: (id: string, p: unknown, s?: AbortSignal, u?: unknown, c?: unknown) => Promise<{ content: { text: string }[] }> };
  const send = (session: Awaited<ReturnType<typeof parentSession>>, to: string) =>
    (session.getToolDefinition("send_message") as unknown as Sent).execute("m", { to, message: "more" }, undefined, undefined, toolCtx(session)).then((r) => r.content[0]!.text);

  test("messaging an agent cancelled before it started says so instead of promising delivery", async () => {
    const stub = startStub((_r, h) => h.say("ok"));
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-board-cancelled");
    const abort = new AbortController();
    const run = subagentTool(session).execute("c1", swarm(1), abort.signal, undefined, toolCtx(session));
    abort.abort();
    await run;
    expect(await send(session, "scout-1")).toContain("cancelled before it started");
  }, 20_000);

  test("two messages to one finished agent at once both reach it and neither fails", async () => {
    const stub = startStub((_r, h) => h.say("ok"));
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-board-double");
    await subagentTool(session).execute("c1", swarm(1), undefined, undefined, toolCtx(session));
    const replies = await Promise.all([send(session, "scout-1"), send(session, "scout-1")]);
    expect(replies.join("\n")).not.toContain("failed");
    expect(replies.join("\n")).toContain("queued");
    expect(subOf(stub.seen).at(-1)!.raw.split("Message from lead: more").length - 1).toBe(2);
  }, 20_000);

  test("three calls in one message are all turned back, and nine steps are cut to eight", async () => {
    const ls = { name: "ls", args: { path: "." } };
    const stub = startStub((r, h) =>
      r.n === 0 ? callMany(r.model, [ls, ls, ls]) : r.n === 1 ? h.call("checklist", { steps: "abcdefghi".split("") }) : h.say("ok"),
    );
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-checklist-parallel");
    const res = await subagentTool(session).execute("c1", swarm(1), undefined, undefined, toolCtx(session));
    expect(subOf(stub.seen)[1]!.raw.split("Call checklist with your steps first").length - 1).toBe(3);
    expect((res.details as { runs: { steps: string[] }[] }).runs[0]!.steps).toHaveLength(8);
  }, 20_000);

  test("a subagent must send its checklist before it works, and the row carries its steps", async () => {
    const stub = startStub((r, h) =>
      r.n === 0 ? h.call("ls", { path: "." }) : r.n === 1 ? h.call("checklist", { steps: ["look", "report"] }) : r.n === 2 || r.n === 3 ? h.call("ls", { path: "." }) : r.n === 4 ? h.call("checklist", { done: 1 }) : h.say("found it"),
    );
    cleanup.push(() => stub.server.stop(true));
    const session = await parentSession(stub.baseUrl, PARTICLE, "sess-checklist");
    const res = await subagentTool(session).execute("c1", swarm(1), undefined, undefined, toolCtx(session));
    const subs = subOf(stub.seen);
    expect(subs[0]!.toolNames).toContain("checklist");
    expect(subs[1]!.raw).toContain("Call checklist with your steps first");
    expect(subs[3]!.raw.split("Call checklist with your steps first").length).toBe(2); // turned back once only
    expect(subs[3]!.raw).not.toContain("[checklist 0/2, now: look");
    expect(subs[4]!.raw).toContain("[checklist 0/2, now: look"); // reminded after two calls without an update
    expect(subs[5]!.raw).toContain("1/2 done");
    const run = (res.details as { runs: { steps: string[]; stepsDone: number; toolCount: number }[] }).runs[0]!;
    expect(run.steps).toEqual(["look", "report"]);
    expect(run.stepsDone).toBe(2);
    expect(run.toolCount).toBe(3);
  }, 20_000);
});
