import { beforeEach, describe, expect, test } from "bun:test";
import { createGuestLoginExtension, resetLoginAttemptForTests } from "../src/commands";

beforeEach(() => {
  resetLoginAttemptForTests(); // the sign-in guard is module-wide; an unsettled attempt from an earlier test must not leak
});

// The guest -> GitHub sign-in prompt must fire when a task finishes, not on
// every intermediate turn (tool use), abort, or unrelated error.
type Handler = (event: unknown, ctx: unknown) => void;

// device: "fail" = the device-code start errors; "slow" = errors after 300 ms (an attempt stays in flight);
// "ok" = the whole sign-in succeeds.
let clock = Date.now(); // not 0: a guard left by another test file carries a real timestamp, and now - realTime is negative

async function harness(isGuest = true, device: "fail" | "slow" | "ok" = "fail") {
  let deviceStarts = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", // the URL below names 127.0.0.1; a wildcard bind can lose to another local listener on the same port
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/auth/github/device") {
        deviceStarts++;
        if (device === "ok") {
          return Response.json({ session_id: "s1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 0 });
        }
        if (device === "slow") await Bun.sleep(300);
        return new Response("stop here", { status: 500 });
      }
      if (url.pathname === "/auth/token" && device === "ok") return Response.json({ token: "github-jwt" });
      if (url.pathname === "/auth/consent") return Response.json({ ok: true });
      return new Response("no", { status: 404 });
    },
  });
  const handlers: Record<string, Handler> = {};
  const ext = createGuestLoginExtension({
    baseUrl: `http://127.0.0.1:${server.port}/`,
    getToken: () => "guest-jwt",
    isGuest: () => isGuest,
    openBrowserImpl: () => {},
    // The sign-in guard is module-wide, so an attempt left over from an earlier test (retry backoff on a
    // slow runner) would make this test's attempt return false. A clock that jumps 15 min per call makes
    // every attempt in this file count as newer than any leftover (this file's and, since the clock starts at
    // the real time, any other file's).
    now: () => (clock += 15 * 60_000 + 1),
  });
  (ext as unknown as { factory: (pi: { on: (e: string, h: Handler) => void }) => void }).factory({
    on: (e, h) => {
      handlers[e] = h;
    },
  });
  const notes: string[] = [];
  const ctx = { ui: { notify: (m: string) => notes.push(m) } };
  /** Wait for a condition (a request reaching the server) instead of guessing how long it takes. */
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 800 && !cond(); i++) await Bun.sleep(5);
  };
  const fire = async (event: string, payload: unknown) => {
    const before = { starts: deviceStarts, notes: notes.length };
    handlers[event]?.(payload, ctx);
    // A started login notifies synchronously, so decide right here whether this call started one. A later
    // progress note from an attempt that is already running must not count, or this would wait for a request
    // that never comes.
    const startedLogin = notes.length > before.notes;
    await Bun.sleep(50); // runLogin is fire-and-forget; this only has to cover the "nothing started" cases
    if (startedLogin) await until(() => deviceStarts > before.starts);
  };
  return { fire, until, starts: () => deviceStarts, notes, stop: () => server.stop(true) };
}

const turnEnd = (stopReason: string, errorMessage?: unknown) => ({
  type: "turn_end",
  message: { role: "assistant", stopReason, ...(errorMessage ? { errorMessage } : {}) },
});
const agentEnd = (stopReason: string) => ({
  type: "agent_end",
  messages: [
    { role: "user", content: "do it" },
    { role: "assistant", stopReason },
  ],
});

