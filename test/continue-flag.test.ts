// `-c` / `--continue`: reopen the latest session for this folder, or start
// fresh with a one-line notice. Never blocks on a missing, other-cwd, or
// unreadable session, and keeps the saved default model (#2762 / #2826).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { parseCliArgs } from "../src/cli-args";
import { HELP_TEXT } from "../src/cli-text";
import { getDefaultModelPath, readDefaultModel } from "../src/default-model";
import {
  buildRuntimeOptions,
  createSessionManager,
  findLatestSession,
  getSessionDir,
} from "../src/pi-launch";
import {
  CONTINUE_NO_SESSION_NOTE,
  CONTINUE_UNREADABLE_NOTE,
  isContinueFlag,
  parseResumeFlags,
} from "../src/resume-on-launch";
import { run, type RunDeps } from "../src/run";
import { saveJwt } from "../src/credentials";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function seedSession(cwd: string, sessionDir: string, text: string) {
  const sm = SessionManager.create(cwd, sessionDir);
  sm.appendMessage({ role: "user", content: text, timestamp: 1 });
  return sm;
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

async function withJwt(
  runIt: (deps: ReturnType<typeof baseDeps>, dir: string) => Promise<void>,
): Promise<void> {
  const dir = tempDir("fp-continue-");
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

describe("isContinueFlag / argv", () => {
  test("-c, --continue and --resume are continue flags; others are not", () => {
    expect(isContinueFlag("-c")).toBe(true);
    expect(isContinueFlag("--continue")).toBe(true);
    expect(isContinueFlag("--resume")).toBe(true);
    expect(isContinueFlag("--new")).toBe(false);
    expect(isContinueFlag("-h")).toBe(false);
    expect(isContinueFlag("-cv")).toBe(false);
  });

  test("parseCliArgs accepts -c as a run flag and help names it", () => {
    expect(parseCliArgs(["-c"])).toEqual({ kind: "run" });
    expect(parseResumeFlags(["node", "free-pi-cli", "-c"]).continueLast).toBe(true);
    expect(HELP_TEXT).toContain("-c, --continue");
  });
});

describe("findLatestSession cwd isolation and corrupt files", () => {
  test("returns the newest session in this cwd and ignores sessions in other folders", async () => {
    const agentDir = tempDir("fp-cont-agent-");
    const cwdA = tempDir("fp-cont-a-");
    const cwdB = tempDir("fp-cont-b-");
    const smA = seedSession(cwdA, getSessionDir(cwdA, agentDir), "work in A");
    seedSession(cwdB, getSessionDir(cwdB, agentDir), "work in B");

    const foundA = await findLatestSession(cwdA, getSessionDir(cwdA, agentDir));
    expect(foundA?.id).toBe(smA.getSessionId());
    expect(foundA?.firstMessage).toBe("work in A");

    const empty = tempDir("fp-cont-empty-");
    expect(await findLatestSession(empty, getSessionDir(empty, agentDir))).toBeUndefined();
  });

  test("a corrupted jsonl in this folder is skipped; a valid sibling is still the latest", async () => {
    const agentDir = tempDir("fp-cont-agent-");
    const cwd = tempDir("fp-cont-cwd-");
    const sessionDir = getSessionDir(cwd, agentDir);
    const sm = seedSession(cwd, sessionDir, "keep me");
    writeFileSync(join(sessionDir, "zzz-corrupt.jsonl"), "{not a session\n");

    const found = await findLatestSession(cwd, sessionDir);
    expect(found?.id).toBe(sm.getSessionId());
  });

  test("only a corrupted session file means no prior session", async () => {
    const agentDir = tempDir("fp-cont-agent-");
    const cwd = tempDir("fp-cont-cwd-");
    const sessionDir = getSessionDir(cwd, agentDir);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "broken.jsonl"), "garbage\nnot json\n");
    expect(await findLatestSession(cwd, sessionDir)).toBeUndefined();
  });
});

