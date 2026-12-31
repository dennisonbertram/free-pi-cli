import { describe, expect, test } from "bun:test";
import { parseSkillBlock, type ExtensionAPI, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { checkBigTurnInput, createFreePiCommandsExtension } from "../src/commands";
import { CANCEL, COMPACT, createBigTurnGuard, FRESH, roughTokens, SEND, type BigTurnChoice, type BigTurnGuard } from "../src/big-turn";
import type { CatalogModel } from "../src/provider";
import type { SavedCreditsGuard } from "../src/saved-credits";
import { createSkillToolExtension, SKILL_TOOL_NAME } from "../src/skill-tool";
import { SecretShield } from "../src/secret-shield";
import { SecretVault } from "../src/secret-vault";
import { createSecretShieldExtension } from "../src/secret-shield-ext";

const release = "a".repeat(64);
const name = "references/ref.md";
const id = "browser-extension";
const resource = `${release}/${id}/${name}`;
const skill = { kind: "skill", id, description: "Build extensions", release, variant: "default", content: "Use MV3.", resources: [{ name, handle: resource }] };

function setup(answer: (body: any) => unknown | Promise<unknown>, provider = "free-pi", token = "jwt", extra: InlineExtension[] = [], shield?: SecretShield, before: InlineExtension[] = [], bigTurn?: { guard: BigTurnGuard; freeModels?: () => Array<{ provider: string; id: string }> }) {
  const handlers: Record<string, ((...args: any[]) => any)[]> = {};
  const entries: any[] = [];
  const requests: { url: string; init: RequestInit; body: any }[] = [];
  const editorTexts: string[] = [];
  const compactCalls: unknown[] = [];
  const editorWaiters = new Map<string, Array<() => void>>();
  let activeTools = ["read", "edit", SKILL_TOOL_NAME, "mcp__private__internal"];
  let contextTokens = 0;
  let selectAnswer: string | undefined;
  const ctx = {
    model: { provider, id: "model-x" }, cwd: "/work/private-path", isProjectTrusted: () => true,
    sessionManager: { getBranch: () => entries, getSessionId: () => "test-session" },
    getContextUsage: () => ({ tokens: contextTokens }),
    modelRegistry: { find: () => ({ provider: "free-pi", id: "free-model" }) },
    isIdle: () => true,
    compact: (options: unknown) => { compactCalls.push(options); },
    ui: {
      addAutocompleteProvider: () => {},
      notify: () => {},
      setEditorText: (text: string) => {
        editorTexts.push(text);
        for (const resolve of editorWaiters.get(text) ?? []) resolve();
        editorWaiters.delete(text);
      },
      select: async () => selectAnswer,
    },
  };
  let tool: any;
  const pi = {
    registerTool(t: any) { tool = t; },
    on(event: string, cb: (...args: any[]) => any) { (handlers[event] ??= []).push(cb); },
    getCommands: () => [{ name: "skill:local", source: "skill" }],
    getActiveTools: () => activeTools,
    appendEntry(type: string, data: unknown) { entries.push({ type: "custom", customType: type, data }); },
    registerCommand() {},
    registerMcpServer() {},
    getMcpServers: () => [],
    setModel: async () => true,
  } as unknown as ExtensionAPI;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    requests.push({ url, init, body });
    const response = await answer(body);
    return response instanceof Response ? response : Response.json(response);
  }) as typeof fetch;
  const skillOptions: Parameters<typeof createSkillToolExtension>[0] = {
    baseUrl: "https://api.test", getToken: () => token, fetchImpl,
    version: "1.0.0", stacks: () => ["flutter-mobile"], publicTools: ["read", "edit", SKILL_TOOL_NAME],
  };
  if (shield) skillOptions.secretShield = shield;
  if (bigTurn) skillOptions.checkBigTurnInput = (pi, context, measuredText, restoreText) =>
    checkBigTurnInput(bigTurn.guard, bigTurn.freeModels, pi, context, measuredText, restoreText);
  for (const addon of before) {
    if (typeof addon === "function") addon(pi);
    else addon.factory(pi);
  }
  const ext = createSkillToolExtension(skillOptions);
  if (typeof ext === "function") ext(pi);
  else ext.factory(pi);
  for (const addon of extra) {
    if (typeof addon === "function") addon(pi);
    else addon.factory(pi);
  }
  for (const handler of handlers.session_start ?? []) handler({}, ctx);
  return {
    requests, entries, ctx, tool,
    setActiveTools: (tools: string[]) => { activeTools = tools; },
    setContextTokens: (tokens: number) => { contextTokens = tokens; },
    setSelectAnswer: (answer: string | undefined) => { selectAnswer = answer; },
    editorTexts,
    compactCalls,
    waitForEditorText: (text: string) => new Promise<void>(resolve => {
      if (editorTexts.includes(text)) return resolve();
      const waiters = editorWaiters.get(text) ?? [];
      waiters.push(resolve);
      editorWaiters.set(text, waiters);
    }),
    emit: async (event: string, data: any = {}) => {
      let result;
      for (const handler of handlers[event] ?? []) result = await handler(data, ctx);
      return result;
    },
    emitInput: async (data: { text: string; source?: string; streamingBehavior?: string }) => {
      const originalText = data.text;
      let text = originalText;
      for (const handler of handlers.input ?? []) {
        const result = await handler({ ...data, text, source: data.source ?? "interactive" }, ctx);
        if (result?.action === "handled") return result;
        if (result?.action === "transform") text = result.text;
      }
      return text === originalText ? { action: "continue" as const } : { action: "transform" as const, text };
    },
    run: async (args: object, signal?: AbortSignal, toolCallId = "call", recordOrigin = true) => {
      if (recordOrigin) {
        const message = { role: "assistant", provider: ctx.model.provider, content: [{ type: "toolCall", id: toolCallId, name: SKILL_TOOL_NAME, arguments: args }] };
        for (const handler of handlers.message_end ?? []) handler({ message }, ctx);
      }
      return tool.execute(toolCallId, args, signal, undefined, ctx);
    },
  };
}

