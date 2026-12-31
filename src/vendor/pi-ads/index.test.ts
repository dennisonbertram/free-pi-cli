// Ad cadence: one /ads/next request per user message, started in parallel with the model call; none per tool step, none on a
// timer. The same x-turn-id rides on that turn's ad request and on every completion request.
import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { REFRESH_ON_TURN_END, createAdsExtension, freePiRequestScope } from "./index";
import { adContextHeader, BYO_INPUT_ENTRY, byoInputData, fetchAdNext, latestPairIsPrivate, privateMessageIndexes } from "./api";

const whenTurnEndRefreshes = REFRESH_ON_TURN_END ? test : test.skip;
const whenNoTurnEndRefresh = REFRESH_ON_TURN_END ? test.skip : test;

type Handler = (event: unknown, ctx: unknown) => unknown;
const realSetInterval = globalThis.setInterval;
const realNow = Date.now;
let clock = 1_000_000;
afterEach(() => {
  Date.now = realNow;
});

function adResponse() {
  return Response.json({
    ad_id: "ad-1",
    click_token: `tok-${Math.random()}`,
    creative: { headline: "Try it", body: "The best", cta: "Learn more", accent: "#ff00ff" },
    click_url: "https://api.test/c/1",
  });
}

/** `bannerGate`, when it returns a promise, holds that banner fetch until it resolves. */
async function setup(bannerGate?: () => Promise<void> | undefined, tools = ["web_search", "subagent"], launchNoFill = false) {
  const handlers = new Map<string, Handler>();
  // The session, as pi keeps it: appendEntry adds a custom entry, like pi's SessionManager.
  const branch: Array<Record<string, unknown>> = [];
  const pi = { on: (e: string, h: Handler) => handlers.set(e, h), appendEntry: (customType: string, data: unknown) => void branch.push({ type: "custom", customType, data }) } as unknown as ExtensionAPI;
  const ctx = {
    model: { provider: "free-pi", id: "m" },
    sessionManager: { getBranch: () => branch },
    ui: { notify: (m: string) => void notes.push(m), setStatus: () => {}, setWidget: (_id: string, w: unknown) => void widgets.push(w), theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t } },
  } as unknown as ExtensionContext & { model: { provider: string; id: string } };
  const byoTurns: string[] = [];
  const notes: string[] = [];
  const widgets: unknown[] = [];
  const adRequests: Array<{ slot: string | null; turn: string | null; session: string | null; trigger: string | null; context: string | null }> = [];
  let impressions = 0;
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    const url = new URL(input.toString());
    if (url.pathname === "/ads/next") {
      const h = new Headers(init?.headers);
      adRequests.push({ slot: url.searchParams.get("slot"), turn: h.get("x-turn-id"), session: h.get("x-session-id"), trigger: h.get("x-ad-trigger"), context: h.get("x-ad-context") });
      if (launchNoFill && h.get("x-ad-trigger") === "launch") return new Response(null, { status: 204 });
      await bannerGate?.();
      return adResponse();
    }
    if (url.pathname === "/ads/impression") impressions++;
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  clock = 1_000_000;
  Date.now = () => clock;
  let intervals = 0;
  globalThis.setInterval = ((..._a: unknown[]) => {
    intervals++;
    return 0;
  }) as unknown as typeof setInterval;
  let token = "jwt";
  const ext = createAdsExtension({ baseUrl: "https://api.test", getToken: () => token, sessionId: "s", fetchImpl, adContext: { redact: (x: string) => x }, freePiTools: tools, onByoTurn: (p) => byoTurns.push(p) }) as unknown as { factory: (pi: ExtensionAPI) => void; toolGate: { factory: (pi: ExtensionAPI) => void } };
  ext.factory(pi);
  // The main extension listens to no tool event: escalation lives in the gate, registered after every guard (see toolGate).
  const mainToolEvents = ["tool_call", "tool_execution_start"].filter((e) => handlers.has(e));
  ext.toolGate.factory(pi);
  try {
    await handlers.get("session_start")!({}, ctx);
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  const flush = () => new Promise((r) => setTimeout(r, 5));
  /**
   * One completion request's headers, as the provider hook would set them. The CLI's model-runtime wrapper runs the hooks inside
   * freePiRequestScope, true only for a request to free-pi's API. A BYO request can carry any header (models.json), x-client-version
   * included: here it always does, to show that a header proves nothing.
   */
  const completionHeaders = (toFreePi = true) => {
    const headers: Record<string, string> = { "x-client-version": "0.0.0" };
    freePiRequestScope.run(toFreePi, () => handlers.get("before_provider_headers")!({ headers }, ctx));
    return headers;
  };
  const completionTurn = (toFreePi = true) => completionHeaders(toFreePi)["x-turn-id"];
  return {
    byoTurns,
    notes,
    widgets,
    branch,
    mainToolEvents,
    completionHeaders,
    /** pi emits agent_end, then may retry or compact, then agent_settled once the run is really over. */
    agentEnd: async () => {
      await handlers.get("agent_end")?.({ messages: [] }, ctx);
      await handlers.get("agent_settled")!({}, ctx);
      await flush();
    },
    agentEndOnly: async () => {
      await handlers.get("agent_end")?.({ messages: [] }, ctx);
      await flush();
    },
    setModel: (provider: string) => (ctx.model = { provider, id: "m" } as never),
    toolCall: async (toolName: string) => {
      await handlers.get("tool_call")!({ toolName }, ctx);
      await flush();
    },
    adRequests,
    intervals: () => intervals,
    impressions: () => impressions,
    /** Paints the most recently set ad widget (the ad token + impression are recorded at paint time). */
    paint: async () => {
      const f = widgets.filter((w) => typeof w === "function").at(-1) as
        | ((tui: unknown, theme: unknown) => { render(w: number): string[] })
        | undefined;
      f?.(undefined, { fg: (_c: string, t: string) => t, bold: (t: string) => t }).render(80);
      await flush();
    },
    flush,
    userMessage: async (prompt?: string) => {
      await handlers.get("before_agent_start")!({ messageType: "user", prompt }, ctx);
      await flush();
    },
    queuedMessage: async (text?: string) => {
      await handlers.get("input")!({ streamingBehavior: "steer", source: "interactive", text }, ctx);
      await flush();
    },
    idleInput: async () => {
      await handlers.get("input")!({ source: "interactive" }, ctx);
      await flush();
    },
    setToken: (t: string) => (token = t),
    customRun: async () => {
      await handlers.get("before_agent_start")!({ messageType: "custom" }, ctx);
      await flush();
    },
    toolStep: async () => {
      await handlers.get("turn_end")!({}, ctx);
      await flush();
    },
    completionTurn,
    advance: (ms: number) => {
      clock += ms;
    },
    shutdown: () => handlers.get("session_shutdown")!({}, ctx),
    breakWidgets: () => void ((ctx.ui as { setWidget: unknown }).setWidget = undefined),
  };
}

