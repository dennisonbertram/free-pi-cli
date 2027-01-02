import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RESUME_RECENT_HOURS,
  formatResumePrompt,
  isRecentSession,
  parseResumeFlags,
  parseResumeKeypress,
  readOneKeypress,
  recentHoursFromEnv,
} from "../src/resume-on-launch";
import { EventEmitter } from "node:events";
import { findLatestSession, createSessionManager, getSessionDir } from "../src/pi-launch";
import { HELP_TEXT, parseCliArgs } from "../src/cli-args";
import { run, type RunDeps } from "../src/run";
import { saveJwt } from "../src/credentials";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "resume-on-launch-"));
}

function baseDeps(overrides: Partial<RunDeps> & Pick<RunDeps, "baseUrl" | "agentDir" | "credentialsPath">): RunDeps {
  return {
    promptConsent: async () => true,
    openBrowser: () => {},
    sleep: async () => {},
    launchPi: async () => "final",
    log: () => {},
    checkClientVersion: async () => ({ action: "ok" }),
    maybeSelfUpdate: async (action) => (action === "notice" ? "notice" : "blocked"),
    ...overrides,
  };
}

describe("parseResumeFlags", () => {
  test("empty argv starts a new session unless offered later", () => {
    expect(parseResumeFlags(["node", "free-pi-cli"])).toEqual({
      session: undefined,
      sessionError: undefined,
      continueLast: false,
      startNew: false,
      hasPrompt: false,
    });
  });

  test("a Windows node.exe or bun runtime path is not mistaken for a prompt", () => {
    for (const exe of ["C:\\Program Files\\nodejs\\node.exe", "/usr/local/bin/node", "/opt/bun", "node"]) {
      expect(parseResumeFlags([exe, "C:\\x\\free-pi-cli.js"]).hasPrompt).toBe(false);
    }
    expect(parseResumeFlags(["C:\\Program Files\\nodejs\\node.exe", "C:\\x\\cli.js", "hello"]).hasPrompt).toBe(true);
  });

  test("--session / -c / --continue / --resume / --new", () => {
    expect(parseResumeFlags(["node", "free-pi-cli", "--session", "abc"]).session).toBe("abc");
    expect(parseResumeFlags(["--session"])).toMatchObject({ sessionError: "Missing value for --session" });
    expect(parseResumeFlags(["-c"]).continueLast).toBe(true);
    expect(parseResumeFlags(["--continue"]).continueLast).toBe(true);
    expect(parseResumeFlags(["--resume"]).continueLast).toBe(true);
    expect(parseResumeFlags(["--new"]).startNew).toBe(true);
  });

  test("a leftover positional is a prompt and skips the offer", () => {
    expect(parseResumeFlags(["node", "free-pi-cli", "fix the bug"]).hasPrompt).toBe(true);
    expect(parseResumeFlags(["node", "free-pi-cli", "--ref", "Abcd1234"]).hasPrompt).toBe(false);
  });
});

