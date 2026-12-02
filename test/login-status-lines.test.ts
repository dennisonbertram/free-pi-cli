import { beforeEach, describe, expect, test } from "bun:test";
import { createGuestLoginExtension, installLoginHandler, resetLoginAttemptForTests, runLogin } from "../src/commands";

beforeEach(() => {
  resetLoginAttemptForTests(); // the sign-in guard is module-wide; an unsettled attempt from an earlier test must not leak
});

// pi's showStatus REPLACES the previous status line when two info notifies arrive
// back to back (interactive-mode.js showStatus). This models that: only the last
// info notify stays visible; a warning or error is a separate item.
function replacingCtx() {
  const visibleAfter: string[] = [];
  let lastInfo: string | undefined;
  const ctx = {
    ui: {
      notify: (message: string, type?: string) => {
        if (type === "warning" || type === "error") {
          lastInfo = undefined;
          visibleAfter.push(message);
          return;
        }
        lastInfo = message;
        visibleAfter.push(lastInfo);
      },
    },
  };
  return { ctx, visibleAfter };
}

function deviceServer() {
  return Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/auth/github/device") {
        return Response.json({ session_id: "s1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 0 });
      }
      if (url.pathname === "/auth/consent" || url.pathname === "/telemetry/funnel") return Response.json({ ok: true });
      if (url.pathname === "/auth/token") return Response.json({ token: "gh-jwt" });
      return new Response("no", { status: 404 });
    },
  });
}

describe("sign-in status stays readable when each info notify replaces the last", () => {
  test("runLogin: while waiting, the visible status holds the lead line, URL, code and waiting line", async () => {
    const server = deviceServer();
    try {
      const { ctx, visibleAfter } = replacingCtx();
      await runLogin(
        { baseUrl: server.url.toString(), getToken: () => "guest-jwt", openBrowserImpl: () => {} },
        ctx,
        "LEAD LINE",
      );
      const waiting = visibleAfter.find((v) => v.includes("Waiting for GitHub"));
      expect(waiting).toBeDefined();
      expect(waiting).toContain("LEAD LINE");
      expect(waiting).toContain("https://github.com/login/device");
      expect(waiting).toContain("ABCD-1234");
    } finally {
      server.stop(true);
    }
  });

  test("a guest wall shows its line together with the sign-in details while waiting", async () => {
    const server = deviceServer();
    try {
      const { ctx, visibleAfter } = replacingCtx();
      const handlers: Record<string, (e: unknown, c: unknown) => void> = {};
      const ext = createGuestLoginExtension({
        baseUrl: server.url.toString(),
        getToken: () => "guest-jwt",
        isGuest: () => true,
        openBrowserImpl: () => {},
      });
      (ext as unknown as { factory: (pi: { on: (e: string, h: (e: unknown, c: unknown) => void) => void }) => void }).factory({
        on: (e, h) => {
          handlers[e] = h;
        },
      });
      handlers.turn_end!(
        { message: { stopReason: "error", errorMessage: `403: ${JSON.stringify({ code: "guest_unavailable", message: "x" })}` } },
        ctx,
      );
      // Wait for the status, not a fixed 100 ms: on a loaded CI runner the device-code fetch can take longer.
      await until(() => visibleAfter.some((v) => v.includes("Waiting for GitHub")));
      const waiting = visibleAfter.find((v) => v.includes("Waiting for GitHub"));
      expect(waiting).toContain("Sign in to keep going.");
      expect(waiting).toContain("ABCD-1234");
      expect(waiting).toContain("https://github.com/login/device");
    } finally {
      server.stop(true);
    }
  });
});

describe("sign-in that ends without a token is information, not a warning", () => {
  function server(token: Response | (() => Response), expires?: number) {
    return Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          return Response.json({ session_id: "s1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 0, ...(expires !== undefined ? { expires_in: expires } : {}) });
        }
        if (url.pathname === "/auth/consent" || url.pathname === "/telemetry/funnel") return Response.json({ ok: true });
        if (url.pathname === "/auth/token") return typeof token === "function" ? token() : token;
        return new Response("no", { status: 404 });
      },
    });
  }
  async function outcome(s: ReturnType<typeof server>) {
    const types: Array<string | undefined> = [];
    const msgs: string[] = [];
    const ctx = { ui: { notify: (m: string, t?: string) => (msgs.push(m), types.push(t)) } };
    const ok = await runLogin({ baseUrl: s.url.toString(), getToken: () => "g", openBrowserImpl: () => {}, sleep: async () => {} }, ctx);
    s.stop(true);
    return { ok, last: msgs.at(-1)!, lastType: types.at(-1) };
  }

  test("a timeout is info", async () => {
    const r = await outcome(server(new Response(null), 0));
    expect(r.ok).toBe(false);
    expect(r.last).toContain("timed out");
    expect(r.lastType).toBe("info");
  });

  test("a browser cancel is info", async () => {
    const r = await outcome(server(() => Response.json({ code: "denied", message: "denied" }, { status: 403 })));
    expect(r.ok).toBe(false);
    expect(r.last).toContain("cancelled");
    expect(r.lastType).toBe("info");
  });

  test("a real failure stays an error", async () => {
    const r = await outcome(server(() => new Response("boom", { status: 500 })));
    expect(r.ok).toBe(false);
    expect(r.lastType).toBe("error");
  });
});

