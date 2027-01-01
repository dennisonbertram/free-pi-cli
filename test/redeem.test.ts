import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFreePiCommandsExtension, type CreateCommandsOptions } from "../src/commands";
import * as cliArgs from "../src/cli-args";
import { saveJwt } from "../src/credentials";
import { run, type RunDeps } from "../src/run";

type Notify = { msg: string; type?: string };
type Handler = (args: string, ctx: { ui: { notify(m: string, t?: string): void } }) => unknown;

/** Registers the real commands extension against a fake pi and returns its /redeem handler. */
function redeemHandler(opts: CreateCommandsOptions): { handler: Handler; description: string } | undefined {
  const commands = new Map<string, { handler: Handler; description: string }>();
  const ext = createFreePiCommandsExtension(opts);
  (ext as unknown as { factory: (pi: unknown) => void }).factory({
    on: () => {},
    registerCommand: (name: string, c: { handler: Handler; description: string }) => commands.set(name, c),
  });
  return commands.get("redeem");
}

async function redeemWith(
  args: string,
  respond: (url: string, init?: RequestInit) => Response | Promise<Response>,
  extra: Partial<CreateCommandsOptions> = {},
) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = ((url: URL | string, init?: RequestInit) => {
    calls.push({ url: url.toString(), init });
    return Promise.resolve(respond(url.toString(), init));
  }) as unknown as typeof fetch;
  const notes: Notify[] = [];
  const cmd = redeemHandler({ baseUrl: "https://api.test", getToken: () => "jwt-abc", fetchImpl, ...extra });
  expect(cmd).toBeDefined();
  await cmd!.handler(args, { ui: { notify: (msg, type) => notes.push({ msg, type }) } });
  return { calls, notes };
}

const err = (status: number, code: string, message: string) => Response.json({ code, message }, { status });

describe("/redeem", () => {
  test("is registered with a one-line description", () => {
    const cmd = redeemHandler({ baseUrl: "https://api.test", getToken: () => "t" });
    expect(cmd?.description).toContain("code");
    expect(cmd?.description).not.toContain("\n");
  });

  test("success: POSTs the code with the user's token and says how many credits were added and what they have now", async () => {
    const { calls, notes } = await redeemWith("FREEPI-ABCD-2345", () => Response.json({ ok: true, credits_added: 10_000, balance: 12_500 }));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.test/me/redeem");
    expect(calls[0]!.init?.method).toBe("POST");
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe("Bearer jwt-abc");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ code: "FREEPI-ABCD-2345" });
    expect(notes).toEqual([{ msg: "Added 10,000 credits. You now have 12,500 credits.", type: "info" }]);
  });

  test("success with a sentence from the server (credit locked to a model) shows that sentence", async () => {
    const message = "Added 5,000 credits for Ultra Private. They work on Ultra Private only and last 3 days.";
    const { notes } = await redeemWith("ULTRAPRIVATE", () => Response.json({ ok: true, credits_added: 5000, balance: 5000, message }));
    expect(notes).toEqual([{ msg: message, type: "info" }]);
  });

  test("trims the pasted code", async () => {
    const { calls } = await redeemWith("  FREEPI-ABCD-2345  ", () => Response.json({ ok: true, credits_added: 1, balance: 1 }));
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ code: "FREEPI-ABCD-2345" });
  });

  test("each refusal shows the server's friendly message as a warning, never a red error", async () => {
    const cases: Array<[number, string, string]> = [
      [404, "not_found", "That code isn't valid. Check it and try again."],
      [403, "not_yours", "That code belongs to a different GitHub account."],
      [410, "expired", "That code has expired."],
      [409, "already_redeemed", "That code has already been used."],
      [429, "rate_limited", "Too many attempts. Try again in a little while."],
      [403, "guest_login_required", "Sign in with GitHub to redeem a code. Run /login."],
    ];
    for (const [status, code, message] of cases) {
      const { notes } = await redeemWith("FREEPI-ABCD-2345", () => err(status, code, message));
      expect(notes).toEqual([{ msg: message, type: "warning" }]);
    }
  });

  test("no code typed: shows usage and does not call the server", async () => {
    const { calls, notes } = await redeemWith("   ", () => Response.json({}));
    expect(calls).toHaveLength(0);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.msg).toContain("/redeem FREEPI-");
    expect(notes[0]!.type).toBe("info");
  });

  test("a guest is told to sign in without calling the server", async () => {
    const { calls, notes } = await redeemWith("FREEPI-ABCD-2345", () => Response.json({}), { isGuest: () => true });
    expect(calls).toHaveLength(0);
    expect(notes).toEqual([{ msg: "Sign in with GitHub to redeem a code. Run /login.", type: "warning" }]);
  });

  test("a network failure is one friendly line and never throws", async () => {
    const { notes } = await redeemWith("FREEPI-ABCD-2345", () => {
      throw new Error("ECONNREFUSED");
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.msg).toContain("Couldn't reach Freepi");
    expect(notes[0]!.msg).not.toContain("ECONNREFUSED");
  });

  test("a server error without a known code is a friendly line, not a stack trace", async () => {
    const { notes } = await redeemWith("FREEPI-ABCD-2345", () => new Response("boom", { status: 500 }));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.msg).toContain("Couldn't redeem");
  });
});

