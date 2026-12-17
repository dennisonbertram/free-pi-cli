import { beforeEach, describe, expect, test } from "bun:test";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { resetAllowanceCache, updateAllowanceCache } from "../src/allowance-counter";
import { CHANGELOG_HIGHLIGHTS } from "../src/changelog";
import { setPickerEntries } from "../src/model-picker";
import {
  buyCredits,
  closeOtherSession,
  createFreePiCommandsExtension,
  installLoginHandler,
  installLogoutHandler,
  LOGOUT_DONE_LINE,
  LOGOUT_LOCAL_ONLY_LINE,
  LOGOUT_OTHER_SERVER_REPLACED_LINE,
  logoutStatusLine,
  LOGOUT_NOT_SIGNED_IN_LINE,
  openPrivacyPolicy,
  openTos,
  openDashboard,
  DASHBOARD_URL,
  PRIVACY_URL,
  RENAME_MAX,
  renameSession,
  resetLoginAttemptForTests,
  runLogin,
  runUpdate,
  SPEND_BONUS_USAGE,
  SPEND_MODE_ASK,
  SPEND_MODE_AUTO,
  spendBonusCredits,
  showInvite,
  showReferrals,
  showUsage,
  showWhatsNew,
  TERMS_URL,
} from "../src/commands";
import {
  createSavedCreditsGuard,
  NOT_NOW,
  SPEND_BONUS_DESCRIPTION,
  USE_THEM,
  type SavedCreditsGuard,
  type SpendMode,
} from "../src/saved-credits";
import type { BigTurnGuard } from "../src/big-turn";

beforeEach(() => {
  resetLoginAttemptForTests(); // the sign-in guard is module-wide; an unsettled attempt from an earlier test must not leak
});

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return ((url: URL | string, init?: RequestInit) =>
    Promise.resolve(handler(url.toString(), init))) as unknown as typeof fetch;
}
function notifyCtx() {
  const notes: Array<{ msg: string; type?: string }> = [];
  return {
    ctx: { ui: { notify: (msg: string, type?: "info" | "warning" | "error") => notes.push({ msg, type }) } },
    notes,
  };
}

describe("/close-other-session (closeOtherSession)", () => {
  test("released:true → 'cleared' line, POSTs /session/reset with the Bearer JWT", async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const fetchImpl = fakeFetch((url, init) => {
      seen = { url, init };
      return Response.json({ released: true });
    });
    const { ctx, notes } = notifyCtx();
    await closeOtherSession({ baseUrl: "https://api.test", getToken: () => "jwt-abc", fetchImpl }, ctx);
    expect(seen?.url).toBe("https://api.test/session/reset");
    expect(seen?.init?.method).toBe("POST");
    expect((seen?.init?.headers as Record<string, string>)?.authorization).toBe("Bearer jwt-abc");
    expect(notes[0]?.msg).toContain("Cleared your other session");
  });

  test("released:false → 'No other session was running.'", async () => {
    const { ctx, notes } = notifyCtx();
    await closeOtherSession(
      { baseUrl: "https://api.test", getToken: () => "t", fetchImpl: fakeFetch(() => Response.json({ released: false })) },
      ctx,
    );
    expect(notes[0]?.msg).toContain("No other session was running");
  });

  test("non-200 → friendly error, never throws", async () => {
    const { ctx, notes } = notifyCtx();
    await closeOtherSession(
      { baseUrl: "https://api.test", getToken: () => "t", fetchImpl: fakeFetch(() => new Response("boom", { status: 500 })) },
      ctx,
    );
    expect(notes[0]?.type).toBe("error");
    expect(notes[0]?.msg).toContain("Couldn't reset");
  });

  test("network failure → friendly error, never throws", async () => {
    const { ctx, notes } = notifyCtx();
    await closeOtherSession(
      {
        baseUrl: "https://api.test",
        getToken: () => "t",
        fetchImpl: fakeFetch(() => {
          throw new Error("down");
        }),
      },
      ctx,
    );
    expect(notes[0]?.type).toBe("error");
    expect(notes[0]?.msg).toContain("Couldn't reach");
  });
});

describe("/whats-new (showWhatsNew)", () => {
  // Asserted against CHANGELOG_HIGHLIGHTS rather than hardcoded version
  // strings: this test named 0.2.6 and so broke on every release, which
  // teaches people to edit the assertion instead of reading it.
  test("prints the three most recent entries, newest first", () => {
    const { ctx, notes } = notifyCtx();
    showWhatsNew(ctx);
    expect(notes).toHaveLength(1);
    const expected = CHANGELOG_HIGHLIGHTS.slice(0, 3);
    expect(expected.length).toBeGreaterThan(0);
    for (const entry of expected) {
      expect(notes[0]?.msg).toContain(`v${entry.version}`);
      // Card wraps long bullets across lines, so collapse whitespace before matching.
      const normalized = (notes[0]?.msg ?? "").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
      for (const highlight of entry.highlights) {
        expect(normalized).toContain(highlight);
      }
    }
  });

  test("stops at three entries even when more exist", () => {
    const { ctx, notes } = notifyCtx();
    showWhatsNew(ctx);
    const shown = (notes[0]?.msg ?? "").split("\n").filter((l) => /│\s+v\d+\.\d+\.\d+\s+│/.test(l));
    expect(shown).toHaveLength(Math.min(3, CHANGELOG_HIGHLIGHTS.length));
  });

  test("shows upcoming release highlights first when a newer version is available", () => {
    const { ctx, notes } = notifyCtx();
    showWhatsNew(ctx, {
      cliVersion: "0.6.35",
      updateLatest: "0.6.36",
      serverWhatsNew: [{ version: "0.6.36", highlights: ["New server-advertised feature."] }],
      env: {},
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]?.msg).toContain("Available in Freepi 0.6.36");
    expect(notes[0]?.msg).toContain("New server-advertised feature.");
    expect(notes[0]?.msg).toContain("Installed: Freepi 0.6.35");
  });

  test("under npx, shows exact npx upgrade command instead of /update", () => {
    const { ctx, notes } = notifyCtx();
    showWhatsNew(ctx, {
      cliVersion: "0.6.35",
      updateLatest: "0.6.38",
      serverWhatsNew: [{ version: "0.6.38", highlights: ["Candidate highlight."] }],
      env: { npm_command: "exec" },
    });
    expect(notes[0]?.msg).toContain("npx -y free-pi-cli@0.6.38");
    expect(notes[0]?.msg).not.toContain("run /update");
  });
});

