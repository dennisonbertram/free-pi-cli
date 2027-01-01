// Dedicated auth-flow coverage. firstrun.test.ts already proves the flow
// end-to-end plus slow_down pacing, the 403 consent_required branch, and
// bounded network aborts — this file covers the branches that had none:
// submitConsent (entirely untested), startDeviceFlow's HTTP-error and parse
// paths, the retry-is-NETWORK-only semantic, pollForToken's 200-body
// consent_required twin, the non-JSON-403 fallthrough, the 5s pacing floor
// on network failures, the consecutive-failure counter RESET, and checkToken.
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkToken,
  DeviceCodeExpiredError,
  fetchMe,
  GuestUnavailableError,
  isExpiredTokenPoll,
  LoginAlreadyUsedError,
  LoginDeniedError,
  LoginTimeoutError,
  PollAbortedError,
  pollForToken,
  startDeviceFlow,
  startGuestSession,
  submitConsent,
  submitUserConsent,
  UnauthorizedError,
} from "../src/auth-flow";

/** Every test that may touch the filesystem runs with HOME pointed at a scratch dir — never the real one. */
async function withScratchHome<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = mkdtempSync(join(tmpdir(), "free-pi-auth-home-"));
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

interface Scripted {
  status: number;
  body?: unknown;
  /** Raw (non-JSON) response body — exercises the res.json() failure paths. */
  raw?: string;
}

interface RecordedRequest {
  method: string;
  path: string;
  contentType: string | null;
  authorization: string | null;
  body: unknown;
}

/** One scripted response per request, last entry repeats; records everything. */
function startScriptedStub(responses: Scripted[]): {
  url: string;
  requests: RecordedRequest[];
  stop: () => void;
} {
  const requests: RecordedRequest[] = [];
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({
        method: req.method,
        path: url.pathname,
        contentType: req.headers.get("content-type"),
        authorization: req.headers.get("authorization"),
        body: req.method === "POST" ? await req.json().catch(() => undefined) : undefined,
      });
      const next = responses[Math.min(calls, responses.length - 1)]!;
      calls++;
      if (next.raw !== undefined) return new Response(next.raw, { status: next.status });
      return Response.json(next.body ?? {}, { status: next.status });
    },
  });
  return { url: `http://localhost:${server.port}`, requests, stop: () => server.stop(true) };
}

/**
 * A raw TCP listener that stays bound for its entire lifetime and flips, on
 * cue, between refusing connections and answering with a scripted JSON body.
 * "Refuse" closes the socket before any HTTP bytes, so fetch rejects with a
 * network-class error — the same failure pollForToken's catch handles for
 * ECONNREFUSED. This replaces the previous grab-port/release/rebind dance
 * (and the closed-port trick in the pacing tests), where another process
 * could win the freed port during the test — the one flake candidate
 * flagged in review. Here the port is owned start to finish.
 */
