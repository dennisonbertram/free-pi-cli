import { describe, expect, test } from "bun:test";
import {
  deviceBrowserUrl,
  formatCodeExpiryLine,
  formatConnectPrompt,
  formatDeviceCodePrompt,
  formatRemaining,
  formatWaitingLine,
  LOGIN_CODE_EXPIRED_LINE,
  DEVICE_REWARD_LINE,
  LOGIN_WAITING_LINE,
  runDeviceLogin,
  signedInLine,
  formatHeadlessPrompt,
  LOGIN_TIMEOUT_LINE,
} from "../src/login-ux";
import { LoginTimeoutError, pollForToken } from "../src/auth-flow";

describe("formatDeviceCodePrompt", () => {
  test("shows the 15k/day reward and the code prominently", () => {
    const text = formatDeviceCodePrompt({
      session_id: "s1",
      user_code: "ABCD-1234",
      verification_uri: "https://github.com/login/device",
      interval: 5,
    });
    expect(text).toContain(DEVICE_REWARD_LINE);
    expect(text).not.toContain("comeback bonus");
    expect(text).toContain("ABCD-1234");
    expect(text).toContain("https://github.com/login/device");
    expect(text).toContain("Code expires in 15 min.");
    expect(text).toContain("Enter the code on GitHub before it expires.");
  });
});

describe("remaining time + browser URL", () => {
  test("formatRemaining uses minutes above 90s and seconds below a minute", () => {
    expect(formatRemaining(900)).toBe("15 min");
    expect(formatRemaining(60)).toBe("1 min");
    expect(formatRemaining(45)).toBe("45 sec");
    expect(formatRemaining(0)).toBe("0 sec");
  });

  test("waiting line names the remaining time", () => {
    expect(formatWaitingLine(900)).toBe(`${LOGIN_WAITING_LINE} code expires in 15 min.`);
    expect(formatCodeExpiryLine(120)).toContain("2 min");
  });

  test("deviceBrowserUrl prefers verification_uri_complete, else attaches user_code", () => {
    expect(
      deviceBrowserUrl({
        verification_uri: "https://github.com/login/device",
        verification_uri_complete: "https://github.com/login/device?user_code=PRE-FILL",
        user_code: "IGNO-RED1",
      }),
    ).toBe("https://github.com/login/device?user_code=PRE-FILL");
    expect(
      deviceBrowserUrl({
        verification_uri: "https://github.com/login/device",
        user_code: "ABCD-1234",
      }),
    ).toBe("https://github.com/login/device?user_code=ABCD-1234");
  });
});

describe("runDeviceLogin", () => {
  test("opens the browser, copies the code, and stores the JWT", async () => {
    const opened: string[] = [];
    const copied: string[] = [];
    const logs: string[] = [];
    const funnel: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          return Response.json({
            session_id: "sess-ux",
            user_code: "WXYZ-9999",
            verification_uri: "https://github.com/login/device",
            interval: 0,
            expires_in: 900,
          });
        }
        if (url.pathname === "/auth/consent") {
          const body = (await req.json()) as { signup_src?: string; referral_code?: string };
          expect(body.signup_src).toBe("campus");
          expect(body.referral_code).toBe("abcd12");
          return Response.json({ ok: true });
        }
        if (url.pathname === "/auth/token") return Response.json({ token: "github-jwt" });
        if (url.pathname === "/telemetry/funnel") {
          funnel.push(await req.json());
          return Response.json({ ok: true });
        }
        return new Response("no", { status: 404 });
      },
    });
    try {
      const token = await runDeviceLogin(
        {
          baseUrl: server.url.toString(),
          openBrowser: (url) => opened.push(url),
          sleep: async () => {},
          log: (m) => logs.push(m),
          copy: (text) => {
            copied.push(text);
            return true;
          },
        },
        { signup_src: "campus", referral_code: "abcd12" },
      );
      expect(token).toBe("github-jwt");
      expect(opened).toEqual(["https://github.com/login/device?user_code=WXYZ-9999"]);
      expect(copied).toEqual(["WXYZ-9999"]);
      expect(logs.join("\n")).toContain("free daily allowance");
      expect(logs.join("\n")).toContain("Waiting for GitHub");
      expect(logs.join("\n")).toContain("code expires in 15 min");
      expect(logs.join("\n")).toContain("copied to clipboard");
      expect(funnel).toEqual([{ event: "browser_opened", session_id: "sess-ux" }]);
    } finally {
      server.stop(true);
    }
  });
});

