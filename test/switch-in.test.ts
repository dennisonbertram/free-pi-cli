import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INPUT_CAP_CHARS, buildExtract } from "../src/import-handoff";
import { folderPathEquals } from "../src/import-opencode";
import { listFolderSessions, parseSession, type ExtractEvent } from "../src/import-sessions";
import { saveJwt } from "../src/credentials";
import { run, type RunDeps } from "../src/run";
import {
  findReadableSwitchInSession,
  findSwitchInSession,
  getSwitchInDeclinePath,
  isWithinSwitchInWindow,
  parseSwitchInKey,
  prepareSwitchInOffer,
  recordSwitchInDecline,
  SWITCH_IN_EXPERIMENT,
  SWITCH_IN_WINDOW_MS,
  switchInDeclined,
  switchInOfferLine,
} from "../src/switch-in";
import {
  claudeUser,
  claudeAssistantText,
  scratchHome,
  writeClaudeSession,
  writeCodexSession,
  writeOpencodeJsonSession,
  writeOpencodeSqliteSession,
  claudeToolUse,
  codexMeta,
  codexMessage,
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

const cwd = "/work/app";
const now = new Date("2026-11-25T12:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);

describe("switch_in window and folder match", () => {
  test("the 7-day window includes a session from 6 days ago and skips 8 days ago", () => {
    expect(isWithinSwitchInWindow(daysAgo(6), now)).toBe(true);
    expect(isWithinSwitchInWindow(daysAgo(0), now)).toBe(true);
    expect(isWithinSwitchInWindow(daysAgo(7), now)).toBe(true);
    expect(isWithinSwitchInWindow(daysAgo(8), now)).toBe(false);
    expect(isWithinSwitchInWindow(new Date(now.getTime() + 60_000), now)).toBe(false);
    expect(SWITCH_IN_WINDOW_MS).toBe(7 * 24 * 3_600_000);
  });

  test("finds a Claude Code session in this folder within 7 days and ignores another folder", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "here", [claudeUser("continue the importer")], daysAgo(2));
    writeClaudeSession(h, "/other", "away", [claudeUser("elsewhere")], daysAgo(1));
    const ref = await findSwitchInSession({ cwd, home: h, now });
    expect(ref?.id).toBe("here");
    expect(ref?.source).toBe("claude");
  });

  test("skips a matching folder whose session is older than 7 days", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "old", [claudeUser("stale")], daysAgo(8));
    expect(await findSwitchInSession({ cwd, home: h, now })).toBeUndefined();
  });

  test("picks the newest matching session across Claude Code, Codex and OpenCode", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("c")], daysAgo(3));
    writeCodexSession(h, "x", [codexMeta(cwd, "x"), codexMessage("user", "x")], daysAgo(2));
    writeOpencodeJsonSession(h, cwd, "ses_json", [{ role: "user", text: "oc" }], daysAgo(1));
    const ref = await findSwitchInSession({ cwd, home: h, now });
    expect(ref?.source).toBe("opencode");
    expect(ref?.id).toBe("ses_json");
  });

  test("an OpenCode fallback does not beat a newer readable session from another tool", async () => {
    const h = home();
    const xdg = join(h, "xdg-data");
    const prev = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = xdg;
    try {
      writeOpencodeJsonSession(h, cwd, "ses_rank", [{ role: "user", text: "six days ago" }], daysAgo(6), join(xdg, "opencode"));
      writeOpencodeJsonSession(h, cwd, "ses_rank", [], daysAgo(0));
      writeCodexSession(h, "codex_new", [codexMeta(cwd, "codex_new"), codexMessage("user", "yesterday")], daysAgo(1));
      const found = await findReadableSwitchInSession({ cwd, home: h, now });
      expect(found?.ref.source).toBe("codex");
      expect(found?.ref.id).toBe("codex_new");
    } finally {
      if (prev === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prev;
    }
  });
});

