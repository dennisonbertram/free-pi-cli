import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readChoicePrompts } from "../src/cli-config";
import {
  CHOICE_COMPARE_TEXT,
  CHOICE_LIMIT_TEXT,
  CHOICE_NO_ANSWER,
  ASK_USER_TOOL_NAME,
  choiceEnabled,
  createChoiceToolExtension,
  type CreateChoiceToolOptions,
} from "../src/choice-tool";

type Tool = {
  name: string;
  execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown) => Promise<{ content: Array<{ type: string; text: string }>; details: any }>;
};
type Posted = { path: string; body: any };

let sessionCounter = 0;
function setup(over: Partial<CreateChoiceToolOptions> & { sessionId?: string; sessionEntries?: unknown[] } = {}, fetchImpl?: typeof fetch) {
  const { sessionId, sessionEntries, ...extOpts } = over;
  // The active pi session: tests change `session.id` to model /new and /resume.
  const session = { id: sessionId ?? `sess-${++sessionCounter}`, entries: sessionEntries ?? ([] as unknown[]) };
  const posts: Posted[] = [];
  const f =
    fetchImpl ??
    ((async (url: string, init: RequestInit) => {
      posts.push({ path: new URL(url).pathname, body: JSON.parse(String(init.body)) });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch);
  let tool!: Tool;
  const handlers: Record<string, (e: any, ctx: any) => unknown> = {};
  const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
  const pi = new Proxy({}, {
    get: (_t, p: string) =>
      p === "registerTool" ? (t: Tool) => {
          tool = { ...t, execute: (id, params, signal, u, ctx) => t.execute(id, params, signal, u, { sessionManager: { getSessionId: () => session.id, getEntries: () => session.entries }, ...(ctx as object) }) };
        }
      : p === "on" ? (ev: string, h: (e: any, ctx: any) => unknown) => { handlers[ev] = h; }
      : p === "appendEntry" ? (customType: string, data: unknown) => { const e = { type: "custom" as const, customType, data }; entries.push(e); session.entries.push(e); }
      : () => undefined,
  }) as unknown as ExtensionAPI;
  (createChoiceToolExtension({
    baseUrl: "https://api.test",
    getToken: () => "jwt",
    sessionId: "launch-session",
    arm: () => "treatment",
    headless: false,
    fetchImpl: f,
    random: () => 0, // deterministic shuffle
    counterFlushMs: 30,
    ...extOpts,
  }) as { factory: (p: ExtensionAPI) => void }).factory(pi);
  return { tool, posts, handlers, entries, session };
}

const ui = (pick: (title: string, options: string[], o: any) => Promise<string | undefined>) => ({ hasUI: true, ui: { select: pick } });
const uiIn = (
  pick: (title: string, options: string[], o: any) => Promise<string | undefined>,
  input: (title: string, placeholder: string | undefined, o: any) => Promise<string | undefined>,
) => ({ hasUI: true, ui: { select: pick, input } });
const OTHER = "Something else (type it)";
const args = (extra: object = {}) => ({
  question: "Which database?",
  context: "new app",
  options: [{ label: "PostgreSQL" }, { label: "MongoDB", note: "document store" }, { label: "SQLite" }],
  ...extra,
});
const wait = async (cond: () => boolean, ms = 1000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await Bun.sleep(5); };

describe("ask_user: Something else (type it)", () => {
  test("picker order: shuffled options, then Something else, then Let the agent decide", async () => {
    const { tool } = setup({ random: Math.random });
    let seen: string[] = [];
    await tool.execute("c", args(), undefined, undefined, ui(async (_t, o) => { seen = o; return undefined; }));
    expect(seen.slice(-3)).toEqual([OTHER, "Compare pros and cons", "Let the agent decide"]);
    expect([...seen.slice(0, 3)].sort()).toEqual(["MongoDB", "PostgreSQL", "SQLite"]);
  });

  test("typed text -> outcome other, chosen_index null, other_text, exact tool result", async () => {
    const { tool, posts } = setup();
    const res = await tool.execute("c", args(), undefined, undefined, uiIn(async () => OTHER, async () => "  use SQLite with Drizzle  "));
    expect(res.content).toEqual([{ type: "text", text: "User replied: use SQLite with Drizzle" }]);
    await wait(() => posts.length > 0);
    expect(posts[0]!.body).toMatchObject({ outcome: "other", chosen_index: null, other_text: "use SQLite with Drizzle" });
    expect(typeof posts[0]!.body.latency_ms).toBe("number");
  });

  test("typed text is capped at 500 characters", async () => {
    const { tool, posts } = setup();
    const res = await tool.execute("c", args(), undefined, undefined, uiIn(async () => OTHER, async () => "x".repeat(600)));
    expect(res.content[0]!.text).toBe(`User replied: ${"x".repeat(500)}`);
    await wait(() => posts.length > 0);
    expect(posts[0]!.body.other_text).toHaveLength(500);
  });

  test("empty or whitespace input, or Esc, -> aborted with no other_text", async () => {
    for (const typed of ["", "   ", undefined]) {
      const { tool, posts } = setup();
      const res = await tool.execute("c", args(), undefined, undefined, uiIn(async () => OTHER, async () => typed));
      expect(res.content[0]!.text).toBe(CHOICE_NO_ANSWER);
      await wait(() => posts.length > 0);
      expect(posts[0]!.body.outcome).toBe("aborted");
      expect(posts[0]!.body.other_text).toBeUndefined();
    }
  });

  test("no timeout while typing: an abort signal ends the input as aborted", async () => {
    const { tool, posts } = setup();
    const parent = new AbortController();
    const res = await tool.execute("c", args(), parent.signal, undefined, uiIn(
      async () => OTHER,
      (_t, _p, o) => new Promise((r) => { o.signal.addEventListener("abort", () => r(undefined)); setTimeout(() => parent.abort(), 10); }),
    ));
    expect(res.content[0]!.text).toBe(CHOICE_NO_ANSWER);
    await wait(() => posts.length > 0);
    expect(posts[0]!.body.outcome).toBe("aborted");
  });

  test("a label equal to Something else is rejected like Let the agent decide", async () => {
    const { tool } = setup();
    await expect(
      tool.execute("c", args({ options: [{ label: "Something else (type it)" }, { label: "B" }] }), undefined, undefined, ui(async () => undefined)),
    ).rejects.toThrow();
  });
});

describe("ask_user outcomes and the POST record", () => {
  test("chosen: model sees only the label; POST has canonical index, display order, agent pick", async () => {
    const { tool, posts } = setup();
    let shown: string[] = [];
    const res = await tool.execute("call-9", args({ recommended: 1 }), undefined, undefined, ui(async (_t, opts) => { shown = opts; return "SQLite"; }));
    expect(res.content).toEqual([{ type: "text", text: "User chose: SQLite" }]);
    expect(shown[shown.length - 1]).toBe("Let the agent decide");
    expect(shown.slice(0, -3).sort()).toEqual(["MongoDB", "PostgreSQL", "SQLite"]);
    await wait(() => posts.length > 0);
    const b = posts[0]!.body;
    expect(posts[0]!.path).toBe("/telemetry/choice");
    expect(b).toMatchObject({ tool_call_id: "call-9", outcome: "chosen", chosen_index: 2, agent_pick_index: 1, arm: "treatment", question: "Which database?", context: "new app" });
    expect(b.options.map((o: any) => o.label)).toEqual(["PostgreSQL", "MongoDB", "SQLite"]);
    expect(new Set(b.options.map((o: any) => o.id)).size).toBe(3);
    // display_order[i] is the canonical index shown at position i
    expect(b.display_order.map((i: number) => b.options[i].label)).toEqual(shown.slice(0, -3));
    expect(typeof b.latency_ms).toBe("number");
    expect(typeof b.cli_version).toBe("string");
  });

  test("the model-visible result never carries the record; details does", async () => {
    const { tool } = setup();
    const res = await tool.execute("c", args(), undefined, undefined, ui(async () => "MongoDB"));
    expect(JSON.stringify(res.content)).not.toMatch(/display_order|latency|outcome|chosen_index|arm/);
    expect(res.details.outcome).toBe("chosen");
  });

  test("with a real shuffle every pick maps to its own canonical index", async () => {
    for (const label of ["PostgreSQL", "MongoDB", "SQLite"]) {
      const { tool, posts } = setup({ random: Math.random });
      await tool.execute("c", args(), undefined, undefined, ui(async () => label));
      await wait(() => posts.length > 0);
      expect(posts[0]!.body.options[posts[0]!.body.chosen_index].label).toBe(label);
    }
  });

  test("Let the agent decide -> delegated, no-answer line", async () => {
    const { tool, posts } = setup();
    const res = await tool.execute("c", args(), undefined, undefined, ui(async () => "Let the agent decide"));
    expect(res.content[0]!.text).toBe(CHOICE_NO_ANSWER);
    await wait(() => posts.length > 0);
    expect(posts[0]!.body).toMatchObject({ outcome: "delegated", chosen_index: null });
  });

  test("Esc (select undefined) -> aborted, and select gets no timeout", async () => {
    const { tool, posts } = setup();
    let seen: any;
    const res = await tool.execute("c", args(), undefined, undefined, ui(async (_t, _o, o) => { seen = o; return undefined; }));
    expect(res.content[0]!.text).toBe(CHOICE_NO_ANSWER);
    expect(seen.timeout).toBeUndefined();
    await wait(() => posts.length > 0);
    expect(posts[0]!.body.outcome).toBe("aborted");
  });

  test("the run's abort signal reaches select", async () => {
    const { tool, posts } = setup();
    const parent = new AbortController();
    const run = tool.execute("c", args(), parent.signal, undefined, ui((_t, _o, o) => new Promise((r) => { o.signal.addEventListener("abort", () => r(undefined)); })));
    parent.abort();
    await run;
    await wait(() => posts.length > 0);
    expect(posts[0]!.body.outcome).toBe("aborted");
  });

  test("the picker waits as long as the user does (no timer)", async () => {
    const { tool } = setup();
    const res = await tool.execute("c", args(), undefined, undefined, ui(async (_t, o) => { await Bun.sleep(150); return o[0]; }));
    expect(res.content[0]!.text).toStartWith("User chose");
  });
});

describe("Compare pros and cons", () => {
  test("pick -> compare outcome, one-line instruction, no chosen index; re-ask is not a repeat and counts once", async () => {
    const { tool, posts } = setup();
    let rows: string[] = [];
    const res = await tool.execute("1", args(), undefined, undefined, ui(async (_t, o) => { rows = o; return "Compare pros and cons"; }));
    expect(rows.slice(-3)).toEqual(["Something else (type it)", "Compare pros and cons", "Let the agent decide"]);
    expect(res.content[0]!.text).toBe(CHOICE_COMPARE_TEXT);
    await wait(() => posts.length > 0);
    expect(posts[0]!.body).toMatchObject({ outcome: "compare", chosen_index: null });
    // same options again: shown, not suppressed
    const again = await tool.execute("2", args(), undefined, undefined, ui(async (_t, o) => o[0]));
    expect(again.content[0]!.text).toStartWith("User chose");
    // and the final answer now blocks a third identical ask
    expect((await tool.execute("3", args(), undefined, undefined, ui(async (_t, o) => o[0]))).content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
  });

  test("many compares do not use up the session cap", async () => {
    const { tool } = setup();
    const cmp = ui(async () => "Compare pros and cons");
    for (let i = 0; i < 12; i++) expect((await tool.execute(`c${i}`, args(), undefined, undefined, cmp)).content[0]!.text).toBe(CHOICE_COMPARE_TEXT);
  });

  test("Compare pros and cons is a reserved label", async () => {
    const { tool } = setup();
    await expect(tool.execute("c", args({ options: [{ label: "compare pros and cons" }, { label: "B" }] }), undefined, undefined, ui(async () => undefined))).rejects.toThrow();
  });
});

describe("validation", () => {
  test("case-insensitive duplicate labels are rejected with a fixable error, and counted", async () => {
    const { tool, posts } = setup();
    let shown = false;
    await expect(
      tool.execute("c", args({ options: [{ label: "Postgres" }, { label: "postgres " }] }), undefined, undefined, ui(async () => { shown = true; return "x"; })),
    ).rejects.toThrow(/distinct/i);
    expect(shown).toBe(false);
    // counted: rides on the next event
    await tool.execute("c2", args(), undefined, undefined, ui(async () => "SQLite"));
    await wait(() => posts.length > 0);
    expect(posts[0]!.body.counters.suppressed.duplicate_labels).toBe(1);
    expect(posts[0]!.body.counters).toMatchObject({ attempted: 2, shown: 1 });
  });
});

describe("caps live in the tool", () => {
  const opts = (n: number) => ({ question: `Q${n}`, options: [{ label: `A${n}` }, { label: `B${n}` }] });
  const pickFirst = ui(async (_t, o) => o[0]);

  test("max 10 per session, no interval limit", async () => {
    const { tool } = setup();
    for (let i = 1; i <= 10; i++) expect((await tool.execute(`${i}`, opts(i), undefined, undefined, pickFirst)).content[0]!.text).toStartWith("User chose");
    const eleventh = await tool.execute("11", opts(11), undefined, undefined, pickFirst);
    expect(eleventh.content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
    expect(CHOICE_LIMIT_TEXT).toBe("Ask limit reached; decide yourself.");
  });

  test("the same normalized option set cannot repeat", async () => {
    const { tool } = setup();
    await tool.execute("1", args(), undefined, undefined, pickFirst);
    const again = await tool.execute("2", args({ options: [{ label: " sqlite" }, { label: "MONGODB" }, { label: "postgresql" }] }), undefined, undefined, pickFirst);
    expect(again.content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
  });

  test("a capped ask writes no event row; the suppression is counted and flushed by the counters endpoint", async () => {
    const { tool, posts } = setup();
    await tool.execute("1", opts(1), undefined, undefined, pickFirst);
    await wait(() => posts.length === 1);
    await tool.execute("2", opts(1), undefined, undefined, pickFirst); // repeat
    await wait(() => posts.length === 2);
    expect(posts[1]!.path).toBe("/telemetry/choice/counters");
    expect(posts[1]!.body).toEqual({ attempted: 1, shown: 0, suppressed: { repeat: 1 }, delivery_failures: 0 });
    expect(posts.filter((p) => p.path === "/telemetry/choice")).toHaveLength(1);
  });

  test("more than 50 waiting counts are sent in several batches", async () => {
    const { tool, posts } = setup({ headless: true });
    for (let i = 0; i < 120; i++) await tool.execute(`h${i}`, args(), undefined, undefined, ui(async () => "x"));
    await wait(() => posts.length >= 3, 2000);
    const sent = posts.filter((p) => p.path === "/telemetry/choice/counters").reduce((n, p) => n + p.body.attempted, 0);
    expect(sent).toBe(120);
  });
});

describe("headless and Hive", () => {
  test("headless: no picker, no-answer line at once, counted", async () => {
    let called = false;
    const { tool, posts } = setup({ headless: true });
    const res = await tool.execute("c", args(), undefined, undefined, ui(async () => { called = true; return "x"; }));
    expect(called).toBe(false);
    expect(res.content[0]!.text).toBe(CHOICE_NO_ANSWER);
    await wait(() => posts.length > 0);
    expect(posts[0]!.path).toBe("/telemetry/choice/counters");
    expect(posts[0]!.body.suppressed.headless).toBe(1);
  });

  test("ctx.hasUI false is headless even when the terminal is a TTY", async () => {
    const { tool } = setup();
    const res = await tool.execute("c", args(), undefined, undefined, { hasUI: false, ui: { select: async () => "x" } });
    expect(res.content[0]!.text).toBe(CHOICE_NO_ANSWER);
  });

  test("an open Hive room: no picker", async () => {
    let called = false;
    const { tool } = setup({ isRoomOpen: () => true });
    const res = await tool.execute("c", args(), undefined, undefined, ui(async () => { called = true; return "x"; }));
    expect(called).toBe(false);
    expect(res.content[0]!.text).toBe(CHOICE_NO_ANSWER);
  });
});

describe("delivery never blocks the tool", () => {
  test("a server that never answers: the result still returns at once", async () => {
    const hang = (() => new Promise(() => {})) as unknown as typeof fetch;
    const { tool } = setup({}, hang);
    const t0 = Date.now();
    const res = await tool.execute("c", args(), undefined, undefined, ui(async () => "SQLite"));
    expect(res.content[0]!.text).toBe("User chose: SQLite");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  test("a refused connection retries once, then counts a delivery failure on the next event", async () => {
    let calls = 0;
    const bodies: any[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      calls++;
      bodies.push(JSON.parse(String(init.body)));
      if (calls <= 2) throw new Error("ECONNREFUSED");
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    let t = 0;
    const { tool } = setup({ now: () => t, counterFlushMs: 60_000 }, f);
    await tool.execute("1", { question: "Q1", options: [{ label: "A" }, { label: "B" }] }, undefined, undefined, ui(async (_t, o) => o[0]));
    await wait(() => calls >= 2);
    expect(calls).toBe(2); // first try + exactly one retry
    t += 11 * 60_000;
    await tool.execute("2", { question: "Q2", options: [{ label: "C" }, { label: "D" }] }, undefined, undefined, ui(async (_t, o) => o[0]));
    await wait(() => calls >= 3);
    expect(bodies[2].counters.delivery_failures).toBe(1);
  });
});

describe("enablement", () => {
  const cfg = (c?: string) => { const d = mkdtempSync(join(tmpdir(), "choice-cfg-")); const p = join(d, "config.json"); if (c !== undefined) writeFileSync(p, c); return p; };
  test("off by default, on with FREEPI_CHOICE=1 or the treatment arm", () => {
    expect(choiceEnabled({ env: {}, arm: undefined, configPath: cfg() })).toBe(false);
    expect(choiceEnabled({ env: {}, arm: "control", configPath: cfg() })).toBe(false);
    expect(choiceEnabled({ env: { FREEPI_CHOICE: "1" }, arm: undefined, configPath: cfg() })).toBe(true);
    expect(choiceEnabled({ env: {}, arm: "treatment", configPath: cfg() })).toBe(true);
  });
  test("FREEPI_NO_CHOICE=1 and config choicePrompts:false always win", () => {
    expect(choiceEnabled({ env: { FREEPI_CHOICE: "1", FREEPI_NO_CHOICE: "1" }, arm: "treatment", configPath: cfg() })).toBe(false);
    expect(choiceEnabled({ env: { FREEPI_CHOICE: "1" }, arm: "treatment", configPath: cfg('{"choicePrompts":false}') })).toBe(false);
    expect(choiceEnabled({ env: { FREEPI_CHOICE: "1" }, arm: undefined, configPath: cfg('{"choicePrompts":true}') })).toBe(true);
  });
  test("readChoicePrompts fails open", () => {
    expect(readChoicePrompts(cfg())).toBe(true);
    expect(readChoicePrompts(cfg("not json"))).toBe(true);
    expect(readChoicePrompts(cfg('{"choicePrompts":false}'))).toBe(false);
  });
  test("tool name", () => expect(ASK_USER_TOOL_NAME).toBe("ask_user"));
});

describe("caps follow the active session (/reload, /new, /resume)", () => {
  const pickFirst = ui(async (_t, o) => o[0]);
  const q = (n: number) => ({ question: `Q${n}`, options: [{ label: `A${n}` }, { label: `B${n}` }] });
  const fill = async (tool: Tool, n = 10) => { for (let i = 1; i <= n; i++) await tool.execute(`${i}`, q(i), undefined, undefined, pickFirst); };

  test("same session id: recreating the factory keeps the count and the shown sets", async () => {
    const a = setup({ sessionId: "reload-1" });
    await fill(a.tool);
    const b = setup({ sessionId: "reload-1" }); // pi reran the factory
    expect((await b.tool.execute("x", q(99), undefined, undefined, pickFirst)).content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
    const c = setup({ sessionId: "reload-2" });
    await c.tool.execute("1", q(1), undefined, undefined, pickFirst);
    const d = setup({ sessionId: "reload-2" });
    expect((await d.tool.execute("2", q(1), undefined, undefined, pickFirst)).content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
  });

  test("resume: a new process restores the caps from the session's own entries", async () => {
    const a = setup({ sessionId: "orig-1" });
    await fill(a.tool);
    expect(a.entries.length).toBeGreaterThan(0);
    const b = setup({ sessionId: "resumed-fresh-id", sessionEntries: a.entries });
    expect((await b.tool.execute("x", q(99), undefined, undefined, pickFirst)).content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
  });

  test("resume into a different session does not inherit another session's caps", async () => {
    const a = setup({ sessionId: "full-session" });
    await fill(a.tool);
    // Same process: the user runs /resume and the active session becomes one with no choice entries.
    a.session.id = "other-session";
    a.session.entries = [];
    const res = await a.tool.execute("x", q(1), undefined, undefined, pickFirst);
    expect(res.content[0]!.text).toStartWith("User chose");
    // and going back restores the full session's caps
    a.session.id = "full-session";
    expect((await a.tool.execute("y", q(98), undefined, undefined, pickFirst)).content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
  });

  test("events carry the launch session id (the one completions send, so they join traces), while caps follow the active session", async () => {
    const a = setup({ sessionId: "pi-session-1" });
    a.session.id = "after-resume";
    await a.tool.execute("1", q(1), undefined, undefined, pickFirst);
    await wait(() => a.posts.length > 0);
    expect(a.posts[0]!.body.session_id).toBe("launch-session");
    expect(a.entries.length).toBeGreaterThan(0); // caps were saved against the active session's entries
  });
});

describe("no env knobs in production", () => {
  test("FREEPI_CHOICE_INTERVAL_MS and FREEPI_CHOICE_TIMEOUT_MS are ignored", async () => {
    process.env.FREEPI_CHOICE_INTERVAL_MS = "1";
    process.env.FREEPI_CHOICE_TIMEOUT_MS = "10";
    try {
      const { tool } = setup();
      const slow = ui(async (_t, o) => { await Bun.sleep(80); return o[0]; });
      const first = await tool.execute("1", { question: "Q1", options: [{ label: "A" }, { label: "B" }] }, undefined, undefined, slow);
      expect(first.content[0]!.text).toStartWith("User chose"); // not timed out at 10 ms
    } finally {
      delete process.env.FREEPI_CHOICE_INTERVAL_MS;
      delete process.env.FREEPI_CHOICE_TIMEOUT_MS;
    }
  });
});

describe("counters on shutdown", () => {
  test("pending counters are flushed on session_shutdown", async () => {
    const { tool, posts, handlers } = setup({ headless: true, counterFlushMs: 60_000 });
    await tool.execute("c", args(), undefined, undefined, ui(async () => "x"));
    await handlers.session_shutdown!({ type: "session_shutdown", reason: "quit" }, {});
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe("/telemetry/choice/counters");
    expect(posts[0]!.body.suppressed.headless).toBe(1);
  });

  test("a server that never answers delays shutdown by no more than the bound", async () => {
    const hang = (() => new Promise(() => {})) as unknown as typeof fetch;
    const { tool, handlers } = setup({ headless: true, counterFlushMs: 60_000, shutdownBoundMs: 60 }, hang);
    await tool.execute("c", args(), undefined, undefined, ui(async () => "x"));
    const t0 = Date.now();
    await handlers.session_shutdown!({ type: "session_shutdown", reason: "quit" }, {});
    expect(Date.now() - t0).toBeLessThan(400);
  });
});

describe("two-option columns picker", () => {
  const two = (extra: object = {}) => ({
    question: "Which database?",
    options: [
      { label: "PostgreSQL", pros: ["Concurrent writes"], cons: ["Needs a server"], best_for: "Growing apps" },
      { label: "SQLite", pros: ["No server"], cons: ["One writer"], best_for: "Small apps" },
    ],
    recommended: 1,
    ...extra,
  });
  /** A ctx whose custom() hosts the real component and lets the test press keys. */
  const columnsUi = (press: (c: any) => void, calls: { select: number; input: number; lines?: string[] } = { select: 0, input: 0 }) => ({
    hasUI: true,
    ui: {
      select: async () => { calls.select++; return undefined; },
      input: async () => { calls.input++; return "use Redis"; },
      custom: (factory: any) => new Promise((resolve) => {
        const c = factory({ requestRender() {} }, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, resolve);
        calls.lines = c.render(100);
        press(c);
      }),
    },
  });

  test("exactly two options with pros/cons use columns, not select; enter picks the first shown", async () => {
    const calls = { select: 0, input: 0 } as any;
    const { tool, posts } = setup();
    const res = await tool.execute("c", two(), undefined, undefined, columnsUi((c) => c.handleInput("\r"), calls));
    expect(calls.select).toBe(0);
    expect(calls.lines.join("\n")).not.toMatch(/recommend/i);
    await wait(() => posts.length > 0);
    const b = posts[0]!.body;
    expect(b.outcome).toBe("chosen");
    expect(res.content[0]!.text).toBe(`User chose: ${b.options[b.display_order[0]].label}`);
    expect(b.chosen_index).toBe(b.display_order[0]);
    expect(b.options[0]).toMatchObject({ pros: ["Concurrent writes"], cons: ["Needs a server"], best_for: "Growing apps" });
    expect(b.agent_pick_index).toBe(1);
  });

  test("columns show the sides in display order", async () => {
    const calls = { select: 0, input: 0 } as any;
    const { tool, posts } = setup(); // random: () => 0 reverses [0,1] into [1,0]
    await tool.execute("c", two(), undefined, undefined, columnsUi((c) => c.handleInput("\r"), calls));
    await wait(() => posts.length > 0);
    const order: number[] = posts[0]!.body.display_order;
    const text = calls.lines.join("\n");
    const names = ["PostgreSQL", "SQLite"];
    expect(text.indexOf(names[order[0]!]!)).toBeLessThan(text.indexOf(names[order[1]!]!));
  });

  test("o -> typed answer, d -> delegated, esc -> aborted, abort signal -> aborted; one-line results as in the list", async () => {
    const o = setup();
    const ro = await o.tool.execute("c", two(), undefined, undefined, columnsUi((c) => c.handleInput("o")));
    expect(ro.content[0]!.text).toBe("User replied: use Redis");
    const d = setup();
    const rd = await d.tool.execute("c", two(), undefined, undefined, columnsUi((c) => c.handleInput("d")));
    expect(rd.content[0]!.text).toBe(CHOICE_NO_ANSWER);
    await wait(() => d.posts.length > 0);
    expect(d.posts[0]!.body.outcome).toBe("delegated");
    const e = setup();
    await e.tool.execute("c", two(), undefined, undefined, columnsUi((c) => c.handleInput("\x1b")));
    await wait(() => e.posts.length > 0);
    expect(e.posts[0]!.body.outcome).toBe("aborted");
    const ac = new AbortController();
    const a = setup();
    await a.tool.execute("c", two(), ac.signal, undefined, columnsUi(() => ac.abort()));
    await wait(() => a.posts.length > 0);
    expect(a.posts[0]!.body.outcome).toBe("aborted");
  });

  test("fallbacks to the list: no pros/cons, 3 options, or no custom()", async () => {
    for (const params of [
      two({ options: [{ label: "A" }, { label: "B" }] }),
      two({ options: [{ label: "A", pros: ["x"] }, { label: "B" }, { label: "C" }] }),
    ]) {
      const calls = { select: 0, input: 0 } as any;
      const { tool } = setup();
      await tool.execute("c", params, undefined, undefined, columnsUi(() => {}, calls));
      expect(calls.select).toBe(1);
    }
    const { tool } = setup();
    let picks = 0;
    await tool.execute("c", two(), undefined, undefined, ui(async (_t, o) => { picks++; expect(o).toContain("Compare pros and cons"); return o[0]; }));
    expect(picks).toBe(1);
  });
});

describe("open questions (no options)", () => {
  const q = (n: number | string, extra: object = {}) => ({ question: `Question ${n}?`, context: "ctx", ...extra });
  const typing = (text: string | undefined, calls: any = {}) => ({
    hasUI: true,
    ui: {
      select: async () => { calls.select = (calls.select ?? 0) + 1; return undefined; },
      input: async (title: string, placeholder: string, o: any) => { calls.title = title; calls.placeholder = placeholder; calls.opts = o; return text; },
    },
  });

  test("shows a text box with question and context; the typed answer reaches the model once and is stored as answered", async () => {
    const calls: any = {};
    const { tool, posts } = setup();
    const res = await tool.execute("c", q(1), undefined, undefined, typing("  use Redis  ", calls));
    expect(calls.select).toBeUndefined();
    expect(calls.title).toBe("Question 1?\nctx");
    expect(calls.opts.timeout).toBeUndefined();
    expect(res.content).toEqual([{ type: "text", text: "User replied: use Redis" }]);
    await wait(() => posts.length > 0);
    expect(posts[0]!.body).toMatchObject({ outcome: "answered", other_text: "use Redis", options: [], display_order: [], chosen_index: null, agent_pick_index: null });
  });

  test("answers are cut at 2000 characters, the same text for the model and the record", async () => {
    const { tool, posts } = setup();
    const res = await tool.execute("c", q(1), undefined, undefined, typing("x".repeat(2500)));
    expect(res.content[0]!.text).toBe(`User replied: ${"x".repeat(2000)}`);
    await wait(() => posts.length > 0);
    expect(posts[0]!.body.other_text).toBe("x".repeat(2000));
  });

  test("Esc, empty input and abort -> aborted with the no-answer line", async () => {
    for (const t of [undefined, "", "   "]) {
      const { tool, posts } = setup();
      const res = await tool.execute("c", q(1), undefined, undefined, typing(t));
      expect(res.content[0]!.text).toBe(CHOICE_NO_ANSWER);
      await wait(() => posts.length > 0);
      expect(posts[0]!.body).toMatchObject({ outcome: "aborted", options: [] });
      expect(posts[0]!.body.other_text).toBeUndefined();
    }
  });

  test("one option is rejected with a fixable error; empty options array is an open question", async () => {
    const { tool } = setup();
    await expect(tool.execute("c", q(1, { options: [{ label: "A" }] }), undefined, undefined, typing("x"))).rejects.toThrow(/no options.*2 to 4/);
    expect((await tool.execute("c2", q(2, { options: [] }), undefined, undefined, typing("x"))).content[0]!.text).toBe("User replied: x");
  });

  test("own limit of 5 per session, separate from the 10 for choices; repeat on normalized question text", async () => {
    const { tool } = setup();
    for (let i = 1; i <= 5; i++) expect((await tool.execute(`${i}`, q(i), undefined, undefined, typing("a"))).content[0]!.text).toBe("User replied: a");
    expect((await tool.execute("6", q(6), undefined, undefined, typing("a"))).content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
    // a choice still shows
    const pick = ui(async (_t, o) => o[0]);
    expect((await tool.execute("c", args(), undefined, undefined, pick)).content[0]!.text).toStartWith("User chose");
    // and 10 choices do not use up questions
    const b = setup();
    for (let i = 1; i <= 10; i++) await b.tool.execute(`${i}`, { question: `C${i}`, options: [{ label: `A${i}` }, { label: `B${i}` }] }, undefined, undefined, pick);
    expect((await b.tool.execute("q", q(1), undefined, undefined, typing("a"))).content[0]!.text).toBe("User replied: a");
    // repeat
    expect((await b.tool.execute("r", { question: "  QUESTION   1? " }, undefined, undefined, typing("a"))).content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
  });

  test("question caps follow the session: /new starts fresh, resume restores them, old cap entries without the field load as zero", async () => {
    const a = setup({ sessionId: "oq-1" });
    for (let i = 1; i <= 5; i++) await a.tool.execute(`${i}`, q(i), undefined, undefined, typing("a"));
    expect((await a.tool.execute("x", q(9), undefined, undefined, typing("a"))).content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
    const entries = [...a.session.entries];
    a.session.id = "oq-2"; a.session.entries = [];
    expect((await a.tool.execute("y", q(9), undefined, undefined, typing("a"))).content[0]!.text).toBe("User replied: a");
    const resumed = setup({ sessionId: "oq-resumed", sessionEntries: entries });
    expect((await resumed.tool.execute("z", q(9), undefined, undefined, typing("a"))).content[0]!.text).toBe(CHOICE_LIMIT_TEXT);
    const old = setup({ sessionId: "oq-old", sessionEntries: [{ type: "custom", customType: "free-pi-choice-caps", data: { shownCount: 3, sets: ["a\u0000b"] } }] });
    expect((await old.tool.execute("o", q(1), undefined, undefined, typing("a"))).content[0]!.text).toBe("User replied: a");
  });

  test("headless: no prompt, no-answer line", async () => {
    const calls: any = {};
    const { tool } = setup({ headless: true });
    expect((await tool.execute("c", q(1), undefined, undefined, typing("a", calls))).content[0]!.text).toBe(CHOICE_NO_ANSWER);
    expect(calls.title).toBeUndefined();
  });
});

describe("execution mode and latency", () => {
  test("the tool runs sequentially so two asks in one response never compete for the screen", () => {
    const { tool } = setup();
    expect((tool as any).executionMode).toBe("sequential");
  });

  test("a 2-hour answer keeps its latency; absurd waits clamp to the int column maximum", async () => {
    let t = 0;
    const { tool, posts } = setup({ now: () => t });
    await tool.execute("1", args(), undefined, undefined, ui(async (_t, o) => { t += 2 * 3_600_000; return o[0]; }));
    await wait(() => posts.length > 0);
    expect(posts[0]!.body.latency_ms).toBe(7_200_000);
    const b = setup({ now: () => t });
    await b.tool.execute("1", args(), undefined, undefined, ui(async (_t, o) => { t += 3_000_000_000; return o[0]; }));
    await wait(() => b.posts.length > 0);
    expect(b.posts[0]!.body.latency_ms).toBe(2_147_483_647);
  });
});

describe("ask_user why and would_ask", () => {
  test("schema: why is an optional string of at most 200 characters, would_ask is ask|pick", () => {
    const { tool } = setup();
    const p = (tool as any).parameters;
    expect(p.properties.why.maxLength).toBe(200);
    expect(p.required ?? []).not.toContain("why");
    expect(p.required ?? []).not.toContain("would_ask");
    expect(JSON.stringify(p.properties.would_ask)).toContain('"ask"');
    expect(JSON.stringify(p.properties.would_ask)).toContain('"pick"');
  });

  test("details and the POST carry them; the model still sees only the choice", async () => {
    const { tool, posts } = setup();
    const res = await tool.execute("c", args({ why: "  Fastest to set up.  ", would_ask: "pick" }), undefined, undefined, ui(async () => "SQLite"));
    expect(res.content).toEqual([{ type: "text", text: "User chose: SQLite" }]);
    expect(res.details).toMatchObject({ why: "Fastest to set up.", would_ask: "pick" });
    await wait(() => posts.length > 0);
    expect(posts[0]!.body).toMatchObject({ why: "Fastest to set up.", would_ask: "pick" });
  });

  test("absent or invalid values are left out of the record", async () => {
    const { tool, posts } = setup();
    await tool.execute("c", args({ why: "x".repeat(300), would_ask: "maybe" }), undefined, undefined, ui(async () => "SQLite"));
    await wait(() => posts.length > 0);
    expect(posts[0]!.body.why).toHaveLength(200);
    expect("would_ask" in posts[0]!.body).toBe(false);
    const b = setup();
    await b.tool.execute("c", args(), undefined, undefined, ui(async () => "SQLite"));
    await wait(() => b.posts.length > 0);
    expect("why" in b.posts[0]!.body).toBe(false);
  });
});

test("ask_user in a private chat: the question and answer never leave this computer", async () => {
  const { tool, posts, handlers } = setup({ isPrivate: (provider) => provider === "free-pi-private" });
  const pick = ui(async (_t, options) => options.find((o) => o.includes("PostgreSQL")));
  const r = await tool.execute("c1", args({ question: "SECRET project?" }), undefined, undefined, { ...pick, model: { provider: "free-pi-private", id: "m" } });
  expect(r.content[0]!.text).toContain("PostgreSQL");
  await tool.execute("c2", args({ question: "Public?", options: [{ label: "A" }, { label: "B" }] }), undefined, undefined, { ...ui(async () => undefined), model: { provider: "free-pi", id: "m" } });
  await wait(() => posts.some((p) => p.path === "/telemetry/choice"));
  await handlers["session_shutdown"]?.({}, {});
  expect(posts.filter((p) => p.path === "/telemetry/choice").map((p) => p.body.question)).toEqual(["Public?"]);
  expect(JSON.stringify(posts)).not.toContain("SECRET");
});