function startFlakyServer(): {
  url: string;
  refuse: () => void;
  respond: (body: unknown) => void;
  stop: () => void;
} {
  let mode: { kind: "refuse" } | { kind: "respond"; body: unknown } = { kind: "refuse" };
  const answer = (socket: { write: (data: string) => number; end: () => void }) => {
    if (mode.kind === "refuse") {
      socket.end();
      return;
    }
    const body = JSON.stringify(mode.body);
    socket.write(
      `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
    );
    socket.end();
  };
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      // Refusals happen at open (before the request is even sent); real
      // answers wait for the request bytes so the client is mid-read.
      open(socket) {
        if (mode.kind === "refuse") socket.end();
      },
      data(socket) {
        answer(socket);
      },
    },
  });
  return {
    url: `http://127.0.0.1:${listener.port}`,
    refuse: () => {
      mode = { kind: "refuse" };
    },
    respond: (body: unknown) => {
      mode = { kind: "respond", body };
    },
    stop: () => listener.stop(true),
  };
}

const DEVICE_BODY = {
  session_id: "sess-1",
  user_code: "ABCD-1234",
  verification_uri: "https://github.com/login/device",
  interval: 5,
};

describe("startDeviceFlow", () => {
  test("posts JSON to /auth/github/device and returns the parsed device response", async () => {
    const stub = startScriptedStub([{ status: 200, body: DEVICE_BODY }]);
    try {
      const device = await startDeviceFlow(stub.url);
      expect(device).toEqual(DEVICE_BODY);
      expect(stub.requests).toEqual([
        {
          method: "POST",
          path: "/auth/github/device",
          contentType: "application/json",
          authorization: null,
          body: { poll_secret: true },
        },
      ]);
    } finally {
      stub.stop();
    }
  });

  test("HTTP 500 -> throws with the status after exactly ONE request (retry is network-only; HTTP responses are returned as-is)", async () => {
    const stub = startScriptedStub([{ status: 500 }]);
    try {
      await expect(startDeviceFlow(stub.url)).rejects.toThrow("Freepi is having trouble right now (HTTP 500). Try again in a minute.");
      // The whole point of postJsonRetry's contract: a server that ANSWERED
      // must not be hammered three more times just because it answered 5xx.
      expect(stub.requests.length).toBe(1);
    } finally {
      stub.stop();
    }
  });

  test("a 200 with a malformed body -> rejects at schema parse instead of returning a half-usable device object", async () => {
    const stub = startScriptedStub([{ status: 200, body: { session_id: "sess-1" } }]);
    try {
      await expect(startDeviceFlow(stub.url)).rejects.toThrow();
    } finally {
      stub.stop();
    }
  });
});

describe("submitConsent", () => {
  test("posts session_id + consent_version verbatim and resolves on ok", async () => {
    const stub = startScriptedStub([{ status: 200, body: { ok: true } }]);
    try {
      await submitConsent(stub.url, "sess-1", "1");
      expect(stub.requests[0]?.path).toBe("/auth/consent");
      expect(stub.requests[0]?.body).toEqual({ session_id: "sess-1", consent_version: "1" });
    } finally {
      stub.stop();
    }
  });

  test("HTTP 500 -> throws with the status after exactly one request", async () => {
    const stub = startScriptedStub([{ status: 500 }]);
    try {
      await expect(submitConsent(stub.url, "sess-1", "1")).rejects.toThrow(
        "Freepi is having trouble right now (HTTP 500). Try again in a minute.",
      );
      expect(stub.requests.length).toBe(1);
    } finally {
      stub.stop();
    }
  });
});

describe("pollForToken — response branches", () => {
  test("slowAfterMs: once that long has passed, polls at least 10 s apart (a 30-minute web connect wait)", async () => {
    const stub = startScriptedStub([
      { status: 200, body: { status: "pending" } },
      { status: 200, body: { status: "pending" } },
      { status: 200, body: { status: "pending" } },
      { status: 200, body: { token: "jwt-slow" } },
    ]);
    let clock = 0;
    const sleeps: number[] = [];
    try {
      const token = await pollForToken(stub.url, "sess-1", 2, async (ms) => { sleeps.push(ms); clock += ms; }, { now: () => clock, slowAfterMs: 3000 });
      expect(token).toBe("jwt-slow");
      expect(sleeps).toEqual([2000, 2000, 10000]);
    } finally {
      stub.stop();
    }
  });

  test("web connect: one last poll at the deadline collects an approval made just before it", async () => {
    // Approved at 24 s; polls every 10 s from 0 s; the request ends at 25 s.
    let clock = 0;
    const polls: number[] = [];
    const fetchImpl = (async () => {
      polls.push(clock);
      return new Response(JSON.stringify(clock >= 24_000 ? { token: "jwt-late" } : { status: "pending" }), { status: 200 });
    }) as unknown as typeof fetch;
    const token = await pollForToken("http://x", "sess-1", 10, async (ms) => { clock += ms; }, { now: () => clock, deadline: 25_000, fetchImpl, pollSecret: "s" });
    expect(token).toBe("jwt-late");
    expect(polls).toEqual([0, 10_000, 20_000, 25_000]);
  });

  test("web connect: still pending after the final deadline poll times out", async () => {
    let clock = 0;
    let polls = 0;
    const fetchImpl = (async () => { polls++; return new Response(JSON.stringify({ status: "pending" }), { status: 200 }); }) as unknown as typeof fetch;
    await expect(pollForToken("http://x", "sess-1", 10, async (ms) => { clock += ms; }, { now: () => clock, deadline: 25_000, fetchImpl, pollSecret: "s" })).rejects.toBeInstanceOf(LoginTimeoutError);
    expect(polls).toBe(4);
  });

  test("posts the session_id on every poll", async () => {
    const stub = startScriptedStub([
      { status: 200, body: { status: "pending" } },
      { status: 200, body: { token: "jwt-1" } },
    ]);
    try {
      await pollForToken(stub.url, "sess-42", 0, async () => {});
      expect(stub.requests.map((r) => (r.body as { session_id: string }).session_id)).toEqual(["sess-42", "sess-42"]);
    } finally {
      stub.stop();
    }
  });

  test("a 200 body carrying code=consent_required -> the actionable error (twin of firstrun's 403 test)", async () => {
    const stub = startScriptedStub([
      { status: 200, body: { code: "consent_required", message: "consent required" } },
    ]);
    try {
      await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toThrow(/consent_required/);
    } finally {
      stub.stop();
    }
  });

  test("403 with a non-JSON body -> generic HTTP 403 (the res.json().catch fallthrough, not a crash)", async () => {
    const stub = startScriptedStub([{ status: 403, raw: "<html>forbidden</html>" }]);
    try {
      await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toThrow(
        "Freepi could not complete sign-in (HTTP 403). Try again in a minute.",
      );
    } finally {
      stub.stop();
    }
  });

  test("403 with JSON but a different code -> generic HTTP 403, not the consent message", async () => {
    const stub = startScriptedStub([{ status: 403, body: { code: "banned" } }]);
    try {
      await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toThrow(
        "Freepi could not complete sign-in (HTTP 403). Try again in a minute.",
      );
    } finally {
      stub.stop();
    }
  });

  test("any other non-ok status -> throws with that status", async () => {
    const stub = startScriptedStub([{ status: 500 }]);
    try {
      await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toThrow(
        "Freepi is having trouble right now (HTTP 500). Try again in a minute.",
      );
    } finally {
      stub.stop();
    }
  });

  test("502 expired_token -> DeviceCodeExpiredError so login can remint", async () => {
    const stub = startScriptedStub([
      { status: 502, body: { code: "upstream_error", message: "expired_token" } },
    ]);
    try {
      await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toBeInstanceOf(
        DeviceCodeExpiredError,
      );
    } finally {
      stub.stop();
    }
  });

  test("slow_down interval sticks for later polls that omit retry_after", async () => {
    const stub = startScriptedStub([
      { status: 200, body: { status: "pending", retry_after: 9 } },
      { status: 200, body: { status: "pending" } },
      { status: 200, body: { token: "jwt-sticky" } },
    ]);
    const slept: number[] = [];
    const slowed: number[] = [];
    try {
      const token = await pollForToken(stub.url, "sess-1", 1, async (ms) => {
        slept.push(ms);
      }, { onSlowDown: (n) => slowed.push(n) });
      expect(token).toBe("jwt-sticky");
      expect(slept).toEqual([9_000, 9_000]);
      expect(slowed).toEqual([9]);
    } finally {
      stub.stop();
    }
  });
});

describe("isExpiredTokenPoll", () => {
  test("only GitHub's expired_token message counts", () => {
    expect(isExpiredTokenPoll({ message: "expired_token" })).toBe(true);
    expect(isExpiredTokenPoll({ code: "expired" })).toBe(false);
    expect(isExpiredTokenPoll({ message: "access_denied" })).toBe(false);
    expect(isExpiredTokenPoll(undefined)).toBe(false);
  });
});

describe("pollForToken — network failure pacing and counter reset", () => {
  test("network-failure sleeps are floored at 5s even when the poll interval is 0 (firstrun asserts the count; this asserts the durations)", async () => {
    const flaky = startFlakyServer();
    const slept: number[] = [];
    try {
      await expect(
        pollForToken(flaky.url, "sess-1", 0, async (ms) => {
          slept.push(ms);
        }),
      ).rejects.toThrow(/Can't reach Freepi/);
      expect(slept).toEqual([5_000, 5_000, 5_000, 5_000, 5_000]);
    } finally {
      flaky.stop();
    }
  });

  test("an interval above the floor wins: interval 7 -> 7s between failed polls", async () => {
    const flaky = startFlakyServer();
    const slept: number[] = [];
    try {
      await expect(
        pollForToken(flaky.url, "sess-1", 7, async (ms) => {
          slept.push(ms);
        }),
      ).rejects.toThrow(/Can't reach Freepi/);
      expect(slept).toEqual([7_000, 7_000, 7_000, 7_000, 7_000]);
    } finally {
      flaky.stop();
    }
  });

  test("the consecutive-failure counter RESETS on any successful response: 10 total failures never abort when broken by one good poll", async () => {
    // The injected sleep doubles as a scheduling hook: the SAME always-bound
    // server flips between refusing and answering, on cue. Timeline
    // (interval 0, every poll hits the one listener):
    //   polls 1-5   refuse -> network failures 1..5 (one below abort)
    //   sleep #5    flip to answering "pending"
    //   poll 6      pending -> counter resets to 0
    //   sleep #6    flip back to refusing
    //   polls 7-11  network failures 1..5 again — WITHOUT the reset this
    //               run would have aborted at poll 7 (failure #6)
    //   sleep #11   flip to answering with the token
    //   poll 12     token issued
    const flaky = startFlakyServer();
    let sleeps = 0;

    try {
      const token = await pollForToken(flaky.url, "sess-1", 0, async () => {
        sleeps++;
        if (sleeps === 5) flaky.respond({ status: "pending" });
        else if (sleeps === 6) flaky.refuse();
        else if (sleeps === 11) flaky.respond({ token: "jwt-after-reset" });
      });
      expect(token).toBe("jwt-after-reset");
      expect(sleeps).toBe(11);
    } finally {
      flaky.stop();
    }
  });
});

describe("checkToken", () => {
  test("GETs /me with the stored JWT as a Bearer token", async () => {
    const stub = startScriptedStub([{ status: 200, body: { ok: true } }]);
    try {
      await checkToken(stub.url, "jwt-abc");
      expect(stub.requests).toEqual([
        {
          method: "GET",
          path: "/me",
          contentType: null,
          authorization: "Bearer jwt-abc",
          body: undefined,
        },
      ]);
    } finally {
      stub.stop();
    }
  });

  test("401 -> throws UnauthorizedError (the one signal run() treats as a logout cue)", async () => {
    const stub = startScriptedStub([{ status: 401 }]);
    try {
      const err = await checkToken(stub.url, "stale-jwt").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnauthorizedError);
    } finally {
      stub.stop();
    }
  });

  test("5xx resolves as a no-op — a server blip must NOT read as 'logged out' (run.ts falls through and keeps the JWT)", async () => {
    const stub = startScriptedStub([{ status: 503 }]);
    try {
      await expect(checkToken(stub.url, "jwt-abc")).resolves.toBeUndefined();
    } finally {
      stub.stop();
    }
  });
});

// The server refuses sanctioned countries on every route with its
// standard envelope. The CLI must show that text, not "HTTP 403".
describe("server refusal text (region_unavailable and other 4xx envelopes)", () => {
  const MESSAGE = "Freepi is not available in your region.";
  const envelope = (code: string, message: string) => ({ code, message, error: { message, code, type: "free_pi_error" } });
  const region = { status: 403, body: envelope("region_unavailable", MESSAGE) };

  test("device start refused with region_unavailable -> throws the server message after one request", async () => {
    const stub = startScriptedStub([region]);
    try {
      await expect(startDeviceFlow(stub.url)).rejects.toThrow(new Error(MESSAGE));
      expect(stub.requests).toHaveLength(1);
    } finally {
      stub.stop();
    }
  });

  test("token poll refused with region_unavailable -> throws the server message", async () => {
    const stub = startScriptedStub([region]);
    try {
      await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toThrow(new Error(MESSAGE));
    } finally {
      stub.stop();
    }
  });

  test("consent submission refused with region_unavailable -> throws the server message", async () => {
    const stub = startScriptedStub([region]);
    try {
      await expect(submitConsent(stub.url, "sess-1", "4")).rejects.toThrow(new Error(MESSAGE));
    } finally {
      stub.stop();
    }
  });

  test("guest start refused with region_unavailable -> the message, not GuestUnavailableError", async () => {
    const stub = startScriptedStub([region]);
    try {
      const err = await startGuestSession(stub.url, "4").catch((e) => e);
      expect(err).not.toBeInstanceOf(GuestUnavailableError);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(MESSAGE);
    } finally {
      stub.stop();
    }
  });

  test("region_unavailable without a message falls back to the standard text", async () => {
    const stub = startScriptedStub([{ status: 403, body: { code: "region_unavailable" } }]);
    try {
      await expect(startDeviceFlow(stub.url)).rejects.toThrow(new Error(MESSAGE));
    } finally {
      stub.stop();
    }
  });

  test("a 429 rate limit shows the plain rate-limit sentence (token poll)", async () => {
    const stub = startScriptedStub([{ status: 429, body: envelope("rate_limited", "too many token requests") }]);
    try {
      await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toThrow(
        new Error("Too many sign-in attempts from your network. Wait a minute and try again."),
      );
    } finally {
      stub.stop();
    }
  });

  test("consent_required keeps its actionable text, and a 5xx keeps the HTTP status line", async () => {
    const consent = startScriptedStub([{ status: 403, body: envelope("consent_required", "consent required before sign-in") }]);
    const boom = startScriptedStub([{ status: 500, body: envelope("upstream_error", "boom") }]);
    try {
      await expect(pollForToken(consent.url, "s", 0, async () => {})).rejects.toThrow(/consent_required/);
      await expect(startDeviceFlow(boom.url)).rejects.toThrow("Freepi is having trouble right now (HTTP 500). Try again in a minute.");
    } finally {
      consent.stop();
      boom.stop();
    }
  });
});

describe("timezone and locale report", () => {
  const expected = () => {
    const o = Intl.DateTimeFormat().resolvedOptions();
    return { timezone: o.timeZone, locale: o.locale };
  };
  const withBrokenIntl = async (fn: () => Promise<void>) => {
    const original = Intl.DateTimeFormat;
    (Intl as { DateTimeFormat: unknown }).DateTimeFormat = function () {
      throw new Error("no ICU");
    };
    try {
      await fn();
    } finally {
      (Intl as { DateTimeFormat: unknown }).DateTimeFormat = original;
    }
  };

  test("guest start and the token poll send timezone and locale", async () => {
    const guest = startScriptedStub([
      { status: 200, body: { token: "t", guest: true, allowance_usd: "0.03", remaining_usd: "0.03" } },
    ]);
    const poll = startScriptedStub([{ status: 200, body: { token: "jwt" } }]);
    try {
      await startGuestSession(guest.url, "4");
      expect(guest.requests[0]!.body).toMatchObject(expected());
      await pollForToken(poll.url, "sess-1", 0, async () => {});
      expect(poll.requests[0]!.body).toMatchObject(expected());
    } finally {
      guest.stop();
      poll.stop();
    }
  });

  test("when Intl throws the fields are omitted and the requests still go out", async () => {
    const guest = startScriptedStub([
      { status: 200, body: { token: "t", guest: true, allowance_usd: "0.03", remaining_usd: "0.03" } },
    ]);
    const poll = startScriptedStub([{ status: 200, body: { token: "jwt" } }]);
    try {
      await withBrokenIntl(async () => {
        await startGuestSession(guest.url, "4");
        await pollForToken(poll.url, "sess-1", 0, async () => {});
      });
      expect(guest.requests[0]!.body).toEqual({ consent_version: "4" });
      expect(poll.requests[0]!.body).toEqual({ session_id: "sess-1" });
    } finally {
      guest.stop();
      poll.stop();
    }
  });
});

describe("plain-language sign-in failures", () => {
  const RATE = "Too many sign-in attempts from your network. Wait a minute and try again.";
  const UNEXPECTED = "Freepi sent an unexpected reply. If you're on public wifi, sign in to the network first, then try again.";

  test("guest start 429 -> the rate-limit sentence, not the server's developer text", async () => {
    const stub = startScriptedStub([{ status: 429, body: { code: "rate_limited", message: "too many guest-start requests" } }]);
    try {
      await expect(startGuestSession(stub.url, "4")).rejects.toThrow(RATE);
    } finally {
      stub.stop();
    }
  });

  test("device flow 429 -> the rate-limit sentence", async () => {
    const stub = startScriptedStub([{ status: 429, body: { code: "rate_limited", message: "too many device-flow requests" } }]);
    try {
      await expect(startDeviceFlow(stub.url)).rejects.toThrow(RATE);
    } finally {
      stub.stop();
    }
  });

  test("guest start 500 -> the server-trouble sentence; other 4xx shows the server's message", async () => {
    const down = startScriptedStub([{ status: 500 }]);
    const bad = startScriptedStub([{ status: 400, body: { message: "bad consent version" } }]);
    try {
      await expect(startGuestSession(down.url, "4")).rejects.toThrow("Freepi is having trouble right now (HTTP 500). Try again in a minute.");
      await expect(startGuestSession(bad.url, "4")).rejects.toThrow("bad consent version");
    } finally {
      down.stop();
      bad.stop();
    }
  });

  test("a captive portal answering 200 HTML -> the unexpected-reply sentence (device flow, guest, poll)", async () => {
    const stub = startScriptedStub([{ status: 200, raw: "<html>portal</html>" }]);
    try {
      await expect(startDeviceFlow(stub.url)).rejects.toThrow(UNEXPECTED);
      await expect(startGuestSession(stub.url, "4")).rejects.toThrow(UNEXPECTED);
      await expect(pollForToken(stub.url, "s", 0, async () => {})).rejects.toThrow(UNEXPECTED);
    } finally {
      stub.stop();
    }
  });

  test("a 200 with the wrong shape -> the unexpected-reply sentence, not a ZodError", async () => {
    const stub = startScriptedStub([{ status: 200, body: { hello: "world" } }]);
    try {
      await expect(startGuestSession(stub.url, "4")).rejects.toThrow(UNEXPECTED);
    } finally {
      stub.stop();
    }
  });
});

describe("pollForToken — transient HTTP statuses share the network-failure tolerance", () => {
  test("a 503 mid-poll is retried like a network failure and the sign-in still completes", async () => {
    await withScratchHome(async () => {
      const stub = startScriptedStub([
        { status: 503 },
        { status: 200, body: { status: "pending" } },
        { status: 200, body: { token: "jwt-after-503" } },
      ]);
      try {
        const token = await pollForToken(stub.url, "sess-1", 0, async () => {});
        expect(token).toBe("jwt-after-503");
        expect(stub.requests).toHaveLength(3);
      } finally {
        stub.stop();
      }
    });
  });

  test("a 429 mid-poll is retried, not terminal", async () => {
    await withScratchHome(async () => {
      const stub = startScriptedStub([
        { status: 429, body: { code: "rate_limited", message: "slow down" } },
        { status: 200, body: { token: "jwt-after-429" } },
      ]);
      try {
        const token = await pollForToken(stub.url, "sess-1", 0, async () => {});
        expect(token).toBe("jwt-after-429");
        expect(stub.requests).toHaveLength(2);
      } finally {
        stub.stop();
      }
    });
  });

  test("six consecutive 5xx answers exhaust the tolerance and throw the status", async () => {
    await withScratchHome(async () => {
      const stub = startScriptedStub([{ status: 503 }]);
      try {
        await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toThrow(
          "Freepi is having trouble right now (HTTP 503). Try again in a minute.",
        );
        expect(stub.requests).toHaveLength(6);
      } finally {
        stub.stop();
      }
    });
  });

  test("a denied answer stays terminal: exactly one request, no retry", async () => {
    await withScratchHome(async () => {
      const stub = startScriptedStub([{ status: 403, body: { code: "denied" } }]);
      try {
        await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toBeInstanceOf(LoginDeniedError);
        expect(stub.requests).toHaveLength(1);
      } finally {
        stub.stop();
      }
    });
  });

  test("a successful poll resets the failure counter, 5xx included", async () => {
    await withScratchHome(async () => {
      // Five 503s (one below the cap), a pending answer (resets), five more 503s, then the token.
      const stub = startScriptedStub([
        { status: 503 },
        { status: 503 },
        { status: 503 },
        { status: 503 },
        { status: 503 },
        { status: 200, body: { status: "pending" } },
        { status: 503 },
        { status: 503 },
        { status: 503 },
        { status: 503 },
        { status: 503 },
        { status: 200, body: { token: "jwt-after-reset" } },
      ]);
      try {
        const token = await pollForToken(stub.url, "sess-1", 0, async () => {});
        expect(token).toBe("jwt-after-reset");
      } finally {
        stub.stop();
      }
    });
  });
});

describe("startup auth calls carry an AbortSignal", () => {
  test("checkToken, fetchMe, submitUserConsent and the sign-in POSTs all pass a timeout signal", async () => {
    await withScratchHome(async () => {
      const inits: Array<RequestInit | undefined> = [];
      const capture: typeof fetch = Object.assign(
        async (...[input, init]: Parameters<typeof fetch>) => {
          inits.push(init);
          const url = input instanceof Request ? input.url : String(input);
          const path = new URL(url).pathname;
          if (path === "/auth/github/device") return Response.json(DEVICE_BODY);
          if (path === "/me/consent") return Response.json({ ok: true });
          if (path === "/me") return Response.json({ consent_version: "4" });
          return Response.json({});
        },
        { preconnect: fetch.preconnect },
      );
      const spy = spyOn(globalThis, "fetch").mockImplementation(capture);
      try {
        await checkToken("http://unit.test", "jwt");
        await fetchMe("http://unit.test", "jwt");
        await submitUserConsent("http://unit.test", "jwt", "4");
        await startDeviceFlow("http://unit.test");
      } finally {
        spy.mockRestore();
      }
      expect(inits).toHaveLength(4);
      for (const init of inits) expect(init?.signal).toBeInstanceOf(AbortSignal);
    });
  });

  test("the token poll request carries a timeout signal even with no caller signal", async () => {
    await withScratchHome(async () => {
      const signals: Array<RequestInit["signal"]> = [];
      const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
        signals.push(init?.signal);
        return Response.json({ token: "jwt" });
      }) as unknown as typeof fetch;
      await pollForToken("http://unit.test", "sess-1", 0, async () => {}, { fetchImpl });
      expect(signals[0]).toBeInstanceOf(AbortSignal);
    });
  });

  test("the caller's abort still reaches the poll request through the timeout signal", async () => {
    await withScratchHome(async () => {
      const ac = new AbortController();
      let seen: AbortSignal | null | undefined;
      const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
        seen = init?.signal;
        ac.abort();
        throw new Error("aborted");
      }) as unknown as typeof fetch;
      await expect(
        pollForToken("http://unit.test", "sess-1", 0, async () => {}, { fetchImpl, signal: ac.signal }),
      ).rejects.toBeInstanceOf(PollAbortedError);
      // Asserted outside the stub: a failed expect inside it is converted into the same PollAbortedError and passes anyway.
      expect(seen?.aborted).toBe(true);
    });
  });

  test("the startup-call timeout really aborts a hung request (the stub waits on the signal itself)", async () => {
    await withScratchHome(async () => {
      const delays: number[] = [];
      const realTimeout = AbortSignal.timeout;
      const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
        delays.push(ms);
        return realTimeout(20); // the requested delay is recorded; the signal actually fires, much sooner
      });
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
        ((_u: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject((init.signal as AbortSignal).reason), { once: true });
          })) as unknown as typeof fetch,
      );
      try {
        await expect(checkToken("http://unit.test", "jwt")).rejects.toThrow();
        expect(delays).toContain(10_000);
      } finally {
        timeoutSpy.mockRestore();
        fetchSpy.mockRestore();
      }
    });
  });
});

