import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONSENT_VERSION } from "../src/consent";
import { loadJwt, saveJwt } from "../src/credentials";
import { run, SIGNIN_EXPIRED_LINE, type RunDeps } from "../src/run";

// Returning guests (and expired guest / signed-in tokens) are offered GitHub
// sign-in before the TUI starts, never in non-interactive runs.
const GUEST_TOKEN = "guest-jwt-token";
const ISSUED_TOKEN = "github-jwt-token";

const jwtWith = (claims: Record<string, unknown>) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const STALE_GUEST = jwtWith({ guest: true, exp: 1 });
const STALE_GITHUB = jwtWith({ sub: "u1", exp: 1 });

let stubs: Array<() => void> = [];
let lastDir: string | undefined;
afterEach(() => {
  stubs.forEach((stop) => stop());
  stubs = [];
});

function startStub(deviceFails = false, firstMeFails = false, deviceExpiresNow = false, issuedConsent: string = CONSENT_VERSION, guestRefused = false) {
  let meCalls = 0;
  const requests: string[] = [];
  const deviceAuth: Array<string | null> = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}`);
      if (url.pathname === "/auth/guest" && guestRefused) return Response.json({ reason: "disabled" }, { status: 403 });
      if (url.pathname === "/auth/guest") return Response.json({ token: GUEST_TOKEN, guest: true, allowance_usd: "0.03", remaining_usd: "0.03" });
      if (url.pathname === "/auth/github/device") {
        if (deviceFails) return new Response("no", { status: 500 });
        return Response.json({ session_id: "s1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 0, ...(deviceExpiresNow ? { expires_in: 0 } : {}) });
      }
      if (url.pathname === "/auth/consent") return Response.json({ ok: true });
      if (url.pathname === "/auth/token") {
        deviceAuth.push(req.headers.get("authorization")); // the sign-in poll is where the prior token is sent
      }
      if (url.pathname === "/auth/token") return Response.json({ token: ISSUED_TOKEN });
      if (url.pathname === "/me") {
        // firstMeFails: the startup consent check hits a server error, so consent is not confirmed.
        if (firstMeFails && meCalls++ === 0) return new Response(null, { status: 503 });
        const auth = req.headers.get("authorization");
        if (auth === `Bearer ${GUEST_TOKEN}`) return Response.json({ user_id: "g", handle: "guest", remaining_usd_today: 1, guest: true, consent_version: CONSENT_VERSION });
        if (auth === `Bearer ${ISSUED_TOKEN}`) return Response.json({ user_id: "u1", handle: "octocat", remaining_usd_today: 5, consent_version: issuedConsent });
        return new Response(null, { status: 401 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  stubs.push(() => server.stop(true));
  return { url: `http://localhost:${server.port}`, requests, deviceAuth };
}

async function startup(opts: {
  storedToken: string | null;
  choice?: "signin" | "guest" | "aborted";
  tty?: boolean;
  argv?: string[];
  deviceFails?: boolean;
  /** The device code is already expired: the sign-in ends as a timeout. */
  deviceExpiresNow?: boolean;
  consentCheckFails?: boolean;
  /** The version check answers this after a sign-in (calls after the first). */
  versionAfterLogin?: { action: "block" | "notice" };
  /** consent_version /me reports for the account the sign-in returns. */
  issuedConsent?: string;
  /** Reuse a folder and stub server from an earlier run (same credentials, agent dir and issuer). */
  dir?: string;
  stub?: ReturnType<typeof startStub>;
  /** Seed a local consent receipt with this version. */
  receipt?: string;
  /** The consent prompt answers no (a non-TTY prompt cannot ask and returns no). */
  declineConsent?: boolean;
  /** POST /auth/guest is refused (guest starts disabled). */
  guestRefused?: boolean;
}) {
  const stub = opts.stub ?? startStub(opts.deviceFails, opts.consentCheckFails, opts.deviceExpiresNow, opts.issuedConsent, opts.guestRefused);
  const requestsBefore = stub.requests.length;
  const logs: string[] = [];
  let versionCalls = 0;
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "free-pi-guest-prompt-"));
  lastDir = dir;
  const credentialsPath = join(dir, "credentials.json");
  if (opts.storedToken && !opts.dir) await saveJwt(credentialsPath, opts.storedToken, { issuer: stub.url });
  if (opts.receipt) writeFileSync(join(dir, "consent.json"), JSON.stringify({ version: opts.receipt, accepted_at: "2026-11-01T00:00:00Z" }));
  let prompts = 0;
  const consentTexts: Array<string | undefined> = [];
  let launched: { jwt: string; guest?: boolean } | undefined;
  const deps: RunDeps = {
    baseUrl: stub.url,
    agentDir: dir,
    credentialsPath,
    promptConsent: async (text) => {
      consentTexts.push(text ?? "first-run");
      return !opts.declineConsent;
    },
    openBrowser: () => {},
    sleep: async () => {},
    log: (m) => logs.push(m),
    checkClientVersion: async () => (versionCalls++ > 0 && opts.versionAfterLogin ? opts.versionAfterLogin : { action: "ok" }),
    maybeSelfUpdate: async () => "blocked",
    stdinIsTTY: opts.tty ?? true,
    promptGuestSignin: async () => {
      prompts++;
      return opts.choice ?? "guest";
    },
    launchPi: async (o) => {
      launched = { jwt: o.jwt, guest: o.guest };
    },
  };
  const code = await run(deps, ["node", "free-pi-cli", "--device-login", ...(opts.argv ?? [])]);
  return { code, dir, stub, logs, prompts, consentTexts, launched, requests: stub.requests.slice(requestsBefore), deviceAuth: stub.deviceAuth, stored: await loadJwt(credentialsPath) };
}