describe("--redeem flag", () => {
  test("parseRedeemFlag reads the code from `--redeem CODE` and `--redeem=CODE`", () => {
    expect(cliArgs.parseRedeemFlag(["--redeem", "FREEPI-ABCD-2345"])).toEqual({ requested: true, code: "FREEPI-ABCD-2345" });
    expect(cliArgs.parseRedeemFlag(["--redeem=FREEPI-ABCD-2345"])).toEqual({ requested: true, code: "FREEPI-ABCD-2345" });
    expect(cliArgs.parseRedeemFlag(["--continue"])).toEqual({ requested: false, code: undefined });
    expect(cliArgs.parseRedeemFlag(["--redeem"])).toEqual({ requested: true, code: undefined });
  });

  test("it is a run flag, not an unknown argument, and the help lists it", () => {
    expect(cliArgs.parseCliArgs(["--redeem", "FREEPI-ABCD-2345"])).toEqual({ kind: "run" });
    expect(cliArgs.parseCliArgs(["--redeem=FREEPI-ABCD-2345"])).toEqual({ kind: "run" });
    expect(cliArgs.HELP_TEXT).toContain("--redeem <code>");
  });

  function deps(url: string, dir: string, log: (m: string) => void, launches: string[]): RunDeps {
    return {
      baseUrl: url,
      agentDir: dir,
      credentialsPath: join(dir, "credentials.json"),
      promptConsent: async () => true,
      openBrowser: () => {},
      sleep: async () => {},
      launchPi: async (o) => {
        for (const n of o.startupNotes ?? []) log(n);
        launches.push("launched");
      },
      log,
      checkClientVersion: async () => ({ action: "ok" }),
      maybeSelfUpdate: async (action) => (action === "notice" ? "notice" : "blocked"),
    };
  }

  function stubServer(redeem: { status?: number; body: unknown }, guest = false) {
    const seen: Array<{ method: string; path: string; auth: string | null; body: string }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        seen.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization"), body: await req.text() });
        if (url.pathname === "/me") return Response.json({ user_id: "u1", handle: "octocat", remaining_usd_today: 5, ...(guest ? { guest: true } : {}) });
        if (url.pathname === "/me/redeem") return Response.json(redeem.body, { status: redeem.status ?? 200 });
        return new Response("not found", { status: 404 });
      },
    });
    return { url: `http://localhost:${server.port}`, seen, stop: () => server.stop(true) };
  }

  test("`--redeem CODE` redeems at startup, prints the result, and still starts the session", async () => {
    const stub = stubServer({ body: { ok: true, credits_added: 10_000, balance: 10_000 } });
    const dir = mkdtempSync(join(tmpdir(), "free-pi-redeem-"));
    await saveJwt(join(dir, "credentials.json"), "test-jwt", { issuer: stub.url });
    const logs: string[] = [];
    const launches: string[] = [];
    try {
      const code = await run(deps(stub.url, dir, (m) => logs.push(m), launches), ["node", "free-pi-cli", "--redeem", "FREEPI-ABCD-2345"]);
      expect(code).toBe(0);
    } finally {
      stub.stop();
    }
    const post = stub.seen.find((r) => r.path === "/me/redeem");
    expect(post?.method).toBe("POST");
    expect(post?.auth).toBe("Bearer test-jwt");
    expect(JSON.parse(post!.body)).toEqual({ code: "FREEPI-ABCD-2345" });
    expect(logs.join("\n")).toContain("Added 10,000 credits. You now have 10,000 credits.");
    expect(launches).toEqual(["launched"]);
  });

  test("a refused code is printed as a friendly line and the session still starts", async () => {
    const stub = stubServer({ status: 409, body: { code: "already_redeemed", message: "That code has already been used." } });
    const dir = mkdtempSync(join(tmpdir(), "free-pi-redeem-"));
    await saveJwt(join(dir, "credentials.json"), "test-jwt", { issuer: stub.url });
    const logs: string[] = [];
    const launches: string[] = [];
    try {
      expect(await run(deps(stub.url, dir, (m) => logs.push(m), launches), ["node", "free-pi-cli", "--redeem=FREEPI-ABCD-2345"])).toBe(0);
    } finally {
      stub.stop();
    }
    expect(logs.join("\n")).toContain("That code has already been used.");
    expect(launches).toEqual(["launched"]);
  });

  test("a guest is told to sign in and the code is never sent", async () => {
    const stub = stubServer({ body: {} }, true);
    const dir = mkdtempSync(join(tmpdir(), "free-pi-redeem-"));
    await saveJwt(join(dir, "credentials.json"), "guest-jwt", { issuer: stub.url });
    const logs: string[] = [];
    try {
      await run(deps(stub.url, dir, (m) => logs.push(m), []), ["node", "free-pi-cli", "--redeem", "FREEPI-ABCD-2345"]);
    } finally {
      stub.stop();
    }
    expect(stub.seen.some((r) => r.path === "/me/redeem")).toBe(false);
    expect(logs.join("\n")).toContain("Sign in with GitHub to redeem a code");
  });
});
