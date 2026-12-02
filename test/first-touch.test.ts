import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAttributionPath, saveAttribution } from "../src/attribution";
import { run, type RunDeps } from "../src/run";

// The stored first-touch ?src= / ?ref= must beat a later flag in everything sent to the server.
interface Captured {
  guest?: Record<string, unknown>;
  consent?: Record<string, unknown>;
}

function startStub(guestStatus: number, captured: Captured) {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/auth/guest") {
        captured.guest = (await req.json()) as Record<string, unknown>;
        if (guestStatus === 403) {
          return Response.json({ code: "guest_unavailable", message: "sign in", reason: "disabled" }, { status: 403 });
        }
        return Response.json({ token: "guest-jwt", guest: true, allowance_usd: "0.030000", remaining_usd: "0.030000" });
      }
      if (req.method === "POST" && url.pathname === "/auth/github/device") {
        return Response.json({ session_id: "s1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 0 });
      }
      if (req.method === "POST" && url.pathname === "/auth/consent") {
        captured.consent = (await req.json()) as Record<string, unknown>;
        return Response.json({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/auth/token") return Response.json({ token: "gh-jwt" });
      if (req.method === "GET" && url.pathname === "/me") return Response.json({ user_id: "u1", handle: "x", remaining_usd_today: 1 });
      return new Response("not found", { status: 404 });
    },
  });
  return server;
}

async function firstRun(guestStatus: number): Promise<Captured> {
  const captured: Captured = {};
  const server = startStub(guestStatus, captured);
  const dir = mkdtempSync(join(tmpdir(), "free-pi-first-touch-"));
  await saveAttribution(getAttributionPath(dir), { signup_src: "twitter", referral_code: "Friend99" });
  const deps: RunDeps = {
    baseUrl: `http://localhost:${server.port}`,
    agentDir: dir,
    credentialsPath: join(dir, "credentials.json"),
    promptConsent: async () => true,
    openBrowser: () => {},
    sleep: async () => {},
    launchPi: async () => {},
    log: () => {},
    checkClientVersion: async () => ({ action: "ok" }),
    maybeSelfUpdate: async () => "blocked",
  };
  try {
    // A later visit supplies different flags; first touch must still win.
    expect(await run(deps, ["node", "free-pi", "--src", "later-campaign", "--ref", "Other1234"])).toBe(0);
  } finally {
    server.stop(true);
  }
  return captured;
}

describe("first-touch attribution wins over newer flags", () => {
  test("POST /auth/guest carries the stored src/ref, not the later flags", async () => {
    const c = await firstRun(200);
    expect(c.guest).toMatchObject({ signup_src: "twitter", referral_code: "friend99" });
  });

  test("POST /auth/consent (guest unavailable -> device login) carries the stored src/ref", async () => {
    const c = await firstRun(403);
    expect(c.consent).toMatchObject({ signup_src: "twitter", referral_code: "friend99" });
  });
});
