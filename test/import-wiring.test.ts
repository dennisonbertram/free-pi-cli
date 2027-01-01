import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELP_TEXT, parseCliArgs, parseImportFlag } from "../src/cli-args";
import { saveJwt } from "../src/credentials";
import { interactiveModeOptions, type LaunchOptions } from "../src/pi-launch";
import { parseResumeFlags } from "../src/resume-on-launch";
import { run, type RunDeps } from "../src/run";

describe("--import flag parsing", () => {
  test("--import alone, with an agent, and with = are run flags", () => {
    expect(parseCliArgs(["--import"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--import", "claude"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--import=codex"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--import=opencode"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--import", "opencode"])).toEqual({ kind: "run" });
  });

  test("a misspelled agent is rejected instead of starting a billed session", () => {
    expect(parseCliArgs(["--import", "gemini"])).toEqual({ kind: "unknown", arg: "gemini" });
    expect(parseCliArgs(["--import=gemini"])).toEqual({ kind: "unknown", arg: "--import=gemini" });
  });

  test("parseImportFlag reads the requested agent", () => {
    expect(parseImportFlag(["node", "cli", "--import"])).toEqual({ requested: true, source: undefined });
    expect(parseImportFlag(["node", "cli", "--import", "claude"])).toEqual({ requested: true, source: "claude" });
    expect(parseImportFlag(["--import=codex"])).toEqual({ requested: true, source: "codex" });
    expect(parseImportFlag(["--import=opencode"])).toEqual({ requested: true, source: "opencode" });
    expect(parseImportFlag(["--new"])).toEqual({ requested: false, source: undefined });
  });

  test("the agent name after --import is not mistaken for a typed prompt", () => {
    expect(parseResumeFlags(["node", "cli", "--import", "claude"]).hasPrompt).toBe(false);
    expect(parseResumeFlags(["node", "cli", "--import", "codex"]).hasPrompt).toBe(false);
    expect(parseResumeFlags(["node", "cli", "--import", "opencode"]).hasPrompt).toBe(false);
    expect(parseResumeFlags(["node", "cli", "--import", "fix the bug"]).hasPrompt).toBe(true);
  });

  test("help documents --import", () => {
    expect(HELP_TEXT).toContain("--import");
    expect(HELP_TEXT).toContain("Claude Code");
  });
});

describe("seeding the pi session", () => {
  const base = { baseUrl: "http://x", jwt: "j", agentDir: "/a" } as LaunchOptions;

  test("the import handoff becomes the first message of the interactive session", () => {
    expect(interactiveModeOptions({ ...base, initialMessage: "HANDOFF" })).toEqual({
      initialImages: [],
      initialMessages: [],
      initialMessage: "HANDOFF",
    });
  });

  test("without an import there is no initial message", () => {
    expect(interactiveModeOptions(base).initialMessage).toBeUndefined();
  });
});

describe("run() import wiring", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "import-run-"));
    const credentialsPath = join(dir, "credentials.json");
    const launched: LaunchOptions[] = [];
    const logs: string[] = [];
    const deps: RunDeps = {
      baseUrl: "http://127.0.0.1:1",
      agentDir: dir,
      credentialsPath,
      promptConsent: async () => true,
      openBrowser: () => {},
      sleep: async () => {},
      launchPi: async (o) => {
        launched.push(o);
        return "final";
      },
      log: (m) => {
        logs.push(m);
      },
      checkClientVersion: async () => ({ action: "ok", model: "model-x" }),
      maybeSelfUpdate: async () => "blocked",
      stdinIsTTY: true,
    };
    return { dir, credentialsPath, launched, logs, deps };
  }

  test("--import claude passes the handoff to launchPi as the initial message", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    const asked: unknown[] = [];
    const code = await run(
      { ...s.deps, prepareImport: async (req) => (asked.push(req), "HANDOFF TEXT") },
      ["node", "cli", "--import", "claude"],
    );
    expect(code).toBe(0);
    expect(asked).toEqual([{ source: "claude", jwt: "jwt", model: "model-x" }]);
    expect(s.launched[0]!.initialMessage).toBe("HANDOFF TEXT");
  });

  test("when the import yields nothing, free-pi still starts normally", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    await run({ ...s.deps, prepareImport: async () => undefined }, ["node", "cli", "--import"]);
    expect(s.launched).toHaveLength(1);
    expect(s.launched[0]!.initialMessage).toBeUndefined();
  });

  test("--import skips the resume-last-session offer (the user already chose what to continue)", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    let offered = false;
    await run(
      {
        ...s.deps,
        checkClientVersion: async () => ({ action: "ok", experiments: { resume_on_launch: { variant: "treatment", recent_hours: 48 } } }),
        findLatestSession: async () => ({ id: "p", modified: new Date() }),
        promptResume: async () => ((offered = true), false),
        prepareImport: async () => "HANDOFF",
      },
      ["node", "cli", "--import"],
    );
    expect(offered).toBe(false);
    expect(s.launched[0]!.initialMessage).toBe("HANDOFF");
  });

  test("--import is ignored when resuming a session", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    let called = false;
    await run(
      { ...s.deps, prepareImport: async () => ((called = true), "X") },
      ["node", "cli", "--import", "--session", "abc"],
    ).catch(() => {});
    expect(called).toBe(false);
  });

  test("the hint prints one line before launch on an interactive plain start, with free-pi's own latest session passed in", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    const seen: unknown[] = [];
    const order: string[] = [];
    await run(
      {
        ...s.deps,
        findLatestSession: async () => ({ id: "p", modified: new Date("2026-10-05T07:00:00Z") }),
        importHint: async (latest) => (seen.push(latest), "Pick up where Claude Code left off? Run /import"),
        log: (m) => {
          order.push(m);
        },
        launchPi: async (o) => (order.push(...(o.startupNotes ?? [])), order.push("LAUNCH"), "final"),
      },
      ["node", "cli"],
    );
    expect(seen).toEqual([new Date("2026-10-05T07:00:00Z")]);
    const hint = order.indexOf("Pick up where Claude Code left off? Run /import");
    expect(hint).toBeGreaterThanOrEqual(0);
    expect(hint).toBeLessThan(order.indexOf("LAUNCH"));
  });

  test.each([
    ["not a TTY", { stdinIsTTY: false }, ["node", "cli"]],
    ["a prompt was passed", {}, ["node", "cli", "fix the bug"]],
    ["print mode", {}, ["node", "cli", "-p", "hi"]],
    ["resuming", {}, ["node", "cli", "--continue"]],
    ["a new session was requested", {}, ["node", "cli", "--new"]],
    ["an import was requested", {}, ["node", "cli", "--import"]],
  ] as const)("no hint when %s", async (_name, deps, argv) => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    let asked = false;
    await run(
      { ...s.deps, ...deps, importHint: async () => ((asked = true), "HINT"), prepareImport: async () => undefined, findLatestSession: async () => undefined },
      [...argv],
    );
    expect(asked).toBe(false);
    expect(s.logs).not.toContain("HINT");
  });
});