describe("OpenCode reader", () => {
  test("reads the legacy JSON layout for this folder", async () => {
    const h = home();
    writeOpencodeJsonSession(
      h,
      cwd,
      "ses_a",
      [
        { role: "user", text: "fix auth.ts", file: "/work/app/auth.ts" },
        { role: "assistant", text: "updated the guard" },
      ],
      daysAgo(1),
    );
    const refs = await listFolderSessions({ cwd, home: h, source: "opencode" });
    expect(refs.map((r) => r.id)).toEqual(["ses_a"]);
    const p = await parseSession(refs[0]!);
    expect(p.messageCount).toBeGreaterThan(0);
    expect(p.firstUserMessage).toContain("fix auth.ts");
    expect(p.events.some((e) => e.kind === "edit" && e.text.includes("auth.ts"))).toBe(true);
  });

  test("reads the SQLite layout for this folder", async () => {
    const h = home();
    writeOpencodeSqliteSession(
      h,
      cwd,
      "ses_db",
      [
        { role: "user", text: "add tests", file: "/work/app/x.test.ts" },
        { role: "assistant", text: "done" },
      ],
      daysAgo(1),
    );
    const refs = await listFolderSessions({ cwd, home: h, source: "opencode" });
    expect(refs.some((r) => r.id === "ses_db")).toBe(true);
    const p = await parseSession(refs.find((r) => r.id === "ses_db")!);
    expect(p.firstUserMessage).toContain("add tests");
    expect(p.events.some((e) => e.kind === "assistant")).toBe(true);
  });

  test("SQLite parts keep only the newest 8 MiB, so a huge session cannot exhaust memory", async () => {
    const h = home();
    const big = (c: string) => c.repeat(900_000);
    writeOpencodeSqliteSession(
      h,
      cwd,
      "ses_big",
      [
        { role: "user", text: `OLDEST ${big("a")}` },
        ...Array.from({ length: 10 }, () => ({ role: "assistant" as const, text: big("b") })),
        { role: "user", text: "NEWEST request" },
      ],
      daysAgo(1),
    );
    const refs = await listFolderSessions({ cwd, home: h, source: "opencode" });
    const p = await parseSession(refs.find((r) => r.id === "ses_big")!);
    expect(p.events.some((e) => e.text.includes("NEWEST request"))).toBe(true);
    expect(p.events.some((e) => e.text.includes("OLDEST"))).toBe(false);
  });

  test("discovers sessions under XDG_DATA_HOME/opencode", async () => {
    const h = home();
    const xdg = join(h, "xdg-data");
    const prev = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = xdg;
    try {
      writeOpencodeJsonSession(h, cwd, "xdg_ses", [{ role: "user", text: "from xdg" }], daysAgo(1), join(xdg, "opencode"));
      const refs = await listFolderSessions({ cwd, home: h, source: "opencode" });
      expect(refs.map((r) => r.id)).toEqual(["xdg_ses"]);
    } finally {
      if (prev === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prev;
    }
  });

  test("matches an OpenCode directory stored with Windows forward slashes", async () => {
    const h = home();
    writeOpencodeSqliteSession(h, "C:/work/app", "win", [{ role: "user", text: "win path" }], daysAgo(1));
    const refs = await listFolderSessions({ cwd: "C:\\work\\app", home: h, source: "opencode" });
    expect(refs.some((r) => r.id === "win")).toBe(true);
  });

  test("a POSIX backslash is part of the folder name, not a separator", async () => {
    expect(folderPathEquals("C:\\work\\app", "C:/work/app")).toBe(true);
    expect(folderPathEquals("/work/client/app", "/work/client\\app")).toBe(false);
    const h = home();
    writeOpencodeJsonSession(h, "/work/client\\app", "posix_bs", [{ role: "user", text: "other folder" }], daysAgo(1));
    const refs = await listFolderSessions({ cwd: "/work/client/app", home: h, source: "opencode" });
    expect(refs.some((r) => r.id === "posix_bs")).toBe(false);
  });

  test("a newer default OpenCode copy wins over an older XDG copy of the same id", async () => {
    const h = home();
    const xdg = join(h, "xdg-data");
    const prev = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = xdg;
    try {
      writeOpencodeJsonSession(h, cwd, "ses_dup", [{ role: "user", text: "stale xdg" }], daysAgo(14), join(xdg, "opencode"));
      writeOpencodeJsonSession(h, cwd, "ses_dup", [{ role: "user", text: "fresh default" }], daysAgo(1));
      const refs = await listFolderSessions({ cwd, home: h, source: "opencode" });
      const hit = refs.find((r) => r.id === "ses_dup");
      expect(hit).toBeDefined();
      expect(hit!.modified.getTime()).toBe(daysAgo(1).getTime());
      expect(hit!.path.includes(`${join("xdg-data", "opencode")}`)).toBe(false);
      expect(hit!.fallbacks?.some((f) => f.path.includes(join("xdg-data", "opencode")))).toBe(true);
      const found = await findSwitchInSession({ cwd, home: h, now });
      expect(found?.id).toBe("ses_dup");
      expect(found?.modified.getTime()).toBe(daysAgo(1).getTime());
    } finally {
      if (prev === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prev;
    }
  });

  test("a newer empty default copy does not hide a readable XDG copy of the same id", async () => {
    const h = home();
    const xdg = join(h, "xdg-data");
    const prev = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = xdg;
    try {
      writeOpencodeJsonSession(h, cwd, "ses_empty_new", [{ role: "user", text: "still here" }], daysAgo(1), join(xdg, "opencode"));
      writeOpencodeJsonSession(h, cwd, "ses_empty_new", [], daysAgo(0));
      const refs = await listFolderSessions({ cwd, home: h, source: "opencode" });
      const listed = refs.filter((r) => r.id === "ses_empty_new");
      expect(listed).toHaveLength(1);
      const parsed = await parseSession(listed[0]!);
      expect(parsed.messageCount).toBeGreaterThan(0);
      expect(parsed.firstUserMessage).toContain("still here");
      const found = await findReadableSwitchInSession({ cwd, home: h, now });
      expect(found?.firstUserMessage).toContain("still here");
      expect(found?.ref.path.includes(join("xdg-data", "opencode"))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prev;
    }
  });

  test("a future-dated empty copy still offers an in-window readable fallback", async () => {
    const h = home();
    const xdg = join(h, "xdg-data");
    const prev = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = xdg;
    try {
      writeOpencodeJsonSession(h, cwd, "ses_future", [{ role: "user", text: "yesterday" }], daysAgo(1), join(xdg, "opencode"));
      writeOpencodeJsonSession(h, cwd, "ses_future", [], new Date(now.getTime() + 60_000));
      const found = await findReadableSwitchInSession({ cwd, home: h, now });
      expect(found?.firstUserMessage).toContain("yesterday");
      expect(found?.ref.path.includes(join("xdg-data", "opencode"))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prev;
    }
  });

  test("an empty in-window copy does not pull in an out-of-window readable copy of the same id", async () => {
    const h = home();
    const xdg = join(h, "xdg-data");
    const prev = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = xdg;
    try {
      writeOpencodeJsonSession(h, cwd, "ses_old", [{ role: "user", text: "too old" }], daysAgo(8), join(xdg, "opencode"));
      writeOpencodeJsonSession(h, cwd, "ses_old", [], daysAgo(0));
      expect(await findReadableSwitchInSession({ cwd, home: h, now })).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prev;
    }
  });

  test("legacy JSON parse ignores ids that would leave the session store", async () => {
    const h = home();
    const parsed = await parseSession({
      source: "opencode",
      path: join(h, ".local", "share", "opencode", "storage", "session", "proj", "x.json"),
      id: "../secret",
      cwd,
      modified: now,
    });
    expect(parsed.messageCount).toBe(0);
    expect(parsed.events).toEqual([]);
  });

  test("unknown or unreadable OpenCode files are skipped silently", async () => {
    const h = home();
    const root = join(h, ".local", "share", "opencode");
    const junkDir = join(root, "storage", "session", "proj");
    mkdirSync(junkDir, { recursive: true });
    writeFileSync(join(junkDir, "ses_bad.json"), "not-json{{{");
    writeFileSync(join(junkDir, "ses_empty.json"), JSON.stringify({ id: "ses_empty" }));
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "opencode.db"), "this is not sqlite");
    const refs = await listFolderSessions({ cwd, home: h, source: "opencode" });
    expect(refs).toEqual([]);
    const parsed = await parseSession({
      source: "opencode",
      path: join(junkDir, "ses_bad.json"),
      id: "ses_bad",
      cwd,
      modified: now,
    });
    expect(parsed.messageCount).toBe(0);
    expect(parsed.events).toEqual([]);
    const sqliteParsed = await parseSession({
      source: "opencode",
      path: `${join(root, "opencode.db")}#ses_db`,
      id: "ses_db",
      cwd,
      modified: now,
    });
    expect(sqliteParsed.messageCount).toBe(0);
    expect(sqliteParsed.events).toEqual([]);
  });

  test("discovers sessions under macOS Application Support, Windows LOCALAPPDATA/APPDATA, and custom OPENCODE_* env vars", async () => {
    const h = home();
    writeOpencodeJsonSession(h, cwd, "mac_ses", [{ role: "user", text: "from mac" }], daysAgo(1), join(h, "Library", "Application Support", "opencode"));
    expect((await listFolderSessions({ cwd, home: h, source: "opencode", platform: "darwin", env: {} })).map((r) => r.id)).toEqual(["mac_ses"]);

    const winLocal = join(h, "win-local");
    const winRoaming = join(h, "win-roaming");
    writeOpencodeSqliteSession(h, "C:/Users/Dev/app", "win_local", [{ role: "user", text: "from localappdata" }], daysAgo(1), join(winLocal, "opencode"));
    writeOpencodeJsonSession(h, "C:/Users/Dev/app", "win_roam", [{ role: "user", text: "from appdata" }], daysAgo(2), join(winRoaming, "opencode"));
    const winRefs = await listFolderSessions({
      cwd: "c:\\users\\dev\\app\\",
      home: h,
      source: "opencode",
      platform: "win32",
      env: { LOCALAPPDATA: winLocal, APPDATA: winRoaming },
    });
    expect(winRefs.map((r) => r.id)).toEqual(["win_local", "win_roam"]);

    const hCustom = home();
    const customDir = join(hCustom, "custom-opencode");
    const customDb = join(hCustom, "alt-db", "custom.db");
    writeOpencodeJsonSession(hCustom, cwd, "custom_dir_ses", [{ role: "user", text: "from custom dir" }], daysAgo(1), customDir);
    const altBase = join(hCustom, "alt-db");
    writeOpencodeSqliteSession(hCustom, cwd, "custom_db_ses", [{ role: "user", text: "from custom db" }], daysAgo(0), altBase);
    require("node:fs").renameSync(join(altBase, "opencode.db"), customDb);
    const envRefs = await listFolderSessions({
      cwd,
      home: hCustom,
      source: "opencode",
      env: { OPENCODE_DATA_DIR: customDir, OPENCODE_DB: customDb },
    });
    expect(envRefs.map((r) => r.id)).toEqual(["custom_db_ses", "custom_dir_ses"]);
  });

  test("handles schema variations, corrupt DB alongside valid JSON, BOM JSON, and missing part table", async () => {
    const h = home();
    const root = join(h, ".local", "share", "opencode");
    // 1. Corrupt opencode.db + valid BOM-prefixed top-level JSON session in same root
    mkdirSync(join(root, "storage", "session"), { recursive: true });
    mkdirSync(join(root, "storage", "message", "ses_bom"), { recursive: true });
    writeFileSync(join(root, "opencode.db"), "corrupt sqlite header");
    writeFileSync(
      join(root, "storage", "session", "ses_bom.json"),
      `\uFEFF${JSON.stringify({ id: "ses_bom", directory: cwd, time: { updated: daysAgo(1).getTime() } })}`,
    );
    writeFileSync(
      join(root, "storage", "message", "ses_bom", "m1.json"),
      `\uFEFF${JSON.stringify({ id: "m1", role: "user", content: "hello after corrupt db" })}`,
    );
    const refs1 = await listFolderSessions({ cwd, home: h, source: "opencode", env: {} });
    expect(refs1.map((r) => r.id)).toEqual(["ses_bom"]);
    const p1 = await parseSession(refs1[0]!);
    expect(p1.messageCount).toBe(1);
    expect(p1.firstUserMessage).toBe("hello after corrupt db");

    // 2. Older SQLite schema (no parent_id, no time_updated, cwd via project.worktree, no part table)
    const h2 = home();
    const root2 = join(h2, ".local", "share", "opencode");
    mkdirSync(root2, { recursive: true });
    const db = new Database(join(root2, "opencode.db"));
    db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, time_created INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.query("INSERT INTO project (id, worktree) VALUES ('p1', ?)").run(cwd);
    db.query("INSERT INTO session (id, project_id, time_created) VALUES ('ses_legacy_sql', 'p1', ?)").run(daysAgo(1).getTime());
    db.query("INSERT INTO message (id, session_id, time_created, data) VALUES ('m1', 'ses_legacy_sql', ?, ?)").run(
      daysAgo(1).getTime(),
      JSON.stringify({ role: "user", content: "legacy sql prompt" }),
    );
    db.close();
    const refs2 = await listFolderSessions({ cwd, home: h2, source: "opencode", env: {} });
    expect(refs2.map((r) => r.id)).toEqual(["ses_legacy_sql"]);
    const p2 = await parseSession(refs2[0]!);
    expect(p2.messageCount).toBe(1);
    expect(p2.firstUserMessage).toBe("legacy sql prompt");
  });
});

describe("declines persist per folder", () => {
  test("recording a decline for one folder does not affect another", () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-decl-"));
    expect(switchInDeclined(cwd, dir)).toBe(false);
    recordSwitchInDecline(cwd, dir);
    expect(switchInDeclined(cwd, dir)).toBe(true);
    expect(switchInDeclined("/other", dir)).toBe(false);
    expect(getSwitchInDeclinePath(cwd, dir)).toContain("switch-in-declined");
  });
});

describe("prepareSwitchInOffer", () => {
  function mk(h: string, over: Partial<Parameters<typeof prepareSwitchInOffer>[0]> = {}) {
    const fetches: string[] = [];
    const prompts: string[] = [];
    const events: string[] = [];
    const agentDir = join(h, "agent");
    mkdirSync(agentDir, { recursive: true });
    return {
      fetches,
      prompts,
      events,
      agentDir,
      deps: {
        cwd,
        home: h,
        agentDir,
        baseUrl: "http://x.test",
        jwt: "j",
        now,
        askKey: async (p: string) => {
          prompts.push(p);
          return "n";
        },
        report: (e: "offer_shown" | "offer_accepted" | "offer_declined") => events.push(e),
        fetchImpl: (async (_u: string, init?: RequestInit) => {
          fetches.push(String(init?.body));
          return Response.json({ choices: [{ message: { content: "## Goal\nS" } }] });
        }) as unknown as typeof fetch,
        ...over,
      },
    };
  }

  test("n records a decline, sends nothing, and does not call the model", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("keep going"), claudeAssistantText("ok")], daysAgo(1));
    const { deps, fetches, events, agentDir, prompts } = mk(h);
    expect(await prepareSwitchInOffer(deps)).toBe("declined");
    expect(fetches).toEqual([]);
    expect(events).toEqual(["offer_shown", "offer_declined"]);
    expect(switchInDeclined(cwd, agentDir)).toBe(true);
    expect(prompts[0]).toBe(switchInOfferLine("Claude Code") + " ");
  });

  test("a later launch in the same folder never asks again", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "c", [claudeUser("q")], daysAgo(1));
    const first = mk(h);
    await prepareSwitchInOffer(first.deps);
    const second = mk(h, { agentDir: first.agentDir, askKey: async () => "y" });
    expect(await prepareSwitchInOffer(second.deps)).toBeUndefined();
    expect(second.prompts).toEqual([]);
    expect(second.fetches).toEqual([]);
    expect(second.events).toEqual([]);
  });

  test("y builds a redacted summary under the existing cap and reports accepted", async () => {
    const h = home();
    writeClaudeSession(
      h,
      cwd,
      "c",
      [
        claudeUser("use key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"),
        claudeToolUse("Edit", { file_path: "/work/app/src.ts" }),
        claudeAssistantText("patched"),
      ],
      daysAgo(1),
    );
    const { deps, fetches, events } = mk(h, { askKey: async () => "y" });
    const msg = await prepareSwitchInOffer(deps);
    expect(typeof msg).toBe("string");
    expect(msg).toContain("Imported from Claude Code");
    expect(msg).not.toMatch(/abcdefghijklmnopqrstuvwxyz0123/);
    expect(fetches).toHaveLength(1);
    expect(events).toEqual(["offer_shown", "offer_accepted"]);
    const body = JSON.parse(fetches[0]!) as { messages: Array<{ content: string }> };
    const transcript = body.messages.find((m) => m.content.includes("<transcript>"))?.content ?? "";
    expect(transcript.length).toBeLessThanOrEqual(INPUT_CAP_CHARS + 200);
  });

  test("an unreadable file is skipped silently, with no prompt and no fetch", async () => {
    const h = home();
    writeClaudeSession(h, cwd, "bad", ["not json"], daysAgo(1));
    const { deps, fetches, prompts, events } = mk(h, { askKey: async () => "y" });
    expect(await prepareSwitchInOffer(deps)).toBeUndefined();
    expect(prompts).toEqual([]);
    expect(fetches).toEqual([]);
    expect(events).toEqual([]);
  });

  test("an empty newest session does not hide an older readable one", async () => {
    const h = home();
    writeOpencodeJsonSession(h, cwd, "empty", [], daysAgo(1));
    writeClaudeSession(h, cwd, "older", [claudeUser("keep going"), claudeAssistantText("ok")], daysAgo(2));
    const found = await findReadableSwitchInSession({ cwd, home: h, now });
    expect(found?.ref.id).toBe("older");
    const { deps, events } = mk(h);
    expect(await prepareSwitchInOffer(deps)).toBe("declined");
    expect(events).toEqual(["offer_shown", "offer_declined"]);
  });
});

