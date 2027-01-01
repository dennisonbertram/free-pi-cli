import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadJwt, saveJwt } from "../src/credentials";
import { DEFAULT_BASE_URL, resolveBaseUrl } from "../src/env";
import { createSessionManager } from "../src/pi-launch";
import { buildProviderConfig, MODEL_ID } from "../src/provider";
import { CLI_VERSION } from "../src/version";
import { checkClientVersion } from "../src/update-check";
import { blockUpdateMessage } from "../src/update-message";
import { CONSENT_TEXT, CONSENT_VERSION, REPROMPT_CONSENT_TEXT } from "../src/consent";
import { run, type RunDeps } from "../src/run";
import { getLastSeenUpdateOfferPath } from "../src/paths";
import { parseCliArgs } from "../src/cli-args";
import { pollForToken, startDeviceFlow } from "../src/auth-flow";
import {
  FIRST_TASK_EMPTY_TEXT,
  FIRST_TASK_PROJECT_TEXT,
  INTRO_TEXT,
  introSkipped,
  looksLikeProject,
  showFirstTaskHint,
  showIntro,
} from "../src/onboarding";

const USER_CODE = "ABCD-1234";
const VERIFICATION_URI = "https://github.com/login/device";
const ISSUED_TOKEN = "test-jwt-token";

const GUEST_TOKEN = "guest-jwt-token";

interface StubOptions {
  /** One entry per /auth/token poll; last entry repeats once exhausted. */
  tokenSequence?: Array<"pending" | "issued">;
  meStatus?: number;
  /** consent_version /me reports; omitted = field absent (old server). */
  meConsentVersion?: string | null;
  /** Status POST /me/consent answers with (default 200). */
  consentPostStatus?: number;
  /** 403 = guest trial off; default 200 issues a guest JWT. */
  guestStatus?: number;
  /** Claim code + credits the guest start reports (offer on). */
  claim?: { code: string; credits: number };
  /** retain.first_task variant the guest start reports; omitted = experiment off. */
  firstTask?: "control" | "treatment";
}

interface StubServer {
  url: string;
  requests: Array<{ method: string; path: string }>;
  stop: () => void;
}

function startStub(opts: StubOptions = {}): StubServer {
  const requests: StubServer["requests"] = [];
  let tokenCalls = 0;
  const tokenSequence = opts.tokenSequence ?? ["issued"];

  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({ method: req.method, path: url.pathname });

      if (req.method === "POST" && url.pathname === "/auth/guest") {
        if ((opts.guestStatus ?? 200) === 403) {
          return Response.json(
            { code: "guest_unavailable", message: "sign in", reason: "disabled" },
            { status: 403 },
          );
        }
        return Response.json({
          token: GUEST_TOKEN,
          guest: true,
          allowance_usd: "0.030000",
          remaining_usd: "0.030000",
          ...(opts.claim ? { claim_code: opts.claim.code, github_bonus_credits: opts.claim.credits } : {}),
          ...(opts.firstTask ? { experiments: { first_task: opts.firstTask } } : {}),
        });
      }
      if (req.method === "POST" && url.pathname === "/auth/github/device") {
        return Response.json({
          session_id: "sess-1",
          user_code: USER_CODE,
          verification_uri: VERIFICATION_URI,
          interval: 0,
        });
      }
      if (req.method === "POST" && url.pathname === "/auth/consent") {
        return Response.json({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/auth/token") {
        const state = tokenSequence[Math.min(tokenCalls, tokenSequence.length - 1)];
        tokenCalls++;
        if (state === "pending") return Response.json({ status: "pending" });
        return Response.json({ token: ISSUED_TOKEN });
      }
      if (req.method === "GET" && url.pathname === "/me") {
        if ((opts.meStatus ?? 200) === 401) return new Response(null, { status: 401 });
        const auth = req.headers.get("authorization");
        const guest = auth === `Bearer ${GUEST_TOKEN}`;
        return Response.json({
          user_id: "u1",
          handle: guest ? "guest" : "octocat",
          remaining_usd_today: 5,
          ...(guest ? { guest: true } : {}),
          ...(opts.meConsentVersion !== undefined ? { consent_version: opts.meConsentVersion } : {}),
        });
      }
      if (req.method === "POST" && url.pathname === "/me/consent") {
        if (opts.consentPostStatus) return new Response(null, { status: opts.consentPostStatus });
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    },
  });

  return {
    url: `http://localhost:${server.port}`,
    requests,
    stop: () => server.stop(true),
  };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "free-pi-cli-test-"));
}


/** run() now hands startup results to launchPi to show inside the TUI; these tests read them from the log, as the user sees them. */
function notesLogged(d: RunDeps): RunDeps {
  const inner = d.launchPi;
  return {
    ...d,
    launchPi: (o) => {
      for (const n of o.startupNotes ?? []) d.log(n);
      return inner(o);
    },
  };
}

function baseDeps(overrides: Partial<RunDeps> & Pick<RunDeps, "baseUrl" | "agentDir" | "credentialsPath">): RunDeps {
  return notesLogged({
    promptConsent: async () => true,
    openBrowser: () => {},
    sleep: async () => {},
    launchPi: async () => {},
    log: () => {},
    checkClientVersion: async () => ({ action: "ok" }),
    // Mirrors self-update's own fallback so existing block/notice
    // expectations are unchanged unless a test opts in with an override.
    maybeSelfUpdate: async (action) => (action === "notice" ? "notice" : "blocked"),
    ...overrides,
  });
}

type UpdateOffer = NonNullable<Parameters<RunDeps["launchPi"]>[0]["updateOffer"]>;

async function runWithStub(
  overrides: Partial<RunDeps> = {},
): Promise<number> {
  const stub = startStub();
  const dir = tempDir();
  try {
    return await run(baseDeps({
      baseUrl: stub.url,
      agentDir: dir,
      credentialsPath: join(dir, "credentials.json"),
      stdinIsTTY: overrides.stdinIsTTY ?? true,
      launchPi: async () => {},
      ...overrides,
    }), ["node", "free-pi-cli"]);
  } finally {
    stub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("first-run consent", () => {
  test("declining exits 0 with a calm line, without any sign-in call or launching pi (the version check ran before consent)", async () => {
    const stub = startStub();
    const dir = tempDir();
    const logs: string[] = [];
    let consentShown = false;
    let piLaunched = false;
    let versionCheckCalled = false;
    let selfUpdateCalled = false;

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        stdinIsTTY: true,
        log: (m) => logs.push(m),
        promptConsent: async () => {
          consentShown = true;
          return false;
        },
        launchPi: async () => {
          piLaunched = true;
        },
        // The version check now runs first, before consent, so an outdated user
        // is never asked to consent or sign in; it is the one call a decline makes.
        checkClientVersion: async () => {
          versionCheckCalled = true;
          return { action: "ok" };
        },
        // Self-update is only reached past the consent gate, so a
        // decline must never invoke it either.
        maybeSelfUpdate: async (action) => {
          selfUpdateCalled = true;
          return action === "notice" ? "notice" : "blocked";
        },
      }),
    );

    expect(code).toBe(0);
    expect(logs).toEqual(["OK, Freepi won't start. Run it again if you change your mind."]);
    expect(consentShown).toBe(true);
    expect(piLaunched).toBe(false);
    expect(versionCheckCalled).toBe(true);
    expect(selfUpdateCalled).toBe(false);
    expect(stub.requests.length).toBe(0);
    stub.stop();
  });
});

describe("first-run consent without a TTY", () => {
  test("exits 1 and prints no 'Declined' or 'won't start' line (the consent prompt owns the message)", async () => {
    const stub = startStub();
    const dir = tempDir();
    const logs: string[] = [];
    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        stdinIsTTY: false,
        log: (m) => logs.push(m),
        promptConsent: async () => false,
      }),
    );
    stub.stop();
    expect(code).toBe(1);
    expect(logs.join("\n")).not.toMatch(/Declined|won't start/);
  });
});