describe("runDeviceLogin poll secret (#1209)", () => {
  async function runWithDevice(
    deviceBody: Record<string, unknown>,
  ): Promise<{ polls: Record<string, unknown>[]; starts: unknown[] }> {
    const polls: Record<string, unknown>[] = [];
    const starts: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          starts.push(await req.json());
          return Response.json(deviceBody);
        }
        if (url.pathname === "/auth/consent") return Response.json({ ok: true });
        if (url.pathname === "/auth/token") {
          polls.push((await req.json()) as Record<string, unknown>);
          return Response.json({ token: "jwt-x" });
        }
        return new Response("no", { status: 404 });
      },
    });
    try {
      const token = await runDeviceLogin({
        baseUrl: server.url.toString(),
        openBrowser: () => false,
        sleep: async () => {},
        log: () => {},
        copy: () => false,
      });
      expect(token).toBe("jwt-x");
      return { polls, starts };
    } finally {
      server.stop(true);
    }
  }

  const deviceBase = {
    session_id: "sess-sec",
    user_code: "WXYZ-1",
    verification_uri: "https://github.com/login/device",
    interval: 0,
    expires_in: 900,
  };

  test("opts in at device start and sends the poll secret on /auth/token polls", async () => {
    const { polls, starts } = await runWithDevice({ ...deviceBase, poll_secret: "poll-sec-1" });
    expect(starts).toEqual([{ poll_secret: true }]);
    expect(polls).toHaveLength(1);
    expect(polls[0]).toMatchObject({ session_id: "sess-sec", poll_secret: "poll-sec-1" });
  });

  test("an older server without poll_secret keeps the poll body unchanged", async () => {
    const { polls } = await runWithDevice(deviceBase);
    expect(polls).toHaveLength(1);
    expect(polls[0]!.session_id).toBe("sess-sec");
    expect("poll_secret" in polls[0]!).toBe(false);
  });
});

describe("runDeviceLogin browser_opened funnel event", () => {
  async function runWith(openBrowser: (url: string) => unknown): Promise<unknown[]> {
    const funnel: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          return Response.json({
            session_id: "sess-fail",
            user_code: "WXYZ-0000",
            verification_uri: "https://github.com/login/device",
            interval: 0,
            expires_in: 900,
          });
        }
        if (url.pathname === "/auth/consent") return Response.json({ ok: true });
        if (url.pathname === "/auth/token") return Response.json({ token: "github-jwt" });
        if (url.pathname === "/telemetry/funnel") {
          funnel.push(await req.json());
          return Response.json({ ok: true });
        }
        return new Response("no", { status: 404 });
      },
    });
    try {
      await runDeviceLogin({
        baseUrl: server.url.toString(),
        openBrowser: openBrowser as (url: string) => void,
        sleep: async () => {},
        log: () => {},
        copy: () => false,
      });
    } finally {
      server.stop(true);
    }
    return funnel;
  }

  test("a failed open (false, sync or async) does not count as browser_opened", async () => {
    expect(await runWith(() => false)).toEqual([]);
    expect(await runWith(async () => false)).toEqual([]);
  });

  test("a successful async open still counts", async () => {
    expect(await runWith(async () => true)).toEqual([{ event: "browser_opened", session_id: "sess-fail" }]);
  });
});

describe("pollForToken timeout", () => {
  test("throws LoginTimeoutError once the deadline passes", async () => {
    let now = 1_000;
    await expect(
      pollForToken("http://127.0.0.1:1", "s", 1, async () => {}, { deadline: 1_000, now: () => now }),
    ).rejects.toBeInstanceOf(LoginTimeoutError);
    now = 2_000;
  });
});

describe("runDeviceLogin browser-open failure is reported plainly", () => {
  async function logsWith(copied: boolean): Promise<string> {
    const logs: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device")
          return Response.json({ session_id: "s", user_code: "WXYZ-0000", verification_uri: "https://github.com/login/device", interval: 0, expires_in: 900 });
        if (url.pathname === "/auth/token") return Response.json({ token: "t" });
        return Response.json({ ok: true });
      },
    });
    try {
      await runDeviceLogin({
        baseUrl: server.url.toString(),
        openBrowser: () => false,
        sleep: async () => {},
        log: (m) => logs.push(m),
        copy: () => copied,
      });
    } finally {
      server.stop(true);
    }
    return logs.join("\n");
  }

  test("says so even when the code was copied to the clipboard", async () => {
    const text = await logsWith(true);
    expect(text).toContain("Couldn't open a browser");
    expect(text).toContain("WXYZ-0000");
  });
  test("says so when nothing could be copied either", async () => {
    expect(await logsWith(false)).toContain("Couldn't open a browser");
  });
});

