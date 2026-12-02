import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoginAlreadyUsedError } from "../src/auth-flow";
import { CONSENT_TEXT } from "../src/consent";
import { run, type RunDeps } from "../src/run";
import { browserLikelyAvailable } from "../src/login-ux";
import { loadJwt } from "../src/credentials";
import { parseCliArgs } from "../src/cli-args";

const CONNECT_URL = "https://freepi.ai/connect#t=" + "T".repeat(43);
const CONFIRM = "K7QM-2XPD";
const CONNECT_JWT = "connect-jwt";
const DEVICE_JWT = "device-jwt";

interface Stub {
  url: string;
  paths: string[];
  bodies: Record<string, unknown[]>;
  stop: () => void;
}

function startStub(opts: { connectStart?: number; poll?: Array<Record<string, unknown> | { status: number; body: unknown }> } = {}): Stub {
  const paths: string[] = [];
  const bodies: Record<string, unknown[]> = {};
  const poll = opts.poll ?? [{ status: "pending" }, { token: CONNECT_JWT }];
  let polls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      paths.push(`${req.method} ${url.pathname}`);
      if (req.method === "POST") (bodies[url.pathname] ??= []).push(await req.json().catch(() => null));
      if (url.pathname === "/auth/guest") return Response.json({ code: "guest_unavailable", reason: "disabled" }, { status: 403 });
      if (url.pathname === "/auth/connect/start") {
        if (opts.connectStart && opts.connectStart !== 200) return new Response("nope", { status: opts.connectStart });
        return Response.json({
          session_id: "11111111-1111-4111-8111-111111111111",
          token: "T".repeat(43),
          poll_secret: "P".repeat(43),
          confirm_code: CONFIRM,
          connect_url: CONNECT_URL,
          expires_in: 600,
          interval: 0,
        });
      }
      if (url.pathname === "/auth/connect/poll") {
        const next = poll[Math.min(polls++, poll.length - 1)] as { status?: unknown; body?: unknown };
        if (typeof next.status === "number") return Response.json(next.body, { status: next.status });
        return Response.json(next);
      }
      if (url.pathname === "/auth/github/device") {
        return Response.json({ session_id: "sess-dev", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 0 });
      }
      if (url.pathname === "/auth/consent") return Response.json({ ok: true });
      if (url.pathname === "/auth/token") return Response.json({ token: DEVICE_JWT });
      if (url.pathname === "/me") return Response.json({ user_id: "u1", handle: "octo" });
      return new Response("not found", { status: 404 });
    },
  });
  return { url: `http://localhost:${server.port}`, paths, bodies, stop: () => server.stop(true) };
}

function deps(stub: Stub, overrides: Partial<RunDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "free-pi-connect-test-"));
  const logs: string[] = [];
  const opened: string[] = [];
  const base: RunDeps = {
    baseUrl: stub.url,
    agentDir: dir,
    credentialsPath: join(dir, "credentials.json"),
    promptConsent: async () => true,
    openBrowser: (u) => {
      opened.push(u);
    },
    sleep: async () => {},
    launchPi: async () => {},
    log: (m) => logs.push(m),
    checkClientVersion: async () => ({ action: "ok" }),
    maybeSelfUpdate: async (action) => (action === "notice" ? "notice" : "blocked"),
    // A desktop with a browser, whatever machine the test runs on.
    env: {},
    platform: "darwin",
    ...overrides,
  };
  return { base, dir, logs, opened };
}

describe("version check comes first", () => {
  test("a below-minimum CLI relaunches before consent, intro or any sign-in call", async () => {
    const stub = startStub();
    const order: string[] = [];
    const d = deps(stub, {
      checkClientVersion: async () => {
        order.push("version");
        return { action: "block", latest: "0.9.0" };
      },
      promptConsent: async () => {
        order.push("consent");
        return true;
      },
      relaunchLatest: async (latest) => {
        order.push(`relaunch:${latest}`);
        return 0;
      },
    });
    expect(await run(d.base, [])).toBe(0);
    stub.stop();
    expect(order).toEqual(["version", "relaunch:0.9.0"]);
    expect(stub.paths).toEqual([]);
    expect(d.logs.join("\n")).not.toContain("Tell free-pi what to build");
  });

  test("when relaunch is not possible it prints the manual update message at once, never asking for consent", async () => {
    const stub = startStub();
    let consent = 0;
    const d = deps(stub, {
      checkClientVersion: async () => ({ action: "block", latest: "0.9.0" }),
      promptConsent: async () => {
        consent++;
        return true;
      },
      relaunchLatest: async () => undefined,
    });
    expect(await run(d.base, [])).toBe(1);
    stub.stop();
    expect(consent).toBe(0);
    expect(d.logs.join("\n")).toContain("npx --yes free-pi-cli@latest");
    expect(stub.paths).toEqual([]);
  });

  test("an ok version check runs once before consent", async () => {
    const stub = startStub();
    const order: string[] = [];
    const d = deps(stub, {
      checkClientVersion: async () => {
        order.push("version");
        return { action: "ok" };
      },
      promptConsent: async () => {
        order.push("consent");
        return true;
      },
    });
    await run(d.base, []);
    stub.stop();
    expect(order.slice(0, 2)).toEqual(["version", "consent"]);
  });
});

