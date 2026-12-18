import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { saveJwt } from "../src/credentials";
import { createErrorNoticeExtension } from "../src/error-notice";
import { run, type RunDeps } from "../src/run";
import {
  argvWithSession,
  handleMidSessionUpgradeRequired,
  isUpdateResumeHandoffExit,
  persistableSessionId,
  UPDATE_RESUME_ATTEMPTED_ENV,
  UPDATE_RESUME_ON_426,
  UPDATE_RESUME_PROMPT,
  updateResumeSkipReason,
  type UpdateResumeState,
} from "../src/update-resume-on-426";

const SERVER_426 =
  "your free-pi-cli 0.6.1 is below the required minimum (0.6.28); update with: npx free-pi-cli@latest (npx) or npm i -g free-pi-cli@latest (global install)";
const ERR = `426: ${JSON.stringify({ code: "upgrade_required", message: SERVER_426 })}`;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ur426-"));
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

describe("persistableSessionId / argvWithSession", () => {
  test("accepts pi-like ids and rejects empty, spaces, and overlong values", () => {
    expect(persistableSessionId("sess-1")).toBe("sess-1");
    expect(persistableSessionId("abc_def:1.2")).toBe("abc_def:1.2");
    expect(persistableSessionId(undefined)).toBeUndefined();
    expect(persistableSessionId("")).toBeUndefined();
    expect(persistableSessionId("has space")).toBeUndefined();
    expect(persistableSessionId("a".repeat(201))).toBeUndefined();
  });

  test("replaces --session/--continue/--new and strips a node runtime prefix", () => {
    expect(argvWithSession(["node", "free-pi-cli", "--new"], "s1")).toEqual(["--session", "s1"]);
    expect(argvWithSession(["--session", "old", "--print"], "s1")).toEqual(["--print", "--session", "s1"]);
    expect(argvWithSession(["-c"], "s1")).toEqual(["--session", "s1"]);
    expect(argvWithSession(["--continue"], "s1")).toEqual(["--session", "s1"]);
    expect(argvWithSession(["--resume", "hello"], "s1")).toEqual(["hello", "--session", "s1"]);
    expect(argvWithSession(["--session=old"], "s1")).toEqual(["--session", "s1"]);
  });
});

describe("updateResumeSkipReason", () => {
  const ok = {
    env: {} as Record<string, string | undefined>,
    autoUpdateEnabled: true,
    tty: true,
    latest: "0.9.0",
    npmCliPresent: true,
  };

  test("loop_guard wins over the other reasons", () => {
    expect(updateResumeSkipReason({ ...ok, env: { [UPDATE_RESUME_ATTEMPTED_ENV]: "1" } })).toBe("loop_guard");
    expect(updateResumeSkipReason({ ...ok, env: { FREEPI_AUTO_UPDATED: "0.9.0" } })).toBe("loop_guard");
  });

  test("auto_update_off from env or the config flag", () => {
    expect(updateResumeSkipReason({ ...ok, env: { FREEPI_NO_AUTO_UPDATE: "1" } })).toBe("auto_update_off");
    expect(updateResumeSkipReason({ ...ok, autoUpdateEnabled: false })).toBe("auto_update_off");
  });

  test("non_tty, npm_unhealthy (bad latest or missing npx)", () => {
    expect(updateResumeSkipReason({ ...ok, tty: false })).toBe("non_tty");
    expect(updateResumeSkipReason({ ...ok, latest: undefined })).toBe("npm_unhealthy");
    expect(updateResumeSkipReason({ ...ok, latest: "latest" })).toBe("npm_unhealthy");
    expect(updateResumeSkipReason({ ...ok, npmCliPresent: false })).toBe("npm_unhealthy");
  });

  test("undefined when relaunch is possible", () => {
    expect(updateResumeSkipReason(ok)).toBeUndefined();
  });
});

describe("isUpdateResumeHandoffExit", () => {
  test("only a clean TUI exit after accept, not a signal stop", () => {
    expect(isUpdateResumeHandoffExit({ requested: true, exitCode: 0, signalStop: false })).toBe(true);
    expect(isUpdateResumeHandoffExit({ requested: true, exitCode: 0, signalStop: true })).toBe(false);
    expect(isUpdateResumeHandoffExit({ requested: true, exitCode: 1, signalStop: false })).toBe(false);
    expect(isUpdateResumeHandoffExit({ requested: false, exitCode: 0, signalStop: false })).toBe(false);
  });
});