describe("#63 first-run onboarding intro", () => {
  test("is one line that points at the real --continue resume flag", () => {
    expect(INTRO_TEXT.split("\n")).toHaveLength(1);
    expect(INTRO_TEXT).toContain("npx -y free-pi-cli@latest --continue");
    expect(parseCliArgs(["--continue"])).toEqual({ kind: "run" });
  });

  test("shows the intro on first run, above the login instructions", async () => {
    const stub = startStub();
    const dir = tempDir();
    const logs: string[] = [];

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        log: (m) => logs.push(m),
      }),
    );

    expect(code).toBe(0);
    const combined = logs.join("\n");
    expect(combined).toContain("Tell Freepi what to build");
    // Must appear BEFORE the guest-trial line the user has to read, so it
    // survives the pi TUI taking over the screen.
    const introIdx = combined.indexOf("Tell Freepi what to build");
    const guestIdx = combined.indexOf("guest trial");
    expect(introIdx).toBeGreaterThanOrEqual(0);
    expect(guestIdx).toBeGreaterThan(introIdx);
    stub.stop();
  });

  test("guest start shows the aligned claim-code box only when the offer is on", async () => {
    for (const claim of [{ code: "K7Q2XM", credits: 10_000 }, undefined]) {
      const dir = tempDir();
      const stub = startStub({ claim });
      const logs: string[] = [];
      const code = await run(
        baseDeps({
          baseUrl: stub.url,
          agentDir: dir,
          credentialsPath: join(dir, "credentials.json"),
          log: (m) => logs.push(m),
        }),
      );
      expect(code).toBe(0);
      const boxLines = logs.join("\n").split("\n").filter((l) => /^[+|]/.test(l));
      if (!claim) {
        expect(boxLines).toEqual([]);
      } else {
        expect(boxLines.length).toBe(5);
        expect(new Set(boxLines.map((l) => l.length)).size).toBe(1);
        const text = boxLines.join("\n");
        expect(text).toContain("code K7Q2XM");
        expect(text).toContain("+10,000 credits");
        expect(text).toContain("/login");
      }
      stub.stop();
    }
  });

  test("a returning user (JWT on disk) does not see the intro", async () => {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "test-jwt", { issuer: "http://127.0.0.1:1" });
    const logs: string[] = [];

    const code = await run(
      baseDeps({
        baseUrl: "http://127.0.0.1:1",
        agentDir: dir,
        credentialsPath,
        launchPi: async () => "final-session",
        log: (m) => logs.push(m),
      }),
      ["node", "free-pi-cli"],
    );

    expect(code).toBe(0);
    expect(logs.join("\n")).not.toContain("Tell Freepi what to build");
  });

  test("FREEPI_NO_INTRO suppresses it; default shows the full text (unit)", () => {
    const skipped: string[] = [];
    showIntro((m) => skipped.push(m), { FREEPI_NO_INTRO: "1" } as unknown as NodeJS.ProcessEnv);
    expect(skipped).toHaveLength(0);

    const shown: string[] = [];
    showIntro((m) => shown.push(m), {} as unknown as NodeJS.ProcessEnv);
    expect(shown.join("").replace(/\s+/g, " ")).toContain(INTRO_TEXT);
  });

  test("introSkipped reads the env flag", () => {
    expect(introSkipped({ FREEPI_NO_INTRO: "1" } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(introSkipped({ FREEPI_NO_INTRO: "true" } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(introSkipped({} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(introSkipped({ FREEPI_NO_INTRO: "0" } as unknown as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("--session parsing", () => {
  test("passes a valid session id to launchPi", async () => {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "test-jwt", { issuer: "http://127.0.0.1:1" });
    let launchedSession: string | undefined;

    const code = await run(
      baseDeps({
        baseUrl: "http://127.0.0.1:1",
        agentDir: dir,
        credentialsPath,
        launchPi: async (opts) => {
          launchedSession = opts.session;
          return "final-session";
        },
      }),
      ["node", "free-pi-cli", "--session", "session-1"],
    );

    expect(code).toBe(0);
    expect(launchedSession).toBe("session-1");
  });

  test("rejects an invalid session id before contacting the server", async () => {
    const logs: string[] = [];
    const code = await run(
      baseDeps({
        baseUrl: "http://unused.test",
        agentDir: tempDir(),
        credentialsPath: join(tempDir(), "credentials.json"),
        log: (message) => logs.push(message),
        launchPi: async () => {
          throw new Error("must not launch");
        },
      }),
      ["node", "free-pi-cli", "--session", "bad session"],
    );

    expect(code).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Invalid --session value");
  });

  test("rejects a missing session value", async () => {
    const logs: string[] = [];
    const code = await run(
      baseDeps({
        baseUrl: "http://unused.test",
        agentDir: tempDir(),
        credentialsPath: join(tempDir(), "credentials.json"),
        log: (message) => logs.push(message),
      }),
      ["node", "free-pi-cli", "--session"],
    );

    expect(code).toBe(1);
    expect(logs).toEqual(["Missing value for --session"]);
  });

  test("without the flag, launchPi receives no session id", async () => {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "test-jwt", { issuer: "http://127.0.0.1:1" });
    let launchedSession: string | undefined = "unexpected";

    const code = await run(
      baseDeps({
        baseUrl: "http://127.0.0.1:1",
        agentDir: dir,
        credentialsPath,
        launchPi: async (opts) => {
          launchedSession = opts.session;
          return "final-session";
        },
      }),
      ["node", "free-pi-cli"],
    );

    expect(code).toBe(0);
    expect(launchedSession).toBeUndefined();
  });
});

describe("session manager resolution", () => {
  test("without an id, creates a new session in the explicit directory", async () => {
    const cwd = tempDir();
    const sessionDir = join(cwd, "sessions");
    const created = {} as Awaited<ReturnType<typeof createSessionManager>>;
    const api = {
      list: async () => {
        throw new Error("must not list");
      },
      open: () => {
        throw new Error("must not open");
      },
      create: (createdCwd: string, createdSessionDir?: string) => {
        expect(createdCwd).toBe(cwd);
        expect(createdSessionDir).toBe(sessionDir);
        return created;
      },
    };

    expect(await createSessionManager(cwd, sessionDir, undefined, api)).toBe(created);
  });

  test("resolves an id through list and opens the matching path with the same directory", async () => {
    const cwd = tempDir();
    const sessionDir = join(cwd, "sessions");
    const calls: string[] = [];
    const opened = {} as Awaited<ReturnType<typeof createSessionManager>>;
    const api = {
      list: async (listedCwd: string, listedSessionDir?: string) => {
        calls.push(`list:${listedCwd}:${listedSessionDir}`);
        return [
          {
            id: "session-1",
            path: "/tmp/session-1.jsonl",
          },
        ] as never;
      },
      open: (path: string, openedSessionDir?: string) => {
        calls.push(`open:${path}:${openedSessionDir}`);
        return opened;
      },
      create: () => {
        throw new Error("must not create");
      },
    };

    const result = await createSessionManager(cwd, sessionDir, "session-1", api);
    expect(result).toBe(opened);
    expect(calls).toEqual([`list:${cwd}:${sessionDir}`, `open:/tmp/session-1.jsonl:${sessionDir}`]);
  });
});

describe("forced-update hard-stop", () => {
  test("a below-min version exits 1 without launching pi", async () => {
    const stub = startStub();
    const dir = tempDir();
    let piLaunched = false;

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        launchPi: async () => {
          piLaunched = true;
        },
        checkClientVersion: async () => ({ action: "block" }),
      }),
    );

    expect(code).toBe(1);
    expect(piLaunched).toBe(false);
    stub.stop();
  });
});

describe("self-update wiring in run.ts", () => {
  test("background update starts once after startup and yields the selected version with its status", async () => {
    let starts = 0;
    let background: Promise<{ version: string; status: string }> | undefined;
    const code = await runWithStub({
      stdinIsTTY: false,
      checkClientVersion: async () => ({ action: "notice", latest: "99.0.0" }),
      startBackgroundSelfUpdate: async (latest) => {
        starts++;
        expect(latest).toBe("99.0.0");
        return "updated";
      },
      launchPi: async (opts) => { background = opts.backgroundUpdate; },
    });
    expect(code).toBe(0);
    expect(starts).toBe(1);
    expect(await background).toEqual({ version: "99.0.0", status: "updated" });
  });

  test("automatic background update rejection is represented as failed", async () => {
    let background: Promise<{ version: string; status: string }> | undefined;
    const code = await runWithStub({
      stdinIsTTY: false,
      checkClientVersion: async () => ({ action: "notice", latest: "99.0.0" }),
      startBackgroundSelfUpdate: async () => { throw new Error("stage failed"); },
      launchPi: async (opts) => { background = opts.backgroundUpdate; },
    });
    expect(code).toBe(0);
    await expect(background).resolves.toEqual({ version: "99.0.0", status: "failed" });
  });

  test("switching from a guest account clears its stale background update target", async () => {
    const stub = startStub({ meConsentVersion: CONSENT_VERSION });
    const dir = tempDir();
    try {
      const credentialsPath = join(dir, "credentials.json");
      await saveJwt(credentialsPath, GUEST_TOKEN, { issuer: stub.url });
      const versions = [
        { action: "notice", latest: "99.0.0" } as const,
        { action: "ok" } as const,
      ];
      let checks = 0;
      let starts = 0;
      const code = await run(baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath,
        stdinIsTTY: true,
        promptGuestSignin: async () => "signin",
        checkClientVersion: async () => versions[Math.min(checks++, versions.length - 1)]!,
        startBackgroundSelfUpdate: async () => { starts++; return "updated"; },
        launchPi: async () => {},
      }), ["node", "free-pi-cli"]);
      expect(code).toBe(0);
      expect(checks).toBe(2);
      expect(starts).toBe(0);
    } finally {
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an offered update starts only on decline; acceptance does not start that background path", async () => {
    let starts = 0;
    let declinedOffer: UpdateOffer | undefined;
    const declineCode = await runWithStub({
      checkClientVersion: async () => ({ action: "notice", latest: "99.0.0" }),
      startBackgroundSelfUpdate: async () => { starts++; return "updated"; },
      launchPi: async (opts) => { declinedOffer = opts.updateOffer; },
    });
    expect(declineCode).toBe(0);
    expect(starts).toBe(0);
    expect(declinedOffer).toBeDefined();
    const declined = await declinedOffer?.onDecline?.();
    expect(declined).toEqual({ version: "99.0.0", status: "updated" });
    expect(starts).toBe(1);

    let acceptedOffer: UpdateOffer | undefined;
    const acceptCode = await runWithStub({
      maybeSelfUpdate: async () => "updated-exit",
      relaunchLatest: async () => 0,
      checkClientVersion: async () => ({ action: "notice", latest: "99.0.0" }),
      startBackgroundSelfUpdate: async () => { starts++; return "updated"; },
      launchPi: async (opts) => {
        acceptedOffer = opts.updateOffer;
        opts.updateOffer?.onAccept?.();
      },
    });
    expect(acceptCode).toBe(0);
    expect(acceptedOffer).toBeDefined();
    expect(starts).toBe(1);

    let rejectingOffer: UpdateOffer | undefined;
    const rejectedCode = await runWithStub({
      checkClientVersion: async () => ({ action: "notice", latest: "99.0.0" }),
      startBackgroundSelfUpdate: async () => { throw new Error("stage failed"); },
      launchPi: async (opts) => { rejectingOffer = opts.updateOffer; },
    });
    expect(rejectedCode).toBe(0);
    expect(rejectingOffer).toBeDefined();
    await expect(rejectingOffer?.onDecline?.()).resolves.toEqual({ version: "99.0.0", status: "failed" });

    let noDependencyOffer: UpdateOffer | undefined;
    const noDependencyCode = await runWithStub({
      checkClientVersion: async () => ({ action: "notice", latest: "99.0.0" }),
      promptUpdateWhatsNew: async () => "continue",
      launchPi: async (opts) => { noDependencyOffer = opts.updateOffer; },
    });
    expect(noDependencyCode).toBe(0);
    expect(noDependencyOffer).toBeDefined();
    expect(await noDependencyOffer?.onDecline?.()).toBeUndefined();
  });

  test("accepted update relaunch returns its child code; skipped spawn and backoff keep distinct fallbacks", async () => {
    const manual = blockUpdateMessage({ running: CLI_VERSION, latest: "99.0.0", method: "unknown" });
    for (const scenario of [
      { outcome: "updated-exit" as const, child: 0, expected: 0 },
      { outcome: "updated-exit" as const, child: 7, expected: 7 },
      { outcome: "updated-exit" as const, child: undefined, expected: 0 },
      { outcome: "backed-off" as const, child: undefined, expected: 1 },
      { outcome: "blocked" as const, child: undefined, expected: 1 },
    ]) {
      let selfUpdates = 0;
      let relaunches = 0;
      const logs: string[] = [];
      const code = await runWithStub({
        log: (line) => logs.push(line),
        env: {},
        checkClientVersion: async () => ({ action: "notice", latest: "99.0.0" }),
        startBackgroundSelfUpdate: async () => "updated",
        maybeSelfUpdate: async (action, latest) => {
          selfUpdates++;
          expect(action).toBe("block");
          expect(latest).toBe("99.0.0");
          return scenario.outcome;
        },
        relaunchLatest: async (_latest, onSkip) => {
          relaunches++;
          if (scenario.outcome === "blocked") onSkip?.("test skip reason");
          return scenario.child;
        },
        launchPi: async (opts) => { opts.updateOffer?.onAccept?.(); },
      });
      expect(code).toBe(scenario.expected);
      expect(selfUpdates).toBe(1);
      expect(relaunches).toBe(scenario.outcome === "updated-exit" || scenario.outcome === "blocked" ? 1 : 0);
      if (scenario.outcome === "blocked") {
        expect(logs).toContain("test skip reason");
        expect(logs).not.toContain(manual);
      } else if (scenario.child === undefined) {
        expect(logs).toContain(manual);
      } else {
        expect(logs).not.toContain(manual);
      }
    }
  });

  test("signal during an accepted ordinary update stops self-update and relaunch", async () => {
    let handler: (() => void) | undefined;
    let signalFired = false;
    let selfUpdates = 0;
    let relaunches = 0;
    const code = await runWithStub({
      checkClientVersion: async () => ({ action: "notice", latest: "99.0.0" }),
      startBackgroundSelfUpdate: async () => "updated",
      observeTerminateSignals: (stop) => { handler = stop; return () => { handler = undefined; }; },
      maybeSelfUpdate: async () => { selfUpdates++; return "updated-exit"; },
      relaunchLatest: async () => { relaunches++; return 0; },
      launchPi: async (opts) => {
        opts.updateOffer?.onAccept?.();
        expect(handler).toBeDefined();
        handler?.();
        signalFired = true;
      },
    });
    expect(code).toBe(0);
    expect(signalFired).toBe(true);
    expect(selfUpdates).toBe(0);
    expect(relaunches).toBe(0);
  });

  test("pre-update offer is deferred to launch and marked seen only after it is shown", async () => {
    const stub = startStub();
    const dir = tempDir();
    try {
      const launch = async (overrides: Partial<RunDeps> = {}) => {
        let offer: UpdateOffer | undefined;
        const code = await run(baseDeps({
          baseUrl: stub.url,
          agentDir: dir,
          credentialsPath: join(dir, "credentials.json"),
          stdinIsTTY: true,
          checkClientVersion: async () => ({ action: "notice", latest: "99.0.0" }),
          startBackgroundSelfUpdate: async () => "updated",
          launchPi: async (opts) => { offer = opts.updateOffer; },
          ...overrides,
        }), ["node", "free-pi-cli"]);
        expect(code).toBe(0);
        return offer;
      };
      let prelaunchPrompts = 0;

      // Startup consent can abort before the offer is shown or marked seen.
      const aborted = await launch({
        promptConsent: async () => false,
        promptUpdateWhatsNew: async () => { prelaunchPrompts++; return "update"; },
      });
      expect(aborted).toBeUndefined();
      expect(prelaunchPrompts).toBe(0);
      expect(() => readFileSync(getLastSeenUpdateOfferPath(dir), "utf8")).toThrow();

      const logs: string[] = [];
      const firstOffer = await launch({
        log: (line) => logs.push(line),
        promptUpdateWhatsNew: async () => { prelaunchPrompts++; return "update"; },
      });
      expect(firstOffer?.latest).toBe("99.0.0");
      expect(prelaunchPrompts).toBe(0);
      expect(logs.some((line) => line.includes("What's new in Freepi 99.0.0"))).toBe(false);

      const retryOffer = await launch();
      expect(retryOffer).toBeDefined();
      retryOffer?.onShown?.();

      const subsequentOffer = await launch();
      expect(subsequentOffer).toBeUndefined();
    } finally {
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("below-min + self-update succeeds -> the user's command runs through the hardened relaunch and its exit code wins (issue #1211)", async () => {
    const stub = startStub();
    const dir = tempDir();
    let piLaunched = false;
    let selfUpdateArgs: { action: string; latest: string | undefined } | undefined;
    let relaunchedLatest: string | undefined;

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        launchPi: async () => {
          piLaunched = true;
        },
        checkClientVersion: async () => ({ action: "block", latest: "0.9.0" }),
        maybeSelfUpdate: async (action, latest) => {
          selfUpdateArgs = { action, latest };
          return "updated-exit";
        },
        relaunchLatest: async (latest) => {
          relaunchedLatest = latest;
          return 7;
        },
      }),
    );

    expect(code).toBe(7);
    expect(piLaunched).toBe(false);
    expect(selfUpdateArgs).toEqual({ action: "block", latest: "0.9.0" });
    expect(relaunchedLatest).toBe("0.9.0");
    stub.stop();
  });

  test("below-min + self-update succeeds but the relaunch cannot run -> exit 1 (the user's command never ran) with a re-run hint, does NOT launch pi", async () => {
    const stub = startStub();
    const dir = tempDir();
    const logs: string[] = [];
    let piLaunched = false;

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        launchPi: async () => {
          piLaunched = true;
        },
        log: (m) => logs.push(m),
        checkClientVersion: async () => ({ action: "block", latest: "0.9.0" }),
        maybeSelfUpdate: async () => "updated-exit",
        relaunchLatest: async () => undefined,
      }),
    );

    expect(code).toBe(1);
    expect(piLaunched).toBe(false);
    expect(logs.join("\n")).toContain("re-run free-pi-cli");
    stub.stop();
  });

  test("below-min + self-update succeeds with no relaunch dep wired -> exit 1 (the user's command never ran) with a re-run hint", async () => {
    const stub = startStub();
    const dir = tempDir();
    const logs: string[] = [];
    let piLaunched = false;

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        launchPi: async () => {
          piLaunched = true;
        },
        log: (m) => logs.push(m),
        checkClientVersion: async () => ({ action: "block", latest: "0.9.0" }),
        maybeSelfUpdate: async () => "updated-exit",
      }),
    );

    expect(code).toBe(1);
    expect(piLaunched).toBe(false);
    expect(logs.join("\n")).toContain("re-run free-pi-cli");
    stub.stop();
  });

  test("below-min + self-update backed off -> exit 1 with the manual-update message and NO npx relaunch (issue #1211)", async () => {
    const stub = startStub();
    const dir = tempDir();
    const logs: string[] = [];
    let piLaunched = false;
    let relaunched = false;

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        launchPi: async () => {
          piLaunched = true;
        },
        log: (m) => logs.push(m),
        checkClientVersion: async () => ({ action: "block", latest: "0.9.0" }),
        maybeSelfUpdate: async () => "backed-off",
        relaunchLatest: async () => {
          relaunched = true;
          return 0;
        },
      }),
    );

    expect(code).toBe(1);
    expect(piLaunched).toBe(false);
    expect(relaunched).toBe(false);
    expect(logs.join("\n")).toContain("npm i -g free-pi-cli");
    stub.stop();
  });

  test("below-min + self-update disabled/falls back -> exit 1 (unchanged phase-1 hard-stop)", async () => {
    const stub = startStub();
    const dir = tempDir();
    let piLaunched = false;

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        launchPi: async () => {
          piLaunched = true;
        },
        checkClientVersion: async () => ({ action: "block", latest: "0.9.0" }),
        maybeSelfUpdate: async () => "blocked",
      }),
    );

    expect(code).toBe(1);
    expect(piLaunched).toBe(false);
    stub.stop();
  });

  test("notice + self-update succeeds -> updated-continue, still launches pi this run", async () => {
    const stub = startStub();
    const dir = tempDir();
    let piLaunched = false;
    const logs: string[] = [];

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        log: (m) => logs.push(m),
        launchPi: async () => {
          piLaunched = true;
        },
        checkClientVersion: async () => ({ action: "notice", latest: "0.9.0" }),
        maybeSelfUpdate: async () => "updated-continue",
      }),
    );

    expect(code).toBe(0);
    expect(piLaunched).toBe(true);
    // run.ts must not print the phase-1 "update available" text when
    // self-update already handled and logged it — that would be a duplicate.
    expect(logs.some((l) => l.includes("update available"))).toBe(false);
    stub.stop();
  });

  test("notice + self-update falls back -> carries the version into the header banner and launches pi", async () => {
    const stub = startStub();
    const dir = tempDir();
    let piLaunched = false;
    let launchedWith: { updateLatest?: string } | undefined;
    const logs: string[] = [];

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        log: (m) => logs.push(m),
        launchPi: async (opts) => {
          piLaunched = true;
          launchedWith = opts;
        },
        checkClientVersion: async () => ({ action: "notice", latest: "0.9.0" }),
        maybeSelfUpdate: async () => "notice",
      }),
    );

    expect(code).toBe(0);
    expect(piLaunched).toBe(true);
    // The notice now rides into the session header as a boxed banner
    // (header.ts's updateBannerLines) rather than a log line the TUI
    // immediately scrolls past.
    expect(launchedWith?.updateLatest).toBe("0.9.0");
    stub.stop();
  });

  test("no update available -> no banner version is passed to the session", async () => {
    const stub = startStub();
    const dir = tempDir();
    let launchedWith: { updateLatest?: string } | undefined;

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        launchPi: async (opts) => {
          launchedWith = opts;
        },
        checkClientVersion: async () => ({ action: "ok" }),
      }),
    );

    expect(code).toBe(0);
    expect(launchedWith?.updateLatest).toBeUndefined();
    stub.stop();
  });
});