describe("startGuestSession — /auth/guest is not idempotent", () => {
  test("a request timeout is NOT retried: a retried POST could mint a second guest the user never sees", async () => {
    await withScratchHome(async () => {
      const realTimeout = AbortSignal.timeout;
      const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((_ms: number) => realTimeout(20));
      let calls = 0;
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
        ((u: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            if (String(u).endsWith("/auth/guest")) calls++; // a late request from an earlier test also lands on this global stub
            init?.signal?.addEventListener("abort", () => reject((init.signal as AbortSignal).reason), { once: true });
          })) as unknown as typeof fetch,
      );
      try {
        await expect(startGuestSession("http://unit.test", "4")).rejects.toThrow("Can't reach Freepi");
        expect(calls).toBe(1);
      } finally {
        timeoutSpy.mockRestore();
        fetchSpy.mockRestore();
      }
    });
  });

  test("a refused connection still retries: the request provably never reached the server", async () => {
    await withScratchHome(async () => {
      let calls = 0;
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
        calls++;
        // Bun reports a refused connection (and DNS failure) with this code on the error itself.
        if (calls === 1) throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
        return Response.json({ token: "jwt", guest: true, allowance_usd: "1", remaining_usd: "1" });
      }) as unknown as typeof fetch);
      // postJsonRetry backs off 1.5 s * attempt between tries; make those sleeps instant for the test.
      const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
        fn();
        return 0;
      }) as unknown as typeof setTimeout);
      try {
        const guest = await startGuestSession("http://unit.test", "4");
        expect(guest.token).toBe("jwt");
        expect(calls).toBe(2);
      } finally {
        fetchSpy.mockRestore();
        timerSpy.mockRestore();
      }
    });
  });
});