describe("handleMidSessionUpgradeRequired", () => {
  function harness(over: {
    variant?: "control" | "treatment";
    confirm?: boolean | undefined | (() => Promise<boolean | undefined>);
    skip?: ReturnType<typeof updateResumeSkipReason>;
    sessionId?: string | undefined;
    mode?: string;
    hasUI?: boolean;
    shutdownThrows?: boolean;
  } = {}) {
    const reports: Array<{ event: string; reason?: string }> = [];
    const confirms: string[] = [];
    const notes: string[] = [];
    let shutdowns = 0;
    const state: UpdateResumeState = {
      variant: over.variant ?? "treatment",
      latest: "0.9.0",
      skipReason: () => over.skip,
      report: (event, extra) => reports.push({ event, reason: extra?.reason }),
    };
    const ctx = {
      mode: over.mode ?? "tui",
      hasUI: over.hasUI ?? true,
      sessionManager: { getSessionId: () => over.sessionId ?? "sess-1" },
      shutdown: async () => {
        shutdowns += 1;
        if (over.shutdownThrows) throw new Error("already closing");
      },
      ui: {
        notify: (m: string) => notes.push(m),
        confirm: async (title: string) => {
          confirms.push(title);
          if (typeof over.confirm === "function") return over.confirm();
          return over.confirm ?? true;
        },
      },
    };
    return { state, ctx, reports, confirms, notes, shutdowns: () => shutdowns };
  }

  const env = { code: "upgrade_required", message: SERVER_426 };

  test("control never prompts", async () => {
    const h = harness({ variant: "control" });
    expect(await handleMidSessionUpgradeRequired({ ctx: h.ctx, envelope: env, state: h.state })).toBe("fallback");
    expect(h.confirms).toEqual([]);
    expect(h.state.requested).toBeUndefined();
    expect(h.reports).toEqual([]);
  });

  test("treatment + Enter sets requested, shuts down, and records prompt+accept", async () => {
    const h = harness({ confirm: true });
    expect(await handleMidSessionUpgradeRequired({ ctx: h.ctx, envelope: env, state: h.state })).toBe("handled");
    expect(h.confirms).toEqual([UPDATE_RESUME_PROMPT]);
    expect(h.state.requested).toEqual({ sessionId: "sess-1" });
    expect(h.shutdowns()).toBe(1);
    expect(h.reports.map((r) => r.event)).toEqual(["upgrade_required_prompt", "upgrade_required_accepted"]);
  });

  test("decline shows no relaunch and keeps today's path", async () => {
    const h = harness({ confirm: false });
    expect(await handleMidSessionUpgradeRequired({ ctx: h.ctx, envelope: env, state: h.state })).toBe("fallback");
    expect(h.state.requested).toBeUndefined();
    expect(h.reports.map((r) => r.event)).toEqual(["upgrade_required_prompt"]);
  });

  test("confirm throw is abort, not a crash", async () => {
    const h = harness({
      confirm: async () => {
        throw new Error("interrupted");
      },
    });
    expect(await handleMidSessionUpgradeRequired({ ctx: h.ctx, envelope: env, state: h.state })).toBe("fallback");
    expect(h.reports.map((r) => r.event)).toEqual(["upgrade_required_prompt", "relaunch_abort"]);
    expect(h.state.requested).toBeUndefined();
  });

  test.each([
    ["auto_update_off", "auto_update_off" as const],
    ["npm_unhealthy", "npm_unhealthy" as const],
    ["loop_guard", "loop_guard" as const],
    ["non_tty", "non_tty" as const],
  ])("fallback %s records relaunch_fallback and does not prompt", async (_label, reason) => {
    const h = harness({ skip: reason });
    expect(await handleMidSessionUpgradeRequired({ ctx: h.ctx, envelope: env, state: h.state })).toBe("fallback");
    expect(h.confirms).toEqual([]);
    expect(h.reports).toEqual([{ event: "relaunch_fallback", reason }]);
  });

  test("piped / non-TUI is non_tty", async () => {
    const h = harness({ mode: "headless" });
    expect(await handleMidSessionUpgradeRequired({ ctx: h.ctx, envelope: env, state: h.state })).toBe("fallback");
    expect(h.reports).toEqual([{ event: "relaunch_fallback", reason: "non_tty" }]);
  });

  test("missing session id skips the prompt with no listed fallback reason", async () => {
    const h = harness({ sessionId: "not valid" });
    expect(await handleMidSessionUpgradeRequired({ ctx: h.ctx, envelope: env, state: h.state })).toBe("fallback");
    expect(h.confirms).toEqual([]);
    expect(h.reports).toEqual([]);
  });

  test("refreshLatest fills latest when startup omitted it", async () => {
    let refreshed = 0;
    const h = harness({ variant: "treatment", confirm: true });
    h.state.latest = undefined as string | undefined;
    h.state.skipReason = () =>
      updateResumeSkipReason({
        env: {},
        autoUpdateEnabled: true,
        tty: true,
        latest: h.state.latest,
        npmCliPresent: true,
      });
    h.state.refreshLatest = async () => {
      refreshed += 1;
      return "0.9.1";
    };
    const result = await handleMidSessionUpgradeRequired({
      ctx: h.ctx,
      envelope: { code: "upgrade_required", message: SERVER_426 },
      state: h.state,
    });
    expect(refreshed).toBe(1);
    expect(h.state.latest).toEqual("0.9.1");
    expect(result).toBe("handled");
    expect(h.state.requested).toEqual({ sessionId: "sess-1" });
  });

  test("failed refreshLatest falls back as npm_unhealthy", async () => {
    const h = harness({ variant: "treatment", confirm: true });
    h.state.latest = undefined as string | undefined;
    h.state.skipReason = () =>
      updateResumeSkipReason({
        env: {},
        autoUpdateEnabled: true,
        tty: true,
        latest: h.state.latest,
        npmCliPresent: true,
      });
    h.state.refreshLatest = async () => undefined;
    const result = await handleMidSessionUpgradeRequired({
      ctx: h.ctx,
      envelope: { code: "upgrade_required", message: SERVER_426 },
      state: h.state,
    });
    expect(result).toBe("fallback");
    expect(h.confirms).toEqual([]);
    expect(h.reports).toEqual([{ event: "relaunch_fallback", reason: "npm_unhealthy" }]);
  });

  test("shutdown failure after accept still hands off requested", async () => {
    const h = harness({ confirm: true, shutdownThrows: true });
    expect(await handleMidSessionUpgradeRequired({ ctx: h.ctx, envelope: env, state: h.state })).toBe("handled");
    expect(h.state.requested).toEqual({ sessionId: "sess-1" });
  });

  test("failed refreshLatest preserves already-known startup latest", async () => {
    const h = harness({ variant: "treatment", confirm: true });
    h.state.latest = "0.9.1";
    h.state.refreshLatest = async () => undefined;
    expect(await handleMidSessionUpgradeRequired({ ctx: h.ctx, envelope: env, state: h.state })).toBe("handled");
    expect(h.state.latest).toBe("0.9.1");
    expect(h.state.requested).toEqual({ sessionId: "sess-1" });
  });

  test("fallbackMessage notifies user with copy-pasteable cache-clear instructions and returns handled", async () => {
    const h = harness({ variant: "treatment", skip: "npm_unhealthy" });
    h.state.fallbackMessage = () => "npm cache clean --force && npx --yes free-pi-cli@latest";
    expect(await handleMidSessionUpgradeRequired({ ctx: h.ctx, envelope: env, state: h.state })).toBe("handled");
    expect(h.notes).toEqual(["npm cache clean --force && npx --yes free-pi-cli@latest"]);
  });
});

