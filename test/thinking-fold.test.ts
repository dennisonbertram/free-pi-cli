import { describe, expect, test } from "bun:test";
import { foldAssistantLines, newTurn, recordTurnTool, summaryText, toolRowVisible } from "../src/thinking-fold";
import { toolLines } from "../src/tool-view";

const out = (text: string) => ({ content: [{ type: "text", text }] });

describe("thinking fold", () => {
  test("summary counts thoughts, commands and time", () => {
    const t = newTurn(0);
    t.thinking.push({}, {}, {});
    t.tools.push({}, {});
    expect(summaryText(t, 102_000)).toBe("Thought ×3 · Ran 2 commands · 1m 42s · ctrl+t to expand");
    t.bashOnly = false;
    expect(summaryText(t, 5_000)).toBe("Thought ×3 · 2 tool calls · 5s · ctrl+t to expand");
  });

  test("plain-language turn summaries format reads, edits, commands, single-tool repeats, and colored failures", () => {
    const t = newTurn(0);
    t.thinking.push({}, {});
    recordTurnTool(t, "read");
    recordTurnTool(t, "edit");
    recordTurnTool(t, "edit");
    recordTurnTool(t, "bash");
    t.failed = 1;
    expect(summaryText(t, 65_000)).toBe("Thought ×2 · Read 1 file, edited 2 files, ran 1 command · 1 failed · 1m 5s · ctrl+t to expand · /undo to revert");
    expect(summaryText(t, 65_000, { colorFailures: true })).toContain("\x1b[31m1 failed\x1b[39m");

    const t2 = newTurn(0);
    t2.thinking.push({});
    for (let i = 0; i < 4; i++) recordTurnTool(t2, "look_at_image");
    t2.failed = 3;
    expect(summaryText(t2, 10_000)).toBe("Thought ×1 · Called look_at_image 4 times · 3 failed · 10s · ctrl+t to expand");
  });

  test("only the first thinking line of a turn survives, as the summary", () => {
    const t = newTurn(0);
    const a = {};
    const b = {};
    expect(foldAssistantLines(["", " Thinking…"], t, a, () => "S")).toEqual(["", " S"]);
    expect(foldAssistantLines(["", " Thinking…"], t, b, () => "S")).toEqual([]);
    expect(foldAssistantLines(["answer"], t, {}, () => "S")).toEqual(["answer"]);
    expect(t.thinking.length).toBe(2);
  });

  test("only the latest tool row stays, plus pinned rows", () => {
    const t = newTurn(0);
    const [x, y, z] = [{}, {}, {}];
    t.thinking.push({});
    t.tools.push(x, y, z);
    expect(toolRowVisible(t, x, false)).toBe(false);
    expect(toolRowVisible(t, x, true)).toBe(true);
    expect(toolRowVisible(t, z, false)).toBe(true);
  });

  test("a compact Ran row never leaks raw output; only link tools show URLs", () => {
    const body = '{"a":"https://x.test/1"}\n{"b":"https://x.test/2"}\nplain';
    expect(toolLines({ name: "bash", args: { command: "curl x" }, result: out(body) }).map((r) => r.text)).toEqual(["✓ Ran curl x · 3 lines"]);
    expect(toolLines({ name: "create_website", args: {}, result: out("Site: https://x.test/s\nnote") }).map((r) => r.text)).toContain("  Site: https://x.test/s");
    // create_artifact writes local files now: its paths are not URLs and never get a link row.
    expect(toolLines({ name: "create_artifact", args: {}, result: out("Saved /tmp/x/a.html\nIndex: /tmp/x/index.html") }).map((r) => r.text)).toEqual(["✓ Create_artifact"]);
  });
});

test("a later message that was only thinking draws nothing", () => {
  const t = newTurn(0);
  foldAssistantLines(["", " Thinking…"], t, {}, () => "S");
  expect(foldAssistantLines(["", " Thinking…", ""], t, {}, () => "S")).toEqual([]);
});

// Real pi components, as the TUI draws them.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantMessageComponent, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { registerToolView } from "../src/tool-view";

