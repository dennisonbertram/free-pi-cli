// The pending-login marker beside credentials.json (issue #1205 item 6):
// written when a device code is minted so the next launch can say "one step to
// finish signing in". It must be ignored once the code expires, and cleared by
// any successful sign-in and by logout — otherwise a stale file nags forever.
// HOME is a scratch directory in every test; the real home is never touched.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearJwt, loadCredentials, loadJwt, saveJwt } from "../src/credentials";
import { CONSENT_VERSION } from "../src/consent";
import { runLogout } from "../src/logout";
import {
  FINISH_SIGNIN_LINE,
  loadPendingLogin,
  pendingLoginLine,
  pendingLoginPath,
  savePendingLogin,
} from "../src/pending-login";
import { run, type RunDeps } from "../src/run";

let previousHome: string | undefined;
beforeEach(() => {
  previousHome = process.env.HOME;
  process.env.HOME = mkdtempSync(join(tmpdir(), "free-pi-pending-home-"));
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

const PENDING = {
  session_id: "sess-1",
  user_code: "ABCD-1234",
  verification_uri: "https://github.com/login/device",
};

function tempCredentialsPath(): string {
  return join(mkdtempSync(join(tmpdir(), "free-pi-pending-")), "credentials.json");
}

/** run() hands startup results to launchPi; these tests read them from the log, as the user sees them. */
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

function runDeps(dir: string, baseUrl: string, overrides: Partial<RunDeps> = {}): RunDeps {
  return notesLogged({
    baseUrl,
    agentDir: dir,
    credentialsPath: join(dir, "credentials.json"),
    promptConsent: async () => true,
    openBrowser: () => {},
    sleep: async () => {},
    launchPi: async () => {},
    log: () => {},
    checkClientVersion: async () => ({ action: "ok" }),
    maybeSelfUpdate: async () => "notice",
    ...overrides,
  });
}

describe("loadPendingLogin — expiry is honored", () => {
  test("a live pending code loads; an expired one reads as absent", async () => {
    const credentialsPath = tempCredentialsPath();
    await savePendingLogin(credentialsPath, { ...PENDING, expires_at: Date.now() - 1 });
    expect(await loadPendingLogin(credentialsPath)).toBeNull();
    await savePendingLogin(credentialsPath, { ...PENDING, expires_at: Date.now() + 60_000 });
    expect((await loadPendingLogin(credentialsPath))?.user_code).toBe("ABCD-1234");
  });

  test("pendingLoginLine is null once the code has expired", () => {
    const live = { ...PENDING, expires_at: 2_000 };
    expect(pendingLoginLine(live, 1_000)).toBe(FINISH_SIGNIN_LINE);
    expect(pendingLoginLine(live, 2_000)).toBeNull();
  });
});

describe("expired pending login at startup", () => {
  test("an expired pending-login file is ignored: no finish-signin line", async () => {
    const logs: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/me") {
          return Response.json({ user_id: "u1", handle: "octocat", consent_version: CONSENT_VERSION });
        }
        return new Response("no", { status: 404 });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "free-pi-pending-run-"));
    const credentialsPath = join(dir, "credentials.json");
    try {
      await saveJwt(credentialsPath, "stored-jwt", { issuer: server.url.toString() });
      await savePendingLogin(credentialsPath, { ...PENDING, expires_at: Date.now() - 1_000 });
      const code = await run(runDeps(dir, server.url.toString(), { log: (m) => logs.push(m) }));
      expect(code).toBe(0);
      expect(logs.join("\n")).not.toContain(FINISH_SIGNIN_LINE);
    } finally {
      server.stop(true);
    }
  });
});