describe("returning guest with a valid stored token", () => {
  test("Enter runs GitHub sign-in and launches with the GitHub token", async () => {
    const r = await startup({ storedToken: GUEST_TOKEN, choice: "signin" });
    expect(r.code).toBe(0);
    expect(r.prompts).toBe(1);
    expect(r.requests).toContain("POST /auth/github/device");
    expect(r.launched).toEqual({ jwt: ISSUED_TOKEN, guest: false });
    expect(r.stored).toBe(ISSUED_TOKEN);
  });

  test("Esc continues as a guest without any login request", async () => {
    const r = await startup({ storedToken: GUEST_TOKEN, choice: "guest" });
    expect(r.prompts).toBe(1);
    expect(r.requests).not.toContain("POST /auth/github/device");
    expect(r.launched).toEqual({ jwt: GUEST_TOKEN, guest: true });
  });

  test("Ctrl-C at the prompt exits with 1 and never launches", async () => {
    const r = await startup({ storedToken: GUEST_TOKEN, choice: "aborted" });
    expect(r.code).toBe(1);
    expect(r.launched).toBeUndefined();
  });

  test("a failed sign-in falls back to continuing as a guest", async () => {
    const r = await startup({ storedToken: GUEST_TOKEN, choice: "signin", deviceFails: true });
    expect(r.code).toBe(0);
    expect(r.launched).toEqual({ jwt: GUEST_TOKEN, guest: true });
    expect(r.stored).toBe(GUEST_TOKEN);
  });

  test.each([
    ["no TTY", { tty: false }],
    ["a prompt on the command line", { argv: ["fix the bug"] }],
    ["print mode", { argv: ["-p", "hi"] }],
  ])("is skipped with %s", async (_name, extra) => {
    const r = await startup({ storedToken: GUEST_TOKEN, choice: "signin", ...extra });
    expect(r.prompts).toBe(0);
    expect(r.launched).toEqual({ jwt: GUEST_TOKEN, guest: true });
  });

  test("a signed-in user is never asked", async () => {
    const r = await startup({ storedToken: ISSUED_TOKEN, choice: "signin" });
    expect(r.prompts).toBe(0);
    expect(r.launched).toEqual({ jwt: ISSUED_TOKEN, guest: false });
  });
});