describe("createSessionManager open fallback", () => {
  test("-c: an unreadable listed session falls back to a new session with a one-line notice", async () => {
    const cwd = tempDir("fp-cont-open-");
    const sessionDir = join(cwd, "sessions");
    const created = {} as Awaited<ReturnType<typeof createSessionManager>>;
    const notes: string[] = [];
    const result = await createSessionManager(
      cwd,
      sessionDir,
      "sess-1",
      {
        list: async () => [{ id: "sess-1", path: "/tmp/missing-or-corrupt.jsonl" }] as never,
        open: () => {
          throw new Error("Session file is not a valid pi session");
        },
        create: () => created,
      },
      notes,
      true,
    );
    expect(result).toBe(created);
    expect(notes).toEqual([CONTINUE_UNREADABLE_NOTE]);
    expect(CONTINUE_UNREADABLE_NOTE.toLowerCase()).not.toMatch(/trace|logging|training|handoff/);
  });

  test("--session: an unreadable listed session still throws", async () => {
    const cwd = tempDir("fp-cont-session-open-");
    await expect(
      createSessionManager(
        cwd,
        join(cwd, "sessions"),
        "sess-1",
        {
          list: async () => [{ id: "sess-1", path: "/tmp/missing-or-corrupt.jsonl" }] as never,
          open: () => {
            throw new Error("Session file is not a valid pi session");
          },
          create: () => {
            throw new Error("must not create");
          },
        },
      ),
    ).rejects.toThrow("Session file is not a valid pi session");
  });

  test("-c fallback: a listed id that later vanishes starts fresh with a notice", async () => {
    const cwd = tempDir("fp-cont-gone-");
    const created = {} as Awaited<ReturnType<typeof createSessionManager>>;
    const notes: string[] = [];
    const result = await createSessionManager(
      cwd,
      join(cwd, "sessions"),
      "sess-gone",
      {
        list: async () => [],
        open: () => {
          throw new Error("must not open");
        },
        create: () => created,
      },
      notes,
      true,
    );
    expect(result).toBe(created);
    expect(notes).toEqual([CONTINUE_UNREADABLE_NOTE]);
  });

  test("--session reports the real error when the session list cannot be read", async () => {
    const cwd = tempDir("fp-cont-eio-");
    const api = {
      list: async () => { throw new Error("EACCES: permission denied"); },
      open: () => { throw new Error("must not open"); },
      create: () => { throw new Error("must not create"); },
    };
    await expect(createSessionManager(cwd, join(cwd, "sessions"), "sess-1", api)).rejects.toThrow("EACCES");
  });

  test("--session with no matching id still throws (existing behaviour)", async () => {
    const cwd = tempDir("fp-cont-miss-");
    await expect(
      createSessionManager(cwd, join(cwd, "sessions"), "missing", {
        list: async () => [],
        open: () => {
          throw new Error("must not open");
        },
        create: () => {
          throw new Error("must not create");
        },
      }),
    ).rejects.toThrow("No session found matching 'missing' in this directory");
  });
});

describe("run() -c / --continue", () => {
  const recent = {
    id: "sess-recent",
    modified: new Date("2026-10-23T11:00:00Z"),
    firstMessage: "keep going",
  };

  test("-c resumes the latest session in this folder without a session id", async () => {
    await withJwt(async (deps) => {
      let launched: string | undefined;
      const code = await run(
        {
          ...deps,
          findLatestSession: async () => recent,
          launchPi: async (opts) => {
            launched = opts.session;
            expect(opts.sessionFallback).toBe(true);
          },
        },
        ["node", "free-pi-cli", "-c"],
      );
      expect(code).toBe(0);
      expect(launched).toBe("sess-recent");
    });
  });

  test("-c with sessions only in other directories starts fresh and notes it", async () => {
    await withJwt(async (deps) => {
      const notes: string[] = [];
      let launched: string | undefined = "unexpected";
      const code = await run(
        {
          ...deps,
          findLatestSession: async () => undefined,
          launchPi: async (opts) => {
            notes.push(...(opts.startupNotes ?? []));
            launched = opts.session;
            return "new";
          },
        },
        ["node", "free-pi-cli", "-c"],
      );
      expect(code).toBe(0);
      expect(launched).toBeUndefined();
      expect(notes).toContain(CONTINUE_NO_SESSION_NOTE);
    });
  });

  test("-c with no prior session notes once and starts a new session (exit 0)", async () => {
    await withJwt(async (deps) => {
      const notes: string[] = [];
      let launched: string | undefined = "unexpected";
      const code = await run(
        {
          ...deps,
          findLatestSession: async () => undefined,
          launchPi: async (opts) => {
            notes.push(...(opts.startupNotes ?? []));
            launched = opts.session;
          },
        },
        ["node", "free-pi-cli", "-c"],
      );
      expect(code).toBe(0);
      expect(launched).toBeUndefined();
      expect(notes).toContain(CONTINUE_NO_SESSION_NOTE);
      expect(CONTINUE_NO_SESSION_NOTE.toLowerCase()).not.toMatch(/trace|logging|training|handoff/);
    });
  });

  test("-c still starts when session lookup throws", async () => {
    await withJwt(async (deps) => {
      const notes: string[] = [];
      let launched = false;
      const code = await run(
        {
          ...deps,
          findLatestSession: async () => {
            throw new Error("EIO");
          },
          launchPi: async (opts) => {
            notes.push(...(opts.startupNotes ?? []));
            launched = true;
          },
        },
        ["node", "free-pi-cli", "--continue"],
      );
      expect(code).toBe(0);
      expect(launched).toBe(true);
      expect(notes).toContain(CONTINUE_NO_SESSION_NOTE);
    });
  });

  test("after -c found nothing, the resume offer does not look again", async () => {
    await withJwt(async (deps) => {
      let lookups = 0;
      let offered = false;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          checkClientVersion: async () => ({ action: "ok", experiments: { resume_on_launch: { variant: "treatment", recent_hours: 48 } } }),
          now: () => new Date("2026-10-23T12:00:00Z"),
          findLatestSession: async () => {
            if (++lookups === 1) throw new Error("EIO");
            return recent;
          },
          promptResume: async () => { offered = true; return true; },
          launchPi: async (opts) => { expect(opts.session).toBeUndefined(); },
        },
        ["node", "free-pi-cli", "-c"],
      );
      expect(code).toBe(0);
      expect(offered).toBe(false);
      expect(lookups).toBe(1);
    });
  });

  test("-c restores a saved model and does not clobber default-model.json", async () => {
    await withJwt(async (deps, dir) => {
      writeFileSync(
        getDefaultModelPath(dir),
        JSON.stringify({ provider: "free-pi", model: "b", thinkingLevel: "high" }),
      );
      let launched: string | undefined;
      const code = await run(
        {
          ...deps,
          findLatestSession: async () => recent,
          launchPi: async (opts) => {
            launched = opts.session;
            expect(readDefaultModel(opts.agentDir)).toEqual({
              provider: "free-pi",
              model: "b",
              thinkingLevel: "high",
            });
          },
        },
        ["node", "free-pi-cli", "-c"],
      );
      expect(code).toBe(0);
      expect(launched).toBe("sess-recent");
      expect(readDefaultModel(dir)).toEqual({ provider: "free-pi", model: "b", thinkingLevel: "high" });
    });
  });

  test("-c with a malformed default-model.json still launches", async () => {
    await withJwt(async (deps, dir) => {
      writeFileSync(getDefaultModelPath(dir), "{not json");
      let launched = false;
      const code = await run(
        {
          ...deps,
          findLatestSession: async () => recent,
          launchPi: async () => {
            launched = true;
          },
        },
        ["node", "free-pi-cli", "-c"],
      );
      expect(code).toBe(0);
      expect(launched).toBe(true);
      expect(readDefaultModel(dir)).toBeUndefined();
    });
  });
});

