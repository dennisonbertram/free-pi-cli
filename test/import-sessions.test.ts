import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  acceptedFolders,
  claudeDirName,
  findGitRoot,
  listFolderSessions,
  listRecentAnywhere,
  MAX_EVENTS,
  parseSession,
  peekSession,
  redactSecrets,
} from "../src/import-sessions";
import {
  claudeAssistantText,
  claudeToolResult,
  claudeToolUse,
  claudeUser,
  codexMessage,
  codexMeta,
  codexPatch,
  codexShell,
  codexShellOutput,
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

const t = (iso: string) => new Date(iso);

describe("session discovery", () => {
  test("Claude Code: finds sessions whose folder matches the cwd exactly, newest first, ignoring other folders", async () => {
    const h = home();
    const cwd = "/work/my.app";
    writeClaudeSession(h, cwd, "old", [claudeUser("old one")], t("2026-10-01T10:00:00Z"));
    writeClaudeSession(h, cwd, "new", [claudeUser("new one")], t("2026-10-05T10:00:00Z"));
    writeClaudeSession(h, "/work/other", "x", [claudeUser("elsewhere")], t("2026-10-09T10:00:00Z"));
    const refs = await listFolderSessions({ cwd, home: h });
    expect(refs.map((r) => r.id)).toEqual(["new", "old"]);
    expect(refs.every((r) => r.source === "claude")).toBe(true);
  });

  test("Codex: matches the cwd recorded in the first meta line, skipping other folders and sub-agent sessions", async () => {
    const h = home();
    writeCodexSession(h, "aaa", [codexMeta("/work/app", "aaa"), codexMessage("user", "hi")], t("2026-10-05T10:00:00Z"));
    writeCodexSession(h, "bbb", [codexMeta("/work/other", "bbb")], t("2026-10-06T10:00:00Z"));
    writeCodexSession(
      h,
      "ccc",
      [codexMeta("/work/app", "ccc", { source: { subagent: { thread_spawn: {} } } })],
      t("2026-10-07T10:00:00Z"),
    );
    const refs = await listFolderSessions({ cwd: "/work/app", home: h });
    expect(refs.map((r) => r.id)).toEqual(["aaa"]);
    expect(refs[0]?.source).toBe("codex");
  });

  test("a session started at the git root is found from a subfolder", async () => {
    const h = home();
    const repo = join(h, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "packages", "x"), { recursive: true });
    expect(findGitRoot(join(repo, "packages", "x"))).toBe(repo);
    writeClaudeSession(h, repo, "root", [claudeUser("at root")], t("2026-10-05T10:00:00Z"));
    const refs = await listFolderSessions({ cwd: join(repo, "packages", "x"), home: h });
    expect(refs.map((r) => r.id)).toEqual(["root"]);
  });

  test("merges both agents newest first, honours the source filter and the limit", async () => {
    const h = home();
    const cwd = "/work/app";
    writeClaudeSession(h, cwd, "c1", [claudeUser("a")], t("2026-10-05T10:00:00Z"));
    writeCodexSession(h, "x1", [codexMeta(cwd, "x1")], t("2026-10-06T10:00:00Z"));
    writeClaudeSession(h, cwd, "c2", [claudeUser("b")], t("2026-10-07T10:00:00Z"));
    expect((await listFolderSessions({ cwd, home: h })).map((r) => r.id)).toEqual(["c2", "x1", "c1"]);
    expect((await listFolderSessions({ cwd, home: h, source: "codex" })).map((r) => r.id)).toEqual(["x1"]);
    expect((await listFolderSessions({ cwd, home: h, limit: 2 })).map((r) => r.id)).toEqual(["c2", "x1"]);
  });

  test("no session folders at all -> empty list, no throw", async () => {
    expect(await listFolderSessions({ cwd: "/nope", home: home() })).toEqual([]);
    expect(await listRecentAnywhere({ home: home(), limit: 5 })).toEqual([]);
  });

  test("listRecentAnywhere returns the newest sessions from any folder, with their cwd", async () => {
    const h = home();
    writeClaudeSession(h, "/a/one", "c1", [claudeUser("x", { cwd: "/a/one" })], t("2026-10-01T10:00:00Z"));
    writeCodexSession(h, "x1", [codexMeta("/b/two", "x1")], t("2026-10-02T10:00:00Z"));
    writeClaudeSession(h, "/c/three", "c3", [claudeUser("y", { cwd: "/c/three" })], t("2026-10-03T10:00:00Z"));
    const refs = await listRecentAnywhere({ home: h, limit: 2 });
    expect(refs.map((r) => [r.id, r.cwd])).toEqual([
      ["c3", "/c/three"],
      ["x1", "/b/two"],
    ]);
  });
});