describe("parseSwitchInKey", () => {
  test("only y accepts; n declines; Ctrl-C aborts; Enter is ignored", () => {
    expect(parseSwitchInKey("y")).toBe(true);
    expect(parseSwitchInKey("Y")).toBe(true);
    expect(parseSwitchInKey("n")).toBe(false);
    expect(parseSwitchInKey("N")).toBe(false);
    expect(parseSwitchInKey("\x03")).toBe("abort");
    expect(parseSwitchInKey("\r")).toBeUndefined();
    expect(parseSwitchInKey("x")).toBeUndefined();
    expect(parseSwitchInKey("yes")).toBeUndefined();
    expect(parseSwitchInKey("y\n")).toBeUndefined();
  });
});

describe("summary stays under the prompt-size cap", () => {
  test("the #727 extract of a long session never exceeds INPUT_CAP_CHARS", () => {
    const events: ExtractEvent[] = [{ kind: "user", text: "FIRST REQUEST build the importer" }];
    for (let i = 0; i < 400; i++) events.push({ kind: i % 2 ? "assistant" : "user", text: `turn ${i} ${"x".repeat(900)}` });
    const out = buildExtract({
      ref: { source: "claude", path: "/x", id: "s", cwd, modified: now },
      events,
      messageCount: events.length,
      firstUserMessage: events[0]!.text,
    });
    expect(out.length).toBeLessThanOrEqual(INPUT_CAP_CHARS);
  });
});