describe("error-notice mid-session 426", () => {
  function noticeHarness(state: UpdateResumeState) {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const notes: Array<{ m: string; t?: string }> = [];
    const confirms: string[] = [];
    const ext = createErrorNoticeExtension({
      now: () => 0,
      onUpgradeRequired: (ctx, env) => handleMidSessionUpgradeRequired({ ctx: ctx as never, envelope: env, state }),
    });
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({
      on: (name: string, h: (event: unknown, ctx: unknown) => unknown) => {
        handlers[name] = h;
      },
    } as unknown as ExtensionAPI);
    const ctx = {
      mode: "tui",
      hasUI: true,
      sessionManager: { getSessionId: () => "sess-1" },
      shutdown: () => {},
      ui: {
        notify: (m: string, t?: string) => void notes.push({ m, t }),
        confirm: async (title: string) => {
          confirms.push(title);
          return true;
        },
      },
    };
    return { handlers, notes, confirms, ctx };
  }

  test("control notifies today's server npx message and does not confirm", async () => {
    const state: UpdateResumeState = { variant: "control" };
    const h = noticeHarness(state);
    await h.handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage: ERR } }, h.ctx);
    expect(h.confirms).toEqual([]);
    expect(h.notes).toEqual([{ m: SERVER_426, t: "info" }]);
    expect(state.requested).toBeUndefined();
  });

  test("treatment + Enter does not notify the manual message", async () => {
    const state: UpdateResumeState = {
      variant: "treatment",
      skipReason: () => undefined,
    };
    const h = noticeHarness(state);
    await h.handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage: ERR } }, h.ctx);
    expect(h.confirms).toEqual([UPDATE_RESUME_PROMPT]);
    expect(h.notes).toEqual([]);
    expect(state.requested).toEqual({ sessionId: "sess-1" });
  });

  test("treatment fallback still notifies today's server message", async () => {
    const state: UpdateResumeState = {
      variant: "treatment",
      skipReason: () => "loop_guard",
    };
    const h = noticeHarness(state);
    await h.handlers["turn_end"]!({ type: "turn_end", message: { stopReason: "error", errorMessage: ERR } }, h.ctx);
    expect(h.confirms).toEqual([]);
    expect(h.notes).toEqual([{ m: SERVER_426, t: "info" }]);
  });
});