describe("Claude Code extraction", () => {
  test("keeps user and assistant text, edited files, commands and error text; drops tool output, thinking and images", async () => {
    const h = home();
    const cwd = "/work/app";
    const path = writeClaudeSession(
      h,
      cwd,
      "s1",
      [
        { type: "queue-operation", operation: "x" },
        claudeUser("Add a retry to the uploader"),
        { type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "SECRET THOUGHTS" }] } },
        claudeAssistantText("I will edit uploader.ts"),
        claudeToolUse("Edit", { file_path: "/work/app/src/uploader.ts", old_string: "a", new_string: "b" }),
        claudeToolResult("FILE CONTENTS THAT MUST NOT APPEAR", false),
        claudeToolUse("Write", { file_path: "/work/app/src/retry.ts", content: "..." }),
        claudeToolUse("Bash", { command: "bun test uploader" }),
        claudeToolResult("Exit code 1\nTypeError: x is not a function", true),
        { type: "user", message: { role: "user", content: [{ type: "image", source: { data: "AAAA" } }, { type: "text", text: "see screenshot" }] } },
        { type: "user", isMeta: true, message: { role: "user", content: "meta caveat" } },
        { type: "user", isSidechain: true, message: { role: "user", content: "subagent prompt" } },
      ],
      t("2026-10-05T10:00:00Z"),
    );
    const ref = (await listFolderSessions({ cwd, home: h }))[0]!;
    expect(ref.path).toBe(path);
    const p = await parseSession(ref);
    const by = (k: string) => p.events.filter((e) => e.kind === k).map((e) => e.text);
    expect(by("user")).toEqual(["Add a retry to the uploader", "see screenshot"]);
    expect(by("assistant")).toEqual(["I will edit uploader.ts"]);
    expect(by("edit")).toEqual(["/work/app/src/uploader.ts", "/work/app/src/retry.ts"]);
    expect(by("command")).toEqual(["bun test uploader"]);
    expect(by("error")).toEqual(["Exit code 1\nTypeError: x is not a function"]);
    expect(JSON.stringify(p.events)).not.toContain("MUST NOT APPEAR");
    expect(JSON.stringify(p.events)).not.toContain("SECRET THOUGHTS");
    expect(JSON.stringify(p.events)).not.toContain("AAAA");
    expect(p.messageCount).toBe(3);
    expect(p.firstUserMessage).toBe("Add a retry to the uploader");
  });

  test("junk lines and unknown line types are skipped without throwing", async () => {
    const h = home();
    const cwd = "/work/app";
    writeClaudeSession(
      h,
      cwd,
      "s1",
      ["{not json", "", "null", "[1,2]", { type: "future-thing", payload: { a: 1 } }, claudeUser("real prompt"), { type: "user", message: 5 }],
      t("2026-10-05T10:00:00Z"),
    );
    const p = await parseSession((await listFolderSessions({ cwd, home: h }))[0]!);
    expect(p.messageCount).toBe(1);
    expect(p.events.map((e) => e.text)).toEqual(["real prompt"]);
  });

  test("a file with no recognisable messages reports messageCount 0 (the caller shows 'format changed?')", async () => {
    const h = home();
    writeClaudeSession(h, "/work/app", "bad", ["garbage", { type: "v2-event", body: "x" }], t("2026-10-05T10:00:00Z"));
    const p = await parseSession((await listFolderSessions({ cwd: "/work/app", home: h }))[0]!);
    expect(p.messageCount).toBe(0);
  });

  test("an unreadable path never throws", async () => {
    const p = await parseSession({ source: "claude", path: "/does/not/exist.jsonl", id: "x", cwd: "/", modified: new Date() });
    expect(p.messageCount).toBe(0);
  });
});

