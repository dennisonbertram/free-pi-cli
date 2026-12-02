import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveJwt } from "../src/credentials";
import {
  GUEST_NEAR_WALL_LINE,
  isHandoffTreatment,
  LOGIN_VALUE_LINE,
  SIGNED_IN_CONTINUE_LINE,
} from "../src/guest-handoff";
import { formatDeviceCodePrompt, DEVICE_REWARD_LINE, runDeviceLogin } from "../src/login-ux";
import { createSessionAuth } from "../src/session-auth";
import { FINISH_SIGNIN_LINE, loadPendingLogin, pendingLoginPath, savePendingLogin } from "../src/pending-login";
import { run, type RunDeps } from "../src/run";
import { CONSENT_VERSION } from "../src/consent";

describe("handoff copy + variant gate", () => {
  test("treatment uses the value line; control keeps the 15k reward line", () => {
    const device = {
      session_id: "s1",
      user_code: "ABCD-1234",
      verification_uri: "https://github.com/login/device",
      interval: 5,
    };
    expect(formatDeviceCodePrompt(device)).toContain(DEVICE_REWARD_LINE);
    expect(formatDeviceCodePrompt(device, "control")).toContain(DEVICE_REWARD_LINE);
    expect(formatDeviceCodePrompt(device, "treatment")).toContain("sign in free with GitHub");
    expect(formatDeviceCodePrompt(device, "treatment")).toContain("abliterated");
    expect(isHandoffTreatment("treatment")).toBe(true);
    expect(isHandoffTreatment("control")).toBe(false);
    expect(GUEST_NEAR_WALL_LINE).toContain(LOGIN_VALUE_LINE);
    expect(SIGNED_IN_CONTINUE_LINE).toContain("conversation continues");
  });
});

describe("session auth", () => {
  test("becomeSignedIn runs the registered hook after the swap (footer meter re-poll)", () => {
    const auth = createSessionAuth({ jwt: "guest-jwt", guest: true });
    const seen: string[] = [];
    auth.setOnSignedIn(() => seen.push(auth.getJwt()));
    auth.becomeSignedIn("github-jwt");
    expect(seen).toEqual(["github-jwt"]);
  });

  test("becomeSignedIn swaps the JWT and clears guest", () => {
    const auth = createSessionAuth({ jwt: "guest-jwt", guest: true });
    expect(auth.getJwt()).toBe("guest-jwt");
    expect(auth.isGuest()).toBe(true);
    auth.becomeSignedIn("github-jwt");
    expect(auth.getJwt()).toBe("github-jwt");
    expect(auth.isGuest()).toBe(false);
  });
});

describe("pending login", () => {
  test("round-trips and the next-launch line is stable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "free-pi-pending-"));
    const credentialsPath = join(dir, "credentials.json");
    await savePendingLogin(credentialsPath, {
      session_id: "sess",
      user_code: "ZZ-99",
      verification_uri: "https://github.com/login/device",
      expires_at: Date.now() + 60_000,
    });
    const loaded = await loadPendingLogin(credentialsPath);
    expect(loaded?.user_code).toBe("ZZ-99");
    expect(FINISH_SIGNIN_LINE).toBe("one step to finish signing in");
    expect(pendingLoginPath(credentialsPath)).toContain("pending-login.json");
  });
});

describe("runDeviceLogin headless fallback", () => {
  test("prints the fallback when browser and clipboard both fail", async () => {
    const logs: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          return Response.json({
            session_id: "sess-headless",
            user_code: "HEAD-0001",
            verification_uri: "https://github.com/login/device",
            interval: 0,
            expires_in: 900,
          });
        }
        if (url.pathname === "/auth/consent") return Response.json({ ok: true });
        if (url.pathname === "/auth/token") return Response.json({ token: "github-jwt" });
        return new Response("no", { status: 404 });
      },
    });
    try {
      const token = await runDeviceLogin({
        baseUrl: server.url.toString(),
        openBrowser: () => false,
        sleep: async () => {},
        log: (m) => logs.push(m),
        copy: () => false,
        variant: "treatment",
      });
      expect(token).toBe("github-jwt");
      expect(logs.join("\n")).toContain("No browser or clipboard");
      expect(logs.join("\n")).toContain("sign in free with GitHub");
    } finally {
      server.stop(true);
    }
  });
});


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

function runDeps(
  dir: string,
  baseUrl: string,
  overrides: Partial<RunDeps> = {},
): RunDeps {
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

describe("first-run banner + pending-login reminder", () => {
  test("treatment guest start prints the value line", async () => {
    const logs: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/guest") {
          return Response.json({
            token: "guest-jwt",
            guest: true,
            allowance_usd: "0.030000",
            remaining_usd: "0.030000",
            experiments: { guest_handoff: "treatment" },
          });
        }
        if (url.pathname === "/me") {
          return Response.json({
            user_id: "u1",
            handle: "guest",
            remaining_usd_today: 5,
            guest: true,
            experiments: { guest_handoff: "treatment" },
          });
        }
        return new Response("no", { status: 404 });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "free-pi-handoff-run-"));
    try {
      const code = await run(
        runDeps(dir, server.url.toString(), { log: (m) => logs.push(m) }),
      );
      expect(code).toBe(0);
      expect(logs.join("\n")).toContain(LOGIN_VALUE_LINE);
      expect(logs.join("\n")).not.toContain("15,000 free credits a day");
    } finally {
      server.stop(true);
    }
  });

  test("a returning guest (stored guest token) gets the sign-in note on every start, without a bonus box", async () => {
    const logs: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/me") return Response.json({ user_id: "u1", guest: true, consent_version: CONSENT_VERSION });
        return new Response("no", { status: 404 });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "free-pi-returning-guest-"));
    try {
      await saveJwt(join(dir, "credentials.json"), "guest-jwt", { issuer: server.url.toString() });
      const code = await run(runDeps(dir, server.url.toString(), { log: (m) => logs.push(m) }));
      expect(code).toBe(0);
      const text = logs.join("\n");
      expect(text).toContain("short guest trial");
      expect(text).toContain("(/login)");
      expect(text).not.toContain("GUEST BONUS");
    } finally {
      server.stop(true);
    }
  });

  test("next launch after an abandoned device code prints the finish-signin line", async () => {
    const logs: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "free-pi-handoff-pending-"));
    const credentialsPath = join(dir, "credentials.json");
    await savePendingLogin(credentialsPath, {
      session_id: "sess",
      user_code: "AB-CD",
      verification_uri: "https://github.com/login/device",
      expires_at: Date.now() + 60_000,
    });
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/me") {
          return Response.json({
            user_id: "u1",
            handle: "guest",
            remaining_usd_today: 5,
            guest: true,
            consent_version: "4",
            experiments: { guest_handoff: "treatment" },
          });
        }
        return new Response("no", { status: 404 });
      },
    });
    try {
      await saveJwt(credentialsPath, "guest-jwt", { issuer: server.url.toString() });
      const code = await run(
        runDeps(dir, server.url.toString(), { log: (m) => logs.push(m), credentialsPath }),
      );
      expect(code).toBe(0);
      expect(logs.join("\n")).toContain(FINISH_SIGNIN_LINE);
    } finally {
      server.stop(true);
    }
  });
});