describe("run() switch_in wiring", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "switch-in-run-"));
    const credentialsPath = join(dir, "credentials.json");
    const launched: Array<{ initialMessage?: string }> = [];
    const logs: string[] = [];
    const deps: RunDeps = {
      baseUrl: "http://127.0.0.1:1",
      agentDir: dir,
      credentialsPath,
      promptConsent: async () => true,
      openBrowser: () => {},
      sleep: async () => {},
      launchPi: async (o) => {
        launched.push({ initialMessage: o.initialMessage });
        return "final";
      },
      log: (m) => logs.push(m),
      checkClientVersion: async () => ({ action: "ok" }),
      maybeSelfUpdate: async () => "blocked",
      stdinIsTTY: true,
      findLatestSession: async () => undefined,
    };
    return { dir, credentialsPath, launched, logs, deps };
  }

  test("flag-off / missing experiment: no offer, control hint still runs", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    let offered = false;
    let hinted = false;
    await run(
      {
        ...s.deps,
        prepareSwitchIn: async () => ((offered = true), "HANDOFF"),
        importHint: async () => ((hinted = true), "Pick up where Claude Code left off? Run /import"),
      },
      ["node", "cli"],
    );
    expect(offered).toBe(false);
    expect(hinted).toBe(true);
    expect(s.launched[0]!.initialMessage).toBeUndefined();
  });

  test("force-control (variant control): no offer, today's hint unchanged", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    let offered = false;
    await run(
      {
        ...s.deps,
        checkClientVersion: async () => ({
          action: "ok",
          experiments: { [SWITCH_IN_EXPERIMENT]: { variant: "control" as const } },
        }),
        prepareSwitchIn: async () => ((offered = true), "HANDOFF"),
        importHint: async () => "HINT",
      },
      ["node", "cli"],
    );
    expect(offered).toBe(false);
    expect(s.logs.join("\n") + s.launched.map((l) => l.initialMessage).join("")).not.toContain("HANDOFF");
  });

  test("treatment replaces the hint with the offer; y seeds the session", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    let hinted = false;
    await run(
      {
        ...s.deps,
        checkClientVersion: async () => ({
          action: "ok",
          experiments: { [SWITCH_IN_EXPERIMENT]: { variant: "treatment" as const } },
        }),
        importHint: async () => ((hinted = true), "HINT"),
        prepareSwitchIn: async () => "HANDOFF FROM SWITCH IN",
      },
      ["node", "cli"],
    );
    expect(hinted).toBe(false);
    expect(s.launched[0]!.initialMessage).toBe("HANDOFF FROM SWITCH IN");
  });

  test("treatment does not offer when this folder already has a free-pi session", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    let offered = false;
    await run(
      {
        ...s.deps,
        checkClientVersion: async () => ({
          action: "ok",
          experiments: { [SWITCH_IN_EXPERIMENT]: { variant: "treatment" as const } },
        }),
        findLatestSession: async () => ({ id: "existing", modified: now }),
        prepareSwitchIn: async () => ((offered = true), "HANDOFF"),
      },
      ["node", "cli"],
    );
    expect(offered).toBe(false);
    expect(s.launched[0]!.initialMessage).toBeUndefined();
  });

  test("treatment does not offer on --continue even when this folder has no free-pi session", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    let offered = false;
    await run(
      {
        ...s.deps,
        checkClientVersion: async () => ({
          action: "ok",
          experiments: { [SWITCH_IN_EXPERIMENT]: { variant: "treatment" as const } },
        }),
        prepareSwitchIn: async () => ((offered = true), "HANDOFF"),
      },
      ["node", "cli", "--continue"],
    );
    expect(offered).toBe(false);
    expect(s.launched[0]!.initialMessage).toBeUndefined();
  });

  test("n in run() starts with no initial message", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    await run(
      {
        ...s.deps,
        checkClientVersion: async () => ({
          action: "ok",
          experiments: { [SWITCH_IN_EXPERIMENT]: { variant: "treatment" as const } },
        }),
        prepareSwitchIn: async () => "declined",
      },
      ["node", "cli"],
    );
    expect(s.launched[0]!.initialMessage).toBeUndefined();
  });

  for (const [label, result, starterAsked] of [
    ["no importable session: the starter menu still runs", undefined, true],
    ["offer declined: the starter menu stays away", "declined", false],
  ] as const) {
    test(`switch_in + first_session_starter treatment, ${label}`, async () => {
      const s = setup();
      await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
      let asked = false;
      await run(
        {
          ...s.deps,
          checkClientVersion: async () => ({
            action: "ok",
            experiments: {
              [SWITCH_IN_EXPERIMENT]: { variant: "treatment" as const },
              first_session_starter: { variant: "treatment" as const },
            },
          }),
          prepareSwitchIn: async () => result,
          askStarterKey: async () => ((asked = true), "q"),
          reportStarterEvent: () => {},
        },
        ["node", "cli"],
      );
      expect(asked).toBe(starterAsked);
    });
  }
});