describe("pollForToken — terminal error codes end the poll without retries", () => {
  test("a 502 carrying code access_denied is terminal: LoginDeniedError after one request", async () => {
    await withScratchHome(async () => {
      const stub = startScriptedStub([
        { status: 502, body: { code: "access_denied", message: "access_denied" } },
        { status: 200, body: { token: "jwt" } },
      ]);
      try {
        await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toBeInstanceOf(LoginDeniedError);
        expect(stub.requests).toHaveLength(1);
      } finally {
        stub.stop();
      }
    });
  });

  test("an older server's denial (502 upstream_error, message access_denied) is terminal too", async () => {
    await withScratchHome(async () => {
      const stub = startScriptedStub([
        { status: 502, body: { code: "upstream_error", message: "access_denied" } },
        { status: 200, body: { token: "jwt" } },
      ]);
      try {
        await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toBeInstanceOf(LoginDeniedError);
        expect(stub.requests).toHaveLength(1);
      } finally {
        stub.stop();
      }
    });
  });

  test("a 502 carrying code upstream_error stays transient and is retried", async () => {
    await withScratchHome(async () => {
      const stub = startScriptedStub([
        { status: 502, body: { code: "upstream_error", message: "authorization_pending" } },
        { status: 200, body: { token: "jwt" } },
      ]);
      try {
        const token = await pollForToken(stub.url, "sess-1", 0, async () => {});
        expect(token).toBe("jwt");
        expect(stub.requests).toHaveLength(2);
      } finally {
        stub.stop();
      }
    });
  });

  test("a 429 carrying code account_ceiling is terminal with the server's own message", async () => {
    await withScratchHome(async () => {
      const stub = startScriptedStub([
        { status: 429, body: { code: "account_ceiling", message: "daily new-account limit reached" } },
        { status: 200, body: { token: "jwt" } },
      ]);
      try {
        await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toThrow(
          "daily new-account limit reached",
        );
        expect(stub.requests).toHaveLength(1);
      } finally {
        stub.stop();
      }
    });
  });

  test("a 409 already_used is terminal: LoginAlreadyUsedError says the delivery was already claimed", async () => {
    await withScratchHome(async () => {
      const stub = startScriptedStub([
        { status: 409, body: { code: "already_used", message: "this sign-in was already completed" } },
        { status: 200, body: { token: "jwt" } },
      ]);
      try {
        await expect(pollForToken(stub.url, "sess-1", 0, async () => {})).rejects.toBeInstanceOf(
          LoginAlreadyUsedError,
        );
        expect(stub.requests).toHaveLength(1);
      } finally {
        stub.stop();
      }
    });
  });
});