describe("/update (runUpdate)", () => {
  test("npx run → reports already-latest when no newer target, does not install", async () => {
    const { ctx, notes } = notifyCtx();
    let installed = false;
    await runUpdate(ctx, {
      env: { npm_command: "exec" },
      installLatest: async () => {
        installed = true;
        return { ok: true };
      },
    });
    expect(installed).toBe(false);
    expect(notes[0]?.msg).toContain("always fetches the latest");
  });

  test("npx run with newer advertised target → shows exact npx command", async () => {
    const { ctx, notes } = notifyCtx();
    await runUpdate(ctx, {
      env: { npm_command: "exec" },
      cliVersion: "0.6.35",
      targetVersion: "0.6.38",
    });
    expect(notes[0]?.msg).toContain("npx -y free-pi-cli@0.6.38");
  });

  test("global install with targetVersion → installs exact advertised version", async () => {
    const { ctx, notes } = notifyCtx();
    const specs: string[] = [];
    await runUpdate(ctx, {
      env: {},
      targetVersion: "0.6.38",
      installLatest: async (spec) => {
        specs.push(spec);
        return { ok: true };
      },
    });
    expect(specs).toEqual(["free-pi-cli@0.6.38"]);
    expect(notes[0]?.msg).toContain("free-pi-cli@0.6.38");
    expect(notes.at(-1)?.msg).toContain("Updated");
  });

  test("global install, success → 'Updated — restart'", async () => {
    const { ctx, notes } = notifyCtx();
    await runUpdate(ctx, { env: {}, installLatest: async () => ({ ok: true }) });
    expect(notes.at(-1)?.msg).toContain("Updated");
    expect(notes.at(-1)?.type).toBe("info");
  });

  test("global install, failure → friendly error with manual command", async () => {
    const { ctx, notes } = notifyCtx();
    await runUpdate(ctx, { env: {}, installLatest: async () => ({ ok: false }) });
    expect(notes.at(-1)?.type).toBe("error");
    expect(notes.at(-1)?.msg).toContain("npm install -g free-pi-cli@latest");
  });

  /** Records the spawn call and emits on the fake child; never launches a real process. */
  function spawnRecorder(emit: (child: EventEmitter) => void = (c) => c.emit("close", 0)) {
    const calls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> = [];
    const impl = ((cmd: string, args: string[], options: Record<string, unknown>) => {
      calls.push({ cmd, args, options });
      const child = new EventEmitter();
      queueMicrotask(() => emit(child));
      return child;
    }) as unknown as typeof spawn;
    return { impl, calls };
  }

  // The trusted node + the npm-cli.js npm ships beside it. The install must
  // spawn `execPath <npm-cli.js>` — never a bare "npm" through PATH, where a
  // repo's node_modules/.bin/npm shim wins even with cwd set to HOME.
  const FAKE_EXEC = "C:\\tools\\node.exe";
  const WIN_NPM_CLI = win32.join("C:/tools", "node_modules", "npm", "bin", "npm-cli.js");

  test("win32 default install spawns node.exe on npm-cli.js, shell:false — a bare `npm` resolves npm.cmd through cwd/PATH, exactly what a hostile repo exploits", async () => {
    const { impl, calls } = spawnRecorder();
    const { ctx, notes } = notifyCtx();
    await runUpdate(ctx, {
      env: {},
      spawnImpl: impl,
      platform: "win32",
      home: "C:\\Users\\victim",
      execPath: FAKE_EXEC,
      exists: () => true,
    });
    expect(calls).toEqual([
      {
        cmd: FAKE_EXEC,
        args: [WIN_NPM_CLI, "install", "-g", "free-pi-cli@latest"],
        options: { stdio: "ignore", shell: false, windowsHide: true, cwd: "C:\\Users\\victim", env: { PATH: "C:\\tools", ComSpec: "C:\\Windows\\System32\\cmd.exe" } },
      },
    ]);
    expect(notes.at(-1)?.msg).toContain("Updated");
  });

  test.each(["darwin", "linux"] as const)("%s default install spawns the running node on npm-cli.js, no shell, home cwd", async (platform) => {
    const { impl, calls } = spawnRecorder();
    const { ctx } = notifyCtx();
    const execPath = "/fake/node/bin/node";
    await runUpdate(ctx, { env: {}, spawnImpl: impl, platform, home: "/home/victim", execPath, exists: () => true });
    expect(calls).toEqual([
      {
        cmd: execPath,
        args: [posix.join("/fake/node", "lib", "node_modules", "npm", "bin", "npm-cli.js"), "install", "-g", "free-pi-cli@latest"],
        options: { stdio: "ignore", shell: false, windowsHide: true, cwd: "/home/victim", env: { PATH: "/fake/node/bin" } },
      },
    ]);
  });

  test("default install excludes inherited npm and Node configuration from the spawn environment", async () => {
    const { impl, calls } = spawnRecorder();
    const { ctx } = notifyCtx();
    await runUpdate(ctx, {
      env: {
        NpM_Config_Registry: "https://registry.invalid",
        npm_CONFIG_script_shell: "/untrusted/shell",
        Node_Options: "--require /untrusted/node.js",
        NODE_PATH: "/untrusted/modules",
        HOME: "/home/victim",
        PATH: "relative:/some/node_modules/.bin:/usr/bin",
      },
      spawnImpl: impl,
      platform: "linux",
      home: "/home/victim",
      execPath: "/fake/node/bin/node",
      exists: () => true,
    });
    expect(calls[0]?.options.env).toEqual({ HOME: "/home/victim", PATH: "/fake/node/bin:/usr/bin" });
  });

  test("npm-cli.js missing or broken beside node -> no spawn at all, failure notice (bounded failure, not a PATH fallback)", async () => {
    const { impl, calls } = spawnRecorder();
    const { ctx, notes } = notifyCtx();
    await runUpdate(ctx, { env: {}, spawnImpl: impl, platform: "linux", home: "/home/victim", execPath: "/fake/node/bin/node", exists: () => false });
    expect(calls).toEqual([]);
    expect(notes.at(-1)?.type).toBe("error");
    expect(notes.at(-1)?.msg).toContain("npm install -g free-pi-cli@latest");
  });

  test("default install maps a non-zero exit and a spawn error to the failure notice", async () => {
    const failing = spawnRecorder((c) => c.emit("close", 1));
    const { ctx, notes } = notifyCtx();
    await runUpdate(ctx, { env: {}, spawnImpl: failing.impl, platform: "linux", home: "/home/victim", execPath: "/fake/node/bin/node", exists: () => true });
    expect(notes.at(-1)?.type).toBe("error");
    expect(notes.at(-1)?.msg).toContain("npm install -g free-pi-cli@latest");

    const erring = spawnRecorder((c) => c.emit("error", new Error("spawn npm ENOENT")));
    const c2 = notifyCtx();
    await runUpdate(c2.ctx, { env: {}, spawnImpl: erring.impl, platform: "linux", home: "/home/victim", execPath: "/fake/node/bin/node", exists: () => true });
    expect(c2.notes.at(-1)?.type).toBe("error");
    expect(c2.notes.at(-1)?.msg).toContain("npm install -g free-pi-cli@latest");
  });
});

describe("/buy-credits (buyCredits)", () => {
  const BUY_URL = "https://api.test/buy/tok123";
  function ctx(): { ctx: { ui: { notify(m: string, t?: string): void } }; notes: Array<{ m: string; t?: string }> } {
    const notes: Array<{ m: string; t?: string }> = [];
    return { ctx: { ui: { notify: (m: string, t?: string) => void notes.push({ m, t }) } }, notes };
  }
  function opts(body: unknown, status = 200) {
    const requests: Array<{ url: string; method?: string }> = [];
    const opened: string[] = [];
    const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method });
      return status === 200 ? Response.json(body) : new Response("nope", { status });
    }) as unknown as typeof fetch;
    return {
      o: { baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl, openBrowserImpl: (u: string) => void opened.push(u) },
      requests,
      opened,
    };
  }

  test("buy_url present → opens it and notifies with the URL; only a GET /me was made", async () => {
    const { o, requests, opened } = opts({ buy_url: BUY_URL });
    const c = ctx();
    await buyCredits(o, c.ctx);
    expect(opened).toEqual([BUY_URL]);
    expect(c.notes).toHaveLength(1);
    expect(c.notes[0]!.m).toContain(BUY_URL);
    expect(c.notes[0]!.t).toBe("info");
    expect(requests).toEqual([{ url: "https://api.test/me", method: undefined }]);
  });

  test("buy_url absent (old server) → 'not available' notice, nothing opened", async () => {
    const { o, opened } = opts({ user_id: "u1" });
    const c = ctx();
    await buyCredits(o, c.ctx);
    expect(opened).toEqual([]);
    expect(c.notes[0]!.m).toBe("Buying credits is not available on this server yet.");
  });

  test("HTTP 500 and a thrown fetch → friendly error, never throws", async () => {
    const { o } = opts({}, 500);
    const c = ctx();
    await buyCredits(o, c.ctx);
    expect(c.notes[0]!.t).toBe("error");
    expect(c.notes[0]!.m).toBe("Freepi is having trouble right now (HTTP 500). Try again in a minute.");
    const throwing = { baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl: (async () => { throw new Error("offline"); }) as unknown as typeof fetch, openBrowserImpl: () => {} };
    const c2 = ctx();
    await buyCredits(throwing, c2.ctx);
    expect(c2.notes[0]!.m).toBe("Couldn't reach Freepi — check your connection.");
  });
});