describe("rejected stored token", () => {
  test("expired guest token: Enter signs in with GitHub and never starts a guest session", async () => {
    const r = await startup({ storedToken: STALE_GUEST, choice: "signin" });
    expect(r.prompts).toBe(1);
    expect(r.requests).not.toContain("POST /auth/guest");
    expect(r.launched).toEqual({ jwt: ISSUED_TOKEN, guest: false });
  });

  test("expired guest token: sign-in carries the old guest token so the server can link the bonus", async () => {
    const r = await startup({ storedToken: STALE_GUEST, choice: "signin" });
    expect(r.deviceAuth).toEqual([`Bearer ${STALE_GUEST}`]);
  });

  test("expired GitHub token: sign-in does not send the old token", async () => {
    const r = await startup({ storedToken: STALE_GITHUB });
    expect(r.deviceAuth).toEqual([null]);
  });

  test("undecodable expired token: sign-in does not send the old token", async () => {
    // an undecodable token never reaches sign-in (no prompt), so assert nothing was sent
    const r = await startup({ storedToken: "stale-jwt", choice: "signin" });
    expect(r.deviceAuth).toEqual([]);
  });

  test("expired guest token: Esc starts a new guest session as before", async () => {
    const r = await startup({ storedToken: STALE_GUEST, choice: "guest" });
    expect(r.prompts).toBe(1);
    expect(r.requests).toContain("POST /auth/guest");
    expect(r.launched).toEqual({ jwt: GUEST_TOKEN, guest: true });
  });

  test("expired GitHub token: goes straight to GitHub sign-in, no guest prompt, no guest session", async () => {
    const r = await startup({ storedToken: STALE_GITHUB });
    expect(r.prompts).toBe(0);
    expect(r.requests).not.toContain("POST /auth/guest");
    expect(r.launched).toEqual({ jwt: ISSUED_TOKEN, guest: false });
  });

  test("expired GitHub token, sign-in times out: never becomes a guest; one calm line and exit 0", async () => {
    const r = await startup({ storedToken: STALE_GITHUB, deviceExpiresNow: true });
    expect(r.code).toBe(0);
    expect(r.requests).not.toContain("POST /auth/guest");
    expect(r.launched).toBeUndefined();
    expect(r.logs).toContain("Sign-in timed out. Run npx free-pi-cli to try again.");
  });

  test("expired GitHub token, sign-in fails with an HTTP error: never a guest; says why and exits 1", async () => {
    const r = await startup({ storedToken: STALE_GITHUB, deviceFails: true });
    expect(r.code).toBe(1);
    expect(r.requests).not.toContain("POST /auth/guest");
    expect(r.launched).toBeUndefined();
    const line = r.logs.find((l) => l.startsWith("Couldn't finish sign-in: "));
    expect(line).toBeDefined();
    expect(line!.endsWith(". Run npx -y free-pi-cli@latest again to retry.")).toBe(true);
    expect(line).not.toContain("..");
    expect(r.logs.join("\n")).not.toContain("didn't finish");
  });

  test("expired GitHub token without a TTY exits with the sign-in message; no guest session over the stored credential", async () => {
    const r = await startup({ storedToken: STALE_GITHUB, tty: false });
    expect(r.code).toBe(1);
    expect(r.requests).not.toContain("POST /auth/guest");
    expect(r.launched).toBeUndefined();
    expect(r.stored).toBe(STALE_GITHUB);
    expect(r.logs.join("\n")).toContain("interactively");
  });

  test.each(["stale-jwt", "a.b", "a.!!!.c", "h.bm90LWpzb24.s"])(
    "an undecodable token (%s) keeps the current behavior with no prompt",
    async (token) => {
      const r = await startup({ storedToken: token, choice: "signin" });
      expect(r.prompts).toBe(0);
      expect(r.requests).toContain("POST /auth/guest");
      expect(r.launched).toEqual({ jwt: GUEST_TOKEN, guest: true });
    },
  );
});