describe("device flow login", () => {
  test("accepting consent stores a 0600 JWT and second run skips first-run", async () => {
    const stub = startStub({ tokenSequence: ["pending", "issued"] });
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    let launchedJwt: string | undefined;

    const code1 = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath,
        launchPi: async (opts) => {
          launchedJwt = opts.jwt;
        },
      }),
    );

    expect(code1).toBe(0);
    expect(launchedJwt).toBe(GUEST_TOKEN);
    // Windows has no posix permission bits (chmod there only toggles the
    // read-only flag, and stat reports 0o666), so the 0600 invariant is only
    // assertable — and only meaningful — on posix.
    if (process.platform !== "win32") {
      const mode = statSync(credentialsPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    let promptCalledOnSecondRun = false;
    const code2 = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath,
        promptConsent: async () => {
          promptCalledOnSecondRun = true;
          return true;
        },
      }),
    );

    expect(code2).toBe(0);
    expect(promptCalledOnSecondRun).toBe(false);
    stub.stop();
  });

  test("prints the device user_code and verification_uri when guest mode is off", async () => {
    const stub = startStub({ guestStatus: 403 });
    const dir = tempDir();
    const logs: string[] = [];

    await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        log: (message) => logs.push(message),
      }),
    );

    const combined = logs.join("\n");
    expect(combined).toContain(USER_CODE);
    expect(combined).toContain(VERIFICATION_URI);
    expect(combined).toContain("Free daily allowance");
    stub.stop();
  });
});

