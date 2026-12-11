import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  buildExtract,
  buildHandoff,
  confirmLine,
  fallbackHandoff,
  INPUT_CAP_CHARS,
  prepareStartupImport,
  runImportCommand,
  startupImportHint,
  summarize,
  type ImportCommandEnv,
} from "../src/import-handoff";
import { listFolderSessions, parseSession, type ExtractEvent, type ParsedSession, type SessionRef } from "../src/import-sessions";
import {
  claudeAssistantText,
  claudeToolResult,
  claudeToolUse,
  claudeUser,
  codexMessage,
  codexMeta,
  scratchHome,
  writeClaudeSession,
  writeCodexSession,
} from "./import-fixtures";

const homes: string[] = [];
function home(): string {
  const h = scratchHome();
  homes.push(h);
  return h;
}
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

const when = new Date("2026-10-05T10:30:00Z");
const pad = (n: number) => String(n).padStart(2, "0");
const shortDate = (d: Date) => `${pad(d.getFullYear() % 100)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localStamp = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

function parsed(events: ExtractEvent[], source: "claude" | "codex" = "claude"): ParsedSession {
  const ref: SessionRef = { source, path: "/x.jsonl", id: "s", cwd: "/work/app", modified: when };
  const msgs = events.filter((e) => e.kind === "user" || e.kind === "assistant");
  return { ref, events, messageCount: msgs.length, firstUserMessage: events.find((e) => e.kind === "user")?.text ?? "" };
}

const ev = (kind: ExtractEvent["kind"], text: string): ExtractEvent => ({ kind, text });

describe("buildExtract", () => {
  test("redacts secrets in messages, commands and errors", () => {
    const out = buildExtract(
      parsed([
        ev("user", "use key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"),
        ev("command", "curl -H 'Authorization: Bearer abcdef1234567890abcdef' x"),
        ev("error", "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD rejected"),
      ]),
    );
    expect(out).not.toMatch(/abcdefghijklmnopqrstuvwxyz0123|1234567890abcdef/);
    expect(out).toContain("[REDACTED");
  });

  test("never exceeds the input cap, keeps the first request, edited files and the last turns, and says the middle was cut", () => {
    const events: ExtractEvent[] = [ev("user", "FIRST REQUEST build the importer"), ev("edit", "/work/app/src/early.ts")];
    for (let i = 0; i < 400; i++) events.push(ev(i % 2 ? "assistant" : "user", `turn ${i} ${"x".repeat(900)}`));
    events.push(ev("user", "LAST QUESTION what is left?"), ev("error", "LAST ERROR boom"));
    const out = buildExtract(parsed(events));
    expect(out.length).toBeLessThanOrEqual(INPUT_CAP_CHARS);
    expect(out).toContain("FIRST REQUEST build the importer");
    expect(out).toContain("/work/app/src/early.ts");
    expect(out).toContain("LAST QUESTION what is left?");
    expect(out).toContain("LAST ERROR boom");
    expect(out).not.toContain("turn 5 ");
    expect(out).toContain("earlier part of the session omitted");
  });

  test("a short session is included whole with no omission note", () => {
    const out = buildExtract(parsed([ev("user", "hi"), ev("assistant", "hello")]));
    expect(out).toContain("hi");
    expect(out).toContain("hello");
    expect(out).not.toContain("omitted");
  });
});

describe("redaction happens before truncation", () => {
  // A secret that straddles the clip boundary must not leave a readable prefix behind.
  const straddle = (cut: number) => `${"a".repeat(cut - 20)} sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 tail`;

  test("the first request in the extract header (cut at 2,000)", () => {
    const out = buildExtract(parsed([ev("user", straddle(2_000))]));
    expect(out).not.toContain("sk-ant-api03-ABC");
    expect(out).not.toContain("ABCDEFGH");
  });

  test("a transcript message (cut at 4,000)", () => {
    const out = buildExtract(parsed([ev("user", "first"), ev("assistant", straddle(4_000))]));
    expect(out).not.toContain("sk-ant-api03-ABC");
  });

  test("an edited path and a command and an error line", () => {
    const out = buildExtract(
      parsed([
        ev("user", "x"),
        ev("edit", straddle(300)),
        ev("command", straddle(300)),
        ev("error", straddle(300)),
      ]),
    );
    expect(out).not.toContain("sk-ant-api03-ABC");
  });

  test("the fallback handoff (original request 1,500, last messages 1,200, last error 400, commands 300)", () => {
    const text = fallbackHandoff(
      parsed([
        ev("user", straddle(1_500)),
        ev("command", straddle(300)),
        ev("error", straddle(400)),
        ev("assistant", straddle(1_200)),
      ]),
    );
    expect(text).not.toContain("sk-ant-api03-ABC");
    expect(text).not.toContain("ABCDEFGH");
  });

  test("quoted JSON secrets in a session reach neither the model request nor the fallback", () => {
    const events = [ev("user", 'here is my config {"password":"synthetic-password-12345"} please fix')];
    expect(buildExtract(parsed(events))).not.toContain("synthetic-password-12345");
    expect(fallbackHandoff(parsed(events))).not.toContain("synthetic-password-12345");
  });
});

describe("fallbackHandoff (no model)", () => {
  test("lists the request, files, commands, last error and last turns deterministically", () => {
    const text = fallbackHandoff(
      parsed([
        ev("user", "Add retries to the uploader"),
        ev("edit", "src/uploader.ts"),
        ev("edit", "src/uploader.ts"),
        ev("command", "bun test uploader"),
        ev("error", "TypeError: x is not a function"),
        ev("assistant", "I will fix the call"),
      ]),
    );
    expect(text).toContain("Add retries to the uploader");
    expect(text.match(/src\/uploader\.ts/g)?.length).toBe(1);
    expect(text).toContain("bun test uploader");
    expect(text).toContain("TypeError: x is not a function");
    expect(text).toContain("I will fix the call");
    expect(text).toBe(
      fallbackHandoff(
        parsed([
          ev("user", "Add retries to the uploader"),
          ev("edit", "src/uploader.ts"),
          ev("edit", "src/uploader.ts"),
          ev("command", "bun test uploader"),
          ev("error", "TypeError: x is not a function"),
          ev("assistant", "I will fix the call"),
        ]),
      ),
    );
  });
});

describe("summarize", () => {
  const capture = () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return Response.json({ choices: [{ message: { content: "## Goal\nShip it" } }] });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  };

  test("sends the extract to the user's own completions endpoint with the default model, no streaming and no session lease header", async () => {
    const { calls, fetchImpl } = capture();
    const out = await summarize("EXTRACT TEXT", { baseUrl: "https://api.example.test", getToken: () => "jwt-1", model: "m-1", fetchImpl });
    expect(out).toBe("## Goal\nShip it");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.example.test/v1/chat/completions");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization ?? headers.authorization).toBe("Bearer jwt-1");
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain("x-session-id");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.model).toBe("m-1");
    expect(body.stream).toBe(false);
    const all = JSON.stringify(body.messages);
    for (const section of ["Goal", "What's done", "What's left", "Key decisions", "Files touched", "Last error/blocker", "Next step"]) {
      expect(all).toContain(section);
    }
    expect(all).toContain("EXTRACT TEXT");
  });

  test.each([
    ["an HTTP error", async () => new Response("no", { status: 500 })],
    ["a rate-limit error", async () => Response.json({ error: { code: "daily_cap" } }, { status: 429 })],
    ["a network failure", async () => { throw new Error("offline"); }],
    ["an empty answer", async () => Response.json({ choices: [{ message: { content: "  " } }] })],
    ["a malformed body", async () => new Response("<html>")],
  ])("returns undefined on %s", async (_name, impl) => {
    expect(await summarize("x", { baseUrl: "http://x.test", getToken: () => "j", fetchImpl: impl as unknown as typeof fetch })).toBeUndefined();
  });
});

describe("buildHandoff", () => {
  const p = parsed([ev("user", "Add retries"), ev("edit", "src/a.ts"), ev("error", "Boom")]);

  test("labels the summary with the agent and session date", async () => {
    const fetchImpl = (async () => Response.json({ choices: [{ message: { content: "## Goal\nRetries" } }] })) as unknown as typeof fetch;
    const r = await buildHandoff(p, { baseUrl: "http://x.test", getToken: () => "j", fetchImpl });
    expect(r.summarized).toBe(true);
    expect(r.message).toContain(`Imported from Claude Code session ${localStamp(when)}`);
    expect(r.message).toContain("## Goal\nRetries");
  });

  test("falls back to the deterministic extract when the model call fails, still labelled", async () => {
    const fetchImpl = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    const r = await buildHandoff({ ...p, ref: { ...p.ref, source: "codex" } }, { baseUrl: "http://x.test", getToken: () => "j", fetchImpl });
    expect(r.summarized).toBe(false);
    expect(r.message).toContain(`Imported from Codex session ${localStamp(when)}`);
    expect(r.message).toContain("Add retries");
    expect(r.message).toContain("src/a.ts");
    expect(r.message).toContain("Boom");
  });
});

describe("confirmLine", () => {
  test("says what will be sent and asks Y/n; names the folder for another folder's session", () => {
    const p = parsed([ev("user", "a"), ev("assistant", "b"), ev("user", "c")]);
    expect(confirmLine(p, { cwd: "/work/app", withPrompt: true })).toBe(
      "Importing your Claude Code session from this folder (3 messages) — it will be sent to Freepi's model to summarize. Continue? [Y/n]",
    );
    expect(confirmLine(p, { cwd: "/work/app" })).not.toContain("Continue?");
    expect(confirmLine(p, { cwd: "/elsewhere/other" })).toContain("from the folder app (3 messages)");
    expect(confirmLine(parsed([ev("user", "a")], "codex"), { cwd: "/work/app" })).toContain("Importing your Codex session from this folder (1 message)");
  });
});

describe("/import command", () => {
  const cwd = "/work/app";

  function setup(h: string, over: Partial<ImportCommandEnv> = {}) {
    const notes: string[] = [];
    const sent: string[] = [];
    const selects: { title: string; options: string[] }[] = [];
    const confirms: { title: string; message: string }[] = [];
    const fetches: string[] = [];
    const env: ImportCommandEnv = {
      cwd,
      home: h,
      baseUrl: "http://x.test",
      getToken: () => "j",
      fetchImpl: (async (_u: string, init: RequestInit) => {
        fetches.push(String(init.body));
        return Response.json({ choices: [{ message: { content: "## Goal\nSummary text" } }] });
      }) as unknown as typeof fetch,
      ui: {
        select: async (title, options) => {
          selects.push({ title, options });
          return options[0];
        },
        confirm: async (title, message) => {
          confirms.push({ title, message });
          return true;
        },
        notify: (m) => {
          notes.push(m);
        },
      },
      send: (m) => {
        sent.push(m);
      },
      ...over,
    };
    return { env, notes, sent, selects, confirms, fetches };
  }

  function seed(h: string) {
    writeClaudeSession(
      h,
      cwd,
      "c-old",
      [claudeUser("Older claude task with key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 inside"), claudeAssistantText("ok")],
      new Date("2026-10-01T10:00:00Z"),
    );
    writeCodexSession(
      h,
      "x-mid",
      [codexMeta(cwd, "x-mid"), codexMessage("user", "Codex task about the billing page that has a very long first message that goes on and on and on forever"), codexMessage("assistant", "done")],
      new Date("2026-10-03T10:00:00Z"),
    );
    writeClaudeSession(
      h,
      cwd,
      "c-new",
      [claudeUser("Newest claude task"), claudeAssistantText("a"), claudeToolUse("Edit", { file_path: "/work/app/z.ts" }), claudeToolResult("out")],
      new Date("2026-10-05T10:00:00Z"),
    );
  }

  test("no argument opens a picker: both agents, newest first, each row has agent, short date and a redacted first message cut to ~60 chars", async () => {
    const h = home();
    seed(h);
    const { env, selects, sent, fetches } = setup(h);
    await runImportCommand("", env);
    expect(selects).toHaveLength(1);
    const rows = selects[0]!.options;
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("Claude Code");
    const d = new Date("2026-10-05T10:00:00Z");
    expect(rows[0]).toBe(`1.  Claude Code  ${shortDate(d)}  Newest claude task`);
    expect(rows[0]).not.toMatch(/\d messages?|\d\d:\d\d/);
    expect(rows[1]).toContain("Codex");
    expect(rows[1]).not.toMatch(/\d messages?|\d\d:\d\d/);
    expect(rows[1]).toContain("…");
    expect(rows[1]).not.toContain("forever");
    expect(rows[2]).toContain("Claude Code");
    expect(rows[2]).toContain("[REDACTED");
    expect(rows[2]).not.toContain("abcdefghijklmnopqrstuvwxyz0123");
    expect(sent).toHaveLength(1); // Enter on the first row imported it
    expect(sent[0]).toContain("Imported from Claude Code session");
    expect(fetches[0]).toContain("Newest claude task");
  });

  test("the message uses the width left after the prefix and is cut to fit; folder marker and unreadable rows follow the same shape", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "bad", ["junk"], new Date("2026-10-06T10:00:00Z"));
    writeClaudeSession(h, cwd, "long", [claudeUser("x".repeat(200))], new Date("2026-10-05T10:00:00Z"));
    const { env, selects } = setup(h, { width: 60 });
    await runImportCommand("", env);
    const [bad, long] = selects[0]!.options;
    expect(bad).toBe(`1.  Claude Code  ${shortDate(new Date("2026-10-06T10:00:00Z"))}  (unreadable)`);
    expect(long!.length).toBeLessThanOrEqual(60 - 4);
    expect(long!.endsWith("…")).toBe(true);
    expect(long!.length).toBeGreaterThan(40);

    const other = home();
    writeClaudeSession(other, "/other/proj", "o", [claudeUser("hello there", { cwd: "/other/proj" })], new Date("2026-10-05T10:00:00Z"));
    const e2 = setup(other);
    await runImportCommand("", e2.env);
    expect(e2.selects[0]!.options[0]).toBe(`1.  Claude Code  ${shortDate(new Date("2026-10-05T10:00:00Z"))}  [proj]  hello there`);
  });

  test("the picker lists at most 10 sessions", async () => {
    const h = home();
    for (let i = 0; i < 13; i++) {
      writeClaudeSession(h, cwd, `c${i}`, [claudeUser(`task ${i}`)], new Date(Date.UTC(2026, 9, 1 + i)));
    }
    const { env, selects } = setup(h);
    await runImportCommand("", env);
    expect(selects[0]!.options).toHaveLength(10);
    expect(selects[0]!.options[0]).toContain("task 12");
  });

  test("Esc (no choice) cancels: nothing is confirmed, fetched or sent", async () => {
    const h = home();
    seed(h);
    const { env, sent, confirms, fetches } = setup(h);
    env.ui.select = async () => undefined;
    await runImportCommand("", env);
    expect(sent).toEqual([]);
    expect(confirms).toEqual([]);
    expect(fetches).toEqual([]);
  });

  test("the chosen row is the one imported", async () => {
    const h = home();
    seed(h);
    const { env, sent } = setup(h);
    env.ui.select = async (_t, options) => options[1];
    await runImportCommand("", env);
    expect(sent[0]).toContain("Imported from Codex session");
  });

  test("/import claude and /import codex import the newest of that agent without a picker", async () => {
    const h = home();
    seed(h);
    const a = setup(h);
    await runImportCommand("claude", a.env);
    expect(a.selects).toEqual([]);
    expect(a.sent[0]).toContain("Imported from Claude Code session");
    expect(a.fetches[0]).toContain("Newest claude task");
    const b = setup(h);
    await runImportCommand(" codex ", b.env);
    expect(b.sent[0]).toContain("Imported from Codex session");
    expect(b.fetches[0]).toContain("billing page");
  });

  test("shows the what-will-be-sent line and sends nothing when the user says no", async () => {
    const h = home();
    seed(h);
    const { env, confirms, sent, fetches } = setup(h);
    env.ui.confirm = async (title, message) => {
      confirms.push({ title, message });
      return false;
    };
    await runImportCommand("claude", env);
    expect(confirms[0]!.message).toContain("it will be sent to Freepi's model to summarize");
    expect(confirms[0]!.message).toContain("(2 messages)");
    expect(fetches).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("no session for this folder: says so and offers the 5 most recent sessions from any folder, marked with their folder name", async () => {
    const h = home();
    for (let i = 0; i < 7; i++) {
      writeClaudeSession(h, `/other/proj${i}`, `c${i}`, [claudeUser(`task ${i}`, { cwd: `/other/proj${i}` })], new Date(Date.UTC(2026, 9, 1 + i)));
    }
    const { env, notes, selects, sent } = setup(h);
    await runImportCommand("", env);
    expect(notes.join("\n")).toContain("No Claude Code, Codex or OpenCode session found for this folder");
    expect(selects[0]!.options).toHaveLength(5);
    expect(selects[0]!.options[0]).toContain("[proj6]");
    expect(selects[0]!.options[0]).toContain("task 6");
    expect(sent).toHaveLength(1);
  });

  test("no sessions anywhere: one clear line, no picker", async () => {
    const h = home();
    const { env, notes, selects, sent } = setup(h);
    await runImportCommand("", env);
    expect(notes.join("\n")).toContain("No Claude Code, Codex or OpenCode sessions found");
    expect(selects).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("/import claude with none for this folder says so (no fallback picker)", async () => {
    const h = home();
    writeCodexSession(h, "x", [codexMeta(cwd, "x"), codexMessage("user", "q")], new Date("2026-10-03T10:00:00Z"));
    const { env, notes, selects } = setup(h);
    await runImportCommand("claude", env);
    expect(notes.join("\n")).toContain("No Claude Code session found for this folder");
    expect(selects).toEqual([]);
  });

  test("an unreadable session: 'Couldn't read that session (format changed?)', nothing sent", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "bad", ["garbage", { type: "v9", x: 1 }], new Date("2026-10-05T10:00:00Z"));
    const { env, notes, sent, fetches } = setup(h);
    await runImportCommand("claude", env);
    expect(notes.join("\n")).toContain("Couldn't read that session (format changed?)");
    expect(sent).toEqual([]);
    expect(fetches).toEqual([]);
  });

  test("a session with no recorded folder is labelled 'unknown folder', not a raw encoded path", async () => {
    const h = home();
    writeClaudeSession(h, "/gone/dir", "nocwd", [claudeUser("task without cwd")], new Date("2026-10-05T10:00:00Z"));
    const { env, selects, confirms } = setup(h);
    await runImportCommand("", env);
    expect(selects[0]!.options[0]).toContain("[unknown folder]");
    expect(selects[0]!.options[0]).not.toContain("gone-dir");
    expect(confirms[0]!.message).toContain("from another folder");
  });

  test("refuses to start while a turn is running: no listing, no confirmation, no model call", async () => {
    const h = home();
    seed(h);
    const { env, notes, selects, confirms, fetches, sent } = setup(h, { isBusy: () => true });
    await runImportCommand("", env);
    await runImportCommand("claude", env);
    expect(notes).toEqual(["Wait for the current turn to finish, then run /import.", "Wait for the current turn to finish, then run /import."]);
    expect([selects, confirms, fetches, sent].every((x) => x.length === 0)).toBe(true);
  });

  test("a quoted secret in the first message does not appear in the picker row", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "j", [claudeUser('use {"password":"synthetic-password-12345"} here'), claudeAssistantText("ok")], new Date("2026-10-05T10:00:00Z"));
    const { env, selects } = setup(h);
    await runImportCommand("", env);
    expect(selects[0]!.options[0]).not.toContain("synthetic-password-12345");
    expect(selects[0]!.options[0]).toContain("[REDACTED");
  });

  test("an unknown argument prints usage", async () => {
    const { env, notes } = setup(home());
    await runImportCommand("gemini", env);
    expect(notes.join("\n")).toContain("Usage: /import [claude|codex|opencode]");
  });

  test("when the model call fails the deterministic extract is still sent", async () => {
    const h = home();
    seed(h);
    const { env, sent } = setup(h, { fetchImpl: (async () => new Response("x", { status: 500 })) as unknown as typeof fetch });
    await runImportCommand("claude", env);
    expect(sent[0]).toContain("Imported from Claude Code session");
    expect(sent[0]).toContain("Newest claude task");
  });
});

describe("startup import (--import)", () => {
  const cwd = "/work/app";
  const mk = (h: string, over: object = {}) => {
    const logs: string[] = [];
    const prompts: string[] = [];
    const fetches: string[] = [];
    return {
      logs,
      prompts,
      fetches,
      deps: {
        cwd,
        home: h,
        baseUrl: "http://x.test",
        jwt: "j",
        log: (m: string) => logs.push(m),
        askKey: async (p: string) => {
          prompts.push(p);
          return "\r";
        },
        fetchImpl: (async (_u: string, init: RequestInit) => {
          fetches.push(String(init.body));
          return Response.json({ choices: [{ message: { content: "## Goal\nS" } }] });
        }) as unknown as typeof fetch,
        ...over,
      },
    };
  };

  test("imports the most recent session of either agent after Enter on the Y/n line", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("claude q"), claudeAssistantText("a")], new Date("2026-10-01T10:00:00Z"));
    writeCodexSession(h, "x", [codexMeta(cwd, "x"), codexMessage("user", "codex q")], new Date("2026-10-02T10:00:00Z"));
    const { deps, prompts } = mk(h);
    const msg = await prepareStartupImport(deps);
    expect(prompts[0]).toBe("Importing your Codex session from this folder (1 message) — it will be sent to Freepi's model to summarize. Continue? [Y/n] ");
    expect(msg).toContain("Imported from Codex session");
  });

  test("a specific agent is respected", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("claude q")], new Date("2026-10-01T10:00:00Z"));
    writeCodexSession(h, "x", [codexMeta(cwd, "x"), codexMessage("user", "codex q")], new Date("2026-10-02T10:00:00Z"));
    const { deps } = mk(h, { source: "claude" });
    expect(await prepareStartupImport(deps)).toContain("Imported from Claude Code session");
  });

  test("only Enter, y or Y approve; other keys are ignored and the question is asked again", async () => {
    for (const yes of ["\r", "\n", "y", "Y"]) {
      const h = home();
      writeClaudeSession(h, cwd, "c", [claudeUser("q")], new Date("2026-10-01T10:00:00Z"));
      const keys = ["x", " ", "\x1b[A", "\x1b[B", "\t", yes];
      const asked: string[] = [];
      const { deps, fetches } = mk(h, { askKey: async (p: string) => (asked.push(p), keys.shift()!) });
      expect(await prepareStartupImport(deps)).toContain("Imported from Claude Code session");
      expect(asked).toHaveLength(6);
      expect(asked[0]).toContain("Continue? [Y/n]");
      expect(asked.slice(1).every((p) => p === "")).toBe(true);
      expect(fetches).toHaveLength(1);
    }
  });

  test.each([["\x1b"], ["n"], ["N"], ["\x03"]])("%j declines without any model call", async (key) => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("q")], new Date("2026-10-01T10:00:00Z"));
    const { deps, fetches, logs } = mk(h, { askKey: async () => key });
    expect(await prepareStartupImport(deps)).toBeUndefined();
    expect(fetches).toEqual([]);
    expect(logs.join("\n")).toContain("Skipping the import");
  });

  test("n declines: nothing is fetched and normal startup follows", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("q")], new Date("2026-10-01T10:00:00Z"));
    const { deps, fetches, logs } = mk(h, { askKey: async () => "n" });
    expect(await prepareStartupImport(deps)).toBeUndefined();
    expect(fetches).toEqual([]);
    expect(logs.join("\n")).toContain("Skipping the import");
  });

  test("none for this folder: one line, normal startup", async () => {
    const { deps, logs } = mk(home(), { source: "claude" });
    expect(await prepareStartupImport(deps)).toBeUndefined();
    expect(logs).toEqual(["No Claude Code session found for this folder. Starting normally."]);
    const both = mk(home());
    expect(await prepareStartupImport(both.deps)).toBeUndefined();
    expect(both.logs).toEqual(["No Claude Code, Codex or OpenCode session found for this folder. Starting normally."]);
  });

  test("a corrupted file: 'Couldn't read that session (format changed?)' and normal startup", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "bad", ["not json", "{also not"], new Date("2026-10-01T10:00:00Z"));
    const { deps, logs, fetches } = mk(h);
    expect(await prepareStartupImport(deps)).toBeUndefined();
    expect(logs).toEqual(["Couldn't read that session (format changed?) Starting normally."]);
    expect(fetches).toEqual([]);
  });
});

describe("startup hint", () => {
  const cwd = "/work/app";
  const now = new Date("2026-10-05T12:00:00Z");

  test("names Claude Code when its session in this folder was active within 24h", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("q")], new Date("2026-10-05T06:00:00Z"));
    expect(await startupImportHint({ cwd, home: h, now })).toBe("Pick up where Claude Code left off? Run /import");
  });

  test("names Codex when it is the newer one", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("q")], new Date("2026-10-05T06:00:00Z"));
    writeCodexSession(h, "x", [codexMeta(cwd, "x")], new Date("2026-10-05T09:00:00Z"));
    expect(await startupImportHint({ cwd, home: h, now })).toBe("Pick up where Codex left off? Run /import");
  });

  test("no hint when the session is older than 24h", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("q")], new Date("2026-10-04T11:00:00Z"));
    expect(await startupImportHint({ cwd, home: h, now })).toBeUndefined();
  });

  test("no hint when free-pi already has a session here that is newer", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("q")], new Date("2026-10-05T06:00:00Z"));
    expect(await startupImportHint({ cwd, home: h, now, latestFreePi: new Date("2026-10-05T07:00:00Z") })).toBeUndefined();
    expect(await startupImportHint({ cwd, home: h, now, latestFreePi: new Date("2026-10-05T05:00:00Z") })).toBeDefined();
  });

  test("no hint when there is no session for this folder, and a session in the future is ignored", async () => {
    const h = home();
    writeClaudeSession(h, "/other", "c", [claudeUser("q")], new Date("2026-10-05T06:00:00Z"));
    expect(await startupImportHint({ cwd, home: h, now })).toBeUndefined();
    writeClaudeSession(h, cwd, "f", [claudeUser("q")], new Date("2026-10-06T06:00:00Z"));
    expect(await startupImportHint({ cwd, home: h, now })).toBeUndefined();
  });
});

// keep the imports used in type positions honest
void listFolderSessions;
void parseSession;
