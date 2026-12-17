import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test } from "bun:test";
import {
  formatConnectPrompt,
  NUDGE_DEVICE_KEY_LINE,
  NUDGE_LINK_LINE,
  NUDGE_STUCK_MS,
  NUDGE_SWITCH_LINE,
  nudgeStuckLine,
  runConnectLogin,
  type DeviceLoginDeps,
} from "../src/login-ux";

const URL_OK = "https://freepi.ai/connect#t=" + "T".repeat(43);
const CODE = "K7QM-2XPD";
const connect = { connect_url: URL_OK, confirm_code: CODE };

describe("signin_copy = steps", () => {
  test("boxed: three steps, big code on its own line, the link, same box width; control output unchanged", () => {
    const text = formatConnectPrompt(connect, false, true, "steps");
    expect(text).toContain("1. Your browser opens to freepi.ai");
    expect(text).toContain("2. Sign in (GitHub recommended; Google or email work too)");
    expect(text).not.toContain("Sign in with GitHub");
    expect(text).toContain("3. Check that the page shows this code, then click Connect:");
    expect(text).toContain(`      ${CODE}`);
    expect(text).toContain(URL_OK);
    expect(text).not.toContain("\x1b");
    expect(new Set(text.split("\n").filter((l) => /^[+|]/.test(l)).map((l) => l.length)).size).toBe(1);
    expect(formatConnectPrompt(connect, false, true, "control")).toBe(formatConnectPrompt(connect, false, true));
    expect(formatConnectPrompt(connect, false, true)).toContain("Confirmation code:  K7QM-2XPD");
  });
  test("plain (in-TUI /login) variant has the steps and the link", () => {
    const text = formatConnectPrompt(connect, false, false, "steps");
    expect(text).toContain("  1. Your browser opens to freepi.ai");
    expect(text).toContain(`  ${URL_OK}`);
    expect(text).toContain(CODE);
  });
});

interface Harness {
  deps: DeviceLoginDeps;
  logs: string[];
  events: string[];
  timers: Array<{ fn: () => void; ms: number }>;
  stdin: EventEmitter;
  exits: number[];
  /** Start the login and remember it, so afterEach can wait for it to end before the next test. */
  run: () => Promise<string | undefined>;
  stop: () => Promise<void>;
}

function harness(arms: Record<string, string> | undefined, pollBodies: Array<Record<string, unknown>>): Harness {
  const events: string[] = [];
  let polls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/auth/connect/start") {
        return Response.json({
          session_id: "11111111-1111-4111-8111-111111111111",
          token: "T".repeat(43),
          poll_secret: "P".repeat(43),
          confirm_code: CODE,
          connect_url: URL_OK,
          expires_in: 600,
          interval: 0,
          ...(arms ? { experiments: arms } : {}),
        });
      }
      if (url.pathname === "/telemetry/funnel") {
        events.push(((await req.json()) as { event: string }).event);
        return Response.json({ ok: true });
      }
      if (url.pathname === "/auth/connect/poll") return Response.json(pollBodies[Math.min(polls++, pollBodies.length - 1)]);
      return new Response("nf", { status: 404 });
    },
  });
  const logs: string[] = [];
  const timers: Harness["timers"] = [];
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    isRaw: false,
    setRawMode() {},
    resume() {},
    pause() {},
  });
  const exits: number[] = [];
  const deps: DeviceLoginDeps = {
    baseUrl: `http://127.0.0.1:${server.port}`,
    openBrowser: () => undefined,
    sleep: () => Bun.sleep(3),
    log: (m) => logs.push(m),
    signinHooks: {
      schedule: (fn, ms) => {
        timers.push({ fn, ms });
        return () => {};
      },
      stdin: stdin as never,
      exit: (c) => exits.push(c),
    },
  };
  const running: Array<Promise<unknown>> = [];
  const run = () => {
    const p = runConnectLogin(deps);
    running.push(p.catch(() => undefined));
    return p;
  };
  // Stop the server, then wait for every login this harness started to end. A login left polling a
  // stopped server throws "Can't reach Freepi" after six failures, and that error would otherwise
  // be reported inside whichever test runs next.
  const stop = async () => {
    server.stop(true);
    await Promise.all(running);
  };
  return { deps, logs, events, timers, stdin, exits, run, stop };
}

/** Wait for a condition instead of guessing how long a slow runner needs. Fails after 10 s. */
async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 800 && !cond(); i++) await Bun.sleep(5); // 4 s, under bun's 5 s test timeout
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
}
const nudgeTimer = (h: Harness) => until(() => h.timers.some((t) => t.ms === 25_000), "the 25 s nudge timer");

let current: Harness | undefined;
afterEach(async () => {
  await current?.stop();
});

