import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { activeGuides, guideLine, GUIDE_LINE_ENTRY, GUIDE_MESSAGE, guideQuery, MAX_GUIDE_BYTES } from "../src/auto-guide";
import { buildGoalContinuationPrompt, buildGoalInitialPrompt } from "../src/goal-mode";
import { SecretShield } from "../src/secret-shield";
import { SecretVault } from "../src/secret-vault";
import { createSkillToolExtension, SKILL_TOOL_NAME } from "../src/skill-tool";

const release = "a".repeat(64);
const guide = (id: string, title: string, content = `Rules of ${id}.`) => ({ id, title, variant: "default", content, resources: [] });
const game = { kind: "auto", release, bytes: 1, guides: [guide("quickstart-browser-game", "Browser game"), guide("game-textures", "Game textures")] };

function setup(answer: (body: any) => unknown, over: { enabled?: boolean; allowed?: boolean; provider?: string; entries?: any[]; saved?: string[]; tools?: string[] } = {}) {
  const handlers: Record<string, ((...a: any[]) => any)[]> = {};
  const entries: any[] = over.entries ?? [];
  const requests: any[] = [];
  const notes: string[] = [];
  const commands: Record<string, any> = {};
  const state = { enabled: over.enabled ?? true, allowed: over.allowed ?? true };
  let tool: any;
  const ctx = {
    model: { provider: over.provider ?? "free-pi", id: "model-x" }, cwd: "/w", isProjectTrusted: () => false,
    sessionManager: { getBranch: () => entries, getSessionId: () => "s" },
    ui: { notify: (m: string) => notes.push(m) },
  };
  const vault = new SecretVault("unused-auto-guide-vault", { persist: false });
  for (const value of over.saved ?? []) vault.tokenize(value, "SECRET");
  const ext = createSkillToolExtension({
    secretShield: new SecretShield({ vault, enabled: true }),
    baseUrl: "https://api.test", getToken: () => "jwt", version: "1", stacks: () => [], publicTools: [SKILL_TOOL_NAME, ...(over.tools ?? [])],
    fetchImpl: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      requests.push(body);
      const aborted = new Promise<never>((_r, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
      const reply = await Promise.race([answer(body), aborted]);
      return reply instanceof Response ? reply : Response.json(reply);
    }) as typeof fetch,
    autoGuides: { enabled: () => state.enabled, setEnabled: (v) => ((state.enabled = v), true), allowed: () => state.allowed },
  });
  (typeof ext === "function" ? ext : ext.factory)({
    registerTool: (t: any) => (tool = t), registerCommand: (n: string, c: any) => (commands[n] = c), registerEntryRenderer() {},
    on: (e: string, h: any) => void (handlers[e] ??= []).push(h),
    getCommands: () => [], getActiveTools: () => [SKILL_TOOL_NAME, ...(over.tools ?? [])],
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
  } as unknown as ExtensionAPI);
  const emit = async (event: string, data: any = {}) => {
    const out: any[] = [];
    for (const h of handlers[event] ?? []) { const r = await h(data, ctx); if (r) out.push(r); }
    return out;
  };
  /** One message from a person, as pi runs it: input, before_agent_start, then the messages are stored. */
  const say = async (text: string, source = "interactive") => {
    await emit("input", { text, source });
    const messages = (await emit("before_agent_start", { messageType: "user", prompt: text })).map((r) => r.message).filter(Boolean);
    for (const m of messages) { entries.push({ type: "custom_message", ...m }); await emit("message_end", { message: { role: "custom", ...m } }); }
    return messages;
  };
  return { ctx, emit, say, entries, requests, notes, commands, state, run: (args: any) => {
    for (const h of handlers.message_end ?? []) h({ message: { role: "assistant", provider: ctx.model.provider, content: [{ type: "toolCall", id: "c" }] } }, ctx);
    return tool.execute("c", args, undefined, undefined, ctx);
  } };
}
const user = { role: "user", content: "hi", timestamp: 1 };
const summary = { role: "compactionSummary", summary: "s", timestamp: 1 };