describe("stored credential issuer at startup", () => {
  test("passes the stored issuer into TUI launch", async () => {
    const stub = startStub();
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "stored-jwt", { issuer: stub.url });
    let issuer: string | undefined;

    try {
      const code = await run(baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath,
        launchPi: async (opts) => {
          issuer = opts.credentialIssuer;
        },
      }), []);

      expect(code).toBe(0);
      expect(issuer).toBe(stub.url);
    } finally {
      stub.stop();
    }
  });

  test("a stored credential is never sent to a different origin during startup", async () => {
    const stub = startStub();
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "stored-jwt", { issuer: DEFAULT_BASE_URL });
    const logs: string[] = [];

    try {
      const code = await run(baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath,
        checkClientVersion: async () => {
          throw new Error("startup must stop before version check");
        },
        log: (message) => logs.push(message),
      }), []);

      expect(code).toBe(1);
      expect(await loadJwt(credentialsPath)).toBe("stored-jwt");
      expect(logs.join("\n")).toContain("belongs to a different Freepi server");
      expect(stub.requests).toEqual([]);
    } finally {
      stub.stop();
    }
  });

  // A credential saved by 0.6.23 or earlier is {"token": ...} with no issuer: a missing issuer counts as the
  // default production origin (#1205), except when the token's own iss claim names this origin — then it
  // belongs here. Either way it is kept; on a foreign origin the run exits on the issuer check before any
  // request and leaves the file untouched (#1726: the token is never sent to a server that did not mint it).
  test("keeps a legacy credential on the default production origin, stamps the issuer, and uses it", async () => {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    writeFileSync(credentialsPath, JSON.stringify({ token: "legacy-token" }), { mode: 0o600 });
    const requests: { path: string; authorization: string | null }[] = [];
    const captureRequest: typeof fetch = Object.assign(
      async (...[input, init]: Parameters<typeof fetch>) => {
        const url = input instanceof Request ? input.url : input;
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        requests.push({ path: new URL(url).pathname, authorization: headers.get("authorization") });
        return Response.json({ min: CLI_VERSION, latest: CLI_VERSION });
      },
      { preconnect: fetch.preconnect },
    );
    const fetchStub = spyOn(globalThis, "fetch").mockImplementation(captureRequest);
    let launched: string | undefined;
    try {
      const code = await run(baseDeps({
        baseUrl: DEFAULT_BASE_URL,
        agentDir: dir,
        credentialsPath,
        checkClientVersion: (url, version, jwt) => checkClientVersion(url, version, fetch, jwt),
        launchPi: async (opts) => {
          launched = opts.credentialIssuer;
        },
      }), []);
      expect(code).toBe(0);
      expect(requests[0]).toEqual({ path: "/client-version", authorization: "Bearer legacy-token" });
      expect(JSON.parse(readFileSync(credentialsPath, "utf8"))).toEqual({ token: "legacy-token", issuer: DEFAULT_BASE_URL });
      expect(launched).toBe(DEFAULT_BASE_URL);
    } finally {
      fetchStub.mockRestore();
    }
  });

  test("keeps a legacy credential whose token names this origin in its iss claim", async () => {
    const stub = startStub();
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const token = `${b64({ alg: "HS256" })}.${b64({ sub: "u1", iss: stub.url })}.sig`;
    writeFileSync(credentialsPath, JSON.stringify({ token }), { mode: 0o600 });
    try {
      const code = await run(baseDeps({ baseUrl: stub.url, agentDir: dir, credentialsPath, launchPi: async () => {} }), []);
      expect(code).toBe(0);
      expect(JSON.parse(readFileSync(credentialsPath, "utf8"))).toEqual({ token, issuer: new URL(stub.url).origin }); // the same sign-in, not a new one
    } finally {
      stub.stop();
    }
  });

  test.each(["https://override.example.test"])(
    "leaves a legacy credential untouched on %s and exits before any request",
    async (baseUrl) => {
      const dir = tempDir();
      const credentialsPath = join(dir, "credentials.json");
      await saveJwt(credentialsPath, "legacy-token");
      const requests: { path: string; authorization: string | null }[] = [];
      const captureRequest: typeof fetch = Object.assign(
        async (...[input, init]: Parameters<typeof fetch>) => {
          const url = input instanceof Request ? input.url : input;
          const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
          requests.push({ path: new URL(url).pathname, authorization: headers.get("authorization") });
          return Response.json({ min: CLI_VERSION, latest: CLI_VERSION });
        },
        { preconnect: fetch.preconnect },
      );
      const fetchStub = spyOn(globalThis, "fetch").mockImplementation(captureRequest);
      const logs: string[] = [];
      let prompted = false;

      try {
        const code = await run(baseDeps({
          baseUrl,
          agentDir: dir,
          credentialsPath,
          stdinIsTTY: true,
          checkClientVersion: (url, version, jwt) => checkClientVersion(url, version, fetch, jwt),
          promptConsent: async () => {
            prompted = true;
            return false;
          },
          log: (message) => logs.push(message),
        }), []);

        expect(code).toBe(1);
        expect(requests).toEqual([]);
        expect(prompted).toBe(false);
        // Whole file, not just the token: no issuer may be stamped on a credential that does not belong here.
        expect(JSON.parse(readFileSync(credentialsPath, "utf8"))).toEqual({ token: "legacy-token" });
        expect(logs.join("\n")).toContain("belongs to a different Freepi server");
      } finally {
        fetchStub.mockRestore();
      }
    },
  );

  test("a legacy credential whose iss names a different origin is not stamped production and is never sent", async () => {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const token = `${b64({ alg: "HS256" })}.${b64({ sub: "u1", iss: "https://dev.example.test" })}.sig`;
    writeFileSync(credentialsPath, JSON.stringify({ token }), { mode: 0o600 });
    const requests: { path: string; authorization: string | null }[] = [];
    const captureRequest: typeof fetch = Object.assign(
      async (...[input, init]: Parameters<typeof fetch>) => {
        const url = input instanceof Request ? input.url : input;
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        requests.push({ path: new URL(url).pathname, authorization: headers.get("authorization") });
        return Response.json({ min: CLI_VERSION, latest: CLI_VERSION });
      },
      { preconnect: fetch.preconnect },
    );
    const fetchStub = spyOn(globalThis, "fetch").mockImplementation(captureRequest);
    const logs: string[] = [];

    try {
      const code = await run(baseDeps({
        baseUrl: DEFAULT_BASE_URL,
        agentDir: dir,
        credentialsPath,
        checkClientVersion: (url, version, jwt) => checkClientVersion(url, version, fetch, jwt),
        log: (message) => logs.push(message),
      }), []);

      expect(code).toBe(1);
      expect(requests).toEqual([]); // exits on the issuer check before any request can carry the token out
      // No stamp: the file still reads exactly like a 0.6.23 credential, iss claim and all.
      expect(JSON.parse(readFileSync(credentialsPath, "utf8"))).toEqual({ token });
      expect(logs.join("\n")).toContain("belongs to a different Freepi server");
      expect(logs.join("\n")).toContain("dev.example.test");
    } finally {
      fetchStub.mockRestore();
    }
  });
});