describe("Codex extraction", () => {
  test("keeps user/assistant text, shell commands, patch file paths and failed-command output; skips injected context and developer messages", async () => {
    const h = home();
    const cwd = "/work/app";
    writeCodexSession(
      h,
      "s1",
      [
        codexMeta(cwd, "s1"),
        codexMessage("user", "<environment_context>\n<cwd>/work/app</cwd>\n</environment_context>"),
        { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "DEV RULES" }] } },
        codexMessage("user", "Fix the flaky test in billing"),
        codexMessage("assistant", "Looking at billing.test.ts"),
        codexShell("bun test billing"),
        codexShellOutput("1 failing: expected 3 got 4", 1),
        codexPatch("*** Begin Patch\n*** Update File: src/billing.ts\n@@\n-a\n+b\n*** Add File: src/new.ts\n+x\n*** End Patch"),
        { type: "response_item", payload: { type: "reasoning", summary: [], encrypted_content: "ZZZ" } },
        { type: "event_msg", payload: { type: "token_count" } },
      ],
      t("2026-10-05T10:00:00Z"),
    );
    const p = await parseSession((await listFolderSessions({ cwd, home: h }))[0]!);
    const by = (k: string) => p.events.filter((e) => e.kind === k).map((e) => e.text);
    expect(by("user")).toEqual(["Fix the flaky test in billing"]);
    expect(by("assistant")).toEqual(["Looking at billing.test.ts"]);
    expect(by("command")).toEqual(["bun test billing"]);
    expect(by("error")).toEqual(["1 failing: expected 3 got 4"]);
    expect(by("edit")).toEqual(["src/billing.ts", "src/new.ts"]);
    expect(JSON.stringify(p.events)).not.toContain("DEV RULES");
    expect(JSON.stringify(p.events)).not.toContain("ZZZ");
    expect(p.messageCount).toBe(2);
  });

  test("a successful command's output is dropped", async () => {
    const h = home();
    writeCodexSession(
      h,
      "s2",
      [codexMeta("/work/app", "s2"), codexMessage("user", "go"), codexShell("ls"), codexShellOutput("BIG LISTING", 0)],
      t("2026-10-05T10:00:00Z"),
    );
    const p = await parseSession((await listFolderSessions({ cwd: "/work/app", home: h }))[0]!);
    expect(JSON.stringify(p.events)).not.toContain("BIG LISTING");
    expect(p.events.some((e) => e.kind === "error")).toBe(false);
  });

  test("junk lines are skipped; a file with no messages reports messageCount 0", async () => {
    const h = home();
    const path = writeCodexSession(h, "s3", [codexMeta("/work/app", "s3"), "}{ broken", { type: "new_kind", payload: 7 }], t("2026-10-05T10:00:00Z"));
    expect(path).toContain("rollout-");
    const p = await parseSession((await listFolderSessions({ cwd: "/work/app", home: h }))[0]!);
    expect(p.messageCount).toBe(0);
  });

  test("a file whose first line is not a meta line is not listed for any folder", async () => {
    const h = home();
    const dir = join(h, ".codex", "sessions", "2026", "10", "05");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "rollout-2026-10-05T10-00-00-zzz.jsonl"), "not json at all\n");
    expect(await listFolderSessions({ cwd: "/work/app", home: h })).toEqual([]);
    expect(await listRecentAnywhere({ home: h, limit: 5 })).toEqual([]);
  });
});

describe("secret redaction", () => {
  test.each([
    ["an Anthropic key", "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"],
    ["a GitHub token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD"],
    ["an AWS key id", "AKIAABCDEFGHIJKLMNOP"],
    ["a Stripe key", `${"sk_live"}_abcdefghijklmnopqrstuvwx`],
    ["a JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop"],
    ["a bearer header", "Authorization: Bearer abcdef1234567890abcdef"],
    ["an env assignment", "API_KEY=supersecretvalue12345"],
    ["a quoted password", 'password: "hunter2hunter2"'],
    ["a private key block", "-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----"],
  ])("redacts %s", (_label, secret) => {
    const out = redactSecrets(`before ${secret} after`);
    expect(out).toContain("[REDACTED");
    expect(out).toContain("before");
    expect(out).toContain("after");
    expect(out).not.toMatch(/abcdefghijklmnopqrstuvwxyz0123|supersecretvalue|hunter2hunter2|MIIEabc|AKIAABCDEFGHIJKLMNOP|1234567890abcdef/);
  });

  test("ordinary prose and code are left alone", () => {
    const s = "Set max_tokens to 4096 and use the token bucket in rate-limit.ts; password field is optional";
    expect(redactSecrets(s)).toBe(s);
  });
});