describe("run() startup tip wiring", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "tip-run-"));
    const credentialsPath = join(dir, "credentials.json");
    const logs: string[] = [];
    const deps: RunDeps = {
      baseUrl: "http://127.0.0.1:1",
      agentDir: dir,
      credentialsPath,
      promptConsent: async () => true,
      openBrowser: () => {},
      sleep: async () => {},
      launchPi: async (o) => (logs.push(...(o.startupNotes ?? [])), logs.push("LAUNCH"), "final"),
      log: (m) => {
        logs.push(m);
      },
      checkClientVersion: async () => ({ action: "ok" }),
      maybeSelfUpdate: async () => "blocked",
      stdinIsTTY: true,
      findLatestSession: async () => undefined,
      startupTip: ({ importAvailable }) => `TIP importAvailable=${importAvailable}`,
      hasImportableSession: async () => true,
    };
    return { credentialsPath, logs, deps };
  }

  test("a returning interactive launch shows the tip once, before the TUI, and tells it whether /import has something to offer", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    await run(s.deps, ["node", "cli"]);
    expect(s.logs.filter((l) => l.startsWith("TIP"))).toEqual(["TIP importAvailable=true"]);
    expect(s.logs.indexOf("TIP importAvailable=true")).toBeLessThan(s.logs.indexOf("LAUNCH"));
  });

  test.each([
    ["not a TTY", { stdinIsTTY: false }, ["node", "cli"]],
    ["a prompt was passed", {}, ["node", "cli", "fix it"]],
    ["print mode", {}, ["node", "cli", "-p", "hi"]],
  ] as const)("no tip when %s", async (_n, extra, argv) => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    await run({ ...s.deps, ...extra }, [...argv]);
    expect(s.logs.some((l) => l.startsWith("TIP"))).toBe(false);
  });

  test("no tip on a first run (no stored sign-in yet)", async () => {
    const s = setup();
    const server = Bun.serve({
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname === "/auth/guest"
          ? Response.json({ token: "guest-jwt", guest: true, allowance_usd: "0.030000", remaining_usd: "0.030000" })
          : new Response("{}", { status: 404 }),
    });
    try {
      const code = await run({ ...s.deps, baseUrl: `http://localhost:${server.port}` }, ["node", "cli"]);
      expect(code).toBe(0);
      expect(s.logs).toContain("LAUNCH");
      expect(s.logs.some((l) => l.startsWith("TIP"))).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("a launch that shows the import hint also gets the tip, with the hint last (and the tip not told /import is on offer)", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    await run({ ...s.deps, importHint: async () => "Pick up where Codex left off? Run /import" }, ["node", "cli"]);
    expect(s.logs).toContain("Pick up where Codex left off? Run /import");
    const tip = s.logs.findIndex((l) => l.startsWith("TIP"));
    expect(s.logs[tip]).toBe("TIP importAvailable=false");
    expect(tip).toBeLessThan(s.logs.indexOf("Pick up where Codex left off? Run /import"));
  });

  test("a tip failure never blocks launch", async () => {
    const s = setup();
    await saveJwt(s.credentialsPath, "jwt", { issuer: s.deps.baseUrl });
    const code = await run(
      { ...s.deps, startupTip: () => { throw new Error("boom"); }, hasImportableSession: async () => { throw new Error("boom"); } },
      ["node", "cli"],
    );
    expect(code).toBe(0);
    expect(s.logs).toContain("LAUNCH");
  });
});