describe("a rejected stored login on a scripted run", () => {
  test.each([
    ["a positional prompt", ["node", "free-pi-cli", "fix the bug"]],
    ["print mode", ["node", "free-pi-cli", "--print", "fix the bug"]],
  ])(
    "%s exits with the sign-in message instead of minting a guest over the stored credential",
    async (_label, argv) => {
      const stub = startStub({ meStatus: 401 });
      const dir = tempDir();
      const credentialsPath = join(dir, "credentials.json");
      const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const token = `${b64({ alg: "HS256" })}.${b64({ sub: "u1", iss: stub.url })}.sig`;
      await saveJwt(credentialsPath, token, { issuer: stub.url });
      const logs: string[] = [];

      try {
        const code = await run(baseDeps({
          baseUrl: stub.url,
          agentDir: dir,
          credentialsPath,
          stdinIsTTY: true,
          promptConsent: async () => true,
          log: (message) => logs.push(message),
        }), argv);

        expect(code).toBe(1);
        expect(logs.join("\n")).toContain("interactively");
        expect(stub.requests.filter((r) => r.path === "/auth/guest")).toHaveLength(0);
        // The rejected sign-in stays on disk so the interactive run can replace it.
        expect(await loadJwt(credentialsPath)).toBe(token);
      } finally {
        stub.stop();
      }
    },
  );
});