describe("pollForToken — 2xx body read failures share the bounded retry", () => {
  test("a mid-body read error on a 2xx counts as a transient failure and the poll retries", async () => {
    await withScratchHome(async () => {
      let calls = 0;
      const fetchImpl = (async () => {
        calls++;
        if (calls === 1) {
          return {
            ok: true,
            status: 200,
            text: () => Promise.reject(new TypeError("socket reset mid-body")),
          };
        }
        return Response.json({ token: "jwt" });
      }) as unknown as typeof fetch;
      const token = await pollForToken("http://unit.test", "sess-1", 0, async () => {}, { fetchImpl });
      expect(calls).toBe(2);
      expect(token).toBe("jwt");
    });
  });

  test("the request timeout aborts a stalled 2xx body read and the poll retries", async () => {
    await withScratchHome(async () => {
      let calls = 0;
      const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
        calls++;
        if (calls === 1) {
          return {
            ok: true,
            status: 200,
            // The request signal must actually abort a stalled body read, not just the headers phase.
            text: () =>
              new Promise((_resolve, reject) =>
                init?.signal?.addEventListener("abort", () => reject((init.signal as AbortSignal).reason), {
                  once: true,
                }),
              ),
          };
        }
        return Response.json({ token: "jwt" });
      }) as unknown as typeof fetch;
      const token = await pollForToken("http://unit.test", "sess-1", 0, async () => {}, {
        fetchImpl,
        requestTimeoutMs: 30,
      });
      expect(calls).toBe(2);
      expect(token).toBe("jwt");
    });
  });
});