describe("one ad request per user message", () => {
  test("the launch ad is the first message's ad: no second request for it", async () => {
    const t = await setup();
    expect(t.adRequests).toHaveLength(1);
    await t.userMessage();
    expect(t.adRequests).toHaveLength(1);
    expect(t.completionTurn()).toBe(t.adRequests[0]!.turn!);
    t.shutdown();
  });

  test("a launch no-fill (204) does not spend the first message's ad fetch (#64)", async () => {
    const t = await setup(undefined, undefined, true);
    expect(t.adRequests).toHaveLength(1);
    await t.userMessage();
    expect(t.adRequests).toHaveLength(2);
    expect(t.adRequests[1]!.trigger).toBe("user_message");
    expect(t.completionTurn()).toBe(t.adRequests[1]!.turn!);
    t.shutdown();
  });

  test("the rendered ad's token rides on every completion of the turn, not just the first (#64)", async () => {
    const t = await setup();
    await t.userMessage();
    await t.paint(); // pi draws the banner widget
    const first = t.completionHeaders();
    const second = t.completionHeaders();
    const third = t.completionHeaders();
    expect(first["x-freepi-ad-token"]).toBeTruthy();
    expect(second["x-freepi-ad-token"]).toBe(first["x-freepi-ad-token"]);
    expect(third["x-freepi-ad-token"]).toBe(first["x-freepi-ad-token"]);
    expect(second["x-turn-id"]).toBe(first["x-turn-id"]);
    t.shutdown();
  });

  test("the trigger header says why: launch, then user_message", async () => {
    const t = await setup();
    await t.userMessage();
    await t.userMessage();
    await t.userMessage();
    expect(t.adRequests.map((r) => r.trigger)).toEqual(["launch", "user_message", "user_message"]);
    t.shutdown();
  });

  test("each later user message makes exactly one request with a fresh turn id, matching its completions", async () => {
    const t = await setup();
    await t.userMessage();
    await t.userMessage();
    expect(t.adRequests).toHaveLength(2);
    const turn2 = t.adRequests[1]!.turn!;
    expect(turn2).toMatch(/^[0-9a-f-]{36}$/);
    expect(turn2).not.toBe(t.adRequests[0]!.turn);
    expect(t.completionTurn()).toBe(turn2);
    await t.userMessage();
    expect(t.adRequests).toHaveLength(3);
    expect(t.adRequests.map((r) => r.slot)).toEqual(["banner", "banner", "banner"]);
    expect(new Set(t.adRequests.map((r) => r.session))).toEqual(new Set(["s"]));
    t.shutdown();
  });

  whenTurnEndRefreshes("turn_end refreshes at most once a minute inside a turn, all under the turn's id; a new message always requests", async () => {
    const t = await setup();
    await t.userMessage();
    await t.userMessage(); // request 2, turn T
    const turn = t.completionTurn();
    for (let i = 0; i < 5; i++) {
      t.advance(10_000);
      await t.toolStep(); // 10..50 s after the message's request: throttled
    }
    expect(t.adRequests).toHaveLength(2);
    t.advance(15_000); // 65 s since the last request
    await t.toolStep();
    expect(t.adRequests).toHaveLength(3);
    expect(t.adRequests[2]!.turn).toBe(turn);
    t.advance(1_000);
    await t.toolStep(); // 1 s after that refresh
    expect(t.adRequests).toHaveLength(3);
    t.advance(1_000);
    await t.userMessage(); // a new message goes out even inside the minute, with a fresh id
    expect(t.adRequests).toHaveLength(4);
    expect(t.adRequests[3]!.turn).not.toBe(turn);
    expect(t.completionTurn()).toBe(t.adRequests[3]!.turn!);
    t.shutdown();
  });

  whenTurnEndRefreshes("a 40-minute run of model turns refreshes about once a minute, never inline", async () => {
    const t = await setup();
    await t.userMessage();
    await t.userMessage();
    for (let i = 0; i < 40 * 6; i++) {
      t.advance(10_000);
      await t.toolStep();
    }
    expect(t.adRequests.length).toBeGreaterThanOrEqual(38);
    expect(t.adRequests.length).toBeLessThanOrEqual(42);
    expect(new Set(t.adRequests.map((r) => r.slot))).toEqual(new Set(["banner"]));
    t.shutdown();
  });

  whenNoTurnEndRefresh("with the turn_end refresh off, model turns make no ad request (an idle hour too)", async () => {
    const t = await setup();
    await t.userMessage();
    await t.userMessage();
    for (let i = 0; i < 30; i++) {
      t.advance(60_000);
      await t.toolStep();
    }
    t.advance(60 * 60_000);
    expect(t.adRequests).toHaveLength(2);
    expect(t.intervals()).toBe(0);
    t.shutdown();
  });

  test("a run that is not a user message makes no ad request", async () => {
    const t = await setup();
    await t.userMessage();
    await t.customRun();
    expect(t.adRequests).toHaveLength(1);
    t.shutdown();
  });

  test("a message queued while the agent works (steer/follow-up) is a user message: own request and turn id", async () => {
    const t = await setup();
    await t.userMessage();
    await t.userMessage();
    await t.queuedMessage();
    expect(t.adRequests).toHaveLength(3);
    expect(t.completionTurn()).toBe(t.adRequests[2]!.turn!);
    await t.idleInput(); // idle input is handled by before_agent_start, not here
    expect(t.adRequests).toHaveLength(3);
    t.shutdown();
  });

  test("the first message makes its own request when the account changed since launch (/login)", async () => {
    const t = await setup();
    t.setToken("github-jwt");
    await t.userMessage();
    expect(t.adRequests).toHaveLength(2);
    expect(t.completionTurn()).toBe(t.adRequests[1]!.turn!);
    t.shutdown();
  });

  test("no timer drives refreshes", async () => {
    const t = await setup();
    expect(t.intervals()).toBe(0);
    t.shutdown();
  });

  test("a user message sent while the previous ad request is slow still makes its own request, and does not wait for it", async () => {
    let release!: () => void;
    let gate: Promise<void> | undefined;
    const t = await setup(() => gate);
    await t.userMessage();
    await t.paint(); // the launch ad was shown
    gate = new Promise<void>((r) => (release = r));
    let resolved = false;
    await t.userMessage().then(() => (resolved = true));
    expect(resolved).toBe(true);
    expect(t.adRequests).toHaveLength(2);
    release();
    await t.flush();
    await t.paint(); // the second message's ad was shown
    expect(t.impressions()).toBe(2);
    t.shutdown();
  });

  test("a render resolving after session_shutdown posts no impression", async () => {
    let release!: () => void;
    let gate: Promise<void> | undefined;
    const t = await setup(() => gate);
    await t.userMessage();
    await t.paint(); // the launch ad was shown
    gate = new Promise<void>((r) => (release = r));
    const before = t.impressions();
    await t.userMessage();
    t.shutdown();
    release();
    await t.flush();
    expect(t.impressions()).toBe(before);
  });
});