describe("one sign-in at a time", () => {
  test("a second runLogin while one is running returns false, starts no second flow and notifies nothing", async () => {
    let deviceStarts = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          deviceStarts++;
          await Bun.sleep(300);
          return new Response("no", { status: 500 });
        }
        return new Response("no", { status: 404 });
      },
    });
    try {
      const opts = { baseUrl: server.url.toString(), getToken: () => "g", openBrowserImpl: () => {} };
      const first = replacingCtx();
      const second = replacingCtx();
      const running = runLogin(opts, first.ctx, "FIRST");
      await Bun.sleep(50);
      expect(await runLogin(opts, second.ctx, "SECOND")).toBe(false);
      expect(second.visibleAfter).toEqual([]);
      await running;
      expect(deviceStarts).toBe(1);
      // the guard is released afterwards
      await runLogin(opts, replacingCtx().ctx);
      expect(deviceStarts).toBe(2);
    } finally {
      server.stop(true);
    }
  });
});

async function until(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(10);
}

describe("a stalled sign-in does not lock out later attempts", () => {
  test("an attempt older than the login deadline is stale: a new runLogin may start", async () => {
    let deviceStarts = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/auth/github/device") {
          deviceStarts++;
          await new Promise(() => {}); // never answers
        }
        return new Response("no", { status: 404 });
      },
    });
    let clock = 0;
    const opts = { baseUrl: server.url.toString(), getToken: () => "g", openBrowserImpl: () => {}, now: () => clock, forceDevice: true };
    try {
      const first = runLogin(opts, replacingCtx().ctx);
      await until(() => deviceStarts === 1);
      clock = 14 * 60_000; // still inside the deadline: refused
      expect(await runLogin(opts, replacingCtx().ctx)).toBe(false);
      expect(deviceStarts).toBe(1);
      clock = 16 * 60_000; // past it: the stalled attempt is stale
      const second = runLogin(opts, replacingCtx().ctx);
      await until(() => deviceStarts === 2);
      expect(deviceStarts).toBe(2);
      // The stalled requests never settle; the guard treats them as stale, so later tests are not blocked.
      void first;
      void second;
    } finally {
      server.stop(true);
    }
  });
});

describe("/login honours --device-login", () => {
  test("forceDevice skips the browser connect and goes straight to the device code", async () => {
    const paths: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        paths.push(url.pathname);
        if (url.pathname === "/auth/connect") return Response.json({ session_id: "c1", connect_url: "https://freepi.ai/connect#x", confirm_code: "WXYZ", interval: 0 });
        if (url.pathname === "/auth/github/device") {
          return Response.json({ session_id: "s1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 0 });
        }
        if (url.pathname === "/auth/consent" || url.pathname === "/telemetry/funnel") return Response.json({ ok: true });
        if (url.pathname === "/auth/token") return Response.json({ token: "gh-jwt" });
        return new Response("no", { status: 404 });
      },
    });
    try {
      const { ctx } = replacingCtx();
      const ok = await runLogin(
        { baseUrl: server.url.toString(), getToken: () => "guest-jwt", openBrowserImpl: () => {}, forceDevice: true, platform: "darwin" },
        ctx,
      );
      expect(ok).toBe(true);
      expect(paths).toContain("/auth/github/device");
      expect(paths.some((p) => p.startsWith("/auth/connect"))).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("/login --device-login typed in the TUI goes straight to the device code", async () => {
    const paths: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        paths.push(url.pathname);
        if (url.pathname === "/auth/github/device") {
          return Response.json({ session_id: "s1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 0 });
        }
        if (url.pathname === "/auth/token") return Response.json({ token: "gh-jwt" });
        if (url.pathname === "/auth/consent" || url.pathname === "/telemetry/funnel") return Response.json({ ok: true });
        return new Response("no", { status: 404 });
      },
    });
    try {
      const mode = { showStatus() {}, showWarning() {}, showError() {} };
      installLoginHandler(mode, { baseUrl: server.url.toString(), getToken: () => "guest-jwt", openBrowserImpl: () => {}, platform: "darwin" });
      expect(await (mode as unknown as { handleLoginCommand(arg?: string): Promise<boolean> }).handleLoginCommand("--device-login")).toBe(true);
      expect(paths.some((p) => p.startsWith("/auth/connect"))).toBe(false);
      expect(paths).toContain("/auth/github/device");
    } finally {
      server.stop(true);
    }
  });
});

describe("an unsettled sign-in in one test does not block the next test", () => {
  // Both tests use the default clock. Test 1 leaves its runLogin hanging; test 2 only works because beforeEach resets the guard.
  test("test 1 leaves a sign-in unsettled", async () => {
    let asked = false;
    // getToken never resolves, so this runLogin stays pending with the guard held; no server or connection is involved.
    const getToken = () => {
      asked = true;
      return new Promise<string>(() => {});
    };
    void runLogin({ baseUrl: "http://127.0.0.1:1/", getToken, openBrowserImpl: () => {}, forceDevice: true }, replacingCtx().ctx);
    await until(() => asked);
    expect(asked).toBe(true);
  });

  test("test 2 can still sign in and onLogin fires", async () => {
    const server = deviceServer();
    let loggedIn = false;
    try {
      const ok = await runLogin(
        { baseUrl: server.url.toString(), getToken: () => "g", openBrowserImpl: () => {}, sleep: async () => {}, onLogin: () => { loggedIn = true; } },
        replacingCtx().ctx,
      );
      expect(ok).toBe(true);
      expect(loggedIn).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});