describe("/tos (openTos)", () => {
  test("opens the terms URL and notifies with it; no fetch made", async () => {
    const requests: string[] = [];
    const opened: string[] = [];
    const fetchImpl = (async (input: URL | string) => {
      requests.push(String(input));
      return Response.json({});
    }) as unknown as typeof fetch;
    const o = { baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl, openBrowserImpl: (u: string) => void opened.push(u) };
    const { ctx, notes } = notifyCtx();
    await openTos(o, ctx);
    expect(opened).toEqual([TERMS_URL]);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.msg).toBe(`Opening the Terms of Service in your browser: ${TERMS_URL}`);
    expect(notes[0]?.type).toBe("info");
    expect(requests).toEqual([]);
  });
});

describe("/privacy-policy (openPrivacyPolicy)", () => {
  test("opens the privacy URL and notifies with it; no fetch made", async () => {
    const requests: string[] = [];
    const opened: string[] = [];
    const fetchImpl = (async (input: URL | string) => {
      requests.push(String(input));
      return Response.json({});
    }) as unknown as typeof fetch;
    const o = { baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl, openBrowserImpl: (u: string) => void opened.push(u) };
    const { ctx, notes } = notifyCtx();
    await openPrivacyPolicy(o, ctx);
    expect(opened).toEqual([PRIVACY_URL]);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.msg).toBe(`Opening the Privacy Policy in your browser: ${PRIVACY_URL}`);
    expect(notes[0]?.type).toBe("info");
    expect(requests).toEqual([]);
  });
});

describe("/usage (showUsage)", () => {
  const STATS = {
    user_id: "u1", handle: "octocat", tier: "young", cap_usd_today: 1.125, spent_usd_today: 0.195, remaining_usd_today: 0.93,
    credit_usd: 3.75, credit_credits: 50000, allowance_credits: 15000, remaining_credits_today: 12400,
    refill_at: "2026-10-15T00:00:00.000Z", lane: "standard", bonus_credits: 50000,
    request_count_today: 3, prompt_tokens_today: 120, completion_tokens_today: 60,
    lifetime: { spent_usd: 4.2, prompt_tokens: 900, completion_tokens: 400, request_count: 12 },
  };
  test("notifies credits left + refill, never dollars, from GET /me/stats", async () => {
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => { urls.push(url); return Response.json(STATS); });
    const { ctx, notes } = notifyCtx();
    await showUsage({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl }, ctx);
    expect(urls).toEqual(["https://api.test/me/stats"]);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.type).toBe("info");
    expect(notes[0]!.msg.split("\n")).toEqual([
      "account: @octocat",
      "tier: young",
      "12,400 / 15,000 credits left today · refills 8:00 PM ET",
      "credit: 50,000 credits remaining",
      "today tokens: 120 prompt / 60 completion",
      "lifetime: 900 prompt / 400 completion tokens",
      "buy more credits: /buy-credits",
      "see details at freepi.ai/dashboard",
    ]);
    expect(notes[0]!.msg).not.toMatch(/\$/);
  });
  test("server error → one error notice, never throws", async () => {
    const { ctx, notes } = notifyCtx();
    await showUsage({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl: fakeFetch(() => new Response("x", { status: 503 })) }, ctx);
    expect(notes[0]!.type).toBe("error");
    expect(notes[0]!.msg).toContain("503");
  });
});

describe("/login", () => {
  test("registers the command and completes device flow", async () => {
    const names: string[] = [];
    const ext = createFreePiCommandsExtension({
      baseUrl: "https://api.test",
      getToken: () => "guest-jwt",
    });
    (ext as unknown as { factory: (pi: { on: () => void; registerCommand: (n: string) => void; registerMcpServer?: () => void; getMcpServers?: () => unknown[] }) => void }).factory({
      on: () => {},
      registerCommand: (n: string) => names.push(n),
      registerMcpServer: () => {},
      getMcpServers: () => [],
    });
    // pi owns /login; registering it would print an "[Extension issues]" conflict warning at startup.
    expect(names).not.toContain("login");
    expect(names).toContain("dashboard");
    expect(names).not.toContain("support");
    const mode: Record<string, unknown> = { showStatus() {}, showWarning() {}, showError() {} };
    installLoginHandler(mode, { baseUrl: "https://api.test", getToken: () => "guest-jwt" });
    expect(typeof mode.handleLoginCommand).toBe("function");

    const { ctx, notes } = notifyCtx();
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          return Response.json({
            session_id: "s",
            user_code: "AA-BB",
            verification_uri: "https://github.com/login/device",
            interval: 0,
          });
        }
        if (url.pathname === "/auth/consent" || url.pathname === "/telemetry/funnel") {
          return Response.json({ ok: true });
        }
        if (url.pathname === "/auth/token") return Response.json({ token: "gh-jwt" });
        return new Response("no", { status: 404 });
      },
    });
    try {
      let saved: string | undefined;
      await runLogin(
        {
          baseUrl: server.url.toString(),
          getToken: () => "guest-jwt",
          openBrowserImpl: () => {},
          onLogin: (t) => {
            saved = t;
          },
        },
        ctx,
      );
      expect(saved).toBe("gh-jwt");
      expect(notes.some((n) => n.msg.includes("free daily allowance"))).toBe(true);
      expect(notes.some((n) => n.msg.includes("conversation continues"))).toBe(false);
      // The session already runs on the new token (onLogin), so no arm may tell the user to restart.
      expect(notes.some((n) => /restart/i.test(n.msg))).toBe(false);

      notes.length = 0;
      saved = undefined;
      await runLogin(
        {
          baseUrl: server.url.toString(),
          getToken: () => "guest-jwt",
          openBrowserImpl: () => {},
          variant: "treatment",
          onLogin: (t) => {
            saved = t;
          },
        },
        ctx,
      );
      expect(saved as string | undefined).toBe("gh-jwt");
      expect(notes.some((n) => n.msg.includes("conversation continues"))).toBe(true);
      expect(notes.some((n) => n.msg.includes("free daily allowance"))).toBe(false);
      expect(notes.some((n) => /restart/i.test(n.msg))).toBe(false);
    } finally {
      server.stop(true);
    }
  });
});

