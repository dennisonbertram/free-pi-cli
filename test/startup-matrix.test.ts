// Characterization test for run() startup orchestration:
// 1. Returning-user network budget & headers (exact HTTP calls before launchPi)
// 2. Multi-experiment prompt precedence / non-stacking
// 3. Non-interactive (stdinIsTTY: false) behavior across auth states
// 4. startupNotes aggregation & flushNotes() on abort
// 5. Combined CLI-flag edge cases (--redeem, --import + --continue, --model, --ref)
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONSENT_VERSION } from "../src/consent";
import { saveJwt } from "../src/credentials";
import type { LaunchOptions } from "../src/pi-launch";
import { RESUME_ON_LAUNCH_EXPERIMENT } from "../src/resume-on-launch";
import { run, SIGNIN_NEEDS_TERMINAL_LINE, type RunDeps } from "../src/run";
import { STARTER_EXPERIMENT, starterShownBefore } from "../src/starter";
import { SWITCH_IN_EXPERIMENT } from "../src/switch-in";
import { checkClientVersion } from "../src/update-check";

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const ISOLATED_ENV_KEYS = [
  "FREEPI_RESUME_RECENT_HOURS",
  "FREEPI_NO_GRAVITY_PIXEL",
  "FREEPI_NO_INTRO",
  "FREEPI_AUTO_UPDATED",
  "FREEPI_UPDATE_RESUME_ATTEMPTED",
] as const;

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const k of ISOLATED_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ISOLATED_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

interface StubConfig {
  meStatus?: number;
  guest?: boolean;
  consentVersion?: string | null;
  experiments?: Record<string, { variant: "control" | "treatment"; recent_hours?: number }>;
  notice?: string;
  latest?: string;
}

