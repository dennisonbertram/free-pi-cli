import { describe, expect, test } from "bun:test";
import type { ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { addFusionGuideline, FUSION_GUIDELINE, FUSION_ID, FUSION_NAME, FUSION_PICKER_ID, FUSION_PLAN_TOOL, FUSION_PLAN_RESULT, createFusionExtension, fetchHasPremium, premiumFromMe, FUSION_PREMIUM_REFUSAL, FUSION_EXECUTOR_ID, FUSION_PLANNER_ID, resolveFusionIds, routeFusion, type FusionState } from "../src/fusion";
import { PROVIDER_NAME } from "../src/provider";

function model(id: string): ModelRoute["model"] {
  return {
    id, name: id, provider: PROVIDER_NAME, api: "openai-completions",
    baseUrl: "http://localhost/v1", reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8192,
  };
}

const planner = model(FUSION_PLANNER_ID);
const executor = model(FUSION_EXECUTOR_ID);
const defaultModel = model("catalog-default");
const models = { planner, executor, defaultModel };
type Request = Parameters<typeof routeFusion>[0];
const user = { role: "user", content: "Make an edit", timestamp: 1 } as const;
function result(toolName: string, isError = false): Request["messages"][number] {
  return { role: "toolResult", toolName, isError, toolCallId: "call", content: [{ type: "text", text: "result" }], timestamp: 2 };
}
function codemode(calls: { name: string; status: string }[], isError = false): Request["messages"][number] {
  return { role: "toolResult", toolName: "codemode", isError, details: { calls }, toolCallId: "call", content: [{ type: "text", text: "Script completed" }], timestamp: 2 };
}
function request(overrides: Partial<Request> = {}): Request {
  return { reason: "continuation", thinkingLevel: "off", messages: [user], ...overrides };
}
function failed(physicalModel = planner): ModelRouteRequest<FusionState>["failed"] {
  return {
    model: physicalModel, thinkingLevel: "off",
    message: {
      role: "assistant", content: [], api: physicalModel.api, provider: physicalModel.provider, model: physicalModel.id,
      stopReason: "error", errorMessage: "503 No capacity", timestamp: 3,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    },
  };
}

describe("Fusion routing: explore -> plan -> build", () => {
  const handoff = () => result(FUSION_PLAN_TOOL);
  const explore: FusionState = { phase: "explore" };

  test("a user message starts exploring on the executor", () => {
    expect(routeFusion(request({ reason: "user", state: { phase: "build" }, messages: [user] }), models))
      .toMatchObject({ model: executor, state: { phase: "explore" } });
  });

  test("with no state, continuations default to explore", () => {
    expect(routeFusion(request({ messages: [user, result("read")] }), models))
      .toMatchObject({ model: executor, state: { phase: "explore" } });
  });

  test.each(["read", "bash", "todo", "grep"])("%s during explore stays on the executor", (tool) => {
    const routed = routeFusion(request({ state: explore, messages: [user, result(tool)] }), models);
    expect(routed.model).toBe(executor);
    expect(routed.state).toBe(explore);
  });

  test("a successful fusion_plan sends exactly the next request to the planner", () => {
    const routed = routeFusion(request({ state: explore, messages: [user, result("read"), handoff()] }), models);
    expect(routed).toMatchObject({ model: planner, state: { phase: "plan" } });
    // The planner's own response is followed by build, never a second planner request.
    const after = routeFusion(request({ state: routed.state, messages: [user, handoff(), result("todo")] }), models);
    expect(after).toMatchObject({ model: executor, state: { phase: "build" } });
    expect(routeFusion(request({ state: after.state, messages: [user, handoff(), result("todo"), result("read")] }), models).model).toBe(executor);
  });

  test("a failed fusion_plan does not reach the planner", () => {
    const failedHandoff = result(FUSION_PLAN_TOOL, true);
    expect(routeFusion(request({ state: explore, messages: [user, failedHandoff] }), models).model).toBe(executor);
  });

  test("a fusion_plan before the latest user message is ignored", () => {
    expect(routeFusion(request({ state: explore, messages: [user, handoff(), user, result("read")] }), models).model).toBe(executor);
  });

  test.each(["edit", "write"])("a successful %s during explore skips the planner and builds", (tool) => {
    expect(routeFusion(request({ state: explore, messages: [user, result(tool)] }), models))
      .toMatchObject({ model: executor, state: { phase: "build" } });
    expect(routeFusion(request({ state: explore, messages: [user, result(tool, true)] }), models))
      .toMatchObject({ model: executor, state: { phase: "explore" } });
  });

  test("an edit inside codemode also skips the planner", () => {
    const calls = [{ name: "read", status: "ok" }, { name: "edit", status: "ok" }];
    expect(routeFusion(request({ state: explore, messages: [user, codemode(calls)] }), models)).toMatchObject({ model: executor, state: { phase: "build" } });
    expect(routeFusion(request({ state: explore, messages: [user, codemode(calls, true)] }), models).model).toBe(executor);
    expect(routeFusion(request({ state: explore, messages: [user, codemode([{ name: "read", status: "ok" }])] }), models).state).toBe(explore);
  });

  test("malformed codemode call entries are ignored without throwing", () => {
    const bad = [null, 5, "edit", {}, { name: "edit" }, { status: "ok" }, { name: 1, status: "ok" }] as unknown as { name: string; status: string }[];
    expect(routeFusion(request({ state: explore, messages: [user, codemode(bad)] }), models).state).toBe(explore);
    expect(routeFusion(request({ state: explore, messages: [user, codemode(bad), codemode([{ name: "edit", status: "ok" }])] }), models).state)
      .toEqual({ phase: "build" });
  });

  test("an edit before the latest user message cannot trigger build", () => {
    expect(routeFusion(request({ state: explore, messages: [user, result("edit"), user, result("read")] }), models).state).toBe(explore);
  });

  test("build stays on executor even after compaction removes the context", () => {
    const state: FusionState = { phase: "build" };
    const routed = routeFusion(request({ state, messages: [] }), models);
    expect(routed.model).toBe(executor);
    expect(routed.state).toBe(state);
  });

  test("planner failure retries on executor and persists build", () => {
    const routed = routeFusion(request({ reason: "retry", state: { phase: "plan" }, failed: failed() }), models);
    expect(routed).toMatchObject({ model: executor, state: { phase: "build" } });
    expect(routeFusion(request({ state: routed.state }), models).model).toBe(executor);
  });

  test("other retries stay on the failed physical model and thinking level", () => {
    const state: FusionState = { phase: "build" };
    const routed = routeFusion(request({ reason: "retry", state, thinkingLevel: "high", failed: failed(executor) }), models);
    expect(routed).toEqual({ model: executor, thinkingLevel: "off", state });
    const other = model("another-model");
    expect(routeFusion(request({ reason: "retry", failed: failed(other) }), models).model).toBe(other);
  });

  test("a new user message during retry backoff restarts exploring on the executor", () => {
    const assistant = { role: "assistant", content: [] } as unknown as Request["messages"][number];
    const messages = [user, assistant, { ...user, content: "new request", timestamp: 4 }];
    const routed = routeFusion(request({ reason: "retry", state: { phase: "build" }, failed: failed(executor), messages }), models);
    expect(routed).toMatchObject({ model: executor, state: { phase: "explore" } });
    const fallback = routeFusion(request({ reason: "retry", state: { phase: "build" }, failed: failed(executor), messages }), { ...models, planner: undefined });
    expect(fallback).toMatchObject({ model: defaultModel, state: { phase: "explore" } });
  });

  test("retry without a failed physical route uses executor", () => {
    expect(routeFusion(request({ reason: "retry" }), models)).toMatchObject({ model: executor, state: { phase: "build" } });
  });

  test("direct requests use executor without altering branch state", () => {
    expect(routeFusion(request({ reason: "direct", state: { phase: "plan" } }), models)).toEqual({ model: executor, thinkingLevel: "off", state: undefined });
  });

  for (const missing of ["planner", "executor"] as const) {
    test.each(["user", "continuation", "retry", "direct"] as const)(`missing ${missing}: %s uses the catalog default`, (reason) => {
      expect(routeFusion(request({ reason, failed: failed() }), { ...models, [missing]: undefined }).model).toBe(defaultModel);
    });
  }

  test("routing does not mutate its inputs", () => {
    const exploring = Object.freeze({ phase: "explore" } as const);
    expect(routeFusion(request({ state: exploring, messages: [user, handoff()] }), models).model).toBe(planner);
    expect(exploring.phase).toBe("explore");
  });
});

describe("Fusion guideline and tool", () => {
  test("the guideline is added only while Fusion is selected", () => {
    const on = { promptGuidelines: ["base"] };
    addFusionGuideline(on, { provider: PROVIDER_NAME, id: FUSION_ID });
    expect(on.promptGuidelines).toEqual(["base", FUSION_GUIDELINE]);
    for (const other of [{ provider: PROVIDER_NAME, id: FUSION_EXECUTOR_ID }, { provider: "other", id: FUSION_ID }, undefined]) {
      const off = { promptGuidelines: ["base"] };
      addFusionGuideline(off, other);
      expect(off.promptGuidelines).toEqual(["base"]);
    }
  });

  test("the guideline tells the executor to explore read-only and call the handoff tool", () => {
    expect(FUSION_GUIDELINE).toContain(FUSION_PLAN_TOOL);
    expect(FUSION_GUIDELINE.toLowerCase()).toContain("no edits");
  });

  test("the guideline carries the planner brief, and only Fusion gets it", () => {
    expect(FUSION_GUIDELINE).toContain("you are the Fusion planner");
    expect(FUSION_GUIDELINE).toContain("carry out the unfinished todo items");
    expect(FUSION_GUIDELINE).toContain("todo");
    expect(FUSION_GUIDELINE).toContain("not a conflict");
    const other = { promptGuidelines: [] as string[] };
    addFusionGuideline(other, { provider: PROVIDER_NAME, id: "deepseek-v4-flash" });
    expect(other.promptGuidelines.join("")).not.toContain("Fusion planner");
  });

  test("the handoff tool result briefs the planner: plan with todo, no edits", () => {
    expect(FUSION_PLAN_RESULT).toContain("todo");
    expect(FUSION_PLAN_RESULT.toLowerCase()).toContain("do not edit");
  });

  test("the extension registers fusion_plan, active only while Fusion is selected", async () => {
    const registered: string[] = [];
    let execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> = async () => ({ content: [] });
    let active = ["read", "todo", FUSION_PLAN_TOOL];
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const pi = {
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => { handlers[name] = fn; },
      registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> }) => {
        registered.push(tool.name);
        execute = tool.execute;
      },
      registerVirtualModel: () => {},
      getActiveTools: () => active,
      setActiveTools: (names: string[]) => { active = names; },
    };
    (createFusionExtension("d", { planner: FUSION_PLANNER_ID, executor: FUSION_EXECUTOR_ID }) as unknown as { factory: (pi: unknown) => void }).factory(pi);
    expect((await execute("id", { summary: "s" })).content[0]!.text).toBe(FUSION_PLAN_RESULT);
    expect(registered).toEqual([FUSION_PLAN_TOOL]);
    handlers.model_select!({ model: { provider: PROVIDER_NAME, id: "deepseek-v4-flash" } }, {});
    expect(active).toEqual(["read", "todo"]);
    handlers.model_select!({ model: { provider: PROVIDER_NAME, id: FUSION_ID } }, {});
    expect(active).toEqual(["read", "todo", FUSION_PLAN_TOOL]);
  });

  test("without premium credits, selecting Fusion shows the premium message and switches to the default model", async () => {
    const handlers: Record<string, (event: any, ctx: any) => any> = {};
    let active = ["read"];
    const switched: string[] = [];
    const pi = {
      on: (name: string, fn: (event: any, ctx: any) => any) => { handlers[name] = fn; },
      registerTool: () => {}, registerVirtualModel: () => {},
      getActiveTools: () => active, setActiveTools: (n: string[]) => { active = n; },
      setModel: async (m: { id: string }) => { switched.push(m.id); return true; },
    };
    const notes: string[] = [];
    const ctx = { ui: { notify: (m: string) => notes.push(m) }, modelRegistry: { find: (_p: string, id: string) => ({ provider: PROVIDER_NAME, id }) } };
    const make = (premium: boolean) => (createFusionExtension("d", { planner: FUSION_PLANNER_ID, executor: FUSION_EXECUTOR_ID }, async () => premium) as unknown as { factory: (pi: unknown) => void }).factory(pi);
    make(false);
    await handlers.model_select!({ model: { provider: PROVIDER_NAME, id: FUSION_ID } }, ctx);
    expect(notes).toEqual([FUSION_PREMIUM_REFUSAL]);
    expect(switched).toEqual(["d"]);
    expect(active).toEqual(["read"]); // fusion_plan not switched on
    make(true);
    await handlers.model_select!({ model: { provider: PROVIDER_NAME, id: FUSION_ID } }, ctx);
    expect(notes.length).toBe(1);
    expect(active).toContain(FUSION_PLAN_TOOL);
  });

  test("premiumFromMe reads a /me body without a request; unreadable fails open", () => {
    expect(premiumFromMe({ premium_credits: 0 })).toBe(false);
    expect(premiumFromMe({ premium_credits: 5000 })).toBe(true);
    expect(premiumFromMe({})).toBe(true);
  });

  test("fetchHasPremium: premium_credits decides; unreadable balance fails open", async () => {
    const f = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;
    const o = { baseUrl: "http://x", getToken: () => "t" };
    expect(await fetchHasPremium({ ...o, fetchImpl: f({ premium_credits: 0 }) })).toBe(false);
    expect(await fetchHasPremium({ ...o, fetchImpl: f({ premium_credits: 5000 }) })).toBe(true);
    expect(await fetchHasPremium({ ...o, fetchImpl: f({}, false) })).toBe(true);
    expect(await fetchHasPremium({ ...o, fetchImpl: (async () => { throw new Error("x"); }) as unknown as typeof fetch })).toBe(true);
  });

  function harness() {
    const handlers: Record<string, (event: any, ctx: any) => any> = {};
    const tools: { name: string; exposure?: string }[] = [];
    const pi = {
      on: (name: string, fn: (event: any, ctx: any) => any) => { handlers[name] = fn; },
      registerTool: (tool: { name: string; exposure?: string }) => { tools.push(tool); },
      registerVirtualModel: () => {}, getActiveTools: () => [], setActiveTools: () => {},
    };
    (createFusionExtension("d", { planner: FUSION_PLANNER_ID, executor: FUSION_EXECUTOR_ID }) as unknown as { factory: (pi: unknown) => void }).factory(pi);
    const ctxFor = (id: string, messages: unknown[]) => ({
      model: { provider: PROVIDER_NAME, id },
      sessionManager: { getBranch: () => messages.map((message: any) => (message.type === "custom_message" ? message : { type: "message", message })) },
    });
    return { handlers, tools, ctxFor };
  }
  const assistant = (modelId: string, content: unknown[] = [{ type: "text", text: "hi" }]) =>
    ({ role: "assistant", provider: PROVIDER_NAME, model: modelId, content, stopReason: "stop", timestamp: 5 });

  test("fusion_plan is model-only so a codemode script cannot call it", () => {
    expect(harness().tools.find((t) => t.name === FUSION_PLAN_TOOL)?.exposure).toBe("model-only");
  });

  test("a fusion_plan nested in codemode neither unlocks edits nor routes to the planner", () => {
    const { handlers, ctxFor } = harness();
    const nested = codemode([{ name: FUSION_PLAN_TOOL, status: "ok" }]);
    expect(handlers.tool_call!({ toolName: "edit", input: {} }, ctxFor(FUSION_ID, [user, nested]))).toMatchObject({ block: true });
    expect(routeFusion(request({ state: { phase: "explore" }, messages: [user, nested] }), models).model).toBe(executor);
  });

  test("edits are blocked until a fusion_plan result exists after the latest user message (read from the transcript)", () => {
    const { handlers, ctxFor } = harness();
    const call = (toolName: string, id: string, messages: unknown[]) => handlers.tool_call!({ toolName, input: {} }, ctxFor(id, messages));
    const handoff = result(FUSION_PLAN_TOOL);
    for (const name of ["edit", "write"]) expect(call(name, FUSION_ID, [user])).toMatchObject({ block: true });
    expect(call("edit", FUSION_ID, [user])?.reason).toContain(FUSION_PLAN_TOOL);
    for (const name of ["read", "bash", "todo", FUSION_PLAN_TOOL]) expect(call(name, FUSION_ID, [user])).toBeUndefined();
    expect(call("edit", "deepseek-v4-flash", [user])).toBeUndefined();
    expect(call("edit", FUSION_ID, [user, handoff])).toBeUndefined();
    expect(call("edit", FUSION_ID, [user, result(FUSION_PLAN_TOOL, true)])).toMatchObject({ block: true });
    // A queued user message after the handoff starts over; before_agent_start never fires for it.
    expect(call("write", FUSION_ID, [user, handoff, { ...user, timestamp: 9 }])).toMatchObject({ block: true });
  });

  test("a text-only planner response continues once on the executor", () => {
    const { handlers, ctxFor } = harness();
    const settle = (id: string, messages: unknown[], outcome = "completed") => handlers.agent_before_settle!({ outcome }, ctxFor(id, messages));
    const handoff = result(FUSION_PLAN_TOOL);
    expect(settle(FUSION_ID, [user, handoff, assistant(FUSION_PLANNER_ID)])).toMatchObject({ continue: true, entries: [{ type: "custom_message", display: false }] });
    // Once the executor has answered, or the planner called a tool, or Fusion is not selected: no continuation.
    expect(settle(FUSION_ID, [user, handoff, assistant(FUSION_PLANNER_ID), assistant(FUSION_EXECUTOR_ID)])).toBeUndefined();
    expect(settle(FUSION_ID, [user, handoff, assistant(FUSION_PLANNER_ID, [{ type: "toolCall", name: "todo" }])])).toBeUndefined();
    expect(settle(FUSION_ID, [user, assistant(FUSION_EXECUTOR_ID)])).toBeUndefined();
    expect(settle("deepseek-v4-flash", [user, handoff, assistant(FUSION_PLANNER_ID)])).toBeUndefined();
  });

  test("the stall continuation fires at most once per fusion_plan result, even if the next reply is again from the planner", () => {
    const { handlers, ctxFor } = harness();
    const settle = (messages: unknown[]) => handlers.agent_before_settle!({ outcome: "completed" }, ctxFor(FUSION_ID, messages));
    const handoff = result(FUSION_PLAN_TOOL);
    const continued = { type: "custom_message", customType: "fusion-continue" };
    // Executor missing: the router sends the continuation back to the planner, which answers text-only again.
    expect(settle([user, handoff, assistant(FUSION_PLANNER_ID), continued, assistant(FUSION_PLANNER_ID)])).toBeUndefined();
    // A new handoff re-arms it.
    expect(settle([user, handoff, continued, assistant(FUSION_PLANNER_ID), result(FUSION_PLAN_TOOL), assistant(FUSION_PLANNER_ID)])).toMatchObject({ continue: true });
  });

  test("no continuation when the planner failed, was aborted, or said nothing", () => {
    const { handlers, ctxFor } = harness();
    const settle = (messages: unknown[], outcome = "completed") => handlers.agent_before_settle!({ outcome }, ctxFor(FUSION_ID, messages));
    const handoff = result(FUSION_PLAN_TOOL);
    const ok = assistant(FUSION_PLANNER_ID);
    expect(settle([user, handoff, ok], "error")).toBeUndefined();
    expect(settle([user, handoff, ok], "aborted")).toBeUndefined();
    expect(settle([user, handoff, { ...ok, stopReason: "error", content: [] }])).toBeUndefined();
    expect(settle([user, handoff, { ...ok, stopReason: "aborted" }])).toBeUndefined();
  });

  test("a completed planner reply with no text and no tool calls still continues once", () => {
    const { handlers, ctxFor } = harness();
    const settle = (messages: unknown[]) => handlers.agent_before_settle!({ outcome: "completed" }, ctxFor(FUSION_ID, messages));
    const handoff = result(FUSION_PLAN_TOOL);
    expect(settle([user, handoff, assistant(FUSION_PLANNER_ID, [])])).toMatchObject({ continue: true });
    expect(settle([user, handoff, assistant(FUSION_PLANNER_ID, [{ type: "text", text: "  " }])])).toMatchObject({ continue: true });
  });

  test("edits and writes from the planner are blocked, the executor's after the plan are allowed", () => {
    const { handlers, ctxFor } = harness();
    const call = (toolName: string, messages: unknown[]) => handlers.tool_call!({ toolName, input: {} }, ctxFor(FUSION_ID, messages));
    const handoff = result(FUSION_PLAN_TOOL);
    const plannerCall = assistant(FUSION_PLANNER_ID, [{ type: "toolCall", name: "edit" }]);
    for (const name of ["edit", "write"]) {
      expect(call(name, [user, handoff, plannerCall])).toMatchObject({ block: true });
      // Earlier results of the same parallel batch do not hide who made the call.
      expect(call(name, [user, handoff, plannerCall, result("todo")])).toMatchObject({ block: true });
    }
    expect(call("edit", [user, handoff, plannerCall])?.reason).toBe("Planner: record the plan with todo only; the executor makes the changes.");
    expect(call("todo", [user, handoff, plannerCall])).toBeUndefined();
    expect(call("edit", [user, handoff, plannerCall, result("todo"), assistant(FUSION_EXECUTOR_ID, [{ type: "toolCall", name: "edit" }])])).toBeUndefined();
  });
});