describe("signin_nudge = help", () => {
  test("page never opens: the 25 s nudge prints the link and the D key; D switches to the device code", async () => {
    const h = (current = harness({ signin_copy: "control", signin_nudge: "help" }, [{ status: "pending", opened: false }]));
    const result = h.run();
    await nudgeTimer(h);
    h.timers.find((t) => t.ms === 25_000)!.fn();
    const out = h.logs.join("\n");
    expect(out).toContain(NUDGE_LINK_LINE);
    expect(out).toContain(NUDGE_DEVICE_KEY_LINE);
    h.stdin.emit("data", Buffer.from("x")); // other keys do nothing
    expect(h.logs.join("\n")).not.toContain(NUDGE_SWITCH_LINE);
    h.stdin.emit("data", Buffer.from("D"));
    expect(await result).toBeUndefined();
    expect(h.logs.join("\n")).toContain(NUDGE_SWITCH_LINE);
    await until(() => h.events.length >= 2, "both telemetry events");
    expect(h.events).toEqual(["nudge_shown", "device_key_pressed"]);
  });

  test("page opened: no link nudge; the 90 s reminder names the code; token still returns", async () => {
    const h = (current = harness({ signin_nudge: "help" }, [{ status: "pending", opened: true }, { status: "pending", opened: true }, { token: "jwt" }]));
    let polled = false;
    h.deps.sleep = () => {
      polled = true; // the poll answer (opened: true) has been handled before the next sleep
      return Bun.sleep(20);
    };
    const result = h.run();
    await nudgeTimer(h);
    await until(() => polled, "the first poll answer");
    h.timers.find((t) => t.ms === 25_000)!.fn();
    h.timers.find((t) => t.ms === NUDGE_STUCK_MS)!.fn();
    const out = h.logs.join("\n");
    expect(out).not.toContain(NUDGE_LINK_LINE);
    expect(out).toContain(nudgeStuckLine(CODE));
    expect(await result).toBe("jwt");
    expect(h.events).toEqual([]);
  });

  test("control arm and no arms: no timers, no key listener, no extra events", async () => {
    for (const arms of [{ signin_copy: "control", signin_nudge: "control" }, undefined]) {
      const h = (current = harness(arms, [{ status: "pending" }, { token: "jwt" }]));
      expect(await h.run()).toBe("jwt");
      expect(h.timers).toEqual([]);
      expect(h.stdin.listenerCount("data")).toBe(0);
      expect(h.events).toEqual([]);
      await h.stop();
    }
  });
});

describe("D key and stdin", () => {
  test("a flowing stdin (in-TUI /login) is still flowing after the nudge; a paused one is paused again", async () => {
    for (const flowing of [true, false]) {
      const h = (current = harness({ signin_nudge: "help" }, [{ status: "pending", opened: false }]));
      let paused = false;
      Object.assign(h.stdin, { readableFlowing: flowing, pause() { paused = true; }, resume() { paused = false; } });
      const result = h.run();
      await nudgeTimer(h);
      h.timers.find((t) => t.ms === 25_000)!.fn();
      h.stdin.emit("data", Buffer.from("d"));
      await result;
      expect(h.stdin.listenerCount("data")).toBe(0);
      expect(paused).toBe(!flowing);
      await h.stop();
    }
  });

  test("a token that arrives after D is pressed is discarded, and the abort reaches the in-flight request", async () => {
    let sawSignal = false;
    const h = (current = harness({ signin_nudge: "help" }, [{ status: "pending", opened: false }]));
    const realFetch = globalThis.fetch;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes("/auth/connect/poll") && h.timers.length && h.stdin.listenerCount("data") > 0) {
        sawSignal = init?.signal != null;
        await gate;
        return Response.json({ token: "late-jwt" });
      }
      return realFetch(input as never, init);
    }) as typeof fetch;
    try {
      const result = h.run();
      await nudgeTimer(h);
      h.timers.find((t) => t.ms === 25_000)!.fn();
      await until(() => sawSignal, "the next poll to be held by the gate");
      h.stdin.emit("data", Buffer.from("d"));
      release();
      expect(await result).toBeUndefined();
      expect(sawSignal).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("measurement events", () => {
  test("browser open failure falls back without waiting on telemetry; reported only when enrolled", async () => {
    const h = (current = harness({ signin_copy: "control", signin_nudge: "control" }, [{ status: "pending" }]));
    h.deps.openBrowser = () => false;
    expect(await h.run()).toBeUndefined();
    await until(() => h.events.length >= 1, "the browser_open_failed event");
    expect(h.events).toEqual(["browser_open_failed"]);
    await h.stop();
    const off = (current = harness(undefined, [{ status: "pending" }]));
    off.deps.openBrowser = () => false;
    expect(await off.run()).toBeUndefined();
    await Bun.sleep(50); // negative check: nothing should arrive
    expect(off.events).toEqual([]);
  });

  test("connect/start advertises arm support with a header", async () => {
    let header = "" as string | null;
    const server = Bun.serve({ port: 0, fetch(req) { header = req.headers.get("x-freepi-signin-exp"); return new Response("no", { status: 500 }); } });
    await runConnectLogin({ baseUrl: `http://localhost:${server.port}`, openBrowser: () => undefined, sleep: async () => {}, log: () => {} }).catch(() => undefined);
    server.stop(true);
    expect(String(header)).toBe("1");
  });

  test("Ctrl-C while experiments are on reports signin_exited once and exits 130", async () => {
    const h = (current = harness({ signin_copy: "control", signin_nudge: "control" }, [{ status: "pending" }]));
    const baseline = process.listenerCount("SIGINT");
    const result = h.run().catch(() => undefined);
    await until(() => process.listenerCount("SIGINT") > baseline, "the SIGINT handler");
    process.emit("SIGINT");
    await until(() => h.exits.length > 0 && h.events.length > 0, "the exit and the signin_exited event");
    expect(h.exits).toEqual([130]);
    expect(h.events).toEqual(["signin_exited"]);
    void result;
  });

  test("setRawMode throwing in the nudge listener does not crash sign-in", async () => {
    const h = (current = harness({ signin_nudge: "help" }, [{ status: "pending", opened: false }, { token: "jwt" }]));
    Object.assign(h.stdin, {
      isTTY: true,
      setRawMode() {
        throw new Error("setRawMode unsupported in mintty");
      },
    });
    const result = h.run();
    await nudgeTimer(h);
    expect(() => h.timers.find((t) => t.ms === 25_000)!.fn()).not.toThrow();
    expect(await result).toBe("jwt");
  });
});