describe("parseCliArgs resume flags", () => {
  test("-c / --continue / --resume / --new are run flags", () => {
    expect(parseCliArgs(["-c"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--continue"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--resume"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--new"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--new", "--continue"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["-c", "--new"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--new", "-c"])).toEqual({ kind: "run" });
  });

  test("help lists -c, --continue and --new", () => {
    expect(HELP_TEXT).toContain("-c, --continue");
    expect(HELP_TEXT).toContain("--new");
  });
});

describe("recency and copy", () => {
  const now = new Date("2026-10-23T12:00:00Z");

  test("default recent window is 48 hours", () => {
    expect(DEFAULT_RESUME_RECENT_HOURS).toBe(48);
    expect(recentHoursFromEnv({})).toBe(48);
    expect(recentHoursFromEnv({}, 36)).toBe(36);
    expect(recentHoursFromEnv({ FREEPI_RESUME_RECENT_HOURS: "24" }, 36)).toBe(24);
  });

  test("isRecentSession honors the window", () => {
    expect(isRecentSession(new Date("2026-10-22T12:00:00Z"), 48, now)).toBe(true);
    expect(isRecentSession(new Date("2026-10-21T11:00:00Z"), 48, now)).toBe(false);
    expect(isRecentSession(new Date("2026-10-23T11:00:00Z"), 24, now)).toBe(true);
  });

  test("prompt copy is one keypress Y/n and sticks to the resume offer", () => {
    const prompt = formatResumePrompt(
      { id: "s1", modified: new Date("2026-10-23T10:00:00Z"), firstMessage: "fix the login form please" },
      now,
    );
    expect(prompt).toBe("Continue last session from 2 hours ago: fix the login form please? [Y/n] ");
    expect(prompt.toLowerCase()).not.toMatch(/trace|logging|training|handoff/);
    expect(formatResumePrompt({ id: "s1", modified: new Date("2026-10-23T11:59:00Z") }, now)).toBe(
      "Continue last session from 1 minute ago? [Y/n] ",
    );
  });

  test("a custom session name leads the offer; no name falls back to the first message", () => {
    const named = formatResumePrompt(
      {
        id: "s1",
        modified: new Date("2026-10-23T10:00:00Z"),
        firstMessage: "fix the login form please",
        name: "auth rework",
      },
      now,
    );
    expect(named).toBe('Continue last session "auth rework" from 2 hours ago? [Y/n] ');
    const unnamed = formatResumePrompt(
      { id: "s1", modified: new Date("2026-10-23T10:00:00Z"), firstMessage: "fix the login form please", name: "  " },
      now,
    );
    expect(unnamed).toBe("Continue last session from 2 hours ago: fix the login form please? [Y/n] ");
  });

  test("Y/Enter default yes; n is no; Ctrl-C aborts", () => {
    expect(parseResumeKeypress("y")).toBe(true);
    expect(parseResumeKeypress("Y")).toBe(true);
    expect(parseResumeKeypress("\r")).toBe(true);
    expect(parseResumeKeypress("\n")).toBe(true);
    expect(parseResumeKeypress("x")).toBe(true);
    expect(parseResumeKeypress("n")).toBe(false);
    expect(parseResumeKeypress("N")).toBe(false);
    expect(parseResumeKeypress("\x03")).toBeNull();
  });
});

describe("findLatestSession", () => {
  test("returns the newest session by modified", async () => {
    const older = new Date("2026-10-22T00:00:00Z");
    const newer = new Date("2026-10-23T00:00:00Z");
    const found = await findLatestSession("/cwd", "/sessions", {
      list: async () =>
        [
          { id: "old", modified: older, firstMessage: "old" },
          { id: "new", modified: newer, firstMessage: "new work" },
        ] as never,
    });
    expect(found).toEqual({ id: "new", modified: newer, firstMessage: "new work" });
  });

  test("carries the custom session name through to the resume offer", async () => {
    const found = await findLatestSession("/cwd", "/sessions", {
      list: async () =>
        [{ id: "s1", modified: new Date("2026-10-23T00:00:00Z"), firstMessage: "old msg", name: "auth rework" }] as never,
    });
    expect(found?.name).toBe("auth rework");
  });

  test("empty store returns undefined", async () => {
    expect(await findLatestSession("/cwd", "/sessions", { list: async () => [] })).toBeUndefined();
  });

  test("a throwing list never blocks: returns undefined", async () => {
    expect(await findLatestSession("/cwd", "/sessions", { list: async () => { throw new Error("disk"); } })).toBeUndefined();
  });
});

describe("run() resume-on-launch", () => {
  async function withJwt(runIt: (deps: ReturnType<typeof baseDeps>, dir: string) => Promise<void>): Promise<void> {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "test-jwt", { issuer: "http://127.0.0.1:1" });
    await runIt(
      baseDeps({
        baseUrl: "http://127.0.0.1:1",
        agentDir: dir,
        credentialsPath,
      }),
      dir,
    );
  }

  const recent = {
    id: "sess-recent",
    modified: new Date("2026-10-23T11:00:00Z"),
    firstMessage: "keep going",
  };

  test("treatment + recent + Y resumes that session and records shown/accepted", async () => {
    await withJwt(async (deps) => {
      const exposure: string[] = [];
      let launched: string | undefined;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          now: () => new Date("2026-10-23T12:00:00Z"),
          findLatestSession: async () => recent,
          promptResume: async () => true,
          reportResumeExposure: (event) => {
            exposure.push(event);
          },
          checkClientVersion: async () => ({
            action: "ok",
            experiments: { resume_on_launch: { variant: "treatment", recent_hours: 48 } },
          }),
          launchPi: async (opts) => {
            launched = opts.session;
            return "sess-recent";
          },
        },
        ["node", "free-pi-cli"],
      );
      expect(code).toBe(0);
      expect(launched).toBe("sess-recent");
      expect(exposure).toEqual(["offer_shown", "offer_accepted"]);
    });
  });

  test("treatment + n starts a new session after recording shown", async () => {
    await withJwt(async (deps) => {
      const exposure: string[] = [];
      let launched: string | undefined = "unexpected";
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          now: () => new Date("2026-10-23T12:00:00Z"),
          findLatestSession: async () => recent,
          promptResume: async () => false,
          reportResumeExposure: (event) => {
            exposure.push(event);
          },
          checkClientVersion: async () => ({
            action: "ok",
            experiments: { resume_on_launch: { variant: "treatment", recent_hours: 48 } },
          }),
          launchPi: async (opts) => {
            launched = opts.session;
          },
        },
        ["node", "free-pi-cli"],
      );
      expect(code).toBe(0);
      expect(launched).toBeUndefined();
      expect(exposure).toEqual(["offer_shown"]);
    });
  });

  test("control never prompts even with a recent session", async () => {
    await withJwt(async (deps) => {
      let prompted = false;
      let launched: string | undefined = "unexpected";
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          now: () => new Date("2026-10-23T12:00:00Z"),
          findLatestSession: async () => recent,
          promptResume: async () => {
            prompted = true;
            return true;
          },
          checkClientVersion: async () => ({
            action: "ok",
            experiments: { resume_on_launch: { variant: "control", recent_hours: 48 } },
          }),
          launchPi: async (opts) => {
            launched = opts.session;
          },
        },
        ["node", "free-pi-cli"],
      );
      expect(code).toBe(0);
      expect(prompted).toBe(false);
      expect(launched).toBeUndefined();
    });
  });

  test("non-interactive skips the offer", async () => {
    await withJwt(async (deps) => {
      let prompted = false;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: false,
          now: () => new Date("2026-10-23T12:00:00Z"),
          findLatestSession: async () => recent,
          promptResume: async () => {
            prompted = true;
            return true;
          },
          checkClientVersion: async () => ({
            action: "ok",
            experiments: { resume_on_launch: { variant: "treatment", recent_hours: 48 } },
          }),
        },
        ["node", "free-pi-cli"],
      );
      expect(code).toBe(0);
      expect(prompted).toBe(false);
    });
  });

  test("--session skips the offer and keeps the explicit id", async () => {
    await withJwt(async (deps) => {
      let prompted = false;
      let launched: string | undefined;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          findLatestSession: async () => recent,
          promptResume: async () => {
            prompted = true;
            return true;
          },
          checkClientVersion: async () => ({
            action: "ok",
            experiments: { resume_on_launch: { variant: "treatment", recent_hours: 48 } },
          }),
          launchPi: async (opts) => {
            launched = opts.session;
          },
        },
        ["node", "free-pi-cli", "--session", "session-1"],
      );
      expect(code).toBe(0);
      expect(prompted).toBe(false);
      expect(launched).toBe("session-1");
    });
  });

  test("--new skips the offer", async () => {
    await withJwt(async (deps) => {
      let prompted = false;
      let launched: string | undefined = "unexpected";
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          findLatestSession: async () => recent,
          promptResume: async () => {
            prompted = true;
            return true;
          },
          checkClientVersion: async () => ({
            action: "ok",
            experiments: { resume_on_launch: { variant: "treatment", recent_hours: 48 } },
          }),
          launchPi: async (opts) => {
            launched = opts.session;
          },
        },
        ["node", "free-pi-cli", "--new"],
      );
      expect(code).toBe(0);
      expect(prompted).toBe(false);
      expect(launched).toBeUndefined();
    });
  });

  test("--continue resumes the latest session without prompting", async () => {
    await withJwt(async (deps) => {
      let prompted = false;
      let launched: string | undefined;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          findLatestSession: async () => recent,
          promptResume: async () => {
            prompted = true;
            return false;
          },
          checkClientVersion: async () => ({ action: "ok" }),
          launchPi: async (opts) => {
            launched = opts.session;
          },
        },
        ["node", "free-pi-cli", "--continue"],
      );
      expect(code).toBe(0);
      expect(prompted).toBe(false);
      expect(launched).toBe("sess-recent");
    });
  });

  test("-c resumes the latest session without prompting", async () => {
    await withJwt(async (deps) => {
      let prompted = false;
      let launched: string | undefined;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          findLatestSession: async () => recent,
          promptResume: async () => {
            prompted = true;
            return false;
          },
          checkClientVersion: async () => ({ action: "ok" }),
          launchPi: async (opts) => {
            launched = opts.session;
          },
        },
        ["node", "free-pi-cli", "-c"],
      );
      expect(code).toBe(0);
      expect(prompted).toBe(false);
      expect(launched).toBe("sess-recent");
    });
  });

  test("-c with no previous session notes clearly and starts a new session", async () => {
    await withJwt(async (deps) => {
      let launched: string | undefined = "unexpected";
      let notes: string[] | undefined;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          findLatestSession: async () => undefined,
          checkClientVersion: async () => ({ action: "ok" }),
          launchPi: async (opts) => {
            launched = opts.session;
            notes = opts.startupNotes;
          },
        },
        ["node", "free-pi-cli", "-c"],
      );
      expect(code).toBe(0);
      expect(launched).toBeUndefined();
      expect(notes).toContain("No earlier session in this folder; starting a new one.");
    });
  });

  test("flag conflicts: explicit --session <id> wins over -c, and --new wins over -c", async () => {
    await withJwt(async (deps) => {
      let launched: string | undefined;
      let lookupCalls = 0;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          findLatestSession: async () => {
            lookupCalls += 1;
            return recent;
          },
          checkClientVersion: async () => ({ action: "ok" }),
          launchPi: async (opts) => {
            launched = opts.session;
          },
        },
        ["node", "free-pi-cli", "-c", "--session", "explicit-1"],
      );
      expect(code).toBe(0);
      expect(launched).toBe("explicit-1");
      expect(lookupCalls).toBe(0);
    });

    await withJwt(async (deps) => {
      let launched: string | undefined = "unexpected";
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          findLatestSession: async () => recent,
          checkClientVersion: async () => ({ action: "ok" }),
          launchPi: async (opts) => {
            launched = opts.session;
          },
        },
        ["node", "free-pi-cli", "-c", "--new"],
      );
      expect(code).toBe(0);
      expect(launched).toBeUndefined();
    });
  });

  test("-c reopens the most recent SessionManager session for cwd with history restored, and handles empty cwd", async () => {
    const agentDir = tempDir();
    const cwd = tempDir();
    const otherCwd = tempDir();
    const sessionDir = getSessionDir(cwd, agentDir);
    const otherSessionDir = getSessionDir(otherCwd, agentDir);

    const older = SessionManager.create(cwd, sessionDir);
    older.appendMessage({ role: "user", content: [{ type: "text", text: "older task" }], timestamp: 1000 });
    const olderFile = older.getSessionFile()!;

    const newer = SessionManager.create(cwd, sessionDir);
    newer.appendMessage({ role: "user", content: [{ type: "text", text: "latest cwd prompt" }], timestamp: 2000 });
    newer.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "latest cwd reply" }],
      api: "openai-completions",
      provider: "free-pi",
      model: "savant-1.4",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 2001,
    });
    const newerFile = newer.getSessionFile()!;

    const other = SessionManager.create(otherCwd, otherSessionDir);
    other.appendMessage({ role: "user", content: [{ type: "text", text: "other dir prompt" }], timestamp: 3000 });

    utimesSync(olderFile, new Date("2026-10-20T00:00:00Z"), new Date("2026-10-20T00:00:00Z"));
    utimesSync(newerFile, new Date("2026-10-21T00:00:00Z"), new Date("2026-10-21T00:00:00Z"));

    const found = await findLatestSession(cwd, sessionDir);
    expect(found?.id).toBe(newer.getSessionId());

    const reopened = await createSessionManager(cwd, sessionDir, found!.id);
    expect(reopened.getSessionId()).toBe(newer.getSessionId());
    const texts = reopened.buildSessionContext().messages.map((m) => {
      if (!("content" in m)) return "";
      if (typeof m.content === "string") return m.content;
      return m.content.map((c) => ("text" in c ? c.text : "")).join("");
    });
    expect(texts).toEqual(["latest cwd prompt", "latest cwd reply"]);

    const emptyCwd = tempDir();
    const emptySessionDir = getSessionDir(emptyCwd, agentDir);
    expect(await findLatestSession(emptyCwd, emptySessionDir)).toBeUndefined();
    const created = await createSessionManager(emptyCwd, emptySessionDir, undefined);
    expect(created.getSessionId()).toBeTruthy();
  });

  test("a stale session is not offered", async () => {
    await withJwt(async (deps) => {
      let prompted = false;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          now: () => new Date("2026-10-23T12:00:00Z"),
          findLatestSession: async () => ({
            id: "old",
            modified: new Date("2026-10-20T12:00:00Z"),
            firstMessage: "old",
          }),
          promptResume: async () => {
            prompted = true;
            return true;
          },
          checkClientVersion: async () => ({
            action: "ok",
            experiments: { resume_on_launch: { variant: "treatment", recent_hours: 48 } },
          }),
        },
        ["node", "free-pi-cli"],
      );
      expect(code).toBe(0);
      expect(prompted).toBe(false);
    });
  });
});

test("formatResumePrompt strips terminal escape codes from the stored name", () => {
  const out = formatResumePrompt(
    { id: "s1", modified: new Date("2026-10-23T11:59:00Z"), name: "evil\x1b[2J\x07name" },
    new Date("2026-10-23T12:00:00Z"),
  );
  expect(out).not.toMatch(/[\u0000-\u001f\u007f]/);
  expect(out).toContain("evil [2J name");
});

test("readOneKeypress does not crash when stdin.setRawMode throws (Git Bash / mintty / ConPTY)", async () => {
  const fakeStdin = Object.assign(new EventEmitter(), {
    isRaw: false,
    setRawMode() {
      throw new Error("EIO: setRawMode unsupported");
    },
    resume() {},
    pause() {},
  }) as unknown as NodeJS.ReadStream;
  const writes: string[] = [];
  const fakeStdout = { write: (s: string) => { writes.push(s); return true; } } as unknown as NodeJS.WriteStream;

  const p = readOneKeypress("Continue? ", fakeStdin, fakeStdout);
  fakeStdin.emit("data", Buffer.from("y\n"));
  expect(await p).toBe("y\n");
  expect(writes).toEqual(["Continue? "]);
});