describe("formatConnectPrompt", () => {
  const connect = { connect_url: "https://freepi.ai/connect#t=x", confirm_code: "DXH2-PGU9" };
  test("wraps only the confirmation code in bold bright white when color is on", () => {
    expect(formatConnectPrompt(connect, true)).toContain("Confirmation code:  \x1b[1;97mDXH2-PGU9\x1b[0m\n");
  });
  test("emits no escape codes when color is off", () => {
    const text = formatConnectPrompt(connect, false);
    expect(text).toContain("Confirmation code:  DXH2-PGU9\n");
    expect(text).not.toContain("\x1b");
  });
});

describe("runDeviceLogin remint + slow_down events", () => {
  test("opens verification_uri_complete when the server sends it", async () => {
    const opened: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          return Response.json({
            session_id: "11111111-1111-1111-1111-111111111111",
            user_code: "PRE-FILL1",
            verification_uri: "https://github.com/login/device",
            verification_uri_complete: "https://github.com/login/device?user_code=PRE-FILL1",
            interval: 0,
            expires_in: 900,
          });
        }
        if (url.pathname === "/auth/token") return Response.json({ token: "jwt" });
        return Response.json({ ok: true });
      },
    });
    try {
      await runDeviceLogin({
        baseUrl: server.url.toString(),
        openBrowser: (u) => opened.push(u),
        sleep: async () => {},
        log: () => {},
        copy: () => false,
      });
    } finally {
      server.stop(true);
    }
    expect(opened).toEqual(["https://github.com/login/device?user_code=PRE-FILL1"]);
  });

  test("expired_token remints a fresh code once and still signs in", async () => {
    let devices = 0;
    const polls: string[] = [];
    const funnel: unknown[] = [];
    const logs: string[] = [];
    const opened: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          devices += 1;
          const id = devices === 1 ? "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" : "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
          const code = devices === 1 ? "OLD1-0000" : "NEW2-0000";
          return Response.json({
            session_id: id,
            user_code: code,
            verification_uri: "https://github.com/login/device",
            interval: 0,
            expires_in: 900,
          });
        }
        if (url.pathname === "/auth/token") {
          const body = (await req.json()) as { session_id: string };
          polls.push(body.session_id);
          if (body.session_id.startsWith("aaaaaaaa")) {
            return Response.json({ code: "upstream_error", message: "expired_token" }, { status: 502 });
          }
          return Response.json({ token: "jwt-after-remint" });
        }
        if (url.pathname === "/telemetry/funnel") {
          funnel.push(await req.json());
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      },
    });
    try {
      const token = await runDeviceLogin({
        baseUrl: server.url.toString(),
        openBrowser: (u) => opened.push(u),
        sleep: async () => {},
        log: (m) => logs.push(m),
        copy: () => false,
      });
      expect(token).toBe("jwt-after-remint");
    } finally {
      server.stop(true);
    }
    expect(devices).toBe(2);
    expect(polls).toEqual(["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"]);
    expect(logs.join("\n")).toContain(LOGIN_CODE_EXPIRED_LINE);
    expect(logs.join("\n")).toContain("NEW2-0000");
    expect(opened).toEqual([
      "https://github.com/login/device?user_code=OLD1-0000",
      "https://github.com/login/device?user_code=NEW2-0000",
    ]);
    expect(funnel).toEqual([
      { event: "browser_opened", session_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" },
      { event: "device_code_expired", session_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" },
      { event: "device_code_reminted", session_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" },
      { event: "browser_opened", session_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" },
    ]);
  });

  test("stops after two remints and surfaces LoginTimeoutError", async () => {
    let devices = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          devices += 1;
          return Response.json({
            session_id: `cccccccc-cccc-cccc-cccc-ccccccccccc${devices}`,
            user_code: `DEAD-000${devices}`,
            verification_uri: "https://github.com/login/device",
            interval: 0,
            expires_in: 900,
          });
        }
        if (url.pathname === "/auth/token") {
          return Response.json({ code: "upstream_error", message: "expired_token" }, { status: 502 });
        }
        return Response.json({ ok: true });
      },
    });
    try {
      await expect(
        runDeviceLogin({
          baseUrl: server.url.toString(),
          openBrowser: () => false,
          sleep: async () => {},
          log: () => {},
          copy: () => false,
        }),
      ).rejects.toBeInstanceOf(LoginTimeoutError);
    } finally {
      server.stop(true);
    }
    expect(devices).toBe(3);
  });

  test("records device_poll_slow_down when GitHub raises the interval", async () => {
    const funnel: unknown[] = [];
    let polls = 0;
    const slept: number[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/github/device") {
          return Response.json({
            session_id: "dddddddd-dddd-dddd-dddd-dddddddddddd",
            user_code: "SLOW-0001",
            verification_uri: "https://github.com/login/device",
            interval: 1,
            expires_in: 900,
          });
        }
        if (url.pathname === "/auth/token") {
          polls += 1;
          if (polls === 1) return Response.json({ status: "pending", retry_after: 9 });
          return Response.json({ token: "jwt-slow" });
        }
        if (url.pathname === "/telemetry/funnel") {
          funnel.push(await req.json());
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      },
    });
    try {
      const token = await runDeviceLogin({
        baseUrl: server.url.toString(),
        openBrowser: () => true,
        sleep: async (ms) => {
          slept.push(ms);
        },
        log: () => {},
        copy: () => false,
      });
      expect(token).toBe("jwt-slow");
    } finally {
      server.stop(true);
    }
    expect(slept).toEqual([9_000]);
    expect(funnel).toContainEqual({
      event: "device_poll_slow_down",
      session_id: "dddddddd-dddd-dddd-dddd-dddddddddddd",
    });
  });
});