describe("short consent", () => {
  test("states the exchange and minimum age in four lines and links the Terms and Privacy Policy", () => {
    expect(CONSENT_TEXT.split("\n")).toHaveLength(4);
    expect(CONSENT_TEXT).toContain("You must be at least 13 in the US, 16 in the EEA/UK, or 18 elsewhere.");
    expect(CONSENT_TEXT).toContain("we show you ads and may train on your data");
    expect(CONSENT_TEXT).toContain("https://freepi.ai/terms");
    expect(CONSENT_TEXT).toContain("https://freepi.ai/privacy");
  });
});

describe("browser sign-in", () => {
  test("starts a connect session with consent, opens the URL, shows the code, polls, and stores the JWT", async () => {
    const stub = startStub();
    const d = deps(stub);
    expect(await run(d.base, [])).toBe(0);
    stub.stop();
    expect(d.opened).toEqual([CONNECT_URL]);
    const out = d.logs.join("\n");
    expect(out).toContain(CONNECT_URL);
    expect(out).toContain(`Confirmation code:  ${CONFIRM}`);
    expect(out).toContain("--device-login");
    // Consent travels in the start call; no device flow, no separate consent call.
    expect(stub.paths).toContain("POST /auth/connect/start");
    expect(stub.paths.filter((p) => p === "POST /auth/connect/poll").length).toBe(2);
    expect(stub.paths).not.toContain("POST /auth/github/device");
    expect(stub.paths).not.toContain("POST /auth/consent");
    const start = stub.bodies["/auth/connect/start"]![0] as { consent_version: string; client: { os: string; cli_version: string } };
    expect(start.consent_version).toBe("4");
    expect(start.client.os).toBe(process.platform);
    expect(await loadJwt(d.base.credentialsPath)).toBe(CONNECT_JWT);
    // Polling carries the CLI-only secret; the secret is never printed or opened.
    expect(stub.bodies["/auth/connect/poll"]![0]).toMatchObject({ session_id: "11111111-1111-4111-8111-111111111111", poll_secret: "P".repeat(43) });
    expect(out).not.toContain("P".repeat(43));
    expect(d.opened.join(" ")).not.toContain("P".repeat(43));
  });

  test("Cancel in the browser ends sign-in with a clear message and stores no token", async () => {
    const stub = startStub({ poll: [{ status: 403, body: { code: "denied" } }] });
    const d = deps(stub);
    // Before the TUI exists: one calm line, no raw error code, clean exit, and no "/login" (it does not exist yet).
    expect(await run(d.base, [])).toBe(0);
    stub.stop();
    expect(d.logs).toContain("Sign-in was cancelled in the browser. Run npx free-pi-cli to try again.");
    expect(d.logs.join("\n")).not.toContain("/login");
    expect(await loadJwt(d.base.credentialsPath)).toBeNull();
    expect(stub.paths).not.toContain("POST /auth/github/device");
  });

  test("an expired request ends sign-in as a timeout, not a device-code retry", async () => {
    const stub = startStub({ poll: [{ status: 410, body: { code: "expired" } }] });
    const d = deps(stub);
    expect(await run(d.base, [])).toBe(0);
    stub.stop();
    expect(d.logs).toContain("Sign-in timed out. Run npx free-pi-cli to try again.");
    expect(d.logs.join("\n")).not.toContain("/login");
    expect(stub.paths).not.toContain("POST /auth/github/device");
  });

  test("a 409 already_used ends sign-in with a clear message instead of restarting the device flow", async () => {
    const stub = startStub({
      poll: [{ status: 409, body: { code: "already_used", message: "this sign-in was already completed" } }],
    });
    const d = deps(stub);
    // The delivery was already claimed once (e.g. by a request that timed out after the claim):
    // the token is lost server-side, so this must surface, not silently fall back to a device code.
    const err = await run(d.base, []).then(
      () => undefined,
      (e: unknown) => e,
    );
    stub.stop();
    expect(err).toBeInstanceOf(LoginAlreadyUsedError);
    expect(stub.paths).not.toContain("POST /auth/github/device");
    expect(await loadJwt(d.base.credentialsPath)).toBeNull();
  });

  test("the connect token poll requests a generous per-request timeout (a claimed delivery may be slow)", async () => {
    const stub = startStub({ poll: [{ token: CONNECT_JWT }] });
    const d = deps(stub);
    const delays: number[] = [];
    const realTimeout = AbortSignal.timeout;
    const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      delays.push(ms);
      return realTimeout(ms);
    });
    try {
      expect(await run(d.base, [])).toBe(0);
      expect(delays).toContain(120_000);
    } finally {
      spy.mockRestore();
      stub.stop();
    }
  });
});