describe("/invite", () => {
  const ME_REFERRAL = {
    code: "k7m2p9xq",
    share_url: "https://freepi.ai/?ref=k7m2p9xq",
    share_line: "Invite a friend: you both get +5k credits/day for 30 days.",
    leaderboard_opt_in: false,
  };

  test("prints the code, the link, and the share line, from GET /me/referral with the Bearer JWT", async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const { ctx, notes } = notifyCtx();
    await showInvite(
      {
        baseUrl: "https://api.test",
        getToken: () => "jwt-1",
        fetchImpl: fakeFetch((url, init) => {
          seen = { url, init };
          return Response.json(ME_REFERRAL);
        }),
      },
      ctx,
    );
    expect(seen?.url).toBe("https://api.test/me/referral");
    expect((seen?.init?.headers as Record<string, string>).authorization).toBe("Bearer jwt-1");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.msg.split("\n")).toEqual([
      "Your invite code: k7m2p9xq",
      "Your invite link: https://freepi.ai/?ref=k7m2p9xq",
      "Invite a friend: you both get +5k credits/day for 30 days.",
    ]);
  });

  test("a guest is told to sign in and no request is made", async () => {
    let calls = 0;
    const { ctx, notes } = notifyCtx();
    await showInvite(
      { baseUrl: "https://api.test", getToken: () => "g", isGuest: () => true, fetchImpl: fakeFetch(() => (calls++, Response.json(ME_REFERRAL))) },
      ctx,
    );
    expect(calls).toBe(0);
    expect(notes[0]!.msg).toContain("Sign in to invite");
    expect(notes[0]!.msg).toContain("/login");
    expect(notes[0]!.msg).not.toContain("k7m2p9xq");
  });

  test("a server-side guest refusal shows the server's message", async () => {
    const { ctx, notes } = notifyCtx();
    await showInvite(
      {
        baseUrl: "https://api.test",
        getToken: () => "g",
        fetchImpl: fakeFetch(() => Response.json({ code: "guest_unavailable", message: "Sign in with GitHub to invite. Run /login." }, { status: 403 })),
      },
      ctx,
    );
    expect(notes[0]).toEqual({ msg: "Sign in with GitHub to invite. Run /login.", type: "warning" });
  });

  test("an unreachable or erroring server is one error notice, never a throw", async () => {
    const { ctx, notes } = notifyCtx();
    await showInvite({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl: fakeFetch(() => new Response("x", { status: 500 })) }, ctx);
    await showInvite({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl: (() => Promise.reject(new Error("down"))) as unknown as typeof fetch }, ctx);
    expect(notes.map((n) => n.type)).toEqual(["error", "error"]);
  });
});

describe("/referrals", () => {
  const status = (over: Record<string, unknown> = {}) => ({
    signups: 0,
    qualified: 0,
    active_bonuses: 0,
    active_bonus_credits_per_day: 0,
    latest_bonus_ends_at: null,
    own_bonus: null,
    ...over,
  });
  const run = async (body: unknown, extra: Record<string, unknown> = {}) => {
    const { ctx, notes } = notifyCtx();
    let url = "";
    await showReferrals(
      { baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl: fakeFetch((u) => ((url = u), Response.json(body))), ...extra },
      ctx,
    );
    return { notes, url };
  };

  test("empty state points at /invite", async () => {
    const { notes, url } = await run(status());
    expect(url).toBe("https://api.test/me/referral/status");
    expect(notes[0]!.msg).toBe("No referrals yet. Run /invite to get your link.");
  });

  test("shows signups, qualified, active bonuses with total extra credits/day, and when the latest ends", async () => {
    const { notes } = await run(
      status({ signups: 4, qualified: 2, active_bonuses: 2, active_bonus_credits_per_day: 10000, latest_bonus_ends_at: "2026-11-22T10:00:00.000Z" }),
    );
    expect(notes[0]!.msg.split("\n")).toEqual([
      "Signups via your code: 4",
      "Qualified (made a first request): 2",
      "Active bonuses: 2 (+10,000 credits/day extra)",
      "Latest bonus ends: Nov 22, 2026",
    ]);
  });

  test("includes your own signup bonus when you have one, even with no referrals yet", async () => {
    const { notes } = await run(status({ own_bonus: { credits_per_day: 5000, ends_at: "2026-12-01T00:00:00.000Z" } }));
    expect(notes[0]!.msg.split("\n")).toEqual([
      "No referrals yet. Run /invite to get your link.",
      "Your signup bonus: +5,000 credits/day until Dec 1, 2026",
    ]);
  });

  test("a guest is told to sign in and no request is made", async () => {
    let calls = 0;
    const { ctx, notes } = notifyCtx();
    await showReferrals(
      { baseUrl: "https://api.test", getToken: () => "g", isGuest: () => true, fetchImpl: fakeFetch(() => (calls++, Response.json(status()))) },
      ctx,
    );
    expect(calls).toBe(0);
    expect(notes[0]!.msg).toContain("Sign in to invite");
  });

  test("server error is one error notice", async () => {
    const { ctx, notes } = notifyCtx();
    await showReferrals({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl: fakeFetch(() => new Response("x", { status: 503 })) }, ctx);
    expect(notes[0]!.type).toBe("error");
  });
});

describe("model_select allowance notify", () => {
  test("treatment notifies remaining credits; control is silent", () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t" });
    (ext as unknown as { factory: (pi: { on: (n: string, h: (e: unknown, c: unknown) => void) => void; registerCommand: (n: string) => void; registerMcpServer?: () => void; getMcpServers?: () => unknown[] }) => void }).factory({
      on: (name, handler) => {
        handlers.set(name, handler);
      },
      registerCommand: () => {},
      registerMcpServer: () => {},
      getMcpServers: () => [],
    });
    expect(handlers.has("model_select")).toBe(true);

    resetAllowanceCache();
    const { ctx, notes } = notifyCtx();
    handlers.get("model_select")!({}, ctx);
    expect(notes).toEqual([]);

    updateAllowanceCache({
      remaining_credits_today: 12_400,
      allowance_credits: 15_000,
      refill_at: "2026-10-15T00:00:00.000Z",
      visible_allowance: true,
    });
    handlers.get("model_select")!({}, ctx);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.msg).toContain("credits left today");
    expect(notes[0]!.msg).not.toMatch(/handoff|trace|session logging|training data/i);
  });
});

describe("model_select switch-context notice", () => {
  const P = "free-pi";
  function setup() {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t" });
    (ext as unknown as { factory: (pi: unknown) => void }).factory({ on: (n: string, h: (e: unknown, c: unknown) => void) => handlers.set(n, h), registerCommand: () => {}, registerMcpServer: () => {}, getMcpServers: () => [] });
    setPickerEntries([
      { provider: P, id: "paid", display_name: "Paid One", access: "premium_only", usage_x: "24" },
      { provider: P, id: "free", display_name: "Free One", access: "free" },
    ]);
    resetAllowanceCache();
    const notes: Array<{ msg: string; type?: string }> = [];
    const mk = (tokens?: number) => ({ getContextUsage: () => (tokens == null ? undefined : { tokens }), ui: { notify: (msg: string, type?: string) => notes.push({ msg, type }) } });
    return { fire: (model: object, tokens: number | undefined, previousModel?: object) => handlers.get("model_select")!({ model, previousModel }, mk(tokens)), notes };
  }
  const paid = { provider: P, id: "paid" };
  test("paid switch with context warns with tokens and multiplier", () => {
    const { fire, notes } = setup();
    fire(paid, 58_400, { provider: P, id: "free" });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.type).toBe("warning");
    expect(notes[0]!.msg).toContain("about 58k tokens");
    expect(notes[0]!.msg).toContain("Paid One uses ~24x the credits");
    expect(notes[0]!.msg).toContain("/new");
  });
  test("free switch is silent (big-turn.ts covers it on the first send)", () => {
    const { fire, notes } = setup();
    fire({ provider: P, id: "free" }, 10_000, paid);
    expect(notes).toEqual([]);
  });
  test("low context, no context, or same model: silent", () => {
    const { fire, notes } = setup();
    fire(paid, 1500);
    fire(paid, undefined);
    fire(paid, 60_000, paid);
    expect(notes).toEqual([]);
  });
});