describe("sign-in copy names freepi.ai, not GitHub only", () => {
  test("the browser connect prompt says freepi.ai and names the other methods; the device-code prompt keeps GitHub", () => {
    const { formatConnectPrompt: connect } = require("../src/login-ux");
    const conn = { connect_url: "https://freepi.ai/connect#t=x", confirm_code: "WXYZ-1234" };
    for (const out of [connect(conn, false, true), connect(conn, false, false), connect(conn, false, true, "steps")]) {
      expect(out).toContain("freepi.ai");
      expect(out).not.toMatch(/(Sign in|free-pi) with GitHub/);
    }
    expect(connect(conn, false, false)).toContain("GitHub recommended: accounts with GitHub history get the larger daily allowance. Google or email work too.");
    const device = { session_id: "s", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 5 };
    expect(formatDeviceCodePrompt(device, undefined, { boxed: true, color: false })).toContain("Sign in to FreePi with GitHub");
  });
});

describe("login copy (work item D)", () => {
  test("signedInLine names the handle and points to /usage", () => {
    expect(signedInLine("octo")).toBe("Signed in as @octo. Type /usage to see your allowance and credits.");
    expect(signedInLine(undefined)).toBe("Signed in. Type /usage to see your allowance and credits.");
  });
  test("headless prompt gives the link, code, expiry and the device hint", () => {
    const text = formatHeadlessPrompt({ connect_url: "https://freepi.ai/connect/x", confirm_code: "AB12" });
    expect(text).toContain("No browser here. Open this link on any device, check the code matches, and click Connect: https://freepi.ai/connect/x");
    expect(text).toContain("Code: AB12");
    expect(text).toContain("This link works for 30 minutes.");
    expect(text).toContain("Or run with --device-login (GitHub only).");
  });
  test("every connect arm prints the 30 minute line and the new title", () => {
    const c = { connect_url: "https://freepi.ai/connect/x", confirm_code: "AB12" };
    for (const boxed of [false, true]) for (const copy of ["control", "steps"] as const) {
      const t = formatConnectPrompt(c, false, boxed, copy);
      expect(t).toContain("This link works for 30 minutes.");
      if (boxed) expect(t).toContain("Sign in to FreePi");
    }
  });
  test("timeout line says 30 minutes", () => {
    expect(LOGIN_TIMEOUT_LINE).toBe("Sign-in timed out. Run npx free-pi-cli to try again.");
  });
});