describe("pending-login cleanup on sign-in and logout", () => {
  test("a successful device-code sign-in clears the pending file it wrote (marker present mid-flow, gone after the token is stored)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "free-pi-pending-run-"));
    const credentialsPath = join(dir, "credentials.json");
    let markerDuringPoll: boolean | undefined;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/auth/guest") {
          return Response.json({ code: "guest_unavailable", reason: "disabled" }, { status: 403 });
        }
        if (path === "/auth/github/device") {
          return Response.json({
            session_id: "sess-dev",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            interval: 0,
          });
        }
        if (path === "/auth/consent") return Response.json({ ok: true });
        if (path === "/auth/token") {
          markerDuringPoll = existsSync(pendingLoginPath(credentialsPath));
          return Response.json({ token: "jwt-new" });
        }
        if (path === "/me") return Response.json({ user_id: "u1", handle: "octocat" });
        return new Response("no", { status: 404 });
      },
    });
    try {
      const code = await run(runDeps(dir, server.url.toString()), ["node", "free-pi-cli", "--device-login"]);
      expect(code).toBe(0);
      expect(await loadJwt(credentialsPath)).toBe("jwt-new");
      // Written while the code was live so a next launch could say "one step to finish signing in"…
      expect(markerDuringPoll).toBe(true);
      // …and removed once the sign-in actually landed.
      expect(existsSync(pendingLoginPath(credentialsPath))).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("a successful connect sign-in clears a leftover pending file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "free-pi-pending-run-"));
    const credentialsPath = join(dir, "credentials.json");
    await savePendingLogin(credentialsPath, { ...PENDING, expires_at: Date.now() + 60_000 });
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/auth/guest") {
          return Response.json({ code: "guest_unavailable", reason: "disabled" }, { status: 403 });
        }
        if (path === "/auth/connect/start") {
          return Response.json({
            session_id: "11111111-1111-4111-8111-111111111111",
            token: "T".repeat(43),
            poll_secret: "P".repeat(43),
            confirm_code: "K7QM-2XPD",
            connect_url: `https://freepi.ai/connect#t=${"T".repeat(43)}`,
            expires_in: 600,
            interval: 0,
          });
        }
        if (path === "/auth/connect/poll") return Response.json({ token: "jwt-new" });
        if (path === "/me") return Response.json({ user_id: "u1", handle: "octocat" });
        return new Response("no", { status: 404 });
      },
    });
    try {
      const code = await run(runDeps(dir, server.url.toString(), { env: {}, platform: "darwin" }), [
        "node",
        "free-pi-cli",
      ]);
      expect(code).toBe(0);
      expect(await loadJwt(credentialsPath)).toBe("jwt-new");
      expect(existsSync(pendingLoginPath(credentialsPath))).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("a failed marker removal never discards the just-saved token (best-effort, after saveJwt)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "free-pi-pending-run-"));
    const credentialsPath = join(dir, "credentials.json");
    // A directory where the marker file would be: rm(force) on it fails, so the cleanup throws.
    mkdirSync(pendingLoginPath(credentialsPath), { recursive: true });
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/auth/guest") {
          return Response.json({ code: "guest_unavailable", reason: "disabled" }, { status: 403 });
        }
        if (path === "/auth/connect/start") {
          return Response.json({
            session_id: "11111111-1111-4111-8111-111111111111",
            token: "T".repeat(43),
            poll_secret: "P".repeat(43),
            confirm_code: "K7QM-2XPD",
            connect_url: `https://freepi.ai/connect#t=${"T".repeat(43)}`,
            expires_in: 600,
            interval: 0,
          });
        }
        if (path === "/auth/connect/poll") return Response.json({ token: "jwt-new" });
        if (path === "/me") return Response.json({ user_id: "u1", handle: "octocat" });
        return new Response("no", { status: 404 });
      },
    });
    try {
      const code = await run(runDeps(dir, server.url.toString(), { env: {}, platform: "darwin" }), [
        "node",
        "free-pi-cli",
      ]);
      expect(code).toBe(0);
      // The credential was written before the cleanup ran, so the cleanup's failure could not lose it.
      expect(await loadJwt(credentialsPath)).toBe("jwt-new");
    } finally {
      server.stop(true);
    }
  });

  test("logout removes a leftover pending file", async () => {
    const credentialsPath = tempCredentialsPath();
    const logs: string[] = [];
    await saveJwt(credentialsPath, "jwt-abc");
    await savePendingLogin(credentialsPath, { ...PENDING, expires_at: Date.now() + 60_000 });

    const r = await runLogout({ credentialsPath, loadCredentials, clearJwt, log: (m) => logs.push(m) });

    expect(r.local).toBe("cleared");
    expect(existsSync(pendingLoginPath(credentialsPath))).toBe(false);
  });
});
