import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAttributionPath, saveAttribution } from "../src/attribution";
import { CONSENT_VERSION } from "../src/consent";
import { saveJwt } from "../src/credentials";
import { parseSourceAnswer, run, type RunDeps } from "../src/run";
import { buildRuntimeOptions } from "../src/pi-launch";
import { createSourceQuestionExtension, sourceAskedPath } from "../src/source-question";

const jwtWith = (claims: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

let stops: Array<() => void> = [];
afterEach(() => {
  stops.forEach((s) => s());
  stops = [];
  delete process.env.FREEPI_SRC;
});

async function go(opts: {
  tty?: boolean;
  argv?: string[];
  saved?: string;
  consent?: boolean;
  storedToken?: string;
  env?: string;
  /** The question was already shown on this device. */
  askedBefore?: boolean;
}) {
  const guestBodies: Array<Record<string, unknown>> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/auth/guest") {
        guestBodies.push((await req.json()) as Record<string, unknown>);
        return Response.json({ token: "guest-jwt", guest: true, allowance_usd: "0.03", remaining_usd: "0.03" });
      }
      if (p === "/auth/github/device") return Response.json({ session_id: "s1", user_code: "A", verification_uri: "https://github.com/login/device", interval: 0 });
      if (p === "/auth/consent") return Response.json({ ok: true });
      if (p === "/auth/token") return Response.json({ token: "gh-jwt" });
      if (p === "/me" && req.headers.get("authorization") === "Bearer valid-jwt") {
        return Response.json({ user_id: "u1", handle: "octocat", remaining_usd_today: 1, consent_version: CONSENT_VERSION });
      }
      if (p === "/me") return new Response(null, { status: 401 });
      return new Response("nf", { status: 404 });
    },
  });
  stops.push(() => server.stop(true));
  const dir = mkdtempSync(join(tmpdir(), "free-pi-srcq-"));
  const credentialsPath = join(dir, "credentials.json");
  if (opts.storedToken) await saveJwt(credentialsPath, opts.storedToken, { issuer: `http://localhost:${server.port}` });
  if (opts.saved) await saveAttribution(getAttributionPath(dir), { signup_src: opts.saved });
  if (opts.env) process.env.FREEPI_SRC = opts.env;
  if (opts.askedBefore) writeFileSync(sourceAskedPath(dir), "");
  const logs: string[] = [];
  let askSource: boolean | undefined;
  let launched = false;
  const deps: RunDeps = {
    baseUrl: `http://localhost:${server.port}`,
    agentDir: dir,
    credentialsPath,
    promptConsent: async () => opts.consent ?? true,
    openBrowser: () => {},
    sleep: async () => {},
    launchPi: async (o) => {
      launched = true;
      askSource = o.askSource;
    },
    log: (m) => void logs.push(m),
    checkClientVersion: async () => ({ action: "ok" }),
    maybeSelfUpdate: async () => "blocked",
    stdinIsTTY: opts.tty ?? true,
    promptGuestSignin: async () => "guest",
  };
  const code = await run(deps, ["node", "free-pi", ...(opts.argv ?? [])]);
  return { code, asked: launched && askSource === true, body: guestBodies[0], logs };
}

/** Drives the TUI extension the way pi does: agent_end handlers, awaited, with a select dialog. */
function tui(pick: string | undefined | "throw", server?: { baseUrl: string; getToken: () => string }) {
  const dir = mkdtempSync(join(tmpdir(), "free-pi-srcq-tui-"));
  const handlers: Array<(e: unknown, c: unknown) => unknown> = [];
  createSourceQuestionExtension({ agentDir: dir, ...server }).factory({ on: (_e, h) => void handlers.push(h) });
  const titles: string[] = [];
  const ctx = {
    ui: {
      select: async (title: string, options: string[]) => {
        titles.push(title);
        expect(options).toEqual(["Skip", "YouTube", "Search", "X", "Reddit", "Friend", "Other"]);
        if (pick === "throw") throw new Error("no ui");
        return pick;
      },
    },
  };
  const end = (stopReason: string) => handlers[0]!({ messages: [{ role: "user" }, { role: "assistant", stopReason }] }, ctx);
  const file = () => {
    try {
      return JSON.parse(readFileSync(getAttributionPath(dir), "utf8")) as { signup_src?: string };
    } catch {
      return {};
    }
  };
  return { end, titles, file, dir };
}

/** A stub server that records POST /me/signup-src calls. */
function srcServer() {
  const calls: Array<{ auth: string | null; body: unknown }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/me/signup-src") {
        calls.push({ auth: req.headers.get("authorization"), body: await req.json() });
        return Response.json({ ok: true, set: true });
      }
      return new Response("nf", { status: 404 });
    },
  });
  stops.push(() => server.stop(true));
  return { calls, baseUrl: `http://localhost:${server.port}` };
}

describe("parseSourceAnswer", () => {
  test("maps each option, by number", () => {
    const m = ["1", "2", "3", "4", "5", "6"].map(parseSourceAnswer);
    expect(m).toEqual(["asked-youtube", "asked-search", "asked-x", "asked-reddit", "asked-friend", "asked-other"]);
  });
  test("skip, invalid and missing input give nothing", () => {
    for (const v of ["", "  ", "0", "7", "x", "youtube", undefined]) expect(parseSourceAnswer(v)).toBeUndefined();
    expect(parseSourceAnswer(" 3 ")).toBe("asked-x");
  });
});