describe("automatic guides", () => {
  test("a request loads the guide before the first model call, with one line for the person", async () => {
    const s = setup(() => game);
    const [message] = await s.say("make me a 3d game");
    expect(s.requests).toHaveLength(1);
    expect(s.requests[0]).toMatchObject({ query: "make me a 3d game", auto: true, client: "cli" });
    expect(s.requests[0].loaded).toBeUndefined();
    expect(message).toMatchObject({ customType: GUIDE_MESSAGE, display: false });
    expect(message.content.map((b: any) => b.text).slice(1)).toEqual(["Rules of quickstart-browser-game.", "Rules of game-textures."]);
    const lines = s.entries.filter((e) => e.customType === GUIDE_LINE_ENTRY);
    expect(lines).toHaveLength(1);
    expect(guideLine(lines[0].data.titles)).toBe("Using guide: Browser game, Game textures");
  });

  test("the automatic lookup and find_skill name the 3D kit only while check_3d_model is active", async () => {
    const many = Array.from({ length: 200 }, (_, i) => `tool_${i}`);
    for (const tools of [["check_3d_model"], [...many, "check_3d_model"], many]) {
      const s = setup(() => ({ kind: "none" }), { tools });
      await s.say("make me a 3d dragon");
      await s.run({ query: "3d dragon" });
      expect(s.requests.map((r) => r.auto)).toEqual([true, undefined]);
      for (const r of s.requests) {
        expect(r.tools.filter((t: string) => t === "kit_3d_v2")).toHaveLength(tools.includes("check_3d_model") ? 1 : 0);
        expect(r.tools.length).toBeLessThanOrEqual(128);
      }
    }
  });

  test("a follow-up names the loaded guides and never adds one twice", async () => {
    const s = setup((body) => (body.loaded ? { kind: "none" } : game));
    await s.say("make me a 3d game");
    expect(await s.say("make it photorealistic")).toEqual([]);
    expect(s.requests[1].loaded).toEqual(["quickstart-browser-game", "game-textures"]);
    // A server that sends a loaded guide again is not believed.
    const t = setup(() => game);
    await t.say("make me a 3d game");
    expect(await t.say("add textures")).toEqual([]);
  });

  test("find_skill does not paste a guide that is already loaded in full", async () => {
    const s = setup((body) => (body.auto ? game : { kind: "skill", id: "quickstart-browser-game", description: "d", release, variant: "default", content: "Rules of quickstart-browser-game.", resources: [] }));
    await s.say("make me a 3d game");
    expect((await s.run({ query: "browser game" })).content[0].text).toContain("already loaded");
  });

  test("after a compaction the guide goes back in at one fixed place, after one check", async () => {
    const s = setup((body) => (body.names ? { kind: "names", names: ["quickstart-browser-game"] } : body.loaded ? { kind: "none" } : game));
    await s.say("make me a 3d game");
    const live = { role: "custom", ...s.entries.find((e) => e.customType === GUIDE_MESSAGE) };
    expect(await s.emit("context", { messages: [user, live] })).toEqual([]);
    await s.emit("session_compact", { reason: "threshold", willRetry: false });
    const [a] = await s.emit("context", { messages: [summary, user] });
    const [b] = await s.emit("context", { messages: [summary, user, { role: "assistant", content: [] }] });
    expect(a.messages).toHaveLength(3);
    // game-textures was withdrawn by the server, so it stays out.
    expect(a.messages[1].details.guides).toEqual([{ id: "quickstart-browser-game", title: "Browser game" }]);
    expect(b.messages[1]).toEqual(a.messages[1]);
    expect(s.requests.filter((r) => r.names)).toEqual([expect.objectContaining({ names: true, release })]);
    await s.say("add textures");
    expect(s.requests.at(-1).loaded).toContain("quickstart-browser-game");
  });

  test("a guide loaded by hand still goes back in when a follow-up also looks up guides", async () => {
    const hand = { kind: "skill", id: "budget-sheet", description: "d", release, variant: "default", content: "Hand guide.", resources: [] };
    const s = setup((body) => (body.auto ? game : body.names ? { kind: "names", names: ["budget-sheet"] } : hand));
    await s.run({ query: "budget" });
    await s.emit("session_compact", { reason: "manual", willRetry: false });
    expect((await s.say("make me a 3d game")).map((m) => m.customType).sort()).toEqual(["freepi-guides", "freepi-skill"]);
  });

  test("a compaction between the message and its run does not lose the guide", async () => {
    const s = setup(() => game);
    await s.emit("input", { text: "make me a 3d game", source: "interactive" });
    await s.emit("session_compact", { reason: "threshold", willRetry: false });
    expect(await s.emit("before_agent_start", { messageType: "user", prompt: "make me a 3d game" })).toHaveLength(1);
  });

  test("a message queued during a run gets its guide just before it, and does not take the first message's guide", async () => {
    const sheet = { kind: "auto", release, guides: [guide("budget-sheet", "Spreadsheet")] };
    const s = setup((body) => (body.query.includes("sheet") ? sheet : game));
    await s.emit("input", { text: "make me a 3d game", source: "interactive" });
    await s.emit("input", { text: "then a budget sheet", source: "interactive", streamingBehavior: "followUp" });
    await s.emit("input", { text: "thanks", source: "interactive", streamingBehavior: "steer" });
    const [first] = await s.emit("before_agent_start", { messageType: "user", prompt: "make me a 3d game" });
    s.entries.push({ type: "custom_message", ...first.message });
    expect(await s.emit("turn_end", { outcome: "aborted", entries: [] })).toEqual([]);
    const other = { type: "custom", customType: "other" };
    const [{ entries }] = await s.emit("turn_end", { outcome: "completed", entries: [other] });
    expect(entries.map((e: any) => e.customType)).toEqual(["other", GUIDE_MESSAGE, GUIDE_LINE_ENTRY]);
    expect(await s.emit("turn_end", { outcome: "completed", entries: [] })).toEqual([]);
  });

  test("a model or chat that changed during the lookup gets no guide", async () => {
    for (const change of [(s: any) => s.emit("model_select", { model: { provider: "free-pi", id: "other" } }), (s: any) => void (s.state.allowed = false), (s: any) => void (s.ctx.model.provider = "anthropic")]) {
      const s = setup(() => game);
      await s.emit("input", { text: "make me a 3d game", source: "interactive" });
      await change(s);
      expect(await s.emit("before_agent_start", { messageType: "user", prompt: "x" })).toEqual([]);
      expect(s.entries).toEqual([]);
    }
  });

  test("putting a guide back asks nothing on the user's own key, with tools off or in a private chat", async () => {
    for (const change of [(s: any) => void (s.ctx.model.provider = "anthropic"), (s: any) => void (s.state.allowed = false)]) {
      const s = setup(() => game);
      await s.say("make me a 3d game");
      await s.emit("session_compact", { reason: "overflow", willRetry: true });
      change(s);
      expect(await s.emit("context", { messages: [summary, user] })).toEqual([]);
      expect(await s.emit("before_agent_start", { messageType: "user", prompt: "x" })).toEqual([]);
      expect(s.requests).toHaveLength(1);
    }
  });

  test("a guide that was put back keeps its place when find_skill returns it too", async () => {
    const full = { kind: "skill", id: "quickstart-browser-game", description: "d", release, variant: "default", content: "Rules of quickstart-browser-game.", resources: [] };
    const s = setup((body) => (body.names ? { kind: "names", names: ["quickstart-browser-game"] } : body.auto ? game : full));
    await s.say("make me a 3d game");
    await s.emit("session_compact", { reason: "threshold", willRetry: false });
    const [a] = await s.emit("context", { messages: [summary, user] });
    const again = await s.run({ query: "browser game" });
    expect(again.content[0].text).toContain("already loaded");
    const toolResult = { role: "toolResult", toolName: SKILL_TOOL_NAME, content: [{ type: "text", text: JSON.stringify(full) }] };
    const [b] = await s.emit("context", { messages: [summary, user, toolResult] });
    expect(b.messages.slice(0, 2)).toEqual(a.messages.slice(0, 2));
  });

  test("one message waits at most 1.5 seconds in total", async () => {
    const s = setup((body) => (body.names || body.loaded ? new Promise(() => {}) : game));
    await s.say("make me a 3d game");
    await s.emit("session_compact", { reason: "manual", willRetry: false });
    const started = Date.now();
    await s.say("add a boss");
    await s.emit("context", { messages: [summary, user] });
    expect(Date.now() - started).toBeLessThan(2200);
  });

  test("a guide named with /skill: is not looked up again, also when it is unavailable", async () => {
    const s = setup((body) => (body.auto ? game : { kind: "none" }));
    await s.emit("input", { text: "/skill:nope make me a 3d game", source: "interactive" });
    expect(s.requests.filter((r) => r.auto)).toEqual([]);
  });

  test("goal and remote prompts look up what the person asked for, never a goal's own next step", async () => {
    const s = setup(() => ({ kind: "none" }));
    await s.say(buildGoalInitialPrompt("make me a 3d game", 15, 20), "extension");
    await s.say(buildGoalContinuationPrompt({ objective: "make me a 3d game", stepsUsed: 1, maxSteps: 15, deadlineAt: 0 } as never), "extension");
    await s.say("build a landing page", "extension");
    expect(s.requests.map((r) => r.query)).toEqual(["make me a 3d game", "build a landing page"]);
  });

  test("no lookup when off, private, on the user's own key, or when the text holds a secret", async () => {
    for (const over of [{ enabled: false }, { allowed: false }, { provider: "anthropic" }, { provider: "free-pi-private" }]) {
      const s = setup(() => game, over);
      expect(await s.say("make me a 3d game")).toEqual([]);
      expect(s.requests).toHaveLength(0);
    }
    const s = setup(() => game);
    await s.say(`make me a 3d game with key sk-ant-api03-${"Ab1".repeat(31)}AA`);
    await s.say(`publish my game with npm_${"Ab12".repeat(9)}`);
    expect(s.requests).toHaveLength(0);
  });

  test("a word that holds a saved secret is left out, without a mark, and the rest of the request still finds the guide", async () => {
    const s = setup(() => game, { saved: ["keys", "dev"] });
    expect(await s.say("make a 3d racing game with arrow keys")).toHaveLength(1);
    await s.say("make a developer dashboard with a dev server");
    expect(s.requests.map((r) => r.query)).toEqual(["make a 3d racing game with arrow", "make a dashboard with a server"]);
  });

  const key = `sk-ant-api03-${"Ab1".repeat(31)}AA`;
  const npm = `npm_${"Ab12".repeat(9)}`;
  const send = async (saved: string[], text: string): Promise<string | undefined> => {
    const s = setup(() => game, { saved });
    await s.say(text);
    return s.requests[0]?.query;
  };

  test("no part of a saved value reaches the lookup", async () => {
    const saved = ["hunter22", "hunter2", "2wolf", key];
    expect(await send(saved, "make a game with hunter22 and hunter2")).toBe("make a game with and");
    expect(await send(saved, "make a game about hunter2wolf today")).toBe("make a game about today"); // two values that overlap
    expect(await send(saved, `make a game with ${key}`)).toBe("make a game with");
    expect(await send(saved, 'make a game with password="hunter22"')).toBe("make a game with");
    // Whole only once the words are joined.
    expect(await send(["correct horse battery"], "make a game, correct\nhorse `x` battery")).toBe("make a game,");
    // Across the 300-character cut, and moved in front of it by another dropped word.
    expect(await send(["correct horse battery"], `${"game ".repeat(58)}correct\nhorse battery`)).toBe("game ".repeat(58).trim());
    expect(await send(["hunter2", "correct horse battery"], `${"hunter2 ".repeat(20)}${"game ".repeat(27)}correct\nhorse battery`)).toBe("game ".repeat(27).trim());
    // Joined with the next line, both values overlap; on their own lines only the second is whole.
    const two = ["correct horse battery", "battery staple"];
    expect(await send(two, "make a game, correct horse\nbattery staple")).toBe("make a game,");
    expect(await send(two, "make a game, correct horse\nbattery staple with cars")).toBeUndefined();
    // Dropping one value completes another.
    expect(await send(["keys", "correct horse"], "make a game, correct keys horse")).toBe("make a game,");
    expect(await send(["blue moon", "correct horse"], "make a game, correct blue\nmoon horse")).toBeUndefined();
  });

  test("a secret that is not saved stops the lookup, also when saved values or the cleaning hide its shape", async () => {
    expect(await send(["hunter2"], `make a game with hunter2 and ${npm}`)).toBeUndefined();
    expect(await send(["hunter22"], `make a game with npm_${"Ab12".repeat(4)}hunter22${"Ab12".repeat(3)}`)).toBeUndefined(); // a saved value inside it
    expect(await send(["hunter2"], `make a game with hunter2${npm} please`)).toBe("make a game with please"); // glued to a saved value
    expect(await send(["hunter2"], "make a game with hunter2 and api_key=$LOCAL_KEY")).toBeUndefined();
    expect(await send(["password"], 'make a game with password="abc"')).toBeUndefined(); // a saved word that is also a key name
    expect(await send([], "make a game, token `x` = abcdefgh1234")).toBeUndefined();
    expect(await send([], `${"game ".repeat(57)}token \`x\` = abcdefgh1234`)).toBeUndefined(); // only its start is before the cut
    expect(await send([], `make a game with \`${npm}\``)).toBeUndefined(); // in code, which is never sent
    const [a, b] = ["abandon ability able about above absent", "absorb abstract absurd abuse access accident"];
    expect(await send([], `make a wallet. My seed phrase: ${a}\n${b}`)).toBeUndefined();
    expect(await send([], `my seed phrase is:\n${a}\n${b}\nmake a wallet game with it`)).toBeUndefined();
    expect(await send(["about"], `make a wallet. My seed phrase: ${a}\n${b}`)).toBeUndefined(); // one of its words is saved
    expect(await send([], `${"game ".repeat(46)}seed phrase: ${a}\n${b}`)).toBeUndefined(); // only its start is before the cut
    expect(await send([`${a} ${b}`], `make a wallet game. My seed phrase: ${a} ${b}`)).toBe("make a wallet game. My seed phrase:");
  });

  test("an older server, a bad reply or a slow one just continues", async () => {
    const big = { ...game, guides: [guide("a", "A", "x".repeat(MAX_GUIDE_BYTES + 1))] };
    const escape = { ...game, guides: [guide("a", "A\u001b[2J")] };
    for (const reply of [new Response("{}", { status: 400 }), big, escape, { kind: "choices", choices: [] }, { ...game, guides: [guide("a", "A"), guide("a", "A")] }]) {
      expect(await setup(() => reply).say("make me a 3d game")).toEqual([]);
    }
    const started = Date.now();
    expect(await setup(() => new Promise(() => {})).say("make me a 3d game")).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  test("/guides off stops lookups and /guides on starts them", async () => {
    const s = setup(() => game);
    await s.commands.guides.handler("off", s.ctx);
    expect(await s.say("make me a 3d game")).toEqual([]);
    await s.commands.guides.handler("on", s.ctx);
    expect(await s.say("make me a 3d game")).toHaveLength(1);
    expect(s.notes).toEqual(["Automatic guides are off. Turn them on with /guides on.", "Automatic guides are on. Turn them off with /guides off."]);
  });

  test("the query leaves out code, paths, links and mail addresses, and stops at 300 characters", () => {
    expect(guideQuery("make a three.js game in src/game/main.ts like https://x.test/a and ./b.ts, mail me@x.io\n```js\nsecretCode()\n```\n`rm x` with 2D/3D art"))
      .toBe("make a three.js game in like and mail with 2D/3D art");
    expect(guideQuery("read /Users/me/plan.md and C:\\Users\\me\\x.txt then @src/app.ts")).toBe("read and then");
    expect(guideQuery("open 'C:\\Work\\Project Phoenix Mockups\\index.html' please")).toBe("open please");
    expect(guideQuery("word ".repeat(200))!.length).toBeLessThanOrEqual(300);
    for (const text of ["/skill:x do it", "```\ncode\n```", "", "?"]) expect(guideQuery(text)).toBeUndefined();
  });

  test("old guides give way when they do not all fit", () => {
    const entry = (id: string) => ({ type: "custom_message", customType: GUIDE_MESSAGE, display: false, content: [{ type: "text", text: "i" }, { type: "text", text: "x".repeat(30_000) }], details: { release, guides: [{ id, title: id }] } });
    expect(activeGuides([entry("old"), entry("new")]).map((m) => m.details.guides[0]!.id)).toEqual(["new"]);
  });
});
