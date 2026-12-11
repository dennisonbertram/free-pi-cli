import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { installImportHandler } from "../src/commands";
import { listFolderSessions } from "../src/import-sessions";
import { claudeAssistantText, claudeUser, scratchHome, writeClaudeSession } from "./import-fixtures";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
const home = () => {
  const h = scratchHome();
  homes.push(h);
  return h;
};

describe("installImportHandler (replaces pi's built-in /import)", () => {
  function fakeMode() {
    const log: string[] = [];
    const prompts: string[] = [];
    const selects: string[][] = [];
    const mode = {
      session: { prompt: async (t: string) => void prompts.push(t) },
      showStatus: (m: string) => log.push(`status:${m}`),
      showWarning: (m: string) => log.push(`warn:${m}`),
      showError: (m: string) => log.push(`error:${m}`),
      showExtensionSelector: async (_t: string, o: string[]) => (selects.push(o), o[0]),
      showExtensionConfirm: async () => true,
      handleImportCommand: async (_t: string) => log.push("pi-builtin"),
    };
    return { mode, log, prompts, selects };
  }
  const summaryFetch = (async () => Response.json({ choices: [{ message: { content: "## Goal\nX" } }] })) as unknown as typeof fetch;

  test("/import <agent> sends the handoff as a user prompt and never reaches pi's JSONL importer", async () => {
    const h = home();
    writeClaudeSession(h, "/work/app", "c", [claudeUser("do the thing"), claudeAssistantText("ok")], new Date("2026-10-05T10:00:00Z"));
    const { mode, log, prompts } = fakeMode();
    installImportHandler(mode, { baseUrl: "http://x.test", getToken: () => "j", home: h, cwd: "/work/app", fetchImpl: summaryFetch });
    await mode.handleImportCommand("/import claude");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Imported from Claude Code session");
    expect(log).not.toContain("pi-builtin");
  });

  test("bare /import opens the picker through pi's own selector", async () => {
    const h = home();
    writeClaudeSession(h, "/work/app", "c", [claudeUser("do the thing"), claudeAssistantText("ok")], new Date("2026-10-05T10:00:00Z"));
    const { mode, selects } = fakeMode();
    installImportHandler(mode, { baseUrl: "http://x.test", getToken: () => "j", home: h, cwd: "/work/app", fetchImpl: summaryFetch });
    await mode.handleImportCommand("/import");
    expect(selects).toHaveLength(1);
    expect(selects[0]![0]).toContain("do the thing");
  });

  test("while pi is streaming or compacting, /import refuses before spending anything", async () => {
    const h = home();
    writeClaudeSession(h, "/work/app", "c", [claudeUser("do the thing"), claudeAssistantText("ok")], new Date("2026-10-05T10:00:00Z"));
    let fetched = 0;
    const countingFetch = (async () => (fetched++, Response.json({ choices: [{ message: { content: "x" } }] }))) as unknown as typeof fetch;
    for (const busy of ["isStreaming", "isCompacting"] as const) {
      const { mode, log, prompts } = fakeMode();
      (mode.session as Record<string, unknown>)[busy] = true;
      installImportHandler(mode, { baseUrl: "http://x.test", getToken: () => "j", home: h, cwd: "/work/app", fetchImpl: countingFetch });
      await mode.handleImportCommand("/import claude");
      expect(log).toEqual(["status:Wait for the current turn to finish, then run /import."]);
      expect(prompts).toEqual([]);
    }
    expect(fetched).toBe(0);
  });

  test("a turn that starts while the summary is being made gets the handoff queued as a follow-up, not dropped", async () => {
    const h = home();
    writeClaudeSession(h, "/work/app", "c", [claudeUser("do the thing"), claudeAssistantText("ok")], new Date("2026-10-05T10:00:00Z"));
    const { mode, log } = fakeMode();
    const sent: { text: string; options: unknown }[] = [];
    const session = mode.session as Record<string, unknown>;
    session.isStreaming = false;
    session.prompt = async (text: string, options?: unknown) => void sent.push({ text, options });
    const slowFetch = (async () => {
      session.isStreaming = true; // the user submitted a prompt meanwhile
      return Response.json({ choices: [{ message: { content: "## Goal\nX" } }] });
    }) as unknown as typeof fetch;
    installImportHandler(mode, { baseUrl: "http://x.test", getToken: () => "j", home: h, cwd: "/work/app", fetchImpl: slowFetch });
    await mode.handleImportCommand("/import claude");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.options).toEqual({ streamingBehavior: "followUp" });
    expect(log.filter((l) => l.startsWith("error:"))).toEqual([]);
  });

  test("a compaction that starts meanwhile is waited out before the handoff is sent", async () => {
    const h = home();
    writeClaudeSession(h, "/work/app", "c", [claudeUser("do the thing"), claudeAssistantText("ok")], new Date("2026-10-05T10:00:00Z"));
    const { mode } = fakeMode();
    const session = mode.session as Record<string, unknown>;
    const sentWhileCompacting: unknown[] = [];
    session.prompt = async () => void sentWhileCompacting.push(session.isCompacting);
    session.isStreaming = false;
    session.isCompacting = false;
    const fetchImpl = (async () => {
      session.isCompacting = true;
      setTimeout(() => (session.isCompacting = false), 250);
      return Response.json({ choices: [{ message: { content: "## Goal\nX" } }] });
    }) as unknown as typeof fetch;
    installImportHandler(mode, { baseUrl: "http://x.test", getToken: () => "j", home: h, cwd: "/work/app", fetchImpl });
    await mode.handleImportCommand("/import claude");
    expect(sentWhileCompacting).toEqual([false]);
  });

  test("a path argument gets the usage line instead of silently doing pi's JSONL import", async () => {
    const { mode, log } = fakeMode();
    installImportHandler(mode, { baseUrl: "http://x.test", getToken: () => "j", home: home(), cwd: "/work/app" });
    await mode.handleImportCommand("/import ./session.jsonl");
    expect(log).toEqual(["status:Usage: /import [claude|codex|opencode]"]);
  });

  test("pi still dispatches /import to InteractiveMode.handleImportCommand (the method we replace)", () => {
    const file = fileURLToPath(
      new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js", import.meta.url),
    );
    const src = readFileSync(file, "utf8");
    expect(src).toContain("async handleImportCommand(");
    expect(src).toMatch(/text === "\/import"[\s\S]{0,200}await this\.handleImportCommand\(/);
  });
});

describe("folder matching", () => {
  test("a Claude Code folder name that collides with ours but records another cwd is not offered (the encoding is lossy)", async () => {
    const h = home();
    // /work/my-app and /work/my.app encode to the same Claude Code folder name.
    writeClaudeSession(h, "/work/my.app", "dot", [claudeUser("dotted", { cwd: "/work/my.app" })], new Date("2026-10-05T10:00:00Z"));
    writeClaudeSession(h, "/work/my-app", "dash", [claudeUser("dashed", { cwd: "/work/my-app" })], new Date("2026-10-06T10:00:00Z"));
    expect((await listFolderSessions({ cwd: "/work/my-app", home: h })).map((r) => r.id)).toEqual(["dash"]);
    expect((await listFolderSessions({ cwd: "/work/my.app", home: h })).map((r) => r.id)).toEqual(["dot"]);
  });
});