describe("guest sign-in prompt trigger", () => {
  test.each(["toolUse", "aborted", "stop"])("a turn_end with stopReason %s does not start GitHub login", async (reason) => {
    const h = await harness();
    try {
      await h.fire("turn_end", turnEnd(reason));
      expect(h.starts()).toBe(0);
      expect(h.notes).toEqual([]);
    } finally {
      h.stop();
    }
  });

  test("a finished task (agent_end, last assistant stop) starts login once", async () => {
    const h = await harness();
    try {
      await h.fire("agent_end", agentEnd("stop"));
      await h.fire("agent_end", agentEnd("stop"));
      expect(h.starts()).toBe(1);
      expect(h.notes.some((n) => n.includes("accounts with GitHub history get the larger daily allowance"))).toBe(true);
    } finally {
      h.stop();
    }
  });

  test.each(["toolUse", "aborted", "error"])("an agent_end whose last assistant message is %s does not start login", async (reason) => {
    const h = await harness();
    try {
      await h.fire("agent_end", agentEnd(reason));
      expect(h.starts()).toBe(0);
    } finally {
      h.stop();
    }
  });

  test("a multi-turn task (tool use, tool use, final stop) prompts exactly once, only at the end", async () => {
    const h = await harness();
    try {
      await h.fire("turn_end", turnEnd("toolUse"));
      await h.fire("turn_end", turnEnd("toolUse"));
      expect(h.starts()).toBe(0);
      await h.fire("turn_end", turnEnd("stop"));
      await h.fire("agent_end", agentEnd("stop"));
      expect(h.starts()).toBe(1);
    } finally {
      h.stop();
    }
  });

  test("allowance exhaustion still starts login from the failed turn", async () => {
    const h = await harness();
    try {
      await h.fire("turn_end", turnEnd("error", `429: ${JSON.stringify({ code: "guest_allowance", message: "x" })}`));
      expect(h.starts()).toBe(1);
    } finally {
      h.stop();
    }
  });

  test("signed-in users never trigger it", async () => {
    const h = await harness(false);
    try {
      await h.fire("agent_end", agentEnd("stop"));
      await h.fire("turn_end", turnEnd("error", `429: ${JSON.stringify({ code: "guest_allowance", message: "x" })}`));
      expect(h.starts()).toBe(0);
    } finally {
      h.stop();
    }
  });

  const wall = (code: string, extra: Record<string, unknown> = {}) =>
    turnEnd("error", `${code === "guest_unavailable" ? 403 : 429}: ${JSON.stringify({ code, message: "x", ...extra })}`);

  test("guest_unavailable starts login with a line that fits both causes (guest mode off, model not allowed)", async () => {
    const h = await harness();
    try {
      await h.fire("turn_end", wall("guest_unavailable"));
      expect(h.starts()).toBe(1);
      expect(h.notes[0]).toBe("Sign in to keep going. Opening your browser…");
    } finally {
      h.stop();
    }
  });

  test("hourly_ceiling with prompt github_signin starts login; without the prompt it does not", async () => {
    const h = await harness();
    try {
      await h.fire("turn_end", wall("hourly_ceiling"));
      expect(h.starts()).toBe(0);
      await h.fire("turn_end", wall("hourly_ceiling", { prompt: "github_signin" }));
      expect(h.starts()).toBe(1);
    } finally {
      h.stop();
    }
  });

  test("the wall line says the guest trial is used up and that the browser opens", async () => {
    const h = await harness();
    try {
      await h.fire("turn_end", wall("guest_allowance"));
      expect(h.notes[0]).toBe("Your guest trial is used up. Opening sign-in in your browser…");
    } finally {
      h.stop();
    }
  });

  test("a later wall retries sign-in after an attempt that failed", async () => {
    const h = await harness();
    try {
      await h.fire("turn_end", wall("hourly_ceiling", { prompt: "github_signin" }));
      expect(h.starts()).toBe(1);
      // The first attempt must have finished, or the second wall is ignored as "already in flight".
      await h.until(() => h.notes.some((n) => n.startsWith("Couldn't finish")));
      await Bun.sleep(5); // let its inFlight flag clear
      await h.fire("turn_end", wall("hourly_ceiling", { prompt: "github_signin" }));
      expect(h.starts()).toBe(2);
    } finally {
      h.stop();
    }
  });

  test("a failed attempt does not make later finished tasks start login again", async () => {
    const h = await harness();
    try {
      await h.fire("agent_end", agentEnd("stop"));
      expect(h.starts()).toBe(1);
      await h.fire("agent_end", agentEnd("stop"));
      expect(h.starts()).toBe(1);
    } finally {
      h.stop();
    }
  });

  test("a wall while an attempt is still in flight does not start a second one", async () => {
    const h = await harness(true, "slow");
    try {
      await h.fire("turn_end", wall("guest_allowance"));
      await h.fire("turn_end", wall("guest_allowance"));
      expect(h.starts()).toBe(1);
      const failures = () => h.notes.filter((n) => n.startsWith("Couldn't finish")).length;
      await h.until(() => failures() >= 1); // the slow attempt has finished
      await Bun.sleep(5); // let its inFlight flag clear
      await h.fire("turn_end", wall("guest_allowance"));
      expect(h.starts()).toBe(2);
      await h.until(() => failures() >= 2);
    } finally {
      h.stop();
    }
  });

  test("no further start after a successful sign-in", async () => {
    const h = await harness(true, "ok");
    try {
      await h.fire("turn_end", wall("guest_allowance"));
      expect(h.starts()).toBe(1);
      await h.until(() => h.notes.some((n) => n.startsWith("Signed in")));
      expect(h.notes.some((n) => n.startsWith("Signed in"))).toBe(true);
      await h.fire("turn_end", wall("guest_allowance"));
      await h.fire("agent_end", agentEnd("stop"));
      expect(h.starts()).toBe(1);
    } finally {
      h.stop();
    }
  });
});

describe("guest_allowance line depends on whether trial credits remain", () => {
  const allowance = (remaining?: number) =>
    turnEnd("error", `429: ${JSON.stringify({ code: "guest_allowance", message: "x", ...(remaining !== undefined ? { remaining_credits_today: remaining } : {}) })}`);

  test("trial credits left (a shared guest budget ran out): 'Guest access is busy', and sign-in still starts", async () => {
    const h = await harness();
    try {
      await h.fire("turn_end", allowance(400));
      expect(h.starts()).toBe(1);
      expect(h.notes[0]).toBe("Guest access is busy right now. Opening sign-in in your browser…");
    } finally {
      h.stop();
    }
  });

  test("no credits left, or no count: 'used up'", async () => {
    for (const remaining of [0, undefined]) {
      const h = await harness();
      try {
        await h.fire("turn_end", allowance(remaining));
        expect(h.notes[0]).toStartWith("Your guest trial is used up.");
      } finally {
        h.stop();
      }
    }
  });
});