describe("-c and saved-model restore (#2762)", () => {
  const models = [
    { id: "a", name: "A", display_name: "Model A" },
    { id: "b", name: "B", display_name: "Model B" },
  ];

  test("continuing a session starts on the saved model and reasoning level", async () => {
    const agentDir = tempDir("fp-cont-model-");
    const cwd = tempDir("fp-cont-cwd-");
    const sessionDir = getSessionDir(cwd, agentDir);
    const sm = seedSession(cwd, sessionDir, "keep going");
    writeFileSync(
      getDefaultModelPath(agentDir),
      JSON.stringify({ provider: "free-pi", model: "b", thinkingLevel: "high" }),
    );

    const latest = await findLatestSession(cwd, sessionDir);
    expect(latest?.id).toBe(sm.getSessionId());
    const reopened = await createSessionManager(cwd, sessionDir, latest!.id);
    expect(reopened.getSessionId()).toBe(sm.getSessionId());
    expect(reopened.getEntries().length).toBeGreaterThan(0);

    const rt = buildRuntimeOptions(
      { baseUrl: "http://127.0.0.1:1", jwt: "test", agentDir, models, startupNotes: [] } as never,
      latest!.id,
    );
    expect(rt.settingsManager.getDefaultModel()).toBe("b");
    expect(rt.settingsManager.getDefaultThinkingLevel()).toBe("high");
    expect(readDefaultModel(agentDir)).toEqual({ provider: "free-pi", model: "b", thinkingLevel: "high" });
  });

  test("continuing with an unavailable saved model falls back, keeps thinking level, and notifies once", async () => {
    const agentDir = tempDir("fp-cont-unavail-");
    const cwd = tempDir("fp-cont-cwd-");
    const sessionDir = getSessionDir(cwd, agentDir);
    const sm = seedSession(cwd, sessionDir, "keep going");
    writeFileSync(
      getDefaultModelPath(agentDir),
      JSON.stringify({ provider: "free-pi", model: "b", thinkingLevel: "high" }),
    );
    const latest = await findLatestSession(cwd, sessionDir);
    expect(latest?.id).toBe(sm.getSessionId());

    const catalog = [
      { id: "a", name: "A", display_name: "Model A" },
      { id: "b", name: "B · unavailable", unavailable: true },
    ];
    const notes: string[] = [];
    const rt = buildRuntimeOptions(
      { baseUrl: "http://127.0.0.1:1", jwt: "test", agentDir, models: catalog, startupNotes: notes } as never,
      latest!.id,
    );
    expect(rt.settingsManager.getDefaultModel()).toBe("a");
    expect(rt.settingsManager.getDefaultThinkingLevel()).toBe("high");
    expect(notes).toEqual(['Saved model "b" is no longer available; using Model A.']);
    expect(readDefaultModel(agentDir)).toEqual({ thinkingLevel: "high" });
  });
});