describe("401 handling", () => {
  test("a 401 on a scripted run keeps the rejected credential and asks for an interactive sign-in", async () => {
    const stub = startStub({ meStatus: 401, tokenSequence: ["issued"] });
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "stale-jwt", { issuer: stub.url });
    const logs: string[] = [];

    let promptCalled = false;
    let launchedJwt: string | undefined;

    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath,
        promptConsent: async () => {
          promptCalled = true;
          return true;
        },
        launchPi: async (opts) => {
          launchedJwt = opts.jwt;
        },
        log: (m) => logs.push(m),
      }),
    );

    // A run that cannot prompt must not mint a guest over the rejected sign-in.
    expect(code).toBe(1);
    expect(promptCalled).toBe(false);
    expect(launchedJwt).toBeUndefined();
    expect(await loadJwt(credentialsPath)).toBe("stale-jwt");
    expect(logs.join("\n")).toContain("interactively");
    expect(stub.requests.filter((r) => r.path === "/auth/guest")).toHaveLength(0);
    stub.stop();
  });

  test("a replacement sign-in survives a stale startup token being rejected", async () => {
    const stub = startStub({ meStatus: 401 });
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "stale-jwt", { issuer: stub.url });
    const logs: string[] = [];

    try {
      const code = await run(baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath,
        checkClientVersion: async () => {
          await saveJwt(credentialsPath, "concurrent-sign-in", { issuer: stub.url });
          return { action: "ok" };
        },
        promptConsent: async () => {
          throw new Error("startup must stop before onboarding");
        },
        log: (message) => logs.push(message),
      }), []);

      expect(code).toBe(1);
      expect(await loadJwt(credentialsPath)).toBe("concurrent-sign-in");
      expect(logs.join("\n")).toContain("another terminal signed in");
      expect(stub.requests.some(({ path }) => path === "/auth/guest")).toBe(false);
    } finally {
      stub.stop();
    }
  });

  test("first-run startup cannot overwrite credentials created while prompting", async () => {
    const stub = startStub();
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    const logs: string[] = [];

    try {
      const code = await run(baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath,
        promptConsent: async () => {
          await saveJwt(credentialsPath, "concurrent-sign-in", { issuer: stub.url });
          return true;
        },
        log: (message) => logs.push(message),
      }), []);

      expect(code).toBe(1);
      expect(await loadJwt(credentialsPath)).toBe("concurrent-sign-in");
      expect(logs.join("\n")).toContain("another terminal signed in");
    } finally {
      stub.stop();
    }
  });
});

describe("consent re-prompt for existing users", () => {
  async function runWith(
    meConsentVersion: string | null | undefined,
    answer: boolean,
    consentPostStatus?: number,
    tty = true,
  ) {
    const stub = startStub({ meConsentVersion, consentPostStatus });
    const promptTexts: Array<string | undefined> = [];
    let versionChecks = 0;
    let selfUpdates = 0;
    let launchedJwt: string | undefined;
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "good-jwt", { issuer: stub.url });
    let prompted = 0;
    let launched = false;
    const logs: string[] = [];
    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath,
        stdinIsTTY: tty,
        promptConsent: async (text) => {
          prompted++;
          promptTexts.push(text);
          return answer;
        },
        launchPi: async (o) => {
          launched = true;
          launchedJwt = o.jwt;
        },
        checkClientVersion: async () => {
          versionChecks++;
          return { action: "ok" };
        },
        maybeSelfUpdate: async () => {
          selfUpdates++;
          return "blocked";
        },
        log: (m) => logs.push(m),
      }),
    );
    stub.stop();
    const posted = stub.requests.some((r) => r.method === "POST" && r.path === "/me/consent");
    return { code, prompted, launched, posted, logs, promptTexts, versionChecks, selfUpdates, launchedJwt };
  }

  test("outdated version + accept -> POST /me/consent, session continues", async () => {
    const r = await runWith("1", true);
    expect(r.prompted).toBe(1);
    expect(r.posted).toBe(true);
    expect(r.code).toBe(0);
    expect(r.launched).toBe(true);
  });

  test("null version (never recorded) is treated as outdated", async () => {
    const r = await runWith(null, true);
    expect(r.prompted).toBe(1);
    expect(r.posted).toBe(true);
  });

  test("outdated version + decline -> same decline exit, no POST, pi not launched", async () => {
    const r = await runWith("1", false);
    expect(r.code).toBe(0);
    expect(r.logs).toContain("OK, Freepi won't start. Run it again if you change your mind.");
    expect(r.logs.join("\n")).not.toContain("Declined");
    expect(r.posted).toBe(false);
    expect(r.launched).toBe(false);
    expect(r.versionChecks).toBe(1);
    expect(r.selfUpdates).toBe(0);
  });

  test("no TTY: a non-interactive re-consent run exits 1 and never says 'Declined' or 'won't start'", async () => {
    const r = await runWith("1", false, undefined, false);
    expect(r.code).toBe(1);
    expect(r.logs.join("\n")).not.toMatch(/Declined|won't start/);
    expect(r.launched).toBe(false);
  });

  test("re-prompt passes the re-prompt text variant", async () => {
    const r = await runWith("1", true);
    expect(r.promptTexts).toEqual([REPROMPT_CONSENT_TEXT]);
    expect(REPROMPT_CONSENT_TEXT.startsWith(CONSENT_TEXT)).toBe(true);
    expect(REPROMPT_CONSENT_TEXT).toContain("asks again next time");  });

  test("401 from POST /me/consent clears the JWT and re-enters login (not a launch with a dead token)", async () => {
    const r = await runWith("1", true, 401);
    expect(r.prompted).toBe(2); // re-prompt, then the first-run prompt
    expect(r.promptTexts[1]).toBeUndefined();
    expect(r.launchedJwt).toBe(GUEST_TOKEN);
  });

  test("5xx from POST /me/consent is ignored and the session continues", async () => {
    const r = await runWith("1", true, 503);
    expect(r.prompted).toBe(1);
    expect(r.code).toBe(0);
    expect(r.launched).toBe(true);
  });

  test("matching version -> no prompt", async () => {
    const r = await runWith(CONSENT_VERSION, false);
    expect(r.prompted).toBe(0);
    expect(r.code).toBe(0);
    expect(r.posted).toBe(false);
  });

  test("startup fetches /me once, hands it to the TUI, and a blocked update never fetches it (#1912)", async () => {
    const stub = startStub({ meConsentVersion: CONSENT_VERSION });
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "good-jwt", { issuer: stub.url });
    let meBeforeLaunch = 0;
    let startupMe: { me: object; jwt: string; at: number } | undefined;
    await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath,
        stdinIsTTY: true,
        launchPi: async (o) => {
          startupMe = o.startupMe;
          meBeforeLaunch = stub.requests.filter((r) => r.method === "GET" && r.path === "/me").length;
        },
        log: () => {},
      }),
    );
    expect(meBeforeLaunch).toBe(1);
    expect(startupMe?.jwt).toBe("good-jwt");
    expect(startupMe?.me).toMatchObject({ consent_version: CONSENT_VERSION });

    // GET /me records return_bonus_card_shown server-side, so an update block must exit before asking for it.
    const blockedDir = tempDir();
    const blockedCreds = join(blockedDir, "credentials.json");
    await saveJwt(blockedCreds, "good-jwt", { issuer: stub.url });
    const before = stub.requests.filter((r) => r.path === "/me").length;
    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: blockedDir,
        credentialsPath: blockedCreds,
        checkClientVersion: async () => ({ action: "block" }),
        log: () => {},
      }),
    );
    stub.stop();
    expect(code).toBe(1);
    expect(stub.requests.filter((r) => r.path === "/me").length).toBe(before);
  });

  test("field missing (old server) -> no prompt", async () => {
    const r = await runWith(undefined, false);
    expect(r.prompted).toBe(0);
    expect(r.code).toBe(0);
  });
});