describe("referral slash commands are registered", () => {
  test("/invite and /referrals appear next to the other commands", () => {
    const names: string[] = [];
    const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t" });
    (ext as unknown as { factory: (pi: { on: () => void; registerCommand: (n: string) => void }) => void }).factory({
      on: () => {},
      registerCommand: (n: string) => names.push(n),
    });
    expect(names).toContain("invite");
    expect(names).toContain("referrals");
  });
});

describe("installLoginHandler output", () => {
  test("every info line stays in the status text (pi's showStatus replaces, so lines accumulate)", async () => {
    const shown: string[] = [];
    const mode: Record<string, unknown> = {
      showStatus: (m: string) => shown.push(m),
      showWarning() {},
      showError() {},
    };
    const server = Bun.serve({
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname === "/auth/github/device"
          ? Response.json({ session_id: "s", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 1 })
          : Response.json({ ok: true }),
    });
    installLoginHandler(mode, { baseUrl: `http://localhost:${server.port}`, getToken: () => "t", openBrowserImpl: () => true });
    const run = (mode.handleLoginCommand as () => Promise<void>)();
    await Bun.sleep(300);
    server.stop(true);
    void run;
    const last = shown[shown.length - 1];
    expect(last).toContain("https://github.com/login/device");
    expect(last).toContain("ABCD-1234");
    expect(last).toContain("Waiting for GitHub");
  });
});

describe("pi /login dispatch", () => {
  test("pi still routes /login through InteractiveMode.handleLoginCommand (the method we override)", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const file = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js", import.meta.url));
    const src = readFileSync(file, "utf8");
    expect(src).toContain("async handleLoginCommand(");
    expect(src).toMatch(/text === "\/login"[\s\S]{0,200}await this\.handleLoginCommand\(/);
  });
  test("a start failure tells the user why, not just 'Couldn't finish'", async () => {
    const shown: string[] = [];
    const mode: Record<string, unknown> = { showStatus: (m: string) => shown.push(m), showWarning() {}, showError: (m: string) => shown.push(m) };
    const server = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 503 }) });
    installLoginHandler(mode, { baseUrl: `http://localhost:${server.port}`, getToken: () => "t", openBrowserImpl: () => true });
    await (mode.handleLoginCommand as () => Promise<void>)();
    server.stop(true);
    expect(shown.join("\n")).toContain("HTTP 503");
    expect(shown.join("\n")).toContain("Couldn't finish sign-in: Freepi is having trouble right now (HTTP 503). Try again in a minute. Run /login to try again.");
  });
});

describe("pi built-in name collisions", () => {
  test("no registered command shares a name with a pi built-in slash command", async () => {
    const { BUILTIN_SLASH_COMMANDS } = await import(
      "../node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js"
    );
    const builtin = new Set((BUILTIN_SLASH_COMMANDS as readonly { name: string }[]).map((c) => c.name));
    const names: string[] = [];
    const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t" });
    (ext as unknown as { factory: (pi: unknown) => void }).factory({
      on: () => {},
      registerCommand: (n: string) => names.push(n),
      registerMcpServer: () => {},
      getMcpServers: () => [],
    });
    expect(names.filter((n) => builtin.has(n))).toEqual([]);
  });
  test("bundled skill is named freepi-security-audit (no clash with Cloudflare's)", async () => {
    const { readFileSync, existsSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const { join } = await import("node:path");
    // fileURLToPath + join: URL.pathname is "/C:/..." on Windows; \r? covers CRLF checkouts.
    const dir = fileURLToPath(new URL("../skills/", import.meta.url));
    expect(existsSync(join(dir, "security-audit"))).toBe(false);
    expect(readFileSync(join(dir, "freepi-security-audit", "SKILL.md"), "utf8")).toMatch(/^name: freepi-security-audit\r?$/m);
  });
  test("every bundled skill has SKILL.md frontmatter matching its folder (incl. ux-paths, ux-flow)", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const { join } = await import("node:path");
    const dir = fileURLToPath(new URL("../skills/", import.meta.url));
    const names = readdirSync(dir);
    expect(names).toContain("ux-paths");
    expect(names).toContain("ux-flow");
    for (const n of names) {
      const fm = readFileSync(join(dir, n, "SKILL.md"), "utf8").split(/\r?\n/);
      expect(fm[0]).toBe("---");
      expect(fm).toContain(`name: ${n}`);
      const d = fm.find((l) => l.startsWith("description: "));
      expect(d).toBeTruthy();
      expect(d!.length - "description: ".length).toBeLessThanOrEqual(1024); // pi limit
    }
  });
  test("every gated skill has SKILL.md frontmatter matching its folder (incl. create-video)", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const { join } = await import("node:path");
    // skills-gated/ ships in the package but is loaded per-account, not for everyone
    // (pi-launch.ts adds a folder only when its feature is enabled).
    const dir = fileURLToPath(new URL("../skills-gated/", import.meta.url));
    const names = readdirSync(dir);
    expect(names).toContain("create-video");
    for (const n of names) {
      const fm = readFileSync(join(dir, n, "SKILL.md"), "utf8").split(/\r?\n/);
      expect(fm[0]).toBe("---");
      expect(fm).toContain(`name: ${n}`);
      const d = fm.find((l) => l.startsWith("description: "));
      expect(d).toBeTruthy();
      expect(d!.length - "description: ".length).toBeLessThanOrEqual(1024); // pi limit
    }
  });
});