describe("secret redaction: quoted keys and quoted values", () => {
  test.each([
    ["a JSON key and value", '{"password":"synthetic-password-12345"}', "synthetic-password-12345"],
    ["a JSON api key with spaces in the value", '{"apiKey": "two words here"}', "two words here"],
    ["single quotes", "{'client_secret': 'sec ret value'}", "sec ret value"],
    ["an assignment with a quoted value containing spaces", 'password = "value with spaces"', "value with spaces"],
    ["a short quoted token", '{"access_token":"abc"}', '"abc"'],
    ["an escaped quote inside the value", '{"secret":"abc\\"def ghi"}', "def ghi"],
  ])("redacts %s", (_n, input, leaked) => {
    const out = redactSecrets(`before ${input} after`);
    expect(out).toContain("[REDACTED");
    expect(out).not.toContain(leaked);
    expect(out).toContain("before");
    expect(out).toContain("after");
  });

  test("keeps the key name so the shape of the config stays readable", () => {
    expect(redactSecrets('{"password":"synthetic-password-12345","user":"bob"}')).toBe('{"password":"[REDACTED:secret]","user":"bob"}');
  });

  test("is linear on adversarial input (one huge alphanumeric run, many keys)", () => {
    const t0 = Date.now();
    redactSecrets("a".repeat(1_000_000));
    redactSecrets('"token":"'.repeat(30_000));
    redactSecrets("token-".repeat(100_000));
    expect(Date.now() - t0).toBeLessThan(3_000);
  });

  test("a parsed session never holds the secret (redacted before it is stored)", async () => {
    const h = home();
    writeClaudeSession(h, "/work/app", "s", [claudeUser('config is {"password":"synthetic-password-12345"} ok')], t("2026-10-05T10:00:00Z"));
    const p = await parseSession((await listFolderSessions({ cwd: "/work/app", home: h }))[0]!);
    expect(JSON.stringify(p)).not.toContain("synthetic-password-12345");
    expect(p.firstUserMessage).toContain("[REDACTED");
  });
});

describe("symlinks are not followed", () => {
  test("Claude Code: a symlinked project folder and a symlinked session file are ignored", async () => {
    const h = home();
    const outside = join(h, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "evil.jsonl"), JSON.stringify(claudeUser("secret outside file")) + "\n");
    const projects = join(h, ".claude", "projects");
    mkdirSync(projects, { recursive: true });
    // the folder for /work/app is a symlink to a directory elsewhere
    symlinkSync(outside, join(projects, "-work-app"));
    expect(await listFolderSessions({ cwd: "/work/app", home: h })).toEqual([]);
    // a real folder holding a symlinked file
    mkdirSync(join(projects, "-work-two"), { recursive: true });
    symlinkSync(join(outside, "evil.jsonl"), join(projects, "-work-two", "link.jsonl"));
    writeClaudeSession(h, "/work/two", "real", [claudeUser("real one")], t("2026-10-05T10:00:00Z"));
    expect((await listFolderSessions({ cwd: "/work/two", home: h })).map((r) => r.id)).toEqual(["real"]);
    expect((await listRecentAnywhere({ home: h, limit: 5 })).map((r) => r.id)).toEqual(["real"]);
  });

  test("Codex: a symlinked day folder and a symlinked rollout file are ignored", async () => {
    const h = home();
    const outside = join(h, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "rollout-x.jsonl"), JSON.stringify(codexMeta("/work/app", "x")) + "\n");
    const day = join(h, ".codex", "sessions", "2026", "10");
    mkdirSync(day, { recursive: true });
    symlinkSync(outside, join(day, "05"));
    mkdirSync(join(day, "06"), { recursive: true });
    symlinkSync(join(outside, "rollout-x.jsonl"), join(day, "06", "rollout-2026-10-06T00-00-00-link.jsonl"));
    expect(await listFolderSessions({ cwd: "/work/app", home: h })).toEqual([]);
    expect(await listRecentAnywhere({ home: h, limit: 5 })).toEqual([]);
  });

  test("a symlinked ~/.claude (dotfiles setup) still works: only links inside the tree are refused", async () => {
    const h = home();
    const real = home();
    writeClaudeSession(real, "/work/app", "s", [claudeUser("hi")], t("2026-10-05T10:00:00Z"));
    mkdirSync(h, { recursive: true });
    symlinkSync(join(real, ".claude"), join(h, ".claude"));
    expect((await listFolderSessions({ cwd: "/work/app", home: h })).map((r) => r.id)).toEqual(["s"]);
  });
});