describe("first-run source question is asked after the first answer, not before", () => {
  test("a first run launches with the question pending and asks nothing before the guest start", async () => {
    const r = await go({});
    expect(r.code).toBe(0);
    expect(r.asked).toBe(true);
    expect(r.body).toBeDefined();
    expect(r.body?.signup_src).toBeUndefined();
  });
  test("a referral code does not suppress it", async () => {
    expect((await go({ argv: ["--ref", "Friend99"] })).asked).toBe(true);
  });
  test("not asked when --src, FREEPI_SRC or a saved src exists; a saved src still reaches the guest start", async () => {
    expect((await go({ argv: ["--src", "foo"] })).asked).toBe(false);
    expect((await go({ env: "envsrc" })).asked).toBe(false);
    const r = await go({ saved: "google" });
    expect(r.asked).toBe(false);
    expect(r.body?.signup_src).toBe("google");
  });
  test("not asked again once it was shown on this device (local asked flag)", async () => {
    expect((await go({ askedBefore: true })).asked).toBe(false);
  });
  test("not asked when not interactive, when consent is declined, or for an expired former user", async () => {
    expect((await go({ tty: false })).asked).toBe(false);
    expect((await go({ consent: false })).asked).toBe(false);
    expect((await go({ storedToken: jwtWith({ guest: true, exp: 1 }) })).asked).toBe(false);
    expect((await go({ storedToken: jwtWith({ sub: "u", exp: 1 }) })).asked).toBe(false);
  });
});

describe("stored-token path", () => {
  test("a valid stored sign-in that never saw the question is asked it", async () => {
    expect((await go({ storedToken: "valid-jwt" })).asked).toBe(true);
  });
  test("not asked again once shown, with a saved source, or without a terminal", async () => {
    expect((await go({ storedToken: "valid-jwt", askedBefore: true })).asked).toBe(false);
    expect((await go({ storedToken: "valid-jwt", saved: "google" })).asked).toBe(false);
    expect((await go({ storedToken: "valid-jwt", tty: false })).asked).toBe(false);
  });
});

describe("source question in the TUI", () => {
  test("asked once, after the first answer that finished; the pick is saved to attribution.json", async () => {
    const t = tui("Friend");
    await t.end("toolUse");
    await t.end("error");
    expect(t.titles).toEqual([]);
    await t.end("stop");
    expect(t.titles).toEqual(["How did you find free-pi? (optional)"]);
    expect(t.file().signup_src).toBe("asked-friend");
    await t.end("stop");
    expect(t.titles).toHaveLength(1);
  });
  test("Skip, Esc and a failing dialog save nothing and never throw", async () => {
    for (const pick of ["Skip", undefined, "throw"] as const) {
      const t = tui(pick);
      await t.end("stop");
      expect(t.titles).toHaveLength(1);
      expect(t.file().signup_src).toBeUndefined();
    }
  });
});

describe("source question never blocks the session", () => {
  test("a dialog that never closes (replaced by another one) times out as a skip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "free-pi-srcq-hang-"));
    const handlers: Array<(e: unknown, c: unknown) => unknown> = [];
    createSourceQuestionExtension({ agentDir: dir, timeoutMs: 50 }).factory({ on: (_e, h) => void handlers.push(h) });
    let signal: AbortSignal | undefined;
    const ctx = { ui: { select: (_t: string, _o: string[], opts?: { signal?: AbortSignal }) => ((signal = opts?.signal), new Promise<string | undefined>(() => {})) } };
    const result = await Promise.race([
      Promise.resolve(handlers[0]!({ messages: [{ role: "assistant", stopReason: "stop" }] }, ctx)).then(() => "returned"),
      Bun.sleep(1000).then(() => "hung"),
    ]);
    expect(result).toBe("returned");
    expect(signal?.aborted).toBe(true);
  });
});

describe("source answer reaches the server", () => {
  test("a pick is sent to POST /me/signup-src with the session token", async () => {
    const srv = srcServer();
    const t = tui("Reddit", { baseUrl: srv.baseUrl, getToken: () => "guest-jwt" });
    await t.end("stop");
    expect(srv.calls).toEqual([{ auth: "Bearer guest-jwt", body: { signup_src: "asked-reddit" } }]);
  });
  test("Skip sends nothing, but the question still counts as asked", async () => {
    const srv = srcServer();
    const t = tui("Skip", { baseUrl: srv.baseUrl, getToken: () => "guest-jwt" });
    await t.end("stop");
    expect(srv.calls).toEqual([]);
    expect(existsSync(sourceAskedPath(t.dir))).toBe(true);
  });
  test("a failing server call never throws and the answer stays in attribution.json", async () => {
    const t = tui("Friend", { baseUrl: "http://127.0.0.1:9", getToken: () => "guest-jwt" });
    await t.end("stop");
    expect(t.file().signup_src).toBe("asked-friend");
  });
  test("the question runs before the guest sign-in, so the sign-in carries the answer", () => {
    const opts = buildRuntimeOptions(
      { baseUrl: "http://example.test", jwt: "guest-jwt", guest: true, askSource: true, agentDir: mkdtempSync(join(tmpdir(), "free-pi-srcq-order-")) },
      "session-a",
    );
    const names = opts.extensionNames;
    expect(names).toContain("free-pi-source-question");
    expect(names).toContain("free-pi-guest-login");
    expect(names.indexOf("free-pi-source-question")).toBeLessThan(names.indexOf("free-pi-guest-login"));
  });
});