describe("fold with real components", () => {
  initTheme("dark");
  const ui = { requestRender() {} };
  function fakePi() {
    let resolver: any;
    let cmd: any;
    const handlers = new Map<string, any>();
    const pi = { registerToolRenderer: (r: any) => (resolver = r), registerCommand: (_n: string, c: any) => (cmd = c), on: (n: string, h: any) => handlers.set(n, h) };
    const view = registerToolView(pi as never, join(mkdtempSync(join(tmpdir(), "fold-")), "mode"));
    const ctx = { ui: { setWidget() {}, notify() {} } };
    return { resolver, cmd, ctx, view, start: () => handlers.get("agent_start")({}, ctx), end: () => handlers.get("agent_end")({}, ctx), shutdown: () => handlers.get("session_shutdown")({}, ctx) };
  }
  const msg = (thinking: string, calls: string[]) => ({
    role: "assistant",
    content: [{ type: "thinking", thinking }, ...calls.map((id) => ({ type: "toolCall", id, name: "bash", arguments: { command: `cmd-${id}` } }))],
    stopReason: "toolUse",
  });
  const asst = (m: any) => new AssistantMessageComponent(m, true, undefined, "Thinking…", 1);
  const tool = (p: ReturnType<typeof fakePi>, id: string, running = false) => {
    const t = new ToolExecutionComponent("bash", id, { command: `cmd-${id}` }, { outputPad: 1 }, p.resolver("bash", () => undefined), ui as never, "/tmp");
    t.markExecutionStarted();
    if (!running) t.updateResult({ content: [{ type: "text", text: "a" }], isError: false, durationMs: 10 }, false);
    return t;
  };
  // The summary sits above the rows it counts, so a frame sees the previous frame's later rows: draw twice, as the TUI does.
  const text = (cs: any[], w = 80) => (cs.flatMap((c) => c.render(w)), cs).flatMap((c) => c.render(w)).map((l: string) => stripTerminalSequences(l).trimEnd()).filter(Boolean);

  test("a live turn folds; a rebuild after the turn is history", () => {
    const p = fakePi();
    p.start();
    const chat = [asst(msg("t1", ["c1"])), tool(p, "c1"), asst(msg("t2", ["c2"])), tool(p, "c2")];
    expect(text(chat)[0]).toMatch(/^ Thought ×2 · Ran 2 commands · \d+s · ctrl\+t to expand$/);
    expect(text(chat).filter((l) => l.includes("Ran cmd-"))).toEqual([" ✓ Ran cmd-c2 · 1 line"]);
    p.end();
    const rebuilt = [asst(msg("t1", ["c1"])), tool(p, "c1"), asst(msg("t2", ["c2"])), tool(p, "c2")];
    const lines = text(rebuilt);
    expect(lines.filter((l) => l.includes("Thought · ctrl+t to expand")).length).toBe(2);
    expect(lines.filter((l) => l.includes("Ran cmd-")).length).toBe(2);
  });

  test("components drawn before a turn (resume) are not adopted by the next turn", () => {
    const p = fakePi();
    const old = [asst(msg("t1", ["h1"])), tool(p, "h1"), asst(msg("t2", ["h2"])), tool(p, "h2")];
    expect(text(old).filter((l) => l.includes("Ran cmd-")).length).toBe(2);
    p.start();
    const now = [asst(msg("n", ["n1"])), tool(p, "n1")];
    const lines = [...text(old), ...text(now)];
    expect(lines.filter((l) => l.includes("Ran cmd-")).length).toBe(3);
    expect(lines.filter((l) => l.includes("Thought · ctrl+t")).length).toBe(2);
    expect(lines.filter((l) => l.includes("Thought ×1")).length).toBe(1);
  });

  test("shutdown without agent_end closes the turn: a later rebuild is history", () => {
    const p = fakePi();
    p.start();
    text([asst(msg("t", ["s1"])), tool(p, "s1")]);
    p.shutdown();
    const lines = text([asst(msg("t", ["s2"])), tool(p, "s2")]);
    expect(lines.some((l) => l.includes("Thought · ctrl+t to expand"))).toBe(true);
  });

  test("after ctrl+t then a second install, a new hidden-thinking component folds again", () => {
    const first = asst(msg("t", ["k1"]));
    first.setHideThinkingBlock(false); // ctrl+t: visible
    first.render(80);
    const p = fakePi();
    p.start();
    const chat = [asst(msg("t", ["k2"])), tool(p, "k2")]; // new session: constructed hidden, setHideThinkingBlock not called
    expect(text(chat)[0]).toContain("Thought ×1");
  });

  test("a second install (/new) still folds, and /tools full stops the fold", async () => {
    fakePi();
    const p = fakePi();
    p.start();
    const chat = [asst(msg("t", ["x1"])), tool(p, "x1"), asst(msg("t", ["x2"])), tool(p, "x2")];
    expect(text(chat)[0]).toContain("Thought ×2");
    await p.cmd.handler("full", p.ctx);
    for (const c of chat) c.invalidate?.();
    const lines = text(chat);
    expect(lines.filter((l) => l.includes("cmd-x")).length).toBe(2);
    expect(lines.some((l) => l.includes("Thinking… (ctrl+t to show)"))).toBe(true);
    await p.cmd.handler("compact", p.ctx);
  });

  test("a running row stays visible when a later declared call has not started", () => {
    const p = fakePi();
    p.start();
    const chat = [asst(msg("plan", ["p1", "p2"])), tool(p, "p1", true), tool(p, "p2", true)];
    expect(text(chat).filter((l) => l.includes("cmd-")).length).toBe(2);
  });

  test("the summary never exceeds a narrow pane", () => {
    const p = fakePi();
    p.start();
    const chat = [asst(msg("t", ["c1"])), tool(p, "c1")];
    for (const l of chat[0].render(30)) expect(visibleWidthOf(l)).toBeLessThanOrEqual(30);
  });
});
import { visibleWidth as visibleWidthOf } from "@earendil-works/pi-tui";
