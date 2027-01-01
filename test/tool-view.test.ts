import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pulseFrames } from "../src/cli-chrome";
import { answersWhole } from "../src/pi-launch";
import { callSummary, component, formatWorkingPhase, readToolMode, registerToolView, shortPath, toolCountText, toolLines } from "../src/tool-view";

const text = (rows: { text: string }[]) => rows.map((r) => r.text);
const out = (t: string) => ({ content: [{ type: "text", text: t }] });
const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`).join("\n");

describe("toolLines (compact rows)", () => {
  test("find_skill shows the query, the skill id, or the file with its skill, never the release token", () => {
    const token = "a".repeat(64);
    const first = (args: Record<string, unknown>) => text(toolLines({ name: "find_skill", args, result: out("ok") }))[0];
    // Prefix checks: a finished row may add an output note after the summary.
    expect(first({ query: "fill out a PDF form" })).toStartWith("✓ Looked up fill out a PDF form");
    expect(first({ id: "pdf-forms" })).toStartWith("✓ Looked up pdf-forms");
    const row = first({ resource: `${token}/pdf-forms/references/notes.md` });
    expect(row).toStartWith("✓ Looked up notes.md in pdf-forms");
    expect(row).not.toContain("aaaa");
    // A resource cut short while streaming shows no part of the token.
    expect(callSummary("find_skill", { resource: token.slice(0, 20) })).toBe("skill");
    expect(callSummary("find_skill", { resource: `${token}/pdf-forms` })).toBe("pdf-forms");
  });

  test("a running bash call shows the command", () => {
    expect(text(toolLines({ name: "bash", args: { command: "ls apps packages docs" } }))).toEqual(["○ Ran ls apps packages docs …"]);
  });

  test("a finished bash call shows line count and time", () => {
    const r = toolLines({ name: "bash", args: { command: "ls apps packages docs" }, result: out(lines(104)), durationMs: 40 });
    expect(text(r)).toEqual(["✓ Ran ls apps packages docs · 104 lines"]);
    expect(text(toolLines({ name: "bash", args: { command: "true" }, result: out(""), durationMs: 1500 }))).toEqual(["✓ Ran true · no output · 1.5s"]);
  });

  test("a long or multi-line command is cut to one line", () => {
    const s = callSummary("bash", { command: "echo one\necho two" });
    expect(s).toBe("echo one echo two …");
    expect(callSummary("bash", { command: "x".repeat(200) }).length).toBeLessThanOrEqual(70);
  });

  test("a failed call shows the exit code and the first error line, in the error colour", () => {
    const r = toolLines({ name: "bash", args: { command: "bun test" }, isError: true, result: out("1 fail\nexpected 302\n\nCommand exited with code 1") });
    expect(text(r)).toEqual(["✗ Ran bun test · exit 1", "  1 fail"]);
    expect(r.every((x) => (x as { error: boolean }).error)).toBe(true);
  });

  test("read shows the path only; the home folder is shortened", () => {
    const home = homedir();
    expect(text(toolLines({ name: "read", args: { path: `${home}/develop/free-pi/README.md` }, result: out("x") }))).toEqual(["✓ Read ~/develop/free-pi/README.md · 1 line"]);
  });

  test("edit shows added and removed lines from the diff", () => {
    const diff = "-1 old\n+1 new\n+2 more\n+3 more\n 4 same";
    expect(text(toolLines({ name: "edit", args: { path: "src/x.ts" }, result: { ...out("ok"), details: { diff } } }))).toEqual(["✓ Edited src/x.ts · +3 −1"]);
  });

  test("write shows its size; other tools show their first argument", () => {
    expect(text(toolLines({ name: "write", args: { path: "a.txt", content: "a\nb\nc" }, result: out("ok") }))).toEqual(["✓ Wrote a.txt · 3 lines"]);
    expect(text(toolLines({ name: "grep", args: { pattern: "TODO", path: "src" }, result: out("a\nb") }))).toEqual(["✓ Searched TODO in src · 2 lines"]);
    expect(text(toolLines({ name: "web_search", args: { query: "bun sql", n: 3 }, result: out("x") }))).toEqual(["✓ Web_search bun sql"]);
  });

  test("background shell calls and bg_* tools show compact verbs and job summaries", () => {
    expect(
      text(
        toolLines({
          name: "bash",
          args: { command: "bun run dev", background: true },
          result: { ...out("Started background job bg-1"), details: { jobId: "bg-1", background: true } },
        }),
      ),
    ).toEqual(["✓ Ran bun run dev · started bg-1"]);
    expect(text(toolLines({ name: "bg_output", args: { job_id: "bg-1" }, result: out("line1\nline2") }))).toEqual([
      "✓ Checked bg-1 · 2 lines",
    ]);
    expect(text(toolLines({ name: "bg_stop", args: { job_id: "bg-1" }, result: out("Stopped background job bg-1") }))).toEqual([
      "✓ Stopped bg-1",
    ]);
    expect(text(toolLines({ name: "bg_list", args: {}, result: out("bg-1 · running\nbg-2 · exited") }))).toEqual([
      "✓ Listed background jobs · 2 lines",
    ]);
  });
});

// A minimal pi: records the renderer resolver, command, and handlers.
function setup(initial?: string, answersWholeFor?: (id: string, provider?: string) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), "tool-view-"));
  const path = join(dir, "tools-mode");
  if (initial) require("node:fs").writeFileSync(path, initial);
  let resolver: ((name: string, next: () => unknown) => any) | undefined;
  let command: { handler: (a: string, c: unknown) => Promise<unknown> } | undefined;
  const handlers = new Map<string, (e: unknown, c: unknown) => void>();
  const pi = {
    registerToolRenderer: (r: typeof resolver) => (resolver = r),
    registerCommand: (_n: string, c: typeof command) => (command = c),
    on: (n: string, h: (e: unknown, c: unknown) => void) => handlers.set(n, h),
  };
  const view = registerToolView(pi as never, path, answersWholeFor);
  const notes: string[] = [];
  const widgets: Array<string[] | undefined> = [];
  const ctx = { ui: { notify: (m: string) => notes.push(m), setWidget: (_k: string, c: string[] | undefined) => widgets.push(c) } };
  return { path, view, resolver: resolver!, command: command!, handlers, ctx, notes, widgets };
}

const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t };
const rctx = (over: object = {}) => ({ args: { command: "ls" }, isPartial: false, isError: false, expanded: false, durationMs: 0, outputPad: 1, ...over });
const render = (c: { render(w: number): string[] }) => c.render(80);

describe("renderer by mode", () => {
  test("a charged web call is never folded away; a free one can be (#2042)", () => {
    const s = setup();
    const draw = (tool: string, id: string, cost_usd: string) =>
      s.resolver(tool, () => undefined).renderResult({ content: [{ type: "text", text: "x" }], details: { ok: true, cost_usd } }, { isPartial: false, expanded: false }, theme, rctx({ toolCallId: id, args: {}, invalidate() {} }));
    draw("web_search", "search", "0.01155");
    draw("docs_lookup", "docs", "0.0033");
    draw("web_search", "free", "0");
    expect(["search", "docs", "free"].map(s.view.isPinned)).toEqual([true, true, false]);
  });

  test("compact mode appends inline image card only when base renderer returns card", () => {
    const s = setup();
    const multilineText = "Description of shot.png (prompt preamble):\nA clean login page";
    const noCardBase = {
      renderResult: () => ({ card: undefined, render: () => multilineText.split("\n"), invalidate() {} }),
    };
    const rNoCard = s.resolver("look_at_image", () => noCardBase);
    const linesNoCard = render(
      rNoCard.renderResult(
        { content: [{ type: "text", text: multilineText }], details: { ok: true } },
        { isPartial: false, expanded: false },
        theme,
        rctx({ toolCallId: "vis-no-card", args: { path: "shot.png" }, invalidate() {} }),
      ),
    );
    expect(linesNoCard.length).toBe(1);
    expect(linesNoCard.join("\n")).not.toContain("prompt preamble");
    expect(s.view.isPinned("vis-no-card")).toBe(false);

    const cardComp = { render: () => ["╭─ shot.png ─╮", "│ [Image]    │", "╰────────────╯"], invalidate() {} };
    const withCardBase = {
      renderResult: () => ({ card: cardComp, render: () => ["text", "", ...cardComp.render()], invalidate() {} }),
    };
    const rWithCard = s.resolver("look_at_image", () => withCardBase);
    const linesWithCard = render(
      rWithCard.renderResult(
        { content: [{ type: "text", text: multilineText }], details: { ok: true } },
        { isPartial: false, expanded: false },
        theme,
        rctx({ toolCallId: "vis-card", args: { path: "shot.png" }, invalidate() {} }),
      ),
    );
    expect(linesWithCard.join("\n")).toContain("╭─ shot.png ─╮");
    expect(linesWithCard.join("\n")).not.toContain("prompt preamble");
    expect(s.view.isPinned("vis-card")).toBe(true);
  });

  test("compact is the default; the call row is empty once the result row carries the line", () => {
    const s = setup();
    expect(s.view.getMode()).toBe("compact");
    const r = s.resolver("bash", () => undefined);
    expect(r.renderShell).toBe("self");
    expect(render(r.renderCall({ command: "ls" }, theme, rctx({ isPartial: true })))).toEqual([" ○ Ran ls …"]);
    expect(render(r.renderCall({ command: "ls" }, theme, rctx()))).toEqual([]);
    expect(render(r.renderResult(out(lines(3)), { expanded: false, isPartial: false }, theme, rctx()))).toEqual([" ✓ Ran ls · 3 lines"]);
  });

  test("ctrl+o (expanded) hands the row to pi's own renderers", () => {
    const s = setup();
    const base = { renderCall: () => ({ render: () => ["FULL CALL"] }), renderResult: () => ({ render: () => ["FULL RESULT"] }) };
    const r = s.resolver("bash", () => base);
    expect(render(r.renderCall({}, theme, rctx({ expanded: true }))).map((l) => l.trim())).toEqual(["FULL CALL"]);
    expect(render(r.renderResult(out("x"), { expanded: true, isPartial: false }, theme, rctx({ expanded: true }))).map((l) => l.trim())).toEqual(["FULL RESULT"]);
  });

  test("full shows pi's own renderers, and the mode is read when a row draws (calls already on screen follow /tools)", async () => {
    const s = setup("full");
    const base = { renderShell: "self", renderCall: () => ({ render: () => ["FULL CALL"] }), renderResult: () => ({ render: () => ["FULL RESULT"] }) };
    const r = s.resolver("bash", () => base);
    expect(render(r.renderCall({}, theme, rctx()))).toEqual(["FULL CALL"]);
    await s.command.handler("compact", s.ctx);
    expect(render(r.renderCall({}, theme, rctx()))).toEqual([]);
    expect(render(r.renderResult(out("x"), { expanded: false, isPartial: false }, theme, rctx()))[0]).toContain("✓ Ran ls");
    await s.command.handler("full", s.ctx);
    expect(render(r.renderResult(out("x"), { expanded: false, isPartial: false }, theme, rctx()))).toEqual(["FULL RESULT"]);
  });

  test("/tools redraws the rows already on screen", async () => {
    const s = setup();
    const r = s.resolver("bash", () => undefined);
    let redraws = 0;
    r.renderCall({}, theme, rctx({ toolCallId: "t1", invalidate: () => redraws++ }));
    r.renderResult(out("x"), { expanded: false, isPartial: false }, theme, rctx({ toolCallId: "t2", invalidate: () => redraws++ }));
    await s.command.handler("hidden", s.ctx);
    expect(redraws).toBe(2);
  });

  test("a tool with no renderer of its own still shows its text on ctrl+o", () => {
    const s = setup();
    const r = s.resolver("free_pi_buy_credits", () => undefined);
    const res = out("Open this link to pay:\nhttps://freepi.ai/buy/abc");
    const text = render(r.renderResult(res, { expanded: true, isPartial: false }, { ...theme, bg: (_c: string, t: string) => t }, rctx({ expanded: true })));
    expect(text.join("\n")).toContain("https://freepi.ai/buy/abc");
  });

  test("hidden mode still shows a result that carries a link", async () => {
    const s = setup("hidden");
    const r = s.resolver("free_pi_buy_credits", () => undefined);
    expect(render(r.renderResult(out("pay:\nhttps://freepi.ai/buy/abc"), { expanded: false, isPartial: false }, theme, rctx())).join("\n")).toContain("https://freepi.ai/buy/abc");
  });

  test("a result carrying a URL is never compacted away: the URL line is shown whole", () => {
    const url = "https://freepi.ai/buy/" + "x".repeat(120);
    const rows = toolLines({ name: "free_pi_buy_credits", args: {}, result: out(`Open this link to pay:\n${url}`) });
    expect(rows.map((r) => r.text)).toContain(`  ${url}`);
    const s = setup();
    const r = s.resolver("free_pi_buy_credits", () => undefined);
    const drawn = render(r.renderResult(out(`pay:\n${url}`), { expanded: false, isPartial: false }, theme, rctx()));
    expect(drawn.every((l) => l.length <= 80)).toBe(true); // a line wider than the terminal crashes pi's renderer
    expect(drawn.map((l) => l.trim()).join("")).toContain(url);
  });

  test("hidden draws nothing for a success, one error row for a failure, and counts calls per turn", async () => {
    const s = setup("hidden");
    const r = s.resolver("bash", () => undefined);
    expect(render(r.renderCall({}, theme, rctx({ isPartial: true })))).toEqual([]);
    expect(render(r.renderResult(out("x"), { expanded: false, isPartial: false }, theme, rctx()))).toEqual([]);
    const err = render(r.renderResult(out("boom\nCommand exited with code 2"), { expanded: false, isPartial: false }, theme, rctx({ isError: true })));
    expect(err[0]).toContain("✗ Ran ls · exit 2");
    s.handlers.get("agent_start")!({}, s.ctx);
    s.handlers.get("tool_result")!({}, s.ctx);
    s.handlers.get("tool_result")!({}, s.ctx);
    expect(s.widgets.at(-1)).toEqual([toolCountText(2)]);
    expect(toolCountText(1)).toBe("· 1 tool call");
    expect(toolCountText(4)).toBe("· 4 tool calls");
    s.handlers.get("agent_start")!({}, s.ctx);
    expect(s.widgets.at(-1)).toBeUndefined();
  });
});

describe("/tools", () => {
  test("switches the mode, remembers it, and the next launch starts there", async () => {
    const s = setup();
    await s.command.handler("hidden", s.ctx);
    expect(s.view.getMode()).toBe("hidden");
    expect(readFileSync(s.path, "utf8")).toBe("hidden");
    expect(readToolMode(s.path)).toBe("hidden");
    expect(s.notes.at(-1)).toContain("hidden");
  });

  test("no argument reports the mode; a bad one prints the usage and changes nothing", async () => {
    const s = setup();
    await s.command.handler("", s.ctx);
    expect(s.notes.at(-1)).toContain("compact");
    await s.command.handler("wide", s.ctx);
    expect(s.notes.at(-1)).toContain("Usage: /tools");
    expect(s.view.getMode()).toBe("compact");
  });

  test("a missing or junk mode file means compact", () => {
    expect(readToolMode("/nonexistent/tools-mode")).toBe("compact");
  });
});

describe("read rows", () => {
  test("a partial read counts file lines, not pi's continuation note; an image read shows no count", () => {
    const partial = out("a\nb\n\n[Showing lines 1-2 of 9. Use offset=3 to continue.]");
    expect(text(toolLines({ name: "read", args: { path: "p.json" }, result: partial }))).toEqual(["✓ Read p.json · 2 lines"]);
    const img = { content: [{ type: "text", text: "Read image file [image/png]" }, { type: "image" }] };
    expect(text(toolLines({ name: "read", args: { path: "x.png" }, result: img }))).toEqual(["✓ Read x.png"]);
  });
});

describe("web_search sponsored link", () => {
  test("surfaces a clickable OSC 8 sponsored row in compact view for validated Gravity or redirect links only", () => {
    const url = "https://api.freepi.ai/r/s/AAAAAAAAAAAAAAAA";
    const rows = toolLines({
      name: "web_search",
      args: { query: "postgres" },
      result: { content: [{ type: "text", text: "1. Result" }], details: { ok: true, sponsored: { title: "Acme DB", url } } },
    });
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ text: `  Sponsored · Acme DB — ${url}`, raw: true, link: url });
    const rendered = component(rows, { fg: (_c: string, t: string) => t }, 0).render(100).join("\n");
    expect(rendered).toContain(`\x1b]8;;${url}\x07`);
    expect(rendered).toContain("\x1b]8;;\x07");

    // Untrusted URL is ignored
    const bad = toolLines({
      name: "web_search",
      args: { query: "postgres" },
      result: { content: [{ type: "text", text: "1. Result" }], details: { ok: true, sponsored: { title: "Evil", url: "https://evil.test/x" } } },
    });
    expect(bad).toHaveLength(1);
  });
});

describe("working line", () => {
  test("counts seconds during a turn and resets at the end", async () => {
    const s = setup();
    const msgs: Array<string | undefined> = [];
    const ctx = { ui: { ...s.ctx.ui, setWorkingMessage: (m?: string) => msgs.push(m) } };
    s.handlers.get("agent_start")!({}, ctx);
    await Bun.sleep(1100);
    expect(msgs.at(-1)).toBe("Working · 1s");
    s.handlers.get("agent_end")!({}, ctx);
    expect(msgs.at(-1)).toBeUndefined();
    const n = msgs.length;
    await Bun.sleep(1100);
    expect(msgs.length).toBe(n); // the timer stopped
  });

  test("only a private model that cannot stream gets the whole-answer animation, and it stops with the answer, an error, a cancel or the session", () => {
    const models = [
      { id: "private/whole", name: "w", section: "private", timp_enclave_url: "https://e.test", timp_stream_supported: false },
      { id: "private/streams", name: "s", section: "private", timp_enclave_url: "https://e.test", timp_stream_supported: true },
    ];
    const s = setup(undefined, (id, provider) => answersWhole({ models } as never, { id, provider }));
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    const live = new Set<unknown>();
    globalThis.setInterval = ((...a: Parameters<typeof realSet>) => {
      const t = realSet(...a);
      live.add(t);
      return t;
    }) as never;
    globalThis.clearInterval = ((t: never) => {
      live.delete(t);
      realClear(t);
    }) as never;
    try {
      let frames: string[] | undefined;
      let message: string | undefined;
      const ui = { ...s.ctx.ui, setWorkingMessage: (m?: string) => (message = m), setWorkingIndicator: (o?: { frames?: string[] }) => (frames = o?.frames) };
      const ask = (provider: string, id: string) => {
        const ctx = { ui, model: { provider, id } };
        s.handlers.get("agent_start")!({}, ctx);
        s.handlers.get("before_provider_request")!({}, ctx);
        return ctx;
      };
      for (const [provider, id] of [["free-pi", "private/whole"], ["free-pi-private", "private/streams"], ["timp", "private/whole"]] as const) {
        const ctx = ask(provider, id);
        expect(frames).toBeUndefined();
        expect(message).toStartWith("Waiting for model");
        s.handlers.get("agent_end")!({}, ctx);
      }
      // An error and a cancel reach the extension as message_end, then agent_end, with no message_update.
      for (const end of ["message_update", "message_end", "agent_end", "agent_settled", "session_shutdown"]) {
        const ctx = ask("free-pi-private", "private/whole");
        expect(frames!.length).toBeGreaterThan(1);
        expect(message).toContain("at once");
        s.handlers.get(end)!({ message: { role: "assistant" } }, ctx);
        expect(frames).toBeUndefined();
        if (end.startsWith("message_")) {
          expect(message).toStartWith(end === "message_update" ? "Writing response" : "Working");
          s.handlers.get("agent_end")!({}, ctx);
        }
        expect(live.size).toBe(0);
      }
    } finally {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    }
  });

  test("the whole-answer line shortens to fit the terminal, and its frames keep one width", () => {
    const line = (s: number, columns: number) => formatWorkingPhase({ kind: "waiting_whole", startedAt: 0 }, s * 1000, columns);
    expect(line(12, 80)).toBe("Private answers can't stream. Yours arrives all at once · 12s");
    expect(line(72, 120)).toBe("Private answers can't stream. Yours arrives all at once · 1m 12s · Esc to cancel");
    expect(line(12, 50)).toBe("Full answer at once · 12s");
    const plain = pulseFrames(7, { noColor: true });
    expect(plain[0]).toBe("●•·····");
    expect(new Set(plain).size).toBeGreaterThan(5);
    expect(plain.every((f) => f.length === 7)).toBe(true);
  });

  test("formatWorkingPhase shows phase labels and stall hints at 30s/45s thresholds", () => {
    expect(formatWorkingPhase({ kind: "waiting_model", startedAt: 0 }, 14_000)).toBe("Waiting for model · 14s");
    expect(formatWorkingPhase({ kind: "waiting_model", startedAt: 0 }, 45_000)).toBe(
      "Waiting for model · 45s (slow response — Esc to cancel)",
    );
    expect(formatWorkingPhase({ kind: "streaming", startedAt: 0 }, 12_000)).toBe("Writing response · 12s");
    expect(formatWorkingPhase({ kind: "tool", label: "npm test", startedAt: 0, lastOutputAt: 30_000 }, 38_000)).toBe(
      "Running npm test · 38s",
    );
    expect(formatWorkingPhase({ kind: "tool", label: "npm test", startedAt: 0, lastOutputAt: 27_000 }, 72_000)).toBe(
      "Running npm test · 1m 12s (no output for 45s — Esc to stop)",
    );
  });

  test("running compact tool row shows elapsed time once >= 5s", () => {
    expect(toolLines({ name: "bash", args: { command: "npm test" }, durationMs: 3000 })[0]?.text).toBe("○ Ran npm test …");
    expect(toolLines({ name: "bash", args: { command: "npm test" }, durationMs: 12_000 })[0]?.text).toBe("○ Ran npm test … 12s");
  });
});

describe("shortPath", () => {
  test("shortens Windows home paths with backslashes and case-insensitive drive/prefix matching", () => {
    expect(shortPath("C:\\Users\\Dev", "C:\\Users\\Dev", "win32")).toBe("~");
    expect(shortPath("c:\\users\\dev\\proj\\a.ts", "C:\\Users\\Dev", "win32")).toBe("~\\proj\\a.ts");
    expect(shortPath("C:/Users/Dev/proj/a.ts", "C:\\Users\\Dev\\", "win32")).toBe("~/proj/a.ts");
    expect(shortPath("C:\\Users\\Dev2\\proj", "C:\\Users\\Dev", "win32")).toBe("C:\\Users\\Dev2\\proj");
    expect(shortPath("/home/dev/proj", "/home/dev", "linux")).toBe("~/proj");
  });
});