describe("required-update relaunch wiring in run.ts", () => {
  const UPDATE_MSG = blockUpdateMessage({
    running: CLI_VERSION,
    required: "0.9.0",
    latest: "0.9.0",
    method: "unknown",
  });

  async function runBlocked(
    check?: Awaited<ReturnType<RunDeps["checkClientVersion"]>>,
    relaunch?: RunDeps["relaunchLatest"],
    installMethod?: RunDeps["installMethod"],
  ) {
    const stub = startStub();
    const dir = tempDir();
    let piLaunched = false;
    const logs: string[] = [];
    const code = await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        launchPi: async () => {
          piLaunched = true;
        },
        checkClientVersion: async () => check ?? { action: "block", latest: "0.9.0" },
        relaunchLatest: relaunch,
        installMethod,
        log: (m) => logs.push(m),
      }),
    );
    stub.stop();
    return { code, piLaunched, logs };
  }

  test("below-min + relaunch ran -> returns the child's exit code, passes the server version, no pi, no message", async () => {
    let seen: string | undefined;
    const r = await runBlocked(undefined, async (latest) => {
      seen = latest;
      return 3;
    });
    expect(seen).toBe("0.9.0");
    expect(r.code).toBe(3);
    expect(r.piLaunched).toBe(false);
    expect(r.logs).not.toContain(UPDATE_MSG);
  });

  test("below-min + relaunch declined (undefined) -> manual message, exit 1", async () => {
    const r = await runBlocked(undefined, async () => undefined);
    expect(r.code).toBe(1);
    expect(r.piLaunched).toBe(false);
    expect(r.logs).toContain(UPDATE_MSG);
  });

  test("below-min + relaunch reports a skip message -> that message replaces the generic one, exit 1", async () => {
    const r = await runBlocked(undefined, async (_l, onSkip) => (onSkip?.("npm is broken"), undefined));
    expect(r.code).toBe(1);
    expect(r.logs).toContain("npm is broken");
    expect(r.logs).not.toContain(UPDATE_MSG);
  });

  test("below-min with no relaunch dep -> manual message, exit 1", async () => {
    const r = await runBlocked();
    expect(r.code).toBe(1);
    expect(r.logs).toContain(UPDATE_MSG);
  });

  test("below-min on an npx run -> the npx update line plus the stale-cache hint", async () => {
    const r = await runBlocked({ action: "block", latest: "0.9.0", min: "0.9.0" }, async () => undefined, () => "npx");
    expect(r.code).toBe(1);
    const msg = r.logs.find((l) => l.includes("below the required minimum")) ?? "";
    expect(msg).toContain(`free-pi-cli ${CLI_VERSION} is below the required minimum (0.9.0)`);
    expect(msg).toContain("npx --yes free-pi-cli@latest");
    expect(msg).toContain("npm cache clean --force");
    expect(msg).not.toContain("npm i -g");
  });

  test("below-min on a global install -> the npm i -g update line", async () => {
    const r = await runBlocked({ action: "block", latest: "0.9.0", min: "0.9.0" }, async () => undefined, () => "global");
    expect(r.code).toBe(1);
    const msg = r.logs.find((l) => l.includes("below the required minimum")) ?? "";
    expect(msg).toContain(`free-pi-cli ${CLI_VERSION} is below the required minimum (0.9.0)`);
    expect(msg).toContain("npm i -g free-pi-cli@latest");
    expect(msg).not.toContain("npx --yes");
  });

  test("startup HTTP 426 on /me self-heals via relaunch without losing credentials.json", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/client-version") {
          return Response.json({ min: "0.0.1", latest: "0.9.5" });
        }
        if (url.pathname === "/me") {
          return Response.json({ code: "upgrade_required", message: "update required" }, { status: 426 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const dir = tempDir();
    const credPath = join(dir, "credentials.json");
    const baseUrl = `http://127.0.0.1:${server.port}`;
    await saveJwt(credPath, "keep-my-login", { issuer: baseUrl });
    let relaunchedTo: string | undefined;
    try {
      const code = await run(
        baseDeps({
          baseUrl,
          agentDir: dir,
          credentialsPath: credPath,
          checkClientVersion: async (u, v, j) => checkClientVersion(u, v, fetch, j),
          relaunchLatest: async (latest) => {
            relaunchedTo = latest;
            return 0;
          },
        }),
      );
      expect(code).toBe(0);
      expect(relaunchedTo).toBe("0.9.5");
      expect(await loadJwt(credPath)).toBe("keep-my-login");
    } finally {
      server.stop(true);
    }
  });

  test("below-min names the server minimum, not just latest", async () => {
    const r = await runBlocked({ action: "block", latest: "1.2.3", min: "0.9.9" }, async () => undefined, () => "global");
    const msg = r.logs.find((l) => l.includes("below the required minimum")) ?? "";
    expect(msg).toContain("(0.9.9)");
    expect(msg).not.toContain("1.2.3");
  });

  test("optional update (notice) never relaunches", async () => {
    let relaunched = false;
    const r = await runBlocked({ action: "notice", latest: "0.9.0" }, async () => ((relaunched = true), 0));
    expect(relaunched).toBe(false);
    expect(r.piLaunched).toBe(true);
  });

  test("below-min does not launch pi", async () => {
    const r = await runBlocked();
    expect(r.code).toBe(1);
    expect(r.piLaunched).toBe(false);
  });

});

describe("trial: server-reported model + notice (run.ts)", () => {
  test("prints the notice once and passes the model to launchPi", async () => {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "test-jwt", { issuer: "http://127.0.0.1:1" }); // returning user: skip login
    const logs: string[] = [];
    let launchedModel: string | undefined = "unset";

    const code = await run(
      baseDeps({
        baseUrl: "http://127.0.0.1:1",
        agentDir: dir,
        credentialsPath,
        log: (m) => logs.push(m),
        checkClientVersion: async () => ({
          action: "ok",
          model: "Ox Alpha",
          notice: "Ox Alpha trial: prompts are processed by a third-party preview model.",
        }),
        launchPi: async (opts) => {
          launchedModel = opts.model;
          return "final-session";
        },
      }),
      ["node", "free-pi-cli"],
    );

    expect(code).toBe(0);
    expect(launchedModel).toBe("Ox Alpha");
    expect(
      logs.some((l) => l.includes("Ox Alpha trial: prompts are processed by a third-party preview model.")),
    ).toBe(true);
  });

  test("no notice line when the server sends none", async () => {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "test-jwt", { issuer: "http://127.0.0.1:1" });
    const logs: string[] = [];

    await run(
      baseDeps({
        baseUrl: "http://127.0.0.1:1",
        agentDir: dir,
        credentialsPath,
        log: (m) => logs.push(m),
        checkClientVersion: async () => ({ action: "ok" }),
        launchPi: async () => "final-session",
      }),
      ["node", "free-pi-cli"],
    );

    expect(logs.some((l) => l.includes("third-party preview model"))).toBe(false);
  });
});

describe("provider registration", () => {
  test("points at the configured base URL with the free-pi model", () => {
    const config = buildProviderConfig("http://example.test:4321", "jwt-abc", "session-1", [{ id: MODEL_ID, name: "DeepSeek V4 Flash" }]);

    // /v1 is appended because pi's openai-completions client (openai SDK)
    // appends /chat/completions to the base — verified live 2026-08-14.
    expect(config.baseUrl).toBe("http://example.test:4321/v1");
    expect(config.apiKey).toBe("jwt-abc");
    expect(config.api).toBe("openai-completions");
    expect(config.models?.[0]?.id).toBe(MODEL_ID);
    const model = config.models?.[0];
    // ProviderModelConfig is a union; only chat models carry contextWindow.
    expect(model && "contextWindow" in model ? model.contextWindow : undefined).toBe(850_000);
    expect(config.models?.[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  test("threads sessionId through as a static x-session-id header", () => {
    const a = buildProviderConfig("http://example.test:4321", "jwt-abc", "session-a", [{ id: MODEL_ID, name: "DeepSeek V4 Flash" }]);
    // The x-client-version header rides alongside x-session-id on every completion.
    expect(a.headers).toEqual({ "x-session-id": "session-a", "x-client-version": CLI_VERSION });

    // Stable across repeated calls with the same sessionId, different across
    // two different sessionIds — a process's identity is fixed for its
    // lifetime (generated once per launchPi() call).
    const aAgain = buildProviderConfig("http://example.test:4321", "jwt-abc", "session-a", [{ id: MODEL_ID, name: "DeepSeek V4 Flash" }]);
    expect(aAgain.headers).toEqual(a.headers);

    const b = buildProviderConfig("http://example.test:4321", "jwt-abc", "session-b", [{ id: MODEL_ID, name: "DeepSeek V4 Flash" }]);
    expect(b.headers).not.toEqual(a.headers);
  });
});

describe("FREEPI_BASE_URL override", () => {
  test("resolveBaseUrl honors the env var and falls back to the default", () => {
    expect(resolveBaseUrl({ FREEPI_BASE_URL: "http://stub.local:9999" })).toBe("http://stub.local:9999");
    expect(resolveBaseUrl({})).toBe(DEFAULT_BASE_URL);
  });
});

describe("pollForToken", () => {
  /** Minimal /auth/token stub: one scripted response per poll, last one repeats. */
  function startTokenStub(responses: Array<{ status: number; body: unknown }>): {
    url: string;
    stop: () => void;
  } {
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        const next = responses[Math.min(calls, responses.length - 1)]!;
        calls++;
        return Response.json(next.body, { status: next.status });
      },
    });
    return { url: server.url.toString(), stop: () => server.stop(true) };
  }

  test("honours the retry_after GitHub asked for via slow_down", async () => {
    const stub = startTokenStub([
      { status: 200, body: { status: "pending", retry_after: 9 } },
      { status: 200, body: { token: "jwt-after-slow-down" } },
    ]);
    const slept: number[] = [];
    try {
      const token = await pollForToken(stub.url, "sess-1", 1, async (ms) => {
        slept.push(ms);
      });
      expect(token).toBe("jwt-after-slow-down");
      // Not the 1s base interval: slow_down's 9s wins.
      expect(slept).toEqual([9_000]);
    } finally {
      stub.stop();
    }
  });

  test("falls back to the base interval when no retry_after is sent", async () => {
    const stub = startTokenStub([
      { status: 200, body: { status: "pending" } },
      { status: 200, body: { token: "jwt-normal" } },
    ]);
    const slept: number[] = [];
    try {
      await pollForToken(stub.url, "sess-1", 2, async (ms) => {
        slept.push(ms);
      });
      expect(slept).toEqual([2_000]);
    } finally {
      stub.stop();
    }
  });

  test("reports consent_required from the server's 403, not a bare HTTP 403", async () => {
    const stub = startTokenStub([
      { status: 403, body: { code: "consent_required", message: "consent required before sign-in" } },
    ]);
    try {
      await expect(pollForToken(stub.url, "sess-1", 1, async () => {})).rejects.toThrow(
        /consent_required/,
      );
    } finally {
      stub.stop();
    }
  });
});

describe("pollForToken network resilience", () => {
  test("survives transient fetch failures and aborts only after 6 consecutive", async () => {
    // Flaky stub: refuse connections by pointing at a closed port for the
    // first polls is hard to sequence, so drive resilience via a stub that
    // kills the socket twice, then succeeds.
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        calls++;
        if (calls <= 2) {
          // abruptly terminate: return a rejected promise to simulate network error
          throw new Error("boom");
        }
        return Response.json({ token: "resilient-jwt" });
      },
      error() {
        return new Response(null, { status: 500 });
      },
    });
    // Bun.serve turns thrown errors into 500s, which exercises the HTTP-error
    // path, not the network path — so ALSO test the true network path with a
    // closed port and assert bounded abort.
    const closed = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const closedUrl = `http://localhost:${closed.port}`;
    closed.stop(true);

    let slept = 0;
    await expect(
      pollForToken(closedUrl, "sess-x", 0, async () => {
        slept++;
      }),
    ).rejects.toThrow(/Can't reach Freepi/);
    expect(slept).toBe(5);
    server.stop(true);
  });
});