describe("run() mid-session 426 relaunch handoff", () => {
  async function withJwt(runIt: (deps: ReturnType<typeof baseDeps>) => Promise<void>): Promise<void> {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "test-jwt", { issuer: "http://127.0.0.1:1" });
    await runIt(baseDeps({ baseUrl: "http://127.0.0.1:1", agentDir: dir, credentialsPath }));
  }

  test("treatment requested relaunches with --session and the loop-guard env", async () => {
    await withJwt(async (deps) => {
      const relaunch: Array<{ latest?: string; argv?: readonly string[]; extraEnv?: Record<string, string> }> = [];
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          checkClientVersion: async () => ({
            action: "ok",
            latest: "0.9.1",
            experiments: { [UPDATE_RESUME_ON_426]: { variant: "treatment" } },
          }),
          launchPi: async (opts) => {
            opts.updateResume!.requested = { sessionId: "sess-42" };
            return "sess-42";
          },
          relaunchLatest: async (latest, _onSkip, opts) => {
            relaunch.push({ latest, argv: opts?.argv, extraEnv: opts?.extraEnv });
            return 7;
          },
        },
        ["node", "free-pi-cli", "--print"],
      );
      expect(code).toBe(7);
      expect(relaunch).toEqual([
        {
          latest: "0.9.1",
          argv: ["--print", "--session", "sess-42"],
          extraEnv: { [UPDATE_RESUME_ATTEMPTED_ENV]: "1" },
        },
      ]);
    });
  });

  test("control does not relaunch even if launchPi were to request it", async () => {
    await withJwt(async (deps) => {
      let relaunch = 0;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          checkClientVersion: async () => ({
            action: "ok",
            experiments: { [UPDATE_RESUME_ON_426]: { variant: "control" } },
          }),
          launchPi: async (opts) => {
            expect(opts.updateResume?.variant).toBe("control");
            return "sess-1";
          },
          relaunchLatest: async () => {
            relaunch += 1;
            return 0;
          },
        },
        ["node", "free-pi-cli"],
      );
      expect(code).toBe(0);
      expect(relaunch).toBe(0);
    });
  });

  test("flag omitted defaults to treatment so outdated installs self-heal mid-session", async () => {
    await withJwt(async (deps) => {
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          checkClientVersion: async () => ({ action: "ok" }),
          launchPi: async (opts) => {
            expect(opts.updateResume?.variant).toBe("treatment");
            return "s";
          },
        },
        ["node", "free-pi-cli"],
      );
      expect(code).toBe(0);
    });
  });

  test("mid-session 426 calls maybeSelfUpdate before relaunch and preserves credentials", async () => {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "keep-jwt", { issuer: "http://127.0.0.1:1" });
    const order: string[] = [];
    const code = await run(
      {
        ...baseDeps({ baseUrl: "http://127.0.0.1:1", agentDir: dir, credentialsPath }),
        stdinIsTTY: true,
        checkClientVersion: async () => ({ action: "ok", latest: "0.9.2" }),
        maybeSelfUpdate: async (action, latest) => {
          order.push(`self:${action}:${latest}`);
          return "updated-exit";
        },
        launchPi: async (opts) => {
          opts.updateResume!.requested = { sessionId: "sess-99" };
          return "sess-99";
        },
        relaunchLatest: async (latest) => {
          order.push(`relaunch:${latest}`);
          return 0;
        },
      },
      ["node", "free-pi-cli"],
    );
    expect(code).toBe(0);
    expect(order).toEqual(["self:block:0.9.2", "relaunch:0.9.2"]);
    expect(readFileSync(credentialsPath, "utf8")).toContain("keep-jwt");
  });

  test("InteractiveMode process.exit after accept still relaunches", async () => {
    await withJwt(async (deps) => {
      const relaunch: Array<{ latest?: string; extraEnv?: Record<string, string> }> = [];
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          checkClientVersion: async () => ({
            action: "ok",
            experiments: { [UPDATE_RESUME_ON_426]: { variant: "treatment" } },
          }),
          launchPi: async (opts) => {
            opts.updateResume!.latest = "0.9.1";
            opts.updateResume!.requested = { sessionId: "sess-42" };
            process.exit(0);
            throw new Error("mode.run must not continue after shutdown exit");
          },
          relaunchLatest: async (latest, _onSkip, opts) => {
            relaunch.push({ latest, extraEnv: opts?.extraEnv });
            return 0;
          },
        },
        ["node", "free-pi-cli"],
      );
      expect(code).toBe(0);
      expect(relaunch).toEqual([{ latest: "0.9.1", extraEnv: { [UPDATE_RESUME_ATTEMPTED_ENV]: "1" } }]);
    });
  });

  test("does not install a SIGTERM listener until the update is accepted", async () => {
    await withJwt(async (deps) => {
      const before = process.listeners("SIGTERM").length;
      let duringLaunch = -1;
      let afterAccept = -1;
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          checkClientVersion: async () => ({
            action: "ok",
            experiments: { [UPDATE_RESUME_ON_426]: { variant: "treatment" } },
          }),
          launchPi: async (opts) => {
            duringLaunch = process.listeners("SIGTERM").length;
            opts.updateResume!.requested = { sessionId: "sess-42" };
            afterAccept = process.listeners("SIGTERM").length;
            return "sess-42";
          },
          relaunchLatest: async () => 0,
        },
        ["node", "free-pi-cli"],
      );
      expect(code).toBe(0);
      expect(duringLaunch).toBe(before);
      expect(afterAccept).toBe(before + 1);
      expect(process.listeners("SIGTERM").length).toBe(before);
    });
  });

  test("real SIGTERM exits while launchPi is waiting (trust-prompt window)", async () => {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "test-jwt", { issuer: "http://127.0.0.1:1" });
    const childScript = join(dir, "hang-at-launch.mjs");
    const runPath = join(import.meta.dir, "../src/run.ts");
    writeFileSync(
      childScript,
      `import { run } from ${JSON.stringify(runPath)};
await run({
  baseUrl: "http://127.0.0.1:1",
  agentDir: ${JSON.stringify(dir)},
  credentialsPath: ${JSON.stringify(credentialsPath)},
  promptConsent: async () => true,
  openBrowser: () => {},
  sleep: async () => {},
  log: () => {},
  checkClientVersion: async () => ({ action: "ok" }),
  maybeSelfUpdate: async () => "notice",
  stdinIsTTY: true,
  launchPi: async () => {
    process.stdout.write("at-launchPi\\n");
    await new Promise(() => {});
  },
}, ["node", "free-pi-cli"]);
`,
    );
    const child = spawn("bun", [childScript], { stdio: ["ignore", "pipe", "pipe"] });
    let terminated = false;
    try {
      const died = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.on("exit", (code, signal) => resolve({ code, signal }));
      });
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("child never reached launchPi")), 8_000);
        child.stdout.on("data", (chunk: Buffer) => {
          if (String(chunk).includes("at-launchPi")) {
            clearTimeout(t);
            resolve();
          }
        });
        child.on("error", reject);
      });
      child.kill("SIGTERM");
      const outcome = await Promise.race([
        died,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("SIGTERM did not terminate run() at launchPi")), 2_000),
        ),
      ]);
      terminated = true;
      expect(outcome.signal === "SIGTERM" || outcome.code === 143 || outcome.code === 0).toBe(true);
    } finally {
      if (!terminated) child.kill("SIGKILL");
    }
  });

  test("SIGTERM after accept stops instead of relaunching", async () => {
    await withJwt(async (deps) => {
      let relaunch = 0;
      const posts: unknown[] = [];
      const origFetch = globalThis.fetch;
      const stopHandlers: Array<() => void> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/telemetry/experiment")) {
          posts.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return origFetch(input, init);
      }) as typeof fetch;
      try {
        const code = await run(
          {
            ...deps,
            stdinIsTTY: true,
            checkClientVersion: async () => ({
              action: "ok",
              experiments: { [UPDATE_RESUME_ON_426]: { variant: "treatment" } },
            }),
            observeTerminateSignals: (handler) => {
              stopHandlers.push(handler);
              return () => {
                const i = stopHandlers.indexOf(handler);
                if (i >= 0) stopHandlers.splice(i, 1);
              };
            },
            launchPi: async (opts) => {
              opts.updateResume!.requested = { sessionId: "sess-42" };
              for (const handler of stopHandlers) handler();
              return "sess-42";
            },
            relaunchLatest: async () => {
              relaunch += 1;
              return 0;
            },
          },
          ["node", "free-pi-cli"],
        );
        expect(code).toBe(1);
        expect(relaunch).toBe(0);
        expect(posts).toContainEqual({ experiment: UPDATE_RESUME_ON_426, event: "relaunch_abort" });
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  test("spawn failure falls back to the manual update message", async () => {
    await withJwt(async (deps) => {
      const logs: string[] = [];
      const code = await run(
        {
          ...deps,
          stdinIsTTY: true,
          log: (m) => logs.push(m),
          checkClientVersion: async () => ({
            action: "ok",
            latest: "0.9.1",
            min: "0.9.0",
            experiments: { [UPDATE_RESUME_ON_426]: { variant: "treatment" } },
          }),
          launchPi: async (opts) => {
            opts.updateResume!.requested = { sessionId: "sess-42" };
            return "sess-42";
          },
          relaunchLatest: async () => undefined,
        },
        ["node", "free-pi-cli"],
      );
      expect(code).toBe(1);
      expect(logs.some((l) => l.includes("npx --yes free-pi-cli@latest"))).toBe(true);
    });
  });

  test("loop-guard env reports session_resumed when reopening --session", async () => {
    await withJwt(async (deps) => {
      const posts: unknown[] = [];
      const orig = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/telemetry/experiment")) {
          posts.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return orig(input, init);
      }) as typeof fetch;
      try {
        const code = await run(
          {
            ...deps,
            env: { [UPDATE_RESUME_ATTEMPTED_ENV]: "1" },
            stdinIsTTY: true,
            checkClientVersion: async () => ({ action: "ok" }),
            launchPi: async () => "sess-42",
          },
          ["node", "free-pi-cli", "--session", "sess-42"],
        );
        expect(code).toBe(0);
        expect(posts).toContainEqual({ experiment: UPDATE_RESUME_ON_426, event: "session_resumed" });
      } finally {
        globalThis.fetch = orig;
      }
    });
  });

  test("launchPi throw after a loop-guard relaunch records relaunch_crash", async () => {
    await withJwt(async (deps) => {
      const posts: unknown[] = [];
      const orig = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/telemetry/experiment")) {
          posts.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return orig(input, init);
      }) as typeof fetch;
      try {
        await expect(
          run(
            {
              ...deps,
              env: { [UPDATE_RESUME_ATTEMPTED_ENV]: "1" },
              stdinIsTTY: true,
              checkClientVersion: async () => ({ action: "ok" }),
              launchPi: async () => {
                throw new Error("boom");
              },
            },
            ["node", "free-pi-cli", "--session", "sess-42"],
          ),
        ).rejects.toThrow("boom");
        expect(posts).toContainEqual({ experiment: UPDATE_RESUME_ON_426, event: "relaunch_crash" });
      } finally {
        globalThis.fetch = orig;
      }
    });
  });
});