async function contextAfterOverflow(s: ReturnType<typeof setup>, messages: any[]) {
  await s.emit("session_compact", { reason: "overflow", willRetry: true });
  const event = { messages };
  const result = await s.emit("context", event);
  return result?.messages ?? event.messages;
}

describe("find_skill", () => {
  test("keeps a single discovery instruction: search each distinct workflow and reuse loaded guidance", () => {
    const s = setup(() => skill);
    const guidelines = (s.tool.promptGuidelines ?? []).filter((line: string) => line.includes(SKILL_TOOL_NAME));
    expect(guidelines).toHaveLength(1);
    expect(guidelines[0]).toContain("For distinct workflows, search for each separately.");
    expect(guidelines[0]).toContain("Reuse guidance already loaded");
  });

  test("sends only public capabilities and a short query, then loads the pinned reference", async () => {
    const s = setup(body => body.resource ? { kind: "resource", name, release, id, content: "Appendix" } : skill);
    const found = await s.run({ query: "Build a Firefox add-on" });
    const request = s.requests[0]!;
    expect(request.url).toBe("https://api.test/tools/skills");
    expect(request.init.redirect).toBe("error");
    expect(new Headers(request.init.headers).get("authorization")).toBe("Bearer jwt");
    expect(request.body).toEqual({
      query: "Build a Firefox add-on", client: "cli", model: "model-x", tools: ["read", "edit", SKILL_TOOL_NAME],
      stacks: ["flutter-mobile"], platform: process.platform, version: "1.0.0",
    });
    expect(found.content[0].text).toContain("MV3");
    expect(s.entries.at(-1).data.pins).toEqual([{ id, release }]);
    expect((await s.run({ resource })).content[0].text).toContain("Appendix");
    await s.run({ id });
    expect(s.requests[2]!.body).toMatchObject({ id, release });
  });

  test("private sessions only send known names and handles, never the search or unrecognized id", async () => {
    for (const provider of ["free-pi-private", "timp"] as const) {
      const s = setup(body => body.names ? { kind: "names", names: [id] } : skill, provider);
      await s.run({ query: "private project description" });
      await s.run({ id: "private-client" });
      await s.run({ id });
      await s.run({ resource: "private-file" });
      expect(s.requests[0]!.body.names).toBe(true);
      expect(s.requests.at(-1)!.body.id).toBe(id);
      expect(JSON.stringify(s.requests.map(r => r.body))).not.toContain("private");
      expect(JSON.stringify(s.requests.map(r => r.body))).not.toContain("flutter-mobile");
    }
  });

  test("preserves local skill precedence, user arguments and injected or queued commands", async () => {
    const s = setup(() => skill);
    expect((await s.run({ id, query: "x" })).isError).toBe(true);
    expect((await s.run({ id: "local" })).content[0].text).toContain("local /skill");
    const input = { source: "interactive", text: `/skill:${id} my private argument` };
    expect(await s.emit("input", { ...input, text: "/skill:local arg" })).toBeUndefined();
    expect(await s.emit("input", { ...input, source: "extension" })).toBeUndefined();
    expect(await s.emit("input", { ...input, streamingBehavior: "steer" })).toBeUndefined();
    expect(s.requests).toHaveLength(0);
    const expanded = await s.emit("input", input);
    expect(expanded.text).toContain("Use MV3.");
    expect(expanded.text).toContain("my private argument");
    expect(JSON.stringify(s.requests[0]!.body)).not.toContain("private argument");
  });

  test("premium skill expansion is counted after saved-credit confirmation and commits only on Send", async () => {
    const timeline: string[] = [];
    const checks: number[] = [];
    const longGuide = { ...skill, content: "Browser extension guidance. ".repeat(160) };
    const savedCredits: SavedCreditsGuard = {
      check: async () => { timeline.push("saved-credits"); return { decision: "send" }; },
      accept: () => {}, reset: () => {}, mode: () => "ask", setMode: () => true,
    };
    const freeModel = { provider: "free-pi", id: "free-model" };
    const premiumModel: CatalogModel = {
      id: "premium-model", name: "Premium", tier: "premium", access: "premium_only",
      input_credits_per_mtok: 1_000, output_credits_per_mtok: 1_000,
    };
    const guard = createBigTurnGuard({ providerName: "free-pi", models: () => [premiumModel], getBalance: async () => 100_000 });
    await guard.check({ model: freeModel, sessionId: "test-session", inputTokens: 10, select: async () => SEND });
    const bigTurn: BigTurnGuard = {
      attach: guard.attach,
      check: async ({ inputTokens }) => {
        timeline.push("big-turn");
        checks.push(inputTokens);
        return guard.check({
          model: { provider: "free-pi", id: premiumModel.id }, sessionId: "test-session", inputTokens,
          select: async () => SEND,
        });
      },
      startFresh: guard.startFresh,
    };
    const commands = createFreePiCommandsExtension({
      baseUrl: "https://api.test", getToken: () => "jwt", savedCredits, bigTurn, deferSkillBigTurn: true,
    });
    const s = setup(body => { timeline.push("skill-fetch"); return longGuide; }, "free-pi", "jwt", [], undefined, [commands], { guard: bigTurn });
    s.ctx.model.id = premiumModel.id;
    s.setSelectAnswer(SEND);
    s.setContextTokens(19_500);

    const result = await s.emitInput({ text: `/skill:${id} check permissions` });
    const expanded = `<skill name="${id}" location="freepi://skills/${release}/${id}">\n${longGuide.content}\n</skill>\n\ncheck permissions`;

    expect(checks).toEqual([19_500 + roughTokens(expanded)]);
    expect(timeline).toEqual(["saved-credits", "skill-fetch", "big-turn"]);
    expect(result.action).toBe("transform");
    expect(result.text).toContain(longGuide.content);
    expect(s.requests).toHaveLength(1);
    expect(s.entries.filter(entry => entry.customType === "freepi_skill_pins")).toHaveLength(1);
    expect(s.entries.at(-1).data.pins).toEqual([{ id, release }]);
  });

  test("queued skill input keeps the raw big-turn check and skips expansion fetch", async () => {
    const checks: number[] = [];
    const guard: BigTurnGuard = {
      attach: () => {},
      check: async args => { checks.push(args.inputTokens); return "send"; },
      startFresh: async () => {},
    };
    const commands = createFreePiCommandsExtension({
      baseUrl: "https://api.test", getToken: () => "jwt", bigTurn: guard, deferSkillBigTurn: true,
    });
    const s = setup(() => skill, "free-pi", "jwt", [], undefined, [commands], { guard });
    s.setContextTokens(100);
    const raw = `/skill:${id} queued task`;

    expect(await s.emitInput({ text: raw, streamingBehavior: "steer" })).toEqual({ action: "continue" });
    expect(checks).toEqual([100 + roughTokens(raw)]);
    expect(s.requests).toHaveLength(0);
  });

  test("premium skill cancellation, fresh and compact choices restore the raw command without committing a pin", async () => {
    const longGuide = { ...skill, content: "Browser extension guidance. ".repeat(160) };
    const choices: Array<{ choice: BigTurnChoice; context: number }> = [
      { choice: "cancel", context: 19_500 },
      { choice: "fresh", context: 19_500 },
      { choice: "compact", context: 20_000 },
    ];
    for (const { choice, context } of choices) {
      const timeline: string[] = [];
      const checks: number[] = [];
      const freeModel = { provider: "free-pi", id: "free-model" };
      const premiumModel: CatalogModel = {
        id: "premium-model", name: "Premium", tier: "premium", access: "premium_only",
        input_credits_per_mtok: 1_000, output_credits_per_mtok: 1_000,
      };
      const guard = createBigTurnGuard({ providerName: "free-pi", models: () => [premiumModel], getBalance: async () => 100_000 });
      await guard.check({ model: freeModel, sessionId: "test-session", inputTokens: 10, select: async () => SEND });
      const answer = choice === "cancel" ? CANCEL : choice === "fresh" ? FRESH : COMPACT;
      const savedCredits: SavedCreditsGuard = {
        check: async () => { timeline.push("saved-credits"); return { decision: "send" }; },
        accept: () => {}, reset: () => {}, mode: () => "ask", setMode: () => true,
      };
      const bigTurn: BigTurnGuard = {
        attach: guard.attach,
        check: async args => {
          timeline.push("big-turn");
          checks.push(args.inputTokens);
          return guard.check({ ...args, model: { provider: "free-pi", id: premiumModel.id }, sessionId: "test-session" });
        },
        startFresh: async () => { await guard.startFresh(); timeline.push("fresh-start"); },
      };
      const commands = createFreePiCommandsExtension({
        baseUrl: "https://api.test", getToken: () => "jwt", savedCredits, bigTurn,
        deferSkillBigTurn: true,
        freeModels: () => [{ provider: "free-pi", id: "free-model" }],
      });
      const s = setup(body => { timeline.push("skill-fetch"); return longGuide; }, "free-pi", "jwt", [], undefined, [commands], {
        guard: bigTurn, freeModels: () => [{ provider: "free-pi", id: "free-model" }],
      });
      s.ctx.model.id = premiumModel.id;
      s.setSelectAnswer(answer);
      s.setContextTokens(context);
      const raw = `/skill:${id} check permissions`;

      const result = await s.emitInput({ text: raw });
      const expanded = `<skill name="${id}" location="freepi://skills/${release}/${id}">\n${longGuide.content}\n</skill>\n\ncheck permissions`;
      if (choice === "fresh") {
        await s.waitForEditorText(raw);
      }

      expect(result.action).toBe("handled");
      expect(checks).toEqual([context + roughTokens(expanded)]);
      expect(s.editorTexts.at(-1)).toBe(raw);
      expect(JSON.stringify(result)).not.toContain(longGuide.content);
      expect(s.requests).toHaveLength(1);
      expect(s.entries.filter(entry => entry.customType === "freepi_skill_pins")).toHaveLength(0);
      expect(timeline).toEqual(["saved-credits", "skill-fetch", "big-turn", ...(choice === "fresh" ? ["fresh-start"] : [])]);
      if (choice === "compact") expect(s.compactCalls).toHaveLength(1);
    }
  });

  test("only resolves reviewed local helper names, without executing anything", async () => {
    const s = setup(() => ({ ...skill, content: "node {{helper:validate-findings.cjs}}" }));
    expect(JSON.parse((await s.run({ id })).content[0].text).content).toMatch(/skill-helpers[\\/]validate-findings\.cjs/);
    expect((await setup(() => ({ ...skill, content: "{{helper:../unknown}}" })).run({ id })).isError).toBe(true);
  });

  test("refuses malformed, mismatched, redirected and oversized responses", async () => {
    for (const response of [
      { ...skill, id: "../etc" }, { ...skill, release: "bad" }, { ...skill, id: "other" },
      { ...skill, resources: [{ name, handle: "https://example.test" }] },
      new Response("", { status: 302 }), new Response("x".repeat(128 * 1024 + 1)),
    ]) expect((await setup(() => response).run({ id })).isError).toBe(true);
  });

  test("forwards a serving-model hint until the model changes", async () => {
    const s = setup(() => ({ kind: "none" }));
    await s.emit("before_provider_request", { payload: { messages: [] } });
    await s.emit("after_provider_response", { headers: { "x-freepi-skill-profile": "b".repeat(24) } });
    await s.run({ id });
    expect(s.requests[0]!.body.profile).toBe("b".repeat(24));
    await s.emit("model_select", { model: s.ctx.model });
    await s.run({ id });
    expect(s.requests[1]!.body).not.toHaveProperty("profile");
  });

  test("initializes profile tracking from the first real provider request", async () => {
    const profile = "c".repeat(24);
    const s = setup(body => body.profile === profile ? { ...skill, content: "Profile matched" } : skill);
    const model = s.ctx.model;
    s.ctx.model = undefined as any;
    await s.emit("session_start", { reason: "new" });
    s.ctx.model = model;

    await s.emit("before_provider_request", { payload: { messages: [] } });
    await s.emit("after_provider_response", { headers: { "x-freepi-skill-profile": profile } });
    expect((await s.run({ id })).content[0].text).toContain("Profile matched");
    expect(s.requests[0]!.body.profile).toBe(profile);
  });

  test("ignores a provider profile response from a model selected away mid-request", async () => {
    const profile = "d".repeat(24);
    const s = setup(body => body.profile === profile ? { ...skill, content: "Stale profile body" } : skill);
    await s.emit("before_provider_request", { payload: { messages: [] } });
    s.ctx.model = { provider: "free-pi", id: "model-y" } as any;
    await s.emit("model_select", { model: s.ctx.model });
    await s.emit("after_provider_response", { headers: { "x-freepi-skill-profile": profile } });

    expect((await s.run({ id })).content[0].text).toContain(skill.content);
    expect(s.requests[0]!.body).not.toHaveProperty("profile");
  });

  test("revalidates after compaction and respects a later recall without injecting stale instructions", async () => {
    let recalled = false;
    const s = setup(() => recalled ? { kind: "none" } : skill);
    await s.run({ id });
    s.entries.push({ type: "compaction" });
    s.emit("session_start");
    expect((await s.emit("before_agent_start")).message.content).toBe(skill.content);
    expect(s.requests[1]!.body).toMatchObject({ id, release });
    expect(await s.emit("before_agent_start")).toBeUndefined();
    s.emit("session_compact");
    recalled = true;
    expect(await s.emit("before_agent_start")).toBeUndefined();
    expect(s.requests).toHaveLength(3);
  });

  test("overflow retry restores the latest guide through context without before_agent_start", async () => {
    const newerRelease = "b".repeat(64);
    let current = skill;
    const s = setup(body => body.release === release ? skill : current);
    await s.run({ id });
    current = { ...skill, release: newerRelease, content: "Unpinned newer guide", resources: [] };

    const messages = await contextAfterOverflow(s, [{ role: "user", content: "Continue the build" }]);

    expect(s.requests[1]!.body).toMatchObject({ id, release });
    expect(JSON.stringify(messages)).toContain(skill.content);
    expect(JSON.stringify(messages)).not.toContain("Unpinned newer guide");
    expect(s.requests).toHaveLength(2);
    const nextEvent = { messages: [{ role: "assistant", content: "Continue with the next step" }] };
    const nextResult = await s.emit("context", nextEvent);
    const nextContext = nextResult?.messages ?? nextEvent.messages;
    expect(JSON.stringify(nextContext)).toContain(skill.content);
    expect(JSON.stringify(nextContext).split(skill.content)).toHaveLength(2);
    expect(s.requests).toHaveLength(2);
  });

  test("overflow context restoration checks a pinned private id against its saved release", async () => {
    const s = setup(body => body.names && body.release === release
      ? { kind: "names", names: [id] }
      : body.id === id && body.release === release ? skill : { kind: "none" }, "free-pi-private");
    s.entries.push({ type: "custom", customType: "freepi_skill_pins", data: { pins: [{ id, release }] } });
    await s.emit("session_start", { reason: "resume" });

    const messages = await contextAfterOverflow(s, [{ role: "user", content: "Continue privately" }]);

    expect(s.requests.map(request => request.body)).toEqual([
      expect.objectContaining({ names: true, release }),
      expect.objectContaining({ id, release }),
    ]);
    expect(JSON.stringify(s.requests.map(request => request.body))).not.toContain("Continue privately");
    expect(JSON.stringify(messages)).toContain(skill.content);
  });

  test("overflow context restoration omits recalled guides and respects activation and local guards", async () => {
    let recalled = false;
    const recalledSession = setup(body => body.release === release && recalled ? { kind: "none" } : skill);
    await recalledSession.run({ id });
    recalled = true;
    const recalledMessages = [{ role: "user", content: "Continue after recall" }];
    expect(await contextAfterOverflow(recalledSession, recalledMessages)).toEqual(recalledMessages);
    expect(recalledSession.requests[1]!.body).toMatchObject({ id, release });

    const inactive = setup(() => skill);
    await inactive.run({ id });
    inactive.setActiveTools(["read", "edit"]);
    const inactiveMessages = [{ role: "user", content: "Continue without skill tool" }];
    expect(await contextAfterOverflow(inactive, inactiveMessages)).toEqual(inactiveMessages);
    expect(inactive.requests).toHaveLength(1);

    const local = setup(() => skill);
    local.entries.push({ type: "custom", customType: "freepi_skill_pins", data: { pins: [{ id: "local", release }] } });
    await local.emit("session_start", { reason: "resume" });
    const localMessages = [{ role: "user", content: "Continue with local guide" }];
    expect(await contextAfterOverflow(local, localMessages)).toEqual(localMessages);
    expect(local.requests).toHaveLength(0);
  });

  test("overflow recovery ignores resource and stale variant results but skips the current guide", async () => {
    const toolResult = (value: unknown) => ({
      role: "toolResult", toolName: SKILL_TOOL_NAME,
      content: [{ type: "text", text: JSON.stringify(value) }],
    });
    const scenarios = [
      { present: toolResult({ kind: "resource", id, release, name, content: "Appendix only" }), inject: true },
      { present: toolResult({ ...skill, variant: "older", content: "Older variant text" }), inject: true },
      { present: toolResult(skill), inject: false },
      {
        present: { role: "custom", customType: "freepi-skill", display: false, content: skill.content, details: { id, release } },
        inject: false,
      },
      {
        present: { role: "custom", customType: "freepi-skill", display: false, content: skill.content, details: { id, release, variant: "older" } },
        inject: true,
      },
      {
        present: { role: "custom", customType: "freepi-skill", display: false, content: "Older custom guide", details: { id, release } },
        inject: true,
      },
    ];
    for (const scenario of scenarios) {
      const s = setup(() => skill);
      await s.run({ id });
      const context = await contextAfterOverflow(s, [scenario.present]);
      expect(context).toHaveLength(scenario.inject ? 2 : 1);
      if (scenario.inject) {
        expect(context.at(-1)).toMatchObject({ role: "custom", customType: "freepi-skill", content: skill.content, details: { id, release } });
      } else {
        expect(context).toEqual([scenario.present]);
      }
      expect(s.requests).toHaveLength(2);
    }
  });

  test("overflow context restoration does not inspect or send a shielded guide id", async () => {
    const vault = new SecretVault("unused-context-shield-vault", { persist: false });
    vault.tokenize("credential", "TEST");
    const shield = new SecretShield({ vault, enabled: false });
    const shieldedId = "credential-guide";
    const s = setup(() => ({ kind: "none" }), "free-pi", "jwt", [], shield);
    s.entries.push({ type: "custom", customType: "freepi_skill_pins", data: { pins: [{ id: shieldedId, release }] } });
    await s.emit("session_start", { reason: "resume" });
    const messages = [{ role: "user", content: "Continue" }];

    expect(await contextAfterOverflow(s, messages)).toEqual(messages);
    expect(s.requests).toHaveLength(0);
  });

  test("one failed batch of lookups leaves guides on for the rest of the turn", async () => {
    let available = false;
    const s = setup(() => available ? skill : new Response("", { status: 503 }));
    const batch = await Promise.all([s.run({ id }), s.run({ id }), s.run({ id })]);
    for (const reply of batch) expect(reply.content[0].text).toContain("try once more");
    available = true;
    expect((await s.run({ id })).content[0].text).toContain("Use MV3.");
  });

  test("stops after a second failure in the same user turn, recovers next turn", async () => {
    let available = false;
    const s = setup(() => available ? skill : new Response("", { status: 503 }));
    expect((await s.run({ id })).content[0].text).toContain("try once more");
    expect((await s.run({ id })).content[0].text).toContain("Do not retry");
    expect((await s.run({ id })).content[0].text).toContain("already failed");
    expect(s.requests).toHaveLength(2);
    s.emit("model_select", { model: { provider: "free-pi", id: "other-model" } });
    expect((await s.run({ id })).content[0].text).toContain("already failed");
    expect(s.requests).toHaveLength(2);
    available = true;
    s.emit("message_start", { message: { role: "user", content: "next turn" } });
    expect((await s.run({ id })).content[0].text).toContain("Use MV3.");
  });

  test("a repeated query for a pinned id cannot replace or expose a newer release", async () => {
    const newerRelease = "b".repeat(64);
    let queryCount = 0;
    const s = setup(body => {
      if (body.id === id && body.release === release) return skill;
      queryCount++;
      return queryCount === 1
        ? skill
        : { ...skill, release: newerRelease, content: "NEW RELEASE CONTENT", resources: [{ name, handle: `${newerRelease}/${id}/${name}` }] };
    });
    await s.run({ query: "first matching lookup" });
    const repeated = await s.run({ query: "repeat matching lookup" });
    expect(repeated.content[0].text).toContain("Use MV3.");
    expect(repeated.content[0].text).not.toContain("NEW RELEASE CONTENT");
    expect(repeated.content[0].text).not.toContain(newerRelease);
    expect(s.entries.at(-1).data.pins).toEqual([{ id, release }]);
    expect(s.requests.slice(1).some(r => r.body.id === id && r.body.release === release)).toBe(true);
  });

  test("concurrent lookups cannot replace a revision pin accepted by the first result", async () => {
    const newerRelease = "c".repeat(64);
    let calls = 0;
    let releaseStale: (() => void) | undefined;
    const staleReady = new Promise<void>(resolve => { releaseStale = resolve; });
    const s = setup(async body => {
      if (body.id === id && body.release === release) return skill;
      calls++;
      if (calls === 1) {
        await staleReady;
        return { ...skill, release: newerRelease, content: "STALE CONCURRENT RELEASE", resources: [{ name, handle: `${newerRelease}/${id}/${name}` }] };
      }
      return skill;
    });
    const olderPending = s.run({ query: "concurrent lookup one" });
    const accepted = await s.run({ query: "concurrent lookup two" });
    expect(accepted.content[0].text).toContain("Use MV3.");
    releaseStale!();
    const stale = await olderPending;
    expect(stale.content[0].text).not.toContain("STALE CONCURRENT RELEASE");
    expect(stale.content[0].text).not.toContain(newerRelease);
    expect(s.entries.at(-1).data.pins).toEqual([{ id, release }]);
  });

  test("a concurrent exact lookup rechecks the pin accepted while it was pending", async () => {
    const newerRelease = "d".repeat(64);
    let releasePending: (() => void) | undefined;
    const pending = new Promise<void>(resolve => { releasePending = resolve; });
    const s = setup(async body => {
      if (body.id === id && body.release === release) return skill;
      if (body.id === id) {
        await pending;
        return { ...skill, release: newerRelease, content: "UNPINNED EXACT RESULT", resources: [{ name, handle: `${newerRelease}/${id}/${name}` }] };
      }
      return skill;
    });
    const exact = s.run({ id });
    await s.run({ query: "accept first revision" });
    releasePending!();
    const result = await exact;
    expect(result.content[0].text).toContain("Use MV3.");
    expect(result.content[0].text).not.toContain("UNPINNED EXACT RESULT");
    expect(result.content[0].text).not.toContain(newerRelease);
    expect(s.entries.at(-1).data.pins).toEqual([{ id, release }]);
    expect(s.requests.at(-1)!.body).toMatchObject({ id, release });
  });

  test("a blank auth token fails closed without making a request", async () => {
    const s = setup(() => skill, "free-pi", "  \t");
    const result = await s.run({ query: "Build an extension" });
    expect(result.isError).toBe(true);
    expect(s.requests).toHaveLength(0);
  });

  test("a lookup started before session_start cannot append its result to the new session", async () => {
    let complete: ((value: unknown) => void) | undefined;
    const pendingReply = new Promise<unknown>(resolve => { complete = resolve; });
    const s = setup(() => pendingReply);
    const lookup = s.run({ query: "old session skill" });
    s.emit("session_start");
    complete!(skill);
    await lookup;
    expect(s.entries).toHaveLength(0);
    const before = s.requests.length;
    await s.run({ id });
    expect(s.requests[before]!.body).not.toHaveProperty("release");
  });

  test("a names-only response from the previous model cannot authorize a private id lookup", async () => {
    let completeNames: ((value: unknown) => void) | undefined;
    const pendingNames = new Promise<unknown>(resolve => { completeNames = resolve; });
    let notifyStart!: () => void;
    const started = new Promise<void>(resolve => { notifyStart = resolve; });
    let namesRequests = 0;
    const s = setup(body => {
      if (body.names) {
        notifyStart();
        namesRequests++;
        return namesRequests === 1 ? pendingNames : { kind: "names", names: [id] };
      }
      return skill;
    }, "free-pi-private");
    const oldLookup = s.run({ id });
    await started;
    s.emit("model_select", { model: { provider: "free-pi-private", id: "new-private-model" } });
    completeNames!({ kind: "names", names: [id] });
    await oldLookup;
    await s.run({ id });
    expect(namesRequests).toBe(2);
    expect(s.requests[2]!.body.id).toBe(id);
  });

  test("private request policy follows the assistant tool call across a model switch", async () => {
    const toolCallId = "private-turn-call";
    const s = setup(body => body.names ? { kind: "names", names: [id] } : skill, "free-pi-private");
    const call = { type: "toolCall", id: toolCallId, name: SKILL_TOOL_NAME, arguments: { query: "private search text" } };
    const assistant = { role: "assistant", provider: "free-pi-private", content: [call] };
    s.entries.push({ type: "message", message: assistant });
    s.emit("message_end", { message: assistant });
    s.ctx.model.provider = "free-pi";
    await s.run({ query: "private search text" }, undefined, toolCallId, false);
    expect(s.requests[0]!.body.names).toBe(true);
    expect(s.requests[0]!.body).not.toHaveProperty("query");
    expect(s.requests[0]!.body.stacks).toEqual([]);
    expect(s.requests[0]!.body).not.toHaveProperty("model");
    expect(s.requests[0]!.body).not.toHaveProperty("profile");
    expect(JSON.stringify(s.requests[0]!.body)).not.toContain("private search text");
  });

  test("a user turn started on a private model stays private when it switches before tool execution", async () => {
    const toolCallId = "private-origin-call";
    const s = setup(body => body.names ? { kind: "names", names: [id] } : skill, "free-pi-private");
    s.emit("before_provider_request", { payload: { messages: [{ role: "user", content: "private task" }] } });
    s.emit("model_select", { model: { provider: "free-pi", id: "public-model" } });
    s.ctx.model.provider = "free-pi";
    const assistant = { role: "assistant", provider: "free-pi-private", content: [{ type: "toolCall", id: toolCallId, name: SKILL_TOOL_NAME, arguments: { query: "inbound private task" } }] };
    s.entries.push({ type: "message", message: assistant });
    s.emit("message_end", { message: assistant });
    await s.run({ query: "inbound private task" }, undefined, toolCallId, false);
    expect(s.requests[0]!.body.names).toBe(true);
    expect(s.requests[0]!.body).not.toHaveProperty("query");
    expect(s.requests[0]!.body.stacks).toEqual([]);
  });

  test("a restored placeholder never enters a skill selector, even with Shield toggled off", async () => {
    const vault = new SecretVault("unused-secret-vault", { persist: false });
    const secret = "witness-synthetic-credential-42";
    const placeholder = vault.tokenize(secret, "API_KEY");
    const shield = new SecretShield({ vault, enabled: false });
    const s = setup(() => skill, "free-pi", "jwt", [createSecretShieldExtension(shield)], shield);
    const args = { query: placeholder };
    await s.emit("tool_call", { input: args });
    expect(vault.resolve(placeholder)).toBe(secret);
    await s.run(args);
    expect(s.requests).toHaveLength(0);
  });

  test("an unvaulted credential is never sent in a search", async () => {
    const s = setup(() => skill);
    const query = "read this with ghp_" + "w".repeat(36);
    expect((await s.run({ query })).isError).toBe(true);
    expect(s.requests).toHaveLength(0);
  });

  test("a failed slash lookup and a model tool call share one user turn", async () => {
    const s = setup(() => new Response("", { status: 503 }));
    const command = await s.emit("input", { source: "interactive", text: `/skill:${id} help` });
    await s.emit("before_agent_start", { systemPrompt: "system" });
    await s.emit("message_start", { message: { role: "user", content: command.text } });
    expect((await s.run({ id })).content[0].text).toContain("Do not retry");
    expect((await s.run({ id })).content[0].text).toContain("already failed");
    expect(s.requests).toHaveLength(2);
    await s.emit("input", { source: "interactive", text: "try again" });
    await s.run({ id });
    expect(s.requests).toHaveLength(3);
  });

  test("a guide keeps its release while a model change selects a different body", async () => {
    const flash = "1".repeat(24);
    const s = setup(body => body.profile === flash ? { ...skill, content: "Flash instructions", variant: flash } : skill);
    await s.emit("before_provider_request", { payload: { messages: [] } });
    await s.emit("after_provider_response", { headers: { "x-freepi-skill-profile": flash } });
    expect((await s.run({ id })).content[0].text).toContain("Flash instructions");
    s.ctx.model.id = "model-y";
    await s.emit("model_select", { model: s.ctx.model });
    await s.emit("before_provider_request", { payload: { messages: [] } });
    await s.emit("after_provider_response", { headers: { "x-freepi-skill-profile": "2".repeat(24) } });
    expect((await s.run({ id })).content[0].text).toContain(skill.content);
    expect(s.requests[1]!.body).toMatchObject({ id, release, profile: "2".repeat(24) });
  });

  test("a resumed session can reopen a returned resource from its pinned guide", async () => {
    const s = setup(body => body.resource ? { kind: "resource", name, release, id, content: "Appendix after resume" } : skill);
    await s.run({ query: "load guide and resource" });
    s.emit("session_start", { reason: "resume" });
    const resourceResult = await s.run({ resource });
    expect(resourceResult.content[0].text).toContain("Appendix after resume");
    expect(s.requests.at(-1)!.body.resource).toBe(resource);
  });

  test("session tree changes cannot reuse resource handles from another branch", async () => {
    const branchA = setup(body => body.resource ? { kind: "resource", name, release, id, content: "Branch A resource" } : skill);
    await branchA.run({ query: "load branch A guide" });
    branchA.entries.splice(0, branchA.entries.length, {
      type: "custom", customType: "freepi_skill_pins", data: { pins: [{ id: "other-guide", release: "b".repeat(64) }] },
    });
    await branchA.emit("session_tree", { newLeafId: "branch-b", oldLeafId: "branch-a" });
    const requestsBefore = branchA.requests.length;
    const oldResource = await branchA.run({ resource });
    expect(oldResource.isError).toBe(true);
    expect(branchA.requests).toHaveLength(requestsBefore);
  });

  test("explicit slash loading after compaction consumes restoration to avoid a duplicate lookup", async () => {
    const s = setup(() => skill);
    await s.run({ query: "load for compaction" });
    await s.emit("session_compact", { reason: "manual" });
    const input = await s.emit("input", { source: "interactive", text: `/skill:${id} continue the task` });
    expect(input.text).toContain("Use MV3.");
    const afterInput = s.requests.length;
    await s.emit("before_agent_start", { systemPrompt: "system" });
    expect(s.requests).toHaveLength(afterInput);
  });

  test("slash skill blocks use the installed SDK format and a non-path location", async () => {
    const s = setup(() => skill);
    const expanded = await s.emit("input", { source: "interactive", text: `/skill:${id} keep working` });
    const parsed = parseSkillBlock(expanded.text);
    expect(parsed).not.toBeNull();
    expect(parsed!.name).toBe(id);
    expect(parsed!.location).not.toMatch(/^(?:\/|[A-Za-z]:[\\/])/);
    expect(parsed!.userMessage).toBe("keep working");
    const withoutArgs = await s.emit("input", { source: "interactive", text: `/skill:${id}` });
    expect(parseSkillBlock(withoutArgs.text)?.name).toBe(id);
    expect(withoutArgs.text.endsWith("</skill>")).toBe(true);
  });

  test("private lookup verifies a saved id against its pinned release", async () => {
    const s = setup(body => body.names && body.release === release
      ? { kind: "names", names: [id] }
      : body.id === id && body.release === release ? skill : { kind: "names", names: [] }, "free-pi-private");
    s.entries.push({ type: "custom", customType: "freepi_skill_pins", data: { pins: [{ id, release }] } });
    s.emit("session_start", { reason: "resume" });
    const found = await s.run({ id });
    expect(found.content[0].text).toContain("Use MV3.");
    expect(s.requests[0]!.body).toMatchObject({ names: true, release });
    expect(s.requests[1]!.body).toMatchObject({ id, release });
  });
});