function startStartupStub(cfg: StubConfig = {}) {
  const requests: Array<{ method: string; path: string; auth: string | null }> = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization") });
      if (req.method === "GET" && url.pathname === "/client-version") {
        return Response.json({
          min: "0.0.1",
          latest: cfg.latest ?? "0.0.1",
          model: "deepseek-v4-flash",
          models: [{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash · 🔥 Free Unlimited: limited time" }],
          ...(cfg.notice ? { notice: cfg.notice } : {}),
          ...(cfg.experiments ? { experiments: cfg.experiments } : {}),
        });
      }
      if (req.method === "GET" && url.pathname === "/me") {
        if (cfg.meStatus && cfg.meStatus !== 200) return new Response(null, { status: cfg.meStatus });
        return Response.json({
          user_id: "u1",
          handle: cfg.guest ? "guest" : "octocat",
          remaining_usd_today: 5,
          guest: Boolean(cfg.guest),
          consent_version: cfg.consentVersion !== undefined ? cfg.consentVersion : CONSENT_VERSION,
        });
      }
      if (req.method === "POST" && url.pathname === "/telemetry/experiment") {
        return Response.json({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/me/redeem") {
        return Response.json({
          ok: true,
          credits_added: 5000,
          balance: 5000,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true),
  };
}

function makeDeps(baseUrl: string, overrides: Partial<RunDeps> = {}) {
  const agentDir = tempDir("freepi-matrix-");
  const credentialsPath = join(agentDir, "credentials.json");
  const logs: string[] = [];
  const launches: LaunchOptions[] = [];
  const deps: RunDeps = {
    baseUrl,
    agentDir,
    credentialsPath,
    promptConsent: async () => true,
    openBrowser: () => true,
    sleep: async () => {},
    launchPi: async (opts) => {
      launches.push(opts);
      return "sess-1";
    },
    log: (m) => logs.push(m),
    checkClientVersion: (u, v, j) => checkClientVersion(u, v, fetch, j),
    maybeSelfUpdate: async () => "notice",
    stdinIsTTY: true,
    env: {},
    ...overrides,
  };
  return { deps, agentDir, credentialsPath, logs, launches };
}

describe("run() startup matrix", () => {
  test("returning signed-in user makes exactly 1 /client-version and 1 /me with Bearer JWT before launchPi, 0 prompts", async () => {
    const stub = startStartupStub();
    try {
      let consentCalls = 0;
      let resumePrompts = 0;
      let guestPrompts = 0;
      const beforeLaunchRequests: Array<{ method: string; path: string; auth: string | null }> = [];
      const { deps, credentialsPath, launches } = makeDeps(stub.url, {
        promptConsent: async () => {
          consentCalls++;
          return true;
        },
        promptResume: async () => {
          resumePrompts++;
          return false;
        },
        promptGuestSignin: async () => {
          guestPrompts++;
          return "guest";
        },
        launchPi: async (opts) => {
          beforeLaunchRequests.push(...stub.requests);
          launches.push(opts);
          return "sess-1";
        },
      });
      await saveJwt(credentialsPath, "valid-jwt", { issuer: stub.url });

      const code = await run(deps, ["node", "free-pi-cli"]);
      expect(code).toBe(0);
      expect(launches).toHaveLength(1);
      expect(consentCalls).toBe(0);
      expect(resumePrompts).toBe(0);
      expect(guestPrompts).toBe(0);
      expect(beforeLaunchRequests).toEqual([
        { method: "GET", path: "/client-version", auth: "Bearer valid-jwt" },
        { method: "GET", path: "/me", auth: "Bearer valid-jwt" },
      ]);
      expect(launches[0]!.jwt).toBe("valid-jwt");
      expect(launches[0]!.startupMe?.jwt).toBe("valid-jwt");
      expect(launches[0]!.models?.length).toBeGreaterThan(0);
      expect(launches[0]!.adContext).toBeDefined();
    } finally {
      stub.stop();
    }
  });

  test("multi-experiment collision: declining switch_in suppresses starter menu so prompts do not stack", async () => {
    const stub = startStartupStub({
      experiments: {
        [RESUME_ON_LAUNCH_EXPERIMENT]: { variant: "treatment", recent_hours: 48 },
        [SWITCH_IN_EXPERIMENT]: { variant: "treatment" },
        [STARTER_EXPERIMENT]: { variant: "treatment" },
      },
    });
    try {
      const order: string[] = [];
      const { deps, credentialsPath, launches } = makeDeps(stub.url, {
        findLatestSession: async () => undefined,
        prepareSwitchIn: async () => {
          order.push("switch_in");
          return "declined";
        },
        askStarterKey: async () => {
          order.push("starter");
          return "1";
        },
        reportStarterEvent: () => {},
      });
      await saveJwt(credentialsPath, "valid-jwt", { issuer: stub.url });

      const code = await run(deps, ["node", "free-pi-cli"]);
      expect(code).toBe(0);
      expect(launches).toHaveLength(1);
      expect(order).toEqual(["switch_in"]);
    } finally {
      stub.stop();
    }
  });

  test("multi-experiment collision: --new suppresses resume_on_launch, switch_in, and starter", async () => {
    const stub = startStartupStub({
      experiments: {
        [RESUME_ON_LAUNCH_EXPERIMENT]: { variant: "treatment", recent_hours: 48 },
        [SWITCH_IN_EXPERIMENT]: { variant: "treatment" },
        [STARTER_EXPERIMENT]: { variant: "treatment" },
      },
    });
    try {
      const prompted: string[] = [];
      const { deps, credentialsPath, launches } = makeDeps(stub.url, {
        findLatestSession: async () => ({ id: "prev-1", modified: new Date(), firstMessage: "hello" }),
        promptResume: async () => {
          prompted.push("resume");
          return true;
        },
        prepareSwitchIn: async () => {
          prompted.push("switch_in");
          return "handoff";
        },
        askStarterKey: async () => {
          prompted.push("starter");
          return "1";
        },
      });
      await saveJwt(credentialsPath, "valid-jwt", { issuer: stub.url });

      const code = await run(deps, ["node", "free-pi-cli", "--new"]);
      expect(code).toBe(0);
      expect(launches).toHaveLength(1);
      expect(launches[0]!.session).toBeUndefined();
      expect(prompted).toEqual([]);
    } finally {
      stub.stop();
    }
  });

  test("non-interactive run with expired credentials exits 1 with terminal notice without prompting", async () => {
    const stub = startStartupStub({ meStatus: 401 });
    try {
      let prompted = false;
      const { deps, credentialsPath, logs, launches } = makeDeps(stub.url, {
        stdinIsTTY: false,
        promptConsent: async () => {
          prompted = true;
          return false;
        },
        promptGuestSignin: async () => {
          prompted = true;
          return "guest";
        },
      });
      await saveJwt(credentialsPath, "expired-jwt", { issuer: stub.url });

      const code = await run(deps, ["node", "free-pi-cli"]);
      expect(code).toBe(1);
      expect(prompted).toBe(false);
      expect(launches).toHaveLength(0);
      expect(logs).toContain(SIGNIN_NEEDS_TERMINAL_LINE);
    } finally {
      stub.stop();
    }
  });

  test("non-interactive returning user skips returning-guest sign-in, resume, switch_in, starter, and tips", async () => {
    const stub = startStartupStub({
      guest: true,
      experiments: {
        [RESUME_ON_LAUNCH_EXPERIMENT]: { variant: "treatment", recent_hours: 48 },
        [SWITCH_IN_EXPERIMENT]: { variant: "treatment" },
        [STARTER_EXPERIMENT]: { variant: "treatment" },
      },
    });
    try {
      const calls: string[] = [];
      const { deps, credentialsPath, launches } = makeDeps(stub.url, {
        stdinIsTTY: false,
        promptGuestSignin: async () => {
          calls.push("guest_signin");
          return "guest";
        },
        promptResume: async () => {
          calls.push("resume");
          return false;
        },
        prepareSwitchIn: async () => {
          calls.push("switch_in");
          return "declined";
        },
        askStarterKey: async () => {
          calls.push("starter");
          return "1";
        },
        startupTip: () => {
          calls.push("tip");
          return "a tip";
        },
      });
      await saveJwt(credentialsPath, "guest-jwt", { issuer: stub.url });

      const code = await run(deps, ["node", "free-pi-cli"]);
      expect(code).toBe(0);
      expect(launches).toHaveLength(1);
      expect(calls).toEqual([]);
    } finally {
      stub.stop();
    }
  });

  test("startupNotes aggregates notice, tip, and importHint in exact order into launchPi", async () => {
    const stub = startStartupStub({ notice: "Server maintenance at 02:00 UTC." });
    try {
      const { deps, credentialsPath, launches } = makeDeps(stub.url, {
        findLatestSession: async () => undefined,
        importHint: async () => "Tip: run /import to continue your Claude Code session.",
        startupTip: () => "Tip: use /model to switch models.",
      });
      await saveJwt(credentialsPath, "valid-jwt", { issuer: stub.url });

      const code = await run(deps, ["node", "free-pi-cli"]);
      expect(code).toBe(0);
      expect(launches).toHaveLength(1);
      expect(launches[0]!.startupNotes).toEqual([
        "Server maintenance at 02:00 UTC.",
        "Tip: use /model to switch models.",
        "Tip: run /import to continue your Claude Code session.",
      ]);
    } finally {
      stub.stop();
    }
  });

  test("--redeem + aborting at promptResume flushes redemption note before 'Aborted.' and exits 1", async () => {
    const stub = startStartupStub({
      experiments: {
        [RESUME_ON_LAUNCH_EXPERIMENT]: { variant: "treatment", recent_hours: 48 },
      },
    });
    try {
      const { deps, credentialsPath, logs, launches } = makeDeps(stub.url, {
        findLatestSession: async () => ({ id: "prev-1", modified: new Date(), firstMessage: "hi" }),
        promptResume: async () => "aborted",
        reportResumeExposure: () => {},
      });
      await saveJwt(credentialsPath, "valid-jwt", { issuer: stub.url });

      const code = await run(deps, ["node", "free-pi-cli", "--redeem", "FREEPI-TEST"]);
      expect(code).toBe(1);
      expect(launches).toHaveLength(0);
      const abortIdx = logs.indexOf("Aborted.");
      const redeemIdx = logs.findIndex((l) => l.includes("5,000"));
      expect(redeemIdx).toBeGreaterThanOrEqual(0);
      expect(abortIdx).toBeGreaterThan(redeemIdx);
    } finally {
      stub.stop();
    }
  });

  test("--import combined with --continue ignores import and queues a startupNote", async () => {
    const stub = startStartupStub();
    try {
      let importCalled = false;
      const { deps, credentialsPath, launches } = makeDeps(stub.url, {
        findLatestSession: async () => ({ id: "prev-1", modified: new Date(), firstMessage: "hi" }),
        prepareImport: async () => {
          importCalled = true;
          return "handoff";
        },
      });
      await saveJwt(credentialsPath, "valid-jwt", { issuer: stub.url });

      const code = await run(deps, ["node", "free-pi-cli", "--import", "claude", "--continue"]);
      expect(code).toBe(0);
      expect(importCalled).toBe(false);
      expect(launches).toHaveLength(1);
      expect(launches[0]!.session).toBe("prev-1");
      expect(launches[0]!.startupNotes).toContain(
        "--import starts a new session, so it is ignored together with --session or --continue.",
      );
    } finally {
      stub.stop();
    }
  });

  test("--model with unknown id still launches and queues a non-fatal warning in startupNotes", async () => {
    const stub = startStartupStub();
    try {
      const { deps, credentialsPath, launches } = makeDeps(stub.url);
      await saveJwt(credentialsPath, "valid-jwt", { issuer: stub.url });

      const code = await run(deps, ["node", "free-pi-cli", "--model", "nonexistent-model"]);
      expect(code).toBe(0);
      expect(launches).toHaveLength(1);
      expect((launches[0]!.startupNotes ?? []).some((n) => n.includes("nonexistent-model"))).toBe(true);
    } finally {
      stub.stop();
    }
  });

  test("--model with a served id starts this launch on it and saves nothing for the next one", async () => {
    const stub = startStartupStub();
    try {
      const { deps, credentialsPath, launches } = makeDeps(stub.url);
      await saveJwt(credentialsPath, "valid-jwt", { issuer: stub.url });
      expect(await run(deps, ["node", "free-pi-cli", "--model", "deepseek-v4-flash"])).toBe(0);
      expect(await run(deps, ["node", "free-pi-cli"])).toBe(0);
      expect(launches.map((l) => l.startModel)).toEqual([{ provider: "free-pi", model: "deepseek-v4-flash" }, undefined]);
    } finally {
      stub.stop();
    }
  });

  test("pending startup update offer defers starter menu so accepting the update does not drop or consume it", async () => {
    const stub = startStartupStub({
      latest: "99.0.0",
      experiments: {
        [STARTER_EXPERIMENT]: { variant: "treatment" },
      },
    });
    try {
      let starterAsked = false;
      const relaunchedTo: Array<string | undefined> = [];
      const { deps, credentialsPath, launches } = makeDeps(stub.url, {
        findLatestSession: async () => undefined,
        startBackgroundSelfUpdate: async () => "skipped",
        maybeSelfUpdate: async () => "updated-exit",
        relaunchLatest: async (target) => {
          relaunchedTo.push(target);
          return 0;
        },
        askStarterKey: async () => {
          starterAsked = true;
          return "1";
        },
        reportStarterEvent: () => {},
        launchPi: async (opts) => {
          launches.push(opts);
          opts.updateOffer?.onShown?.();
          opts.updateOffer?.onAccept();
          return undefined;
        },
      });
      await saveJwt(credentialsPath, "valid-jwt", { issuer: stub.url });

      const code = await run(deps, ["node", "free-pi-cli"]);
      expect(code).toBe(0);
      expect(launches).toHaveLength(1);
      expect(launches[0]!.updateOffer?.latest).toBe("99.0.0");
      expect(launches[0]!.initialMessage).toBeUndefined();
      expect(starterAsked).toBe(false);
      expect(starterShownBefore(deps.agentDir)).toBe(false);
      expect(relaunchedTo).toEqual(["99.0.0"]);
    } finally {
      stub.stop();
    }
  });

  test("invalid --ref on first run exits 1 cleanly before launchPi", async () => {
    const stub = startStartupStub();
    try {
      const { deps, logs, launches } = makeDeps(stub.url);
      const code = await run(deps, ["node", "free-pi-cli", "--ref", "!!"]);
      expect(code).toBe(1);
      expect(launches).toHaveLength(0);
      expect(logs).toContain("Invalid --ref value");
    } finally {
      stub.stop();
    }
  });
});