describe("installLogoutHandler (/logout)", () => {
  async function setup(
    token: boolean,
    guest: boolean,
    extra: { baseUrl?: string; fetchImpl?: typeof fetch; getCredentials?: () => { token: string; issuer?: string } } = {},
  ) {
    const dir = await mkdtemp(join(tmpdir(), "fp-logout-"));
    const credentialsPath = join(dir, "credentials.json");
    if (token) await Bun.write(credentialsPath, JSON.stringify({ token: "jwt" }));
    const shown: string[] = [];
    let shutdowns = 0;
    const mode: Record<string, unknown> = {
      showStatus: (m: string) => shown.push(m),
      showWarning() {},
      showError() {},
      shutdown: () => void shutdowns++,
      showOAuthSelector: () => shown.push("pi provider picker"),
    };
    const errors: string[] = [];
    mode.showError = (m: string) => errors.push(m);
    const atExit: string[] = [];
    installLogoutHandler(mode, {
      credentialsPath,
      isGuest: () => guest,
      printAtExit: (l) => atExit.push(l),
      ...extra,
    });
    return { mode, shown, errors, atExit, credentialsPath, shutdowns: () => shutdowns };
  }

  const signedInJwt = (sub: string) =>
    `h.${Buffer.from(JSON.stringify({ sub, iat: 1_700_000_000 })).toString("base64url")}.s`;

  test("replaces pi's handler, removes the free-pi token, says so, and exits", async () => {
    const t = await setup(true, false);
    await (t.mode.showOAuthSelector as (m: string) => Promise<void>)("logout");
    expect(await Bun.file(t.credentialsPath).exists()).toBe(false);
    expect(t.shown).toEqual([LOGOUT_DONE_LINE]);
    expect(LOGOUT_DONE_LINE).toBe("Signed out of Freepi. Restart Freepi to sign in again.");
    expect(t.shutdowns()).toBe(1);
    expect(t.atExit).toEqual([LOGOUT_DONE_LINE]);
  });

  test("cleanup fails after credentials.json is deleted: still signed out and exits, but the miss is noted", async () => {
    const t = await setup(true, false);
    // attribution.json is a non-empty directory, so its rm({force}) rejects.
    const attr = join(dirname(t.credentialsPath), "attribution.json");
    await mkdir(join(attr, "x"), { recursive: true });
    await (t.mode.showOAuthSelector as (m: string) => Promise<void>)("logout");
    expect(await Bun.file(t.credentialsPath).exists()).toBe(false);
    expect(t.shown).toHaveLength(1);
    // The sign-out line stands, but the attribution miss is surfaced — no false clean sweep.
    expect(t.shown[0]).toContain("Signed out of Freepi");
    expect(t.shown[0]).toContain("attribution");
    expect(t.errors).toEqual([]);
    expect(t.shutdowns()).toBe(1);
  });

  test("credentials cannot be removed: reports the error, stays running, never rejects", async () => {
    const t = await setup(false, false);
    // credentials.json is a non-empty directory: the credential reader rejects the path.
    await mkdir(join(t.credentialsPath, "x"), { recursive: true });
    await (t.mode.showOAuthSelector as (m: string) => Promise<void>)("logout");
    expect(t.errors.length).toBe(1);
    expect(t.errors[0]).toMatch(/^Couldn't sign out: .*\. Try: npx -y free-pi-cli@latest logout$/);
    expect(t.shown).toEqual([]);
    expect(t.shutdowns()).toBe(0);
  });

  test("guest (even with a stored guest token): says not signed in, keeps the token, does not exit", async () => {
    const t = await setup(true, true);
    await (t.mode.showOAuthSelector as (m: string) => Promise<void>)("logout");
    expect(await Bun.file(t.credentialsPath).exists()).toBe(true);
    expect(t.shown).toEqual([LOGOUT_NOT_SIGNED_IN_LINE]);
    expect(LOGOUT_NOT_SIGNED_IN_LINE).toBe("You're not signed in to Freepi.");
    expect(t.shutdowns()).toBe(0);
  });

  test("revokes server-side via POST /auth/logout-all with the session's Bearer token before deleting it", async () => {
    const jwt = signedInJwt("user-1");
    let credsPath = "";
    const seen: { url: string; method?: string; authorization?: string; fileExistedAtCall: boolean }[] = [];
    const fetchImpl = ((url: URL | string, init?: RequestInit) => {
      seen.push({
        url: url.toString(),
        method: init?.method,
        authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
        fileExistedAtCall: existsSync(credsPath),
      });
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as unknown as typeof fetch;
    const t = await setup(false, false, { baseUrl: "https://api.test", fetchImpl, getCredentials: () => ({ token: jwt, issuer: "https://api.test" }) });
    credsPath = t.credentialsPath;
    await Bun.write(t.credentialsPath, JSON.stringify({ token: jwt, issuer: "https://api.test" }));
    await (t.mode.showOAuthSelector as (m: string) => Promise<void>)("logout");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://api.test/auth/logout-all");
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.authorization).toBe(`Bearer ${jwt}`);
    expect(seen[0]!.fileExistedAtCall).toBe(true);
    expect(t.shown).toEqual([LOGOUT_DONE_LINE]);
    expect(t.atExit).toEqual([LOGOUT_DONE_LINE]);
    expect(t.shutdowns()).toBe(1);
  });

  test("credentials file replaced by another sign-in: revokes THIS session's token and preserves the file", async () => {
    const mine = signedInJwt("user-1");
    const theirs = signedInJwt("user-2");
    const seen: { url: string; authorization?: string }[] = [];
    const fetchImpl = ((url: URL | string, init?: RequestInit) => {
      seen.push({
        url: url.toString(),
        authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
      });
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as unknown as typeof fetch;
    // This TUI runs on `mine`; another terminal signed in as `theirs` and replaced credentials.json.
    const t = await setup(false, false, { baseUrl: "https://api.freepi.ai", fetchImpl, getCredentials: () => ({ token: mine, issuer: "https://api.freepi.ai" }) });
    await Bun.write(t.credentialsPath, JSON.stringify({ token: theirs, issuer: "https://api.freepi.ai" }));
    await (t.mode.showOAuthSelector as (m: string) => Promise<void>)("logout");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://api.freepi.ai/auth/logout-all");
    // The revoke carries this session's own token — never the replacement in the file.
    expect(seen[0]!.authorization).toBe(`Bearer ${mine}`);
    // The other sign-in's credentials are left in place.
    expect(await Bun.file(t.credentialsPath).json()).toEqual({ token: theirs, issuer: "https://api.freepi.ai" });
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]).toContain("different sign-in");
    expect(t.shown[0]).toContain("left in place");
    expect(t.shutdowns()).toBe(1);
  });

  test("token issued by another origin than this run's target: never transmitted, local sign-out warns", async () => {
    const jwt = signedInJwt("user-1");
    const seen: string[] = [];
    const fetchImpl = ((url: URL | string) => {
      seen.push(url.toString());
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as unknown as typeof fetch;
    // A production sign-in inside a session pointing at another server (FREEPI_BASE_URL).
    const t = await setup(false, false, { baseUrl: "https://staging.example.com", fetchImpl, getCredentials: () => ({ token: jwt, issuer: "https://api.freepi.ai" }) });
    await Bun.write(t.credentialsPath, JSON.stringify({ token: jwt, issuer: "https://api.freepi.ai" }));
    await (t.mode.showOAuthSelector as (m: string) => Promise<void>)("logout");
    expect(seen).toHaveLength(0); // never sent to the wrong origin
    expect(await Bun.file(t.credentialsPath).exists()).toBe(false); // local sign-out still happens
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]).toContain("different Freepi server");
    expect(t.shutdowns()).toBe(1);
  });

  test("issuer mismatch plus a replaced file says the replacement was preserved", async () => {
    const line = logoutStatusLine({
      code: 0,
      remote: "issuer-mismatch",
      local: "replaced",
      attributionFailed: false,
    });
    expect(line).toBe(LOGOUT_OTHER_SERVER_REPLACED_LINE);
    expect(line).toContain("left in place");
    expect(line).not.toContain("Signed out locally");
  });

  test("remote revoke fails: still signs out locally and exits, but warns the sign-in may still work elsewhere", async () => {
    const jwt = signedInJwt("user-1");
    const fetchImpl = fakeFetch(() => {
      throw new Error("fetch failed");
    });
    const t = await setup(false, false, { baseUrl: "https://api.test", fetchImpl, getCredentials: () => ({ token: jwt, issuer: "https://api.test" }) });
    await Bun.write(t.credentialsPath, JSON.stringify({ token: jwt, issuer: "https://api.test" }));
    await (t.mode.showOAuthSelector as (m: string) => Promise<void>)("logout");
    expect(await Bun.file(t.credentialsPath).exists()).toBe(false);
    expect(t.shown).toEqual([LOGOUT_LOCAL_ONLY_LINE]);
    expect(LOGOUT_LOCAL_ONLY_LINE).toContain("could not reach Freepi");
    expect(LOGOUT_LOCAL_ONLY_LINE).toContain("Sign out of all terminals");
    expect(t.atExit).toEqual([LOGOUT_LOCAL_ONLY_LINE]);
    expect(t.errors).toEqual([]);
    expect(t.shutdowns()).toBe(1);
  });
});

describe("/exit", () => {
  test("registers /exit and runs the same graceful shutdown as /quit", async () => {
    const cmds: Record<string, { description: string; handler: (a: string, c: unknown) => unknown }> = {};
    const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t" });
    (ext as unknown as { factory: (pi: unknown) => void }).factory({
      on: () => {},
      registerCommand: (n: string, c: (typeof cmds)[string]) => (cmds[n] = c),
      registerMcpServer: () => {},
      getMcpServers: () => [],
    });
    expect(cmds.exit?.description).toContain("/quit");
    let shutdowns = 0;
    const calls: string[] = [];
    await cmds.exit.handler("", { isIdle: () => true, abort: () => calls.push("abort"), shutdown: () => shutdowns++ });
    expect(shutdowns).toBe(1);
    expect(calls).toEqual([]);
    // Streaming: abort first, then shutdown.
    await cmds.exit.handler("", { isIdle: () => false, abort: () => calls.push("abort"), shutdown: () => calls.push("shutdown") });
    expect(calls).toEqual(["abort", "shutdown"]);
  });
});

describe("/dashboard (openDashboard)", () => {
  test("opens the dashboard URL without a token, prints it, makes no fetch", async () => {
    const opened: string[] = [];
    const fetchImpl = (async () => {
      throw new Error("no fetch expected");
    }) as unknown as typeof fetch;
    const o = { baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl, openBrowserImpl: (u: string) => void opened.push(u) };
    const { ctx, notes } = notifyCtx();
    await openDashboard(o, ctx);
    expect(DASHBOARD_URL).toBe("https://freepi.ai/dashboard");
    expect(opened).toEqual([DASHBOARD_URL]);
    expect(notes[0]?.msg).toContain(DASHBOARD_URL);
  });
});

describe("/rename", () => {
  /** The pi ExtensionAPI surface /rename touches, backed by a mutable name. */
  function fakePi(current: string | undefined = undefined) {
    const state = { name: current };
    const pi = {
      setSessionName: (n: string) => {
        state.name = n;
      },
      getSessionName: () => state.name,
    };
    return { pi, state };
  }

  test("the extension registers /rename and it names the current session", async () => {
    const cmds: Record<string, { description: string; handler: (a: string, c: unknown) => unknown }> = {};
    const { pi, state } = fakePi();
    const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t" });
    (ext as unknown as { factory: (p: unknown) => void }).factory({
      on: () => {},
      registerCommand: (n: string, c: (typeof cmds)[string]) => (cmds[n] = c),
      registerMcpServer: () => {},
      getMcpServers: () => [],
      ...pi,
    });
    expect(cmds.rename).toBeDefined();
    const { ctx, notes } = notifyCtx();
    await cmds.rename.handler("auth rework", ctx);
    expect(state.name).toBe("auth rework");
    expect(notes).toEqual([{ msg: "Session name set: auth rework. If you have not sent a message yet, the name is saved with your first message.", type: "info" }]);
  });

  test("trims the argument; empty input shows the current name or usage", () => {
    const { pi, state } = fakePi("existing name");
    const { ctx, notes } = notifyCtx();
    renameSession(pi, "   ", ctx);
    expect(notes).toEqual([{ msg: "Session name: existing name", type: "info" }]);
    const empty = fakePi();
    const c2 = notifyCtx();
    renameSession(empty.pi, "", c2.ctx);
    expect(c2.notes).toEqual([{ msg: "Usage: /rename <name>", type: "warning" }]);
    expect(empty.state.name).toBeUndefined();
    expect(state.name).toBe("existing name");
  });

  test("an overly long name is refused, not stored", () => {
    const { pi, state } = fakePi();
    const { ctx, notes } = notifyCtx();
    renameSession(pi, "x".repeat(RENAME_MAX + 1), ctx);
    expect(state.name).toBeUndefined();
    expect(notes[0]?.type).toBe("error");
    expect(notes[0]?.msg).toContain(String(RENAME_MAX));
    renameSession(pi, "x".repeat(RENAME_MAX), ctx);
    expect(state.name).toBe("x".repeat(RENAME_MAX));
  });

  test("the limit counts characters, not UTF-16 units", () => {
    const { pi, state } = fakePi();
    const { ctx } = notifyCtx();
    renameSession(pi, "😀".repeat(RENAME_MAX), ctx);
    expect(state.name).toBe("😀".repeat(RENAME_MAX));
  });
});

function spendGuard(opts: { mode?: SpendMode; writeOk?: boolean; check?: SavedCreditsGuard["check"] } = {}) {
  const state: { mode: SpendMode; resets: number; writes: SpendMode[]; checks: number } = { mode: opts.mode ?? "ask", resets: 0, writes: [], checks: 0 };
  const guard: SavedCreditsGuard = {
    check: (args) => {
      state.checks++;
      return (opts.check ?? (() => Promise.resolve({ decision: "send" as const })))(args);
    },
    accept: () => {},
    reset: () => {
      state.resets++;
    },
    mode: () => state.mode,
    setMode: (m) => {
      state.writes.push(m);
      if (opts.writeOk !== false) state.mode = m;
      return opts.writeOk !== false;
    },
  };
  return { guard, state };
}

function selectCtx(pick: string | undefined) {
  const notes: Array<{ msg: string; type?: string }> = [];
  const selects: Array<{ title: string; options: string[] }> = [];
  return {
    ctx: {
      ui: {
        notify: (msg: string, type?: "info" | "warning" | "error") => notes.push({ msg, type }),
        select: (title: string, options: string[]) => (selects.push({ title, options }), Promise.resolve(pick)),
      },
    },
    notes,
    selects,
  };
}

describe("/spend-bonus-credits", () => {
  test("registers with its description only when the guard exists, plus its input handler", () => {
    const wire = (savedCredits?: SavedCreditsGuard) => {
      const cmds: Record<string, { description?: string }> = {};
      let inputs = 0;
      const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t", ...(savedCredits ? { savedCredits } : {}) });
      (ext as unknown as { factory: (pi: unknown) => void }).factory({
        on: (name: string) => void (name === "input" && inputs++),
        registerCommand: (n: string, c: { description?: string }) => (cmds[n] = c),
        registerMcpServer: () => {},
        getMcpServers: () => [],
      });
      return { cmds, inputs };
    };
    const withGuard = wire(spendGuard().guard);
    expect(withGuard.cmds["spend-bonus-credits"]?.description).toBe(SPEND_BONUS_DESCRIPTION);
    expect(withGuard.inputs).toBe(1);
    const without = wire();
    expect(without.cmds["spend-bonus-credits"]).toBeUndefined();
    expect(without.inputs).toBe(0);
  });

  test("auto and on set auto mode and say so; ask and off set ask mode, reset the session answer, and say so", async () => {
    for (const arg of ["auto", "ON"]) {
      const { guard, state } = spendGuard();
      const { ctx, notes } = selectCtx(undefined);
      await spendBonusCredits(guard, arg, ctx);
      expect(state.mode).toBe("auto");
      expect(state.writes).toEqual(["auto"]);
      expect(state.resets).toBe(0);
      expect(notes).toEqual([{ msg: "Saved credits will be used without asking.", type: "info" }]);
    }
    for (const arg of ["ask", "off"]) {
      const { guard, state } = spendGuard({ mode: "auto" });
      const { ctx, notes } = selectCtx(undefined);
      await spendBonusCredits(guard, arg, ctx);
      expect(state.mode).toBe("ask");
      expect(state.writes).toEqual(["ask"]);
      expect(state.resets).toBe(1);
      expect(notes).toEqual([{ msg: "You will be asked before a message uses your saved credits.", type: "info" }]);
    }
  });

  test("an invalid argument lists the valid ones and changes nothing", async () => {
    const { guard, state } = spendGuard();
    const { ctx, notes, selects } = selectCtx(undefined);
    await spendBonusCredits(guard, "maybe", ctx);
    expect(state.writes).toEqual([]);
    expect(state.resets).toBe(0);
    expect(selects).toEqual([]);
    expect(notes).toEqual([{ msg: SPEND_BONUS_USAGE, type: "warning" }]);
  });

  test("no argument offers the two states with the current one marked, then saves the pick", async () => {
    const { guard, state } = spendGuard({ mode: "auto" });
    const { ctx, notes, selects } = selectCtx(SPEND_MODE_AUTO);
    await spendBonusCredits(guard, "", ctx);
    expect(selects).toHaveLength(1);
    expect(selects[0]?.options).toEqual([SPEND_MODE_ASK, `${SPEND_MODE_AUTO} (current)`]);
    expect(state.writes).toEqual(["auto"]);
    expect(notes).toEqual([{ msg: "Saved credits will be used without asking.", type: "info" }]);
  });

  test("a dismissed selector changes nothing", async () => {
    const { guard, state } = spendGuard();
    const { ctx, notes, selects } = selectCtx(undefined);
    await spendBonusCredits(guard, "", ctx);
    expect(selects).toHaveLength(1);
    expect(state.writes).toEqual([]);
    expect(notes).toEqual([]);
  });

  test("a failed save reports the error and keeps the old state", async () => {
    const { guard, state } = spendGuard({ writeOk: false });
    const { ctx, notes } = selectCtx(undefined);
    await spendBonusCredits(guard, "auto", ctx);
    expect(state.mode).toBe("ask");
    expect(state.writes).toEqual(["auto"]);
    expect(notes[0]?.type).toBe("error");
  });

  test("a failed save to `ask` does not clear the session answer either — reset comes after the save", async () => {
    const { guard, state } = spendGuard({ mode: "auto", writeOk: false });
    const { ctx, notes } = selectCtx(undefined);
    await spendBonusCredits(guard, "ask", ctx);
    expect(state.writes).toEqual(["ask"]);
    expect(state.resets).toBe(0);
    expect(state.mode).toBe("auto");
    expect(notes[0]?.type).toBe("error");
  });
});

describe("saved-credits input handler", () => {
  type InputHandler = (event: unknown, ctx: unknown) => Promise<{ action: string }>;

  /** Wires the commands extension and records the pi.on handlers it registers, in registration order. */
  function wire(opts: { savedCredits?: SavedCreditsGuard; bigTurn?: BigTurnGuard }) {
    const handlers: Array<{ name: string; handler: InputHandler }> = [];
    const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t", ...opts });
    (ext as unknown as { factory: (pi: unknown) => void }).factory({
      on: (name: string, handler: InputHandler) => handlers.push({ name, handler }),
      registerCommand: () => {},
      registerMcpServer: () => {},
      getMcpServers: () => [],
    });
    return handlers;
  }

  /** The ctx an input handler touches; the selector must offer the wanted pick or the test fails. */
  function inputCtx(pick?: string) {
    const notes: Array<{ msg: string; type?: string }> = [];
    const edits: string[] = [];
    const titles: string[] = [];
    const ctx = {
      model: { provider: "free-pi", id: "astra" },
      ui: {
        notify: (msg: string, type?: "info" | "warning" | "error") => notes.push({ msg, type }),
        setEditorText: (t: string) => edits.push(t),
        select: (title: string, options: string[]) => {
          titles.push(title);
          if (pick !== undefined && !options.includes(pick)) return Promise.reject(new Error(`pick "${pick}" is not one of the offered options`));
          return Promise.resolve(pick);
        },
      },
      sessionManager: { getSessionId: () => "s1" },
      getContextUsage: () => undefined,
    };
    return { ctx, notes, edits, titles };
  }

  /** A real guard that always has 500 premium credits at stake on `astra`. */
  const premiumGuard = () =>
    createSavedCreditsGuard({
      providerName: "free-pi",
      models: () => [{ id: "astra", name: "Astra", display_name: "GPT-6.2 Astra", access: "premium_only" as const }],
      getBalances: () => Promise.resolve({ premium_credits: 500 }),
      readMode: () => "ask" as const,
      setAuto: () => true,
    });

  test("a declined message returns handled, restores the editor text, and notifies the exact decline line", async () => {
    const inputs = wire({ savedCredits: premiumGuard() }).filter((h) => h.name === "input");
    expect(inputs).toHaveLength(1);
    const { ctx, notes, edits } = inputCtx(NOT_NOW);
    expect(await inputs[0]!.handler({ text: "draft message" }, ctx)).toEqual({ action: "handled" });
    expect(edits).toEqual(["draft message"]);
    expect(notes).toEqual([{ msg: "Not sent. Your credits are untouched and your message is back in the editor.", type: "info" }]);
  });

  test('"Use them" returns continue and sends', async () => {
    const inputs = wire({ savedCredits: premiumGuard() }).filter((h) => h.name === "input");
    const { ctx } = inputCtx(USE_THEM);
    expect(await inputs[0]!.handler({ text: "draft message" }, ctx)).toEqual({ action: "continue" });
  });

  test("a message queued while a run streams (streamingBehavior set) returns continue without calling the guard", async () => {
    const { guard, state } = spendGuard();
    const inputs = wire({ savedCredits: guard }).filter((h) => h.name === "input");
    const { ctx } = inputCtx();
    expect(await inputs[0]!.handler({ text: "queued draft", streamingBehavior: "steer" }, ctx)).toEqual({ action: "continue" });
    expect(state.checks).toBe(0);
  });

  test("the saved-credits handler is registered before the big-turn handler", async () => {
    const { guard, state } = spendGuard({ check: () => Promise.resolve({ decision: "cancel" }) });
    const bigTurn: BigTurnGuard = { attach: () => {}, check: () => Promise.resolve("send"), startFresh: () => Promise.resolve() };
    const inputs = wire({ savedCredits: guard, bigTurn }).filter((h) => h.name === "input").map((h) => h.handler);
    expect(inputs).toHaveLength(2);
    // Index 0 must be the saved-credits handler: only it can decline this premium-model message.
    const { ctx } = inputCtx();
    expect(await inputs[0]!({ text: "draft" }, ctx)).toEqual({ action: "handled" });
    expect(state.checks).toBe(1);
    // Index 1 is the big-turn handler, which sends here.
    const second = inputCtx();
    expect(await inputs[1]!({ text: "draft" }, second.ctx)).toEqual({ action: "continue" });
  });
});