describe("read limits", () => {
  test("a line over 1 MB is skipped without losing the lines around it", async () => {
    const h = home();
    const path = writeClaudeSession(h, "/work/app", "s", [claudeUser("before")], t("2026-10-05T10:00:00Z"));
    appendFileSync(path, JSON.stringify(claudeUser("x".repeat(1_100_000))) + "\n");
    appendFileSync(path, JSON.stringify(claudeUser("after")) + "\n");
    const p = await parseSession((await listFolderSessions({ cwd: "/work/app", home: h }))[0]!);
    expect(p.events.map((e) => e.text)).toEqual(["before", "after"]);
  });

  test("retained events are capped, keeping the first request and the newest events", async () => {
    const h = home();
    const lines: unknown[] = [claudeUser("FIRST")];
    for (let i = 0; i < MAX_EVENTS + 500; i++) lines.push(claudeUser(`m${i}`));
    writeClaudeSession(h, "/work/app", "s", lines, t("2026-10-05T10:00:00Z"));
    const p = await parseSession((await listFolderSessions({ cwd: "/work/app", home: h }))[0]!);
    expect(p.events.length).toBeLessThanOrEqual(MAX_EVENTS + 1);
    expect(p.firstUserMessage).toBe("FIRST");
    expect(p.events[p.events.length - 1]!.text).toBe(`m${MAX_EVENTS + 499}`);
    expect(p.messageCount).toBe(MAX_EVENTS + 501);
  });

  test("a file over 8 MB is read from its tail, but the first request still comes from the head", async () => {
    const h = home();
    const path = writeClaudeSession(h, "/work/app", "s", [claudeUser("HEAD REQUEST")], t("2026-10-05T10:00:00Z"));
    const filler = JSON.stringify(claudeUser("f".repeat(900))) + "\n";
    appendFileSync(path, filler.repeat(10_000)); // ~9 MB
    appendFileSync(path, JSON.stringify(claudeUser("TAIL REQUEST")) + "\n");
    const p = await parseSession((await listFolderSessions({ cwd: "/work/app", home: h }))[0]!);
    expect(p.firstUserMessage).toBe("HEAD REQUEST");
    expect(p.events[p.events.length - 1]!.text).toBe("TAIL REQUEST");
    expect(p.messageCount).toBeLessThan(10_000); // the oldest part was not read
    expect(p.messageCount).toBeGreaterThan(5_000);
  });

  test("peekSession reads only a small head: first request and readability", async () => {
    const h = home();
    const path = writeClaudeSession(h, "/work/app", "big", [{ type: "x" }, claudeUser("PEEK ME"), claudeAssistantText("a")], t("2026-10-05T10:00:00Z"));
    appendFileSync(path, "{\"type\":\"junk\",\"pad\":\"" + "p".repeat(5_000_000) + "\"}\n");
    const ref = (await listFolderSessions({ cwd: "/work/app", home: h }))[0]!;
    expect(await peekSession(ref)).toEqual({ readable: true, firstUserMessage: "PEEK ME" });
    writeClaudeSession(h, "/work/bad", "bad", ["junk", "more junk"], t("2026-10-05T10:00:00Z"));
    const bad = (await listFolderSessions({ cwd: "/work/bad", home: h }))[0]!;
    expect(await peekSession(bad)).toEqual({ readable: false, firstUserMessage: "" });
  });
});

describe("Windows path normalization", () => {
  test("acceptedFolders and claudeDirName normalize slashes, trailing slashes, and drive-letter case on win32", () => {
    expect([...acceptedFolders("c:\\Users\\Dev\\app\\", "win32")]).toContain("C:/Users/Dev/app");
    expect([...acceptedFolders("C:/Users/Dev/app", "win32")]).toContain("C:/Users/Dev/app");
    expect(claudeDirName("c:\\Users\\Dev\\app\\", "win32")).toBe("C--Users-Dev-app");
    expect(claudeDirName("C:/Users/Dev/app", "win32")).toBe("C--Users-Dev-app");
  });

  test("listFolderSessions matches Claude Code and Codex sessions across slash styles and drive-letter case on win32", async () => {
    const h = home();
    // Claude session stored under uppercase C--Users-Dev-app with forward-slash cwd
    const claudeDir = join(h, ".claude", "projects", "C--Users-Dev-app");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "win-claude.jsonl"),
      JSON.stringify({ ...claudeUser("hello from claude"), cwd: "C:/Users/Dev/app" }) + "\n",
    );
    // Codex session with lowercase drive letter and backslashes
    writeCodexSession(h, "win-codex", [codexMeta("c:\\Users\\Dev\\app", "win-codex")], t("2026-10-05T10:00:00Z"));

    const found = await listFolderSessions({ cwd: "c:\\Users\\dev\\app\\", home: h, platform: "win32" });
    expect(found.map((r) => r.id).sort()).toEqual(["win-claude", "win-codex"]);
  });
});