describe("startup calls never follow a redirect to another origin", () => {
  test("fetchMe does not forward the stored JWT across a redirect; a redirect is not a 401", async () => {
    await withScratchHome(async () => {
      let targetHits = 0;
      const target = Bun.serve({
        port: 0,
        fetch: () => {
          targetHits++;
          return new Response("no", { status: 401 });
        },
      });
      const redirector = Bun.serve({
        port: 0,
        fetch: () => Response.redirect(`http://localhost:${target.port}/me`, 302),
      });
      try {
        let err: unknown;
        try {
          await fetchMe(`http://localhost:${redirector.port}`, "stored-jwt");
        } catch (e) {
          err = e;
        }
        // Old behavior: the redirect was followed, the 401 came back as UnauthorizedError, and run() treated it as a dead token.
        expect(err).not.toBeInstanceOf(UnauthorizedError);
        expect(targetHits).toBe(0);
      } finally {
        redirector.stop(true);
        target.stop(true);
      }
    });
  });

  test("the token poll treats a redirect as a transient failure and retries on the same origin", async () => {
    await withScratchHome(async () => {
      let targetHits = 0;
      const target = Bun.serve({
        port: 0,
        fetch: () => {
          targetHits++;
          return Response.json({ token: "cross-origin-jwt" });
        },
      });
      let calls = 0;
      const redirector = Bun.serve({
        port: 0,
        fetch: () => {
          calls++;
          if (calls === 1) return Response.redirect(`http://localhost:${target.port}/auth/token`, 302);
          return Response.json({ token: "jwt" });
        },
      });
      try {
        const token = await pollForToken(`http://localhost:${redirector.port}`, "sess-1", 0, async () => {});
        expect(token).toBe("jwt");
        expect(targetHits).toBe(0);
        expect(calls).toBe(2);
      } finally {
        redirector.stop(true);
        target.stop(true);
      }
    });
  });
});