describe("a failed /ads/next does not lose the run", () => {
  /** Fails the next `n` ad requests at the network level. */
  const failing = (n: number) => {
    const net = { fail: n };
    return { net, gate: () => (net.fail-- > 0 ? Promise.reject(new Error("ECONNRESET")) : undefined) };
  };
  const pastRetry = () => Bun.sleep(700);

  test("one network failure is retried once, under the same turn id, with one impression", async () => {
    const { net, gate } = failing(0);
    const t = await setup(gate);
    await t.userMessage(); // spends the launch ad
    const impressions = t.impressions();
    net.fail = 1;
    await t.userMessage();
    await pastRetry();
    await t.paint();
    expect(t.adRequests).toHaveLength(3); // launch, the failure, its retry
    expect(t.adRequests[2]).toEqual(t.adRequests[1]!);
    expect(t.completionTurn()).toBe(t.adRequests[2]!.turn!);
    expect(t.impressions()).toBe(impressions + 1);
    t.shutdown();
  });

  test("two failures stop there; the next message asks as usual", async () => {
    const { net, gate } = failing(0);
    const t = await setup(gate);
    await t.userMessage();
    const impressions = t.impressions();
    net.fail = 2;
    await t.userMessage();
    await pastRetry();
    await pastRetry();
    expect(t.adRequests).toHaveLength(3);
    expect(t.impressions()).toBe(impressions);
    await t.userMessage();
    await t.paint();
    expect(t.adRequests).toHaveLength(4);
    expect(t.impressions()).toBe(impressions + 1);
    t.shutdown();
  });

  test("no retry once the user has sent another message, moved to their own key, or quit", async () => {
    for (const next of ["message", "byo", "quit"] as const) {
      const { net, gate } = failing(0);
      const t = await setup(gate);
      await t.userMessage();
      net.fail = 1;
      await t.userMessage();
      if (next === "byo") t.setModel("openai");
      if (next === "quit") t.shutdown();
      else await t.userMessage();
      await pastRetry();
      expect(t.adRequests).toHaveLength(next === "message" ? 3 : 2);
      t.shutdown();
    }
  });

  test("a failed launch request is not reused: the first message asks for itself", async () => {
    const { gate } = failing(1);
    const t = await setup(gate);
    expect(t.adRequests).toHaveLength(1); // startup waits for the launch request, so it is not retried there
    await t.userMessage();
    expect(t.adRequests.map((r) => r.trigger)).toEqual(["launch", "user_message"]);
    expect(t.completionTurn()).toBe(t.adRequests[1]!.turn!);
    t.shutdown();
  });

  test("a UI that cannot draw the answer does not turn into an unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => void rejections.push(e);
    process.on("unhandledRejection", onRejection);
    try {
      const { gate } = failing(1);
      const t = await setup(gate);
      t.breakWidgets();
      await t.userMessage(); // the launch request failed, so this one asks, not awaited
      await t.flush();
      expect(t.adRequests).toHaveLength(2);
      expect(rejections).toEqual([]);
      t.shutdown();
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  test("only a server error is retried: an answer (ad, no-fill, refusal) is final", async () => {
    for (const [status, calls] of [[200, 1], [204, 1], [401, 1], [429, 1], [500, 2], [503, 2]] as const) {
      let n = 0;
      const fetchImpl = (async () => {
        n++;
        return new Response(status === 204 ? null : "{}", { status });
      }) as unknown as typeof fetch;
      await fetchAdNext({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl }, "banner", "user_message", undefined, undefined, false, { mayRetry: () => true });
      expect([status, n]).toEqual([status, calls]);
    }
  });
});

describe("launch ad reuse stays inside the server's ad-activity windows (20 and 30 minutes)", () => {
  test("a first message 10 minutes after launch reuses it; one 20 minutes after launch asks for its own", async () => {
    for (const [minutes, requests] of [[10, 1], [20, 2], [45, 2]] as const) {
      const t = await setup();
      t.advance(minutes * 60_000);
      await t.userMessage();
      expect([minutes, t.adRequests.length]).toEqual([minutes, requests]);
      expect(t.completionTurn()).toBe(t.adRequests.at(-1)!.turn!);
      t.shutdown();
    }
  });
});

describe("meter refresh hook", () => {
  test("the registered refresh re-polls /me with the current token and redraws the footer", async () => {
    const handlers = new Map<string, Handler>();
    const pi = { on: (e: string, h: Handler) => handlers.set(e, h) } as unknown as ExtensionAPI;
    const statuses: Array<string | undefined> = [];
    const ctx = {
      ui: {
        setStatus: (_k: string, v: string | undefined) => statuses.push(v),
        setWidget: () => {},
        theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
      },
    } as unknown as ExtensionContext;
    let token = "guest-jwt";
    const me = (credits: number) =>
      Response.json({ remaining_usd_today: 1, remaining_credits_today: credits, allowance_credits: 15000, refill_at: "2099-01-01T00:00:00Z", lane: "standard" });
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      const url = new URL(input.toString());
      if (url.pathname === "/me") {
        return me(new Headers(init?.headers).get("authorization") === "Bearer github-jwt" ? 15000 : 400);
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    let refresh: (() => Promise<void>) | undefined;
    const ext = createAdsExtension({
      baseUrl: "https://api.test",
      getToken: () => token,
      sessionId: "s",
      fetchImpl,
      registerMeterRefresh: (fn) => (refresh = fn),
    }) as { factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);
    const realInterval = globalThis.setInterval;
    globalThis.setInterval = (() => 0) as unknown as typeof setInterval;
    try {
      await handlers.get("session_start")!({}, ctx);
    } finally {
      globalThis.setInterval = realInterval;
    }
    expect(refresh).toBeDefined();
    expect(statuses.filter(Boolean).at(-1)).toContain("400");
    token = "github-jwt";
    await refresh!();
    expect(statuses.filter(Boolean).at(-1)).toContain("15,000");
  });
});

describe("startup /me snapshot", () => {
  test("the first session_start meter render uses initialMe and sends no /me request; the next one asks /me", async () => {
    const handlers = new Map<string, Handler>();
    const pi = { on: (e: string, h: Handler) => handlers.set(e, h) } as unknown as ExtensionAPI;
    const statuses: Array<string | undefined> = [];
    const ctx = {
      ui: { setStatus: (_k: string, v: string | undefined) => statuses.push(v), setWidget: () => {}, theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t } },
    } as unknown as ExtensionContext;
    const body = (credits: number) => ({ remaining_usd_today: 1, remaining_credits_today: credits, allowance_credits: 15000, refill_at: "2099-01-01T00:00:00Z", lane: "standard" });
    let meRequests = 0;
    const fetchImpl = (async (input: string) => {
      if (new URL(input.toString()).pathname === "/me") { meRequests++; return Response.json(body(400)); }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    let snapshot: ReturnType<typeof body> | undefined = body(15000);
    const ext = createAdsExtension({
      baseUrl: "https://api.test", getToken: () => "t", sessionId: "s", fetchImpl,
      initialMe: () => { const s = snapshot; snapshot = undefined; return s as never; },
    }) as { factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);
    const realInterval = globalThis.setInterval;
    globalThis.setInterval = (() => 0) as unknown as typeof setInterval;
    try {
      await handlers.get("session_start")!({}, ctx);
      expect(meRequests).toBe(0);
      expect(statuses.filter(Boolean).at(-1)).toContain("15,000");
      await handlers.get("session_start")!({}, ctx);
    } finally {
      globalThis.setInterval = realInterval;
    }
    expect(meRequests).toBe(1);
    expect(statuses.filter(Boolean).at(-1)).toContain("400");
  });
});

describe("bring your own key: no ads on a turn that runs only on the user's key", () => {
  test("a BYO message makes no /ads/next request; one count-only ping goes out when the turn ends", async () => {
    const t = await setup();
    t.setModel("openai");
    await t.userMessage();
    expect(t.byoTurns).toEqual([]); // not before the turn ends
    await t.agentEnd();
    await t.userMessage();
    await t.agentEnd();
    expect(t.adRequests).toHaveLength(1); // only the launch ad
    expect(t.byoTurns).toEqual(["openai", "openai"]);
    t.shutdown();
  });

  test("our turn id is added only to requests that go to free-pi, whatever model is selected", async () => {
    const t = await setup();
    t.setModel("anthropic");
    await t.userMessage();
    expect(t.completionTurn(false)).toBeUndefined();
    t.setModel("free-pi");
    await t.userMessage();
    expect(t.completionTurn(true)).toBe(t.adRequests.at(-1)!.turn!);
    // a BYO model selected, but the request is the free-pi one (Fusion, a retry): it gets the id
    t.setModel("openai");
    await t.userMessage();
    expect(t.completionTurn(false)).toBeUndefined();
    t.shutdown();
  });

  test("a BYO turn that calls a free-pi server tool or subagent fetches once, with the context opt-out and no prompt", async () => {
    const t = await setup();
    t.setModel("openrouter");
    await t.userMessage();
    await t.toolCall("read"); // local tool: still no ad
    expect(t.adRequests).toHaveLength(1);
    await t.toolCall("web_search");
    await t.toolCall("subagent");
    expect(t.adRequests).toHaveLength(2);
    expect(t.adRequests[1]!.trigger).toBe("user_message");
    expect(t.adRequests[1]!.context).toBe("none");
    expect(t.completionTurn(false)).toBeUndefined();
    await t.agentEnd();
    expect(t.byoTurns).toEqual([]); // a mixed turn is not counted as BYO-only
    t.shutdown();
  });

  test("a mid-turn request to free-pi (model switch, Fusion, retry) turns a BYO turn into an ad turn", async () => {
    const t = await setup();
    t.setModel("openai");
    await t.userMessage("secret byo prompt");
    expect(t.adRequests).toHaveLength(1);
    t.setModel("free-pi");
    const turn = t.completionTurn(true);
    await t.flush();
    expect(t.adRequests).toHaveLength(2);
    expect(t.adRequests[1]!.context).toBe("none");
    expect(turn).toBe(t.adRequests[1]!.turn!);
    t.completionTurn(true); // later requests of the same turn do not fetch again
    await t.flush();
    expect(t.adRequests).toHaveLength(2);
    await t.agentEnd();
    expect(t.byoTurns).toEqual([]);
    t.shutdown();
  });

  test("free-pi's own usage, credit and question tools also start the ad fetch", async () => {
    for (const tool of ["free_pi_usage", "free_pi_buy_credits", "ask_user"]) {
      const t = await setup(undefined, ["free_pi_usage", "free_pi_buy_credits", "ask_user"]);
      t.setModel("openai");
      await t.userMessage();
      await t.toolCall(tool);
      expect(t.adRequests).toHaveLength(2);
      t.shutdown();
    }
  });

  test("a free-pi model fetches as before, and switching back from BYO resumes ads", async () => {
    const t = await setup();
    t.setModel("opencode");
    await t.userMessage();
    expect(t.adRequests).toHaveLength(1);
    t.setModel("free-pi");
    await t.userMessage("hello there");
    expect(t.adRequests).toHaveLength(2);
    expect(t.adRequests[1]!.context).not.toBe("none");
    await t.toolCall("web_search"); // free-pi model turn: tool use never adds a second fetch
    expect(t.adRequests).toHaveLength(2);
    expect(t.byoTurns).toEqual(["opencode"]); // the earlier BYO-only message is counted once; the free-pi one is not
    t.shutdown();
  });

  test("an ad response that arrives after the user moved to a BYO-only turn is not painted", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let hold = false;
    const t = await setup(() => (hold ? gate : undefined));
    t.setModel("free-pi");
    await t.userMessage(); // spends the launch ad
    hold = true;
    await t.userMessage(); // free-pi message: its /ads/next is slow
    t.widgets.length = 0;
    t.setModel("openai");
    await t.userMessage(); // BYO-only message
    release();
    await t.flush();
    expect(t.widgets.filter((w) => w !== undefined)).toEqual([]);
    t.shutdown();
  });
});

const entry = (role: string, text: string, provider?: string) => ({ type: "message", message: { role, content: text, ...(provider ? { provider } : {}) } });

describe("ad context never includes conversation held on the user's own key", () => {
  const decode = (h: string) => JSON.parse(Buffer.from(h, "base64url").toString());
  const deps = { baseUrl: "https://api.test", getToken: () => "t", adContext: { redact: (x: string) => x } } as never;

  test("BYO assistant replies and the user messages that started those turns are skipped; free-pi ones are kept", () => {
    const branch = [
      entry("user", "free question"),
      entry("assistant", "free answer", "free-pi"),
      entry("user", "SECRET byo question"),
      entry("assistant", "SECRET byo answer", "openai"),
    ];
    const header = adContextHeader(deps, { sessionManager: { getBranch: () => branch } } as never)!;
    expect(decode(header)).toEqual({ user: "free question", assistant: "free answer" });
    expect(Buffer.from(header, "base64url").toString()).not.toContain("SECRET");
  });

  test("when everything recent is BYO, the request says none explicitly, so the server cannot fall back to remembered context", () => {
    const onlyByo = [entry("user", "SECRET q"), entry("assistant", "SECRET a", "anthropic")];
    expect(adContextHeader(deps, { sessionManager: { getBranch: () => onlyByo } } as never)).toBe("none");
    expect(adContextHeader(deps, { sessionManager: { getBranch: () => [] } } as never)).toBeUndefined(); // a fresh session: nothing to hide
  });

  const modelChange = (provider: string) => ({ type: "model_change", provider, modelId: "m" });
  test("an unanswered BYO message (killed mid-turn, then /resume) is private by the model selected when it was sent", () => {
    // What /resume loads: pi's start-model entry, earlier free-pi talk, a switch to the user's key, and a prompt with no reply yet.
    const resumed = [modelChange("free-pi"), entry("user", "free question"), entry("assistant", "free answer", "free-pi"), modelChange("openai"), entry("user", "SECRET unanswered")];
    const header = adContextHeader(deps, { sessionManager: { getBranch: () => resumed } } as never)!;
    expect(decode(header)).toEqual({ user: "free question", assistant: "free answer" });
    // Without the switch entry (old sessions), the marker recorded at input time decides.
    const marked = [entry("user", "free question"), entry("assistant", "free answer", "free-pi"), { type: "custom", customType: BYO_INPUT_ENTRY, data: byoInputData("SECRET unanswered") }, entry("user", "SECRET unanswered")];
    expect(Buffer.from(adContextHeader(deps, { sessionManager: { getBranch: () => marked } } as never)!, "base64url").toString()).not.toContain("SECRET");
  });

  test("a message queued on the user's key during a free-pi run is private when it is delivered later", () => {
    const branch = [modelChange("free-pi"), entry("user", "free task"), { type: "custom", customType: BYO_INPUT_ENTRY, data: byoInputData("SECRET follow-up") }, entry("assistant", "working", "free-pi"), entry("user", "SECRET follow-up")];
    expect(Buffer.from(adContextHeader(deps, { sessionManager: { getBranch: () => branch } } as never)!, "base64url").toString()).not.toContain("SECRET");
    expect(latestPairIsPrivate(branch)).toBe(true);
  });
});

describe("free-pi credentials and headers are bound to the request, not to a header it carries", () => {
  test("a request outside free-pi's scope gets no turn id and no ad-context header even with x-client-version (models.json can add it)", async () => {
    const t = await setup();
    t.setModel("openai");
    await t.userMessage();
    expect(t.completionHeaders(false)).toEqual({ "x-client-version": "0.0.0" });
    t.shutdown();
  });
});

describe("BYO turns never feed the server's remembered ad context", () => {
  test("the first free-pi completion after a BYO reply says x-ad-context: none; the next one, after a free-pi reply, does not", async () => {
    const t = await setup();
    t.branch.push({ type: "model_change", provider: "openai" }, entry("user", "SECRET q"), entry("assistant", "SECRET a", "openai"), { type: "model_change", provider: "free-pi" });
    t.setModel("free-pi");
    await t.userMessage("next");
    t.branch.push(entry("user", "next"));
    expect(t.completionHeaders()["x-ad-context"]).toBe("none"); // the latest reply is still the BYO one
    t.branch.push(entry("assistant", "free answer", "free-pi"));
    expect(t.completionHeaders()["x-ad-context"]).toBeUndefined();
    t.shutdown();
  });

  test("every free-pi request made during a run on the user's key (a subagent, a switch) says none", async () => {
    const t = await setup();
    t.setModel("openai");
    await t.userMessage("SECRET");
    expect(t.completionHeaders()["x-ad-context"]).toBe("none");
    await t.agentEnd();
    t.setModel("free-pi");
    await t.userMessage("hello");
    expect(t.completionHeaders()["x-ad-context"]).toBeUndefined();
    t.shutdown();
  });

  test("a message sent on the user's key is recorded in the session at input time", async () => {
    const t = await setup();
    t.setModel("openai");
    await t.userMessage("SECRET");
    await t.queuedMessage("SECRET 2");
    expect(t.branch.filter((e) => e.customType === BYO_INPUT_ENTRY)).toHaveLength(2);
    t.setModel("free-pi");
    await t.agentEnd();
    await t.userMessage("hi");
    expect(t.branch.filter((e) => e.customType === BYO_INPUT_ENTRY)).toHaveLength(2);
    t.shutdown();
  });
});

describe("BYO accounting is per run, not per queued message", () => {
  test("a message queued during a BYO run joins it: a later free-pi tool call makes it an ad run, and it is not counted as BYO-only", async () => {
    const t = await setup();
    t.setModel("openai");
    await t.userMessage("first");
    await t.queuedMessage("second, typed while it runs");
    expect(t.byoTurns).toEqual([]); // the queued message does not end the run's accounting
    expect(t.adRequests).toHaveLength(1);
    await t.toolCall("web_search");
    expect(t.adRequests).toHaveLength(2); // the ad belongs to this run, not to the next message
    expect(t.adRequests[1]!.context).toBe("none");
    await t.agentEnd();
    expect(t.byoTurns).toEqual([]);
    t.shutdown();
  });

  test("agent_end alone does not count: pi may still retry; the count waits for agent_settled", async () => {
    const t = await setup();
    t.setModel("openai");
    await t.userMessage();
    await t.agentEndOnly();
    expect(t.byoTurns).toEqual([]);
    await t.toolCall("web_search"); // the retry used a free-pi tool
    await t.agentEnd();
    expect(t.byoTurns).toEqual([]);
    t.shutdown();
  });
});

describe("third review: each queued BYO message stays private on its own, and only allowed tool calls make an ad run", () => {
  test("two messages queued on the user's key during a free-pi run are both private when delivered, and the free-pi one between them is not", async () => {
    const t = await setup();
    t.branch.push({ type: "model_change", provider: "free-pi" }, entry("user", "free task"));
    t.setModel("openai");
    await t.queuedMessage("SECRET first");
    await t.queuedMessage("SECRET second");
    t.setModel("free-pi"); // switched before delivery
    await t.queuedMessage("free follow-up");
    t.branch.push({ type: "model_change", provider: "free-pi" }, entry("assistant", "working", "free-pi"), entry("user", "SECRET first"), entry("user", "free follow-up"), entry("user", "SECRET second"));
    const priv = privateMessageIndexes(t.branch);
    const texts = t.branch.map((e, i) => (priv.has(i) ? (e as { message?: { content?: string } }).message?.content : undefined)).filter(Boolean);
    expect(texts).toEqual(["SECRET first", "SECRET second"]);
    t.shutdown();
  });

  test("a queued /skill: message stays private after pi expands it, and an ordinary queued message cannot claim its entry", async () => {
    const t = await setup();
    t.branch.push({ type: "model_change", provider: "free-pi" }, entry("user", "free task"));
    t.setModel("openai");
    await t.queuedMessage("/skill:review SECRET args");
    t.setModel("free-pi");
    await t.queuedMessage("ordinary free follow-up");
    // pi delivers the ordinary one first, then the skill expanded (agent-session.js _expandSkillCommand)
    t.branch.push(
      { type: "model_change", provider: "free-pi" },
      entry("user", "ordinary free follow-up"),
      entry("user", '<skill name="review" location="/x/SKILL.md">\nReferences are relative to /x.\n\nReview carefully.\n</skill>\n\nSECRET args'),
    );
    const priv = privateMessageIndexes(t.branch);
    expect(priv.has(t.branch.length - 2)).toBe(false);
    expect(priv.has(t.branch.length - 1)).toBe(true);
    t.shutdown();
  });

  test("escalation is only in the tool gate (registered last): a call a guard refused never reaches it, so the run stays BYO-only", async () => {
    const t = await setup();
    expect(t.mainToolEvents).toEqual([]);
    t.setModel("openai");
    await t.userMessage();
    // the tool guard blocked web_search: pi stops at the blocking handler, so the gate never sees it
    await t.agentEnd();
    expect(t.adRequests).toHaveLength(1);
    expect(t.byoTurns).toEqual(["openai"]);
    t.shutdown();
  });
});

describe("BYO UX: say why an ad came back on a turn on the user's key (P13)", () => {
  test("the first escalation in a session names what brought the ad back; later ones stay quiet", async () => {
    const t = await setup();
    t.setModel("openrouter");
    await t.userMessage();
    await t.toolCall("web_search");
    expect(t.notes).toEqual(["Ads are on for this turn: it used Freepi web search."]);
    await t.agentEnd();
    await t.userMessage();
    await t.toolCall("subagent");
    expect(t.notes).toHaveLength(1);
    t.shutdown();
  });

  test("a free-pi model request during a BYO turn says so", async () => {
    const t = await setup();
    t.setModel("openai");
    await t.userMessage();
    t.completionHeaders(true);
    await t.flush();
    expect(t.notes).toEqual(["Ads are on for this turn: it used a Freepi model."]);
    t.shutdown();
  });
});

describe("privacy leads: templates and branch summaries", () => {
  const msg = (role: string, text: string, extra: Record<string, unknown> = {}) => ({ type: "message", message: { role, content: text, ...extra } });
  test("a queued own-key /template, expanded beyond recognition, stays private after a provider switch (P2)", async () => {
    const { BYO_INPUT_ENTRY, byoInputData, privateMessageIndexes } = await import("./api");
    const branch = [
      { type: "model_change", provider: "free-pi" },
      msg("user", "free task"),
      { type: "custom", customType: BYO_INPUT_ENTRY, data: byoInputData("/review SECRET args") },
      msg("assistant", "working", { provider: "free-pi", stopReason: "stop" }),
      { type: "model_change", provider: "free-pi" },
      msg("user", "Please review the following carefully. SECRET args"), // the template, as pi expanded it
      msg("assistant", "done", { provider: "free-pi", stopReason: "stop" }),
      msg("user", "a later free question"),
    ];
    const priv = privateMessageIndexes(branch as never);
    expect(priv.has(5)).toBe(true);
    expect(priv.has(7)).toBe(false); // the template marker ended with its run
    expect(priv.has(1)).toBe(false);
  });

  test("a branch summary made from private turns is private, and marks the branch as having BYO content (P1-b)", async () => {
    const { BYO_SUMMARY_ENTRY, privateMessageIndexes, adContextHeader } = await import("./api");
    const branch = [
      { type: "model_change", provider: "free-pi" },
      { type: "branch_summary", id: "s1", summary: "SECRET summary of an own-key branch" },
      { type: "custom", customType: BYO_SUMMARY_ENTRY, data: { summaryId: "s1" } },
      msg("user", "free question"),
      msg("assistant", "free answer", { provider: "free-pi" }),
    ];
    const priv = privateMessageIndexes(branch as never);
    expect(priv.has(1)).toBe(true);
    expect(priv.size).toBeGreaterThan(0);
    const header = adContextHeader({ baseUrl: "x", getToken: () => "t", adContext: { redact: (x: string) => x } } as never, { sessionManager: { getBranch: () => branch } } as never)!;
    expect(Buffer.from(header, "base64url").toString()).not.toContain("SECRET");
  });
});

test("a private chat not yet released sends no ad context, not even the prompt of an automatic turn", () => {
  const deps = { baseUrl: "x", getToken: () => "t", adContext: { redact: (x: string) => x }, isPrivateChat: () => true };
  expect(adContextHeader(deps as never, { sessionManager: { getBranch: () => [] } } as never, "Continue working on the goal: SECRET")).toBe("none");
});

test("a private message on a branch last recorded with a normal model is not an own-key turn", async () => {
  const { ownKeyMessageIndexes } = await import("./api");
  const branch = [
    { type: "model_change", provider: "free-pi" },
    { type: "custom", customType: BYO_INPUT_ENTRY, data: { ...byoInputData("hello"), provider: "free-pi-private" } },
    { type: "message", message: { role: "user", content: "hello" } },
  ];
  expect(ownKeyMessageIndexes(branch as never).size).toBe(0);
  expect(privateMessageIndexes(branch as never).size).toBe(1);
  // also when that branch last recorded the user's own key
  expect(ownKeyMessageIndexes([{ type: "model_change", provider: "openai" }, ...branch.slice(1)] as never).size).toBe(0);
});