describe("device-code fallback", () => {
  async function runDevice(overrides: Partial<RunDeps>, argv: string[] = [], stubOpts = {}) {
    const stub = startStub(stubOpts);
    const d = deps(stub, overrides);
    const code = await run(d.base, argv);
    stub.stop();
    return { code, stub, d };
  }

  // No browser here: the same connect link is printed to open on another device; nothing is opened locally.
  const expectHeadlessLink = (r: Awaited<ReturnType<typeof runDevice>>) => {
    const out = r.d.logs.join("\n");
    expect(r.d.opened).toEqual([]);
    expect(r.stub.paths).toContain("POST /auth/connect/start");
    expect(r.stub.paths).not.toContain("POST /auth/github/device");
    expect(out).toContain("No browser here. Open this link on any device");
    expect(out).toContain(CONNECT_URL);
    expect(out).toContain(CONFIRM);
    expect(out).toContain("--device-login");
  };

  test("an SSH session prints the connect link for another device instead of opening a browser", async () => {
    const r = await runDevice({ env: { SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22" } });
    expect(r.code).toBe(0);
    expectHeadlessLink(r);
    expect(await loadJwt(r.d.base.credentialsPath)).toBe(CONNECT_JWT);
  });

  test("Linux without a display prints the connect link for another device", async () => {
    expectHeadlessLink(await runDevice({ env: {}, platform: "linux" }));
  });

  test("--device-login skips the browser sign-in even on a desktop", async () => {
    const r = await runDevice({}, ["--device-login"]);
    expect(r.stub.paths).not.toContain("POST /auth/connect/start");
    expect(r.stub.paths).toContain("POST /auth/github/device");
  });

  test("FREEPI_DEVICE_LOGIN=1 does the same", async () => {
    const r = await runDevice({ env: { FREEPI_DEVICE_LOGIN: "1" } });
    expect(r.stub.paths).not.toContain("POST /auth/connect/start");
  });

  test("a browser that cannot open falls back to the device code", async () => {
    const r = await runDevice({ openBrowser: () => false });
    expect(r.stub.paths).toContain("POST /auth/connect/start");
    expect(r.stub.paths).toContain("POST /auth/github/device");
    expect(r.d.logs.join("\n")).toContain("using the GitHub device code instead");
    expect(await loadJwt(r.d.base.credentialsPath)).toBe(DEVICE_JWT);
  });

  test("a server without /auth/connect/start (older server) falls back to the device code", async () => {
    const r = await runDevice({}, [], { connectStart: 404 });
    expect(r.stub.paths).toContain("POST /auth/github/device");
    expect(await loadJwt(r.d.base.credentialsPath)).toBe(DEVICE_JWT);
  });
});

describe("helpers", () => {
  test("browserLikelyAvailable", () => {
    expect(browserLikelyAvailable({}, "darwin")).toBe(true);
    expect(browserLikelyAvailable({}, "win32")).toBe(true);
    expect(browserLikelyAvailable({ DISPLAY: ":0" }, "linux")).toBe(true);
    expect(browserLikelyAvailable({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(true);
    expect(browserLikelyAvailable({}, "linux")).toBe(false);
    expect(browserLikelyAvailable({ SSH_TTY: "/dev/pts/0", DISPLAY: ":0" }, "linux")).toBe(false);
  });

  test("--device-login is an accepted run flag", () => {
    expect(parseCliArgs(["--device-login"])).toEqual({ kind: "run" });
  });
});