describe("Fusion model selection", () => {
  const server = { planner: "srv-plan", executor: "srv-exec" };
  test("uses the server ids when both are in the catalog", () => {
    expect(resolveFusionIds(["a", "srv-plan", "srv-exec"], server)).toEqual(server);
  });
  test("ignores server ids missing from the catalog and uses the defaults", () => {
    expect(resolveFusionIds([FUSION_PLANNER_ID, FUSION_EXECUTOR_ID], server))
      .toEqual({ planner: FUSION_PLANNER_ID, executor: FUSION_EXECUTOR_ID });
  });
  test("falls back to DeepSeek Flash when the catalog has no V4 Pro", () => {
    expect(resolveFusionIds([FUSION_EXECUTOR_ID]))
      .toEqual({ planner: FUSION_EXECUTOR_ID, executor: FUSION_EXECUTOR_ID });
  });
  test("the picker id selects Fusion like the legacy id", () => {
    const on = { promptGuidelines: [] as string[] };
    addFusionGuideline(on, { provider: PROVIDER_NAME, id: FUSION_PICKER_ID });
    expect(on.promptGuidelines).toEqual([FUSION_GUIDELINE]);
  });
  test("picker name starts with the emoji", () => {
    expect(FUSION_NAME).toBe("🧨 Fusion · DeepSeek Pro plans, Flash builds");
  });
});