describe("expired login: no second consent, credentials kept until replaced", () => {
  test("expired GitHub token with a current local receipt: no consent prompt; the new token replaces the old one", async () => {
    const r = await startup({ storedToken: STALE_GITHUB, receipt: CONSENT_VERSION });
    expect(r.consentTexts).toEqual([]);
    expect(r.launched).toEqual({ jwt: ISSUED_TOKEN, guest: false });
    expect(r.stored).toBe(ISSUED_TOKEN);
  });

  test("expired GitHub token without a local receipt: the consent screen is shown (the sign-in can create a new account)", async () => {
    const r = await startup({ storedToken: STALE_GITHUB });
    expect(r.consentTexts).toEqual(["first-run"]);
    expect(r.stored).toBe(ISSUED_TOKEN);
  });

  test("expired GitHub token with a receipt for an older version: the consent screen is shown", async () => {
    const r = await startup({ storedToken: STALE_GITHUB, receipt: "3" });
    expect(r.consentTexts).toEqual(["first-run"]);
  });

  test("an accepted consent screen writes the local receipt", async () => {
    const r = await startup({ storedToken: null });
    expect(JSON.parse(readFileSync(join(r.dir, "consent.json"), "utf8")).version).toBe(CONSENT_VERSION);
  });

  test("expired GitHub token, abandoned sign-in: the stored credentials stay, so the next run hits the expired path again", async () => {
    const r = await startup({ storedToken: STALE_GITHUB, deviceExpiresNow: true, receipt: CONSENT_VERSION });
    expect(r.consentTexts).toEqual([]);
    expect(r.stored).toBe(STALE_GITHUB);
    const again = await startup({ storedToken: STALE_GITHUB, dir: r.dir, stub: r.stub, deviceExpiresNow: true });
    expect(again.logs.join("\n")).toContain(SIGNIN_EXPIRED_LINE);
    expect(again.consentTexts).toEqual([]);
    expect(again.requests).not.toContain("POST /auth/guest");
    expect(again.stored).toBe(STALE_GITHUB);
  });

  test("expired guest token who signs in is asked consent once (the sign-in creates a new account)", async () => {
    const r = await startup({ storedToken: STALE_GUEST, choice: "signin", receipt: CONSENT_VERSION });
    expect(r.consentTexts).toEqual(["first-run"]);
    expect(r.stored).toBe(ISSUED_TOKEN);
  });

  test("expired guest token who stays a guest gets a new guest account, so consent is asked for it", async () => {
    const r = await startup({ storedToken: STALE_GUEST, choice: "guest" });
    expect(r.consentTexts).toEqual(["first-run"]);
    expect(r.stored).toBe(GUEST_TOKEN);
  });

  test("an account whose recorded consent is older is asked the re-consent text after signing in again, and it is sent", async () => {
    const r = await startup({ storedToken: STALE_GITHUB, issuedConsent: "1", receipt: CONSENT_VERSION });
    expect(r.consentTexts).toHaveLength(1);
    expect(r.consentTexts[0]).toContain("asks again next time");
    expect(r.requests).toContain("POST /me/consent");
    expect(r.launched).toEqual({ jwt: ISSUED_TOKEN, guest: false });
  });
});

describe("Astra fixes: credentials kept until replaced, stale account consent updated", () => {
  test("non-TTY run with an expired GitHub token that cannot ask consent keeps the stored credentials", async () => {
    const r = await startup({ storedToken: STALE_GITHUB, tty: false, declineConsent: true });
    expect(r.code).toBe(1);
    expect(r.stored).toBe(STALE_GITHUB);
  });

  test("expired guest who continues as a guest keeps the old credentials when the guest start and sign-in both fail", async () => {
    const r = await startup({ storedToken: STALE_GUEST, choice: "guest", guestRefused: true, deviceFails: true }).catch(() => undefined);
    const stored = await loadJwt(join(lastDir!, "credentials.json"));
    expect(r?.launched).toBeUndefined();
    expect(stored).toBe(STALE_GUEST);
  });

  test("consent shown before sign-in, account consent older: the new consent is sent without a second screen", async () => {
    const r = await startup({ storedToken: STALE_GITHUB, issuedConsent: "1" });
    expect(r.consentTexts).toEqual(["first-run"]);
    expect(r.requests).toContain("POST /me/consent");
    expect(r.launched).toEqual({ jwt: ISSUED_TOKEN, guest: false });
  });
});

describe("regression: first run", () => {
  test("a brand-new guest session is not immediately asked to sign in, and a brand-new run has no sign-in request", async () => {
    const r = await startup({ storedToken: null, choice: "signin" });
    expect(r.prompts).toBe(0);
    expect(r.requests).toContain("POST /auth/guest");
    expect(r.requests).not.toContain("POST /auth/github/device");
    expect(r.launched).toEqual({ jwt: GUEST_TOKEN, guest: true });
  });

  test("an expired guest who presses Esc is not prompted a second time after the new guest session starts", async () => {
    const r = await startup({ storedToken: STALE_GUEST, choice: "guest" });
    expect(r.prompts).toBe(1);
  });
});

describe("review fixes", () => {
  test("consent not confirmed (startup check failed): the returning-guest prompt is not offered", async () => {
    const r = await startup({ storedToken: GUEST_TOKEN, choice: "signin", consentCheckFails: true });
    expect(r.prompts).toBe(0);
    expect(r.requests).not.toContain("POST /auth/github/device");
    expect(r.launched).toEqual({ jwt: GUEST_TOKEN, guest: true });
  });

  test("a required update that shows up only after sign-in still blocks the launch", async () => {
    const r = await startup({ storedToken: GUEST_TOKEN, choice: "signin", versionAfterLogin: { action: "block" } });
    expect(r.code).toBe(1);
    expect(r.launched).toBeUndefined();
    expect(r.logs.join("\n")).toContain("below the required minimum");
  });
});