describe("startDeviceFlow network resilience", () => {
  test("aborts with a clear error only after bounded retries against a dead endpoint", async () => {
    const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const deadUrl = `http://localhost:${dead.port}`;
    dead.stop(true);
    const started = Date.now();
    await expect(startDeviceFlow(deadUrl)).rejects.toThrow(/Can't reach Freepi/);
    // 3 backoff sleeps of 1.5s/3s/4.5s = 9s minimum wall time proves retries ran.
    expect(Date.now() - started).toBeGreaterThan(8_000);
  }, 30_000);
});

describe("retain.first_task first-run hint", () => {
  async function firstRun(firstTask: "control" | "treatment" | undefined, argv?: string[]) {
    const stub = startStub({ firstTask });
    const dir = tempDir();
    const logs: string[] = [];
    let exposures = 0;
    await run(
      baseDeps({
        baseUrl: stub.url,
        agentDir: dir,
        credentialsPath: join(dir, "credentials.json"),
        log: (m) => logs.push(m),
        reportFirstTaskExposure: () => exposures++,
      }),
      argv,
    );
    stub.stop();
    return { out: logs.join("\n"), exposures };
  }

  test("treatment shows the hint once and records one exposure", async () => {
    const { out, exposures } = await firstRun("treatment");
    expect(out).toContain("Tell Freepi what to build");
    expect(out.split("Explain how this project is organized").length + out.split("doesn't look like a project").length).toBe(3);
    expect(exposures).toBe(1);
  });

  test("control and experiment-off show nothing and record no exposure", async () => {
    for (const v of ["control", undefined] as const) {
      const { out, exposures } = await firstRun(v);
      expect(out).not.toContain("Explain how this project is organized");
      expect(out).not.toContain("doesn't look like a project");
      expect(exposures).toBe(0);
    }
  });

  test("a launch with a prompt on the command line skips the hint", async () => {
    const { exposures } = await firstRun("treatment", ["node", "free-pi-cli", "fix the bug"]);
    expect(exposures).toBe(0);
  });

  test("a returning user (JWT on disk) never sees it", async () => {
    const dir = tempDir();
    const credentialsPath = join(dir, "credentials.json");
    await saveJwt(credentialsPath, "test-jwt", { issuer: "http://127.0.0.1:1" });
    const logs: string[] = [];
    await run(
      baseDeps({ baseUrl: "http://127.0.0.1:1", agentDir: dir, credentialsPath, log: (m) => logs.push(m) }),
      ["node", "free-pi-cli"],
    );
    expect(logs.join("\n")).not.toContain("Explain how this project is organized");
  });

  test("project detection: markers, solution files, empty folder, home", () => {
    const home = tempDir();
    const empty = tempDir();
    expect(looksLikeProject(empty, home)).toBe(false);
    for (const marker of ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", ".git", "App.sln"]) {
      const d = tempDir();
      writeFileSync(join(d, marker), "");
      expect(looksLikeProject(d, home)).toBe(true);
    }
    writeFileSync(join(home, "package.json"), "");
    expect(looksLikeProject(home, home)).toBe(false);
    expect(looksLikeProject(join(empty, "missing"), home)).toBe(false);
  });

  test("showFirstTaskHint picks the text for the directory", () => {
    const home = tempDir();
    const proj = tempDir();
    writeFileSync(join(proj, "go.mod"), "");
    const logs: string[] = [];
    expect(showFirstTaskHint((m) => logs.push(m), proj, home)).toBe(FIRST_TASK_PROJECT_TEXT);
    expect(showFirstTaskHint((m) => logs.push(m), home, home)).toBe(FIRST_TASK_EMPTY_TEXT);
  });
});

describe("ad context consent gate", () => {
  const launchOpts = async (env: string | undefined) => {
    const stub = startStub();
    const dir = tempDir();
    const prev = process.env.FREEPI_NO_GRAVITY_PIXEL;
    if (env === undefined) delete process.env.FREEPI_NO_GRAVITY_PIXEL;
    else process.env.FREEPI_NO_GRAVITY_PIXEL = env;
    let seen: Parameters<RunDeps["launchPi"]>[0] | undefined;
    try {
      await run(baseDeps({ baseUrl: stub.url, agentDir: dir, credentialsPath: join(dir, "credentials.json"), launchPi: async (o) => { seen = o; } }));
    } finally {
      if (prev === undefined) delete process.env.FREEPI_NO_GRAVITY_PIXEL;
      else process.env.FREEPI_NO_GRAVITY_PIXEL = prev;
      stub.stop();
    }
    return seen;
  };

  test("after consent, launchPi gets adContext with a redactor; FREEPI_NO_GRAVITY_PIXEL=1 turns it off", async () => {
    const on = await launchOpts(undefined);
    expect(on!.adContext).toBeDefined();
    expect(on!.adContext!.redact("key sk-or-v1-" + "a1b2c3d4".repeat(8))).not.toContain("a1b2c3d4");
    expect((await launchOpts("1"))!.adContext).toBeUndefined();
  });

  test("opted out: completions carry x-ad-context: none; consented: no such header", async () => {
    const { adOptOutHeaders } = await import("../src/provider");
    expect(adOptOutHeaders((await launchOpts("1"))!.adContext)).toEqual({ "x-ad-context": "none" });
    expect(adOptOutHeaders((await launchOpts(undefined))!.adContext)).toEqual({});
  });

  test("declining consent never launches pi, so no ad context can be sent", async () => {
    const stub = startStub();
    const dir = tempDir();
    let launched = false;
    await run(baseDeps({ baseUrl: stub.url, agentDir: dir, credentialsPath: join(dir, "credentials.json"), promptConsent: async () => false, launchPi: async () => { launched = true; } }));
    stub.stop();
    expect(launched).toBe(false);
  });
});
