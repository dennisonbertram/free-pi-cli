// Gravity SDK integration: context header, client-fired impression, and the
// "no other ad beside a Gravity ad" rule across banner and inline widgets.
import { arch } from "node:os";
import { describe, expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config";
import type { AdsDeps } from "./api";
import { createBannerRenderer } from "./banner";
import { createInlineRenderer } from "./inline";
import type { AdScreen } from "./screen";

const config = loadConfig({});
const IMP = "https://api.trygravity.ai/imp?x=1";

type Ad = { source?: string; imp_url?: string; ad_id?: string };
let n = 0;
function ad(extra: Ad = {}) {
  return {
    ad_id: "ad-1",
    click_token: `tok-${++n}`,
    creative: { headline: "Try it", body: "The best", cta: "Go", accent: "#ff00ff" },
    click_url: "https://api.test/c/x",
    ...extra,
  };
}

const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
function ctx() {
  const widgets = new Map<string, unknown>();
  const c = {
    ui: {
      setWidget: (id: string, v: unknown) => (v === undefined ? widgets.delete(id) : widgets.set(id, v)),
      theme,
    },
  } as unknown as ExtensionContext;
  // Renders the widget pi would draw (the ad token + impression are recorded at first paint) and
  // yields a tick so the fire-and-forget impression POST is recorded by the fake network.
  const paint = async (id = "freepi-ad", width = 80) => {
    const w = widgets.get(id);
    if (typeof w === "function") (w as (tui: unknown, theme: unknown) => { render(w: number): string[] })(undefined, theme).render(width);
    await new Promise((r) => setTimeout(r, 0));
  };
  return { c, widgets, paint };
}

/** Fake network: /ads/next serves `ads[slot]`; records every call. */
function net(ads: Partial<Record<"banner" | "inline", ReturnType<typeof ad>>>, impStatus: number | "throw" = 200) {
  const calls: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body as string | undefined });
    if (url.includes("/ads/next")) {
      const a = ads[url.includes("slot=inline") ? "inline" : "banner"];
      return a ? Response.json(a) : new Response(null, { status: 204 });
    }
    if (url.startsWith("https://api.trygravity")) {
      if (impStatus === "throw") throw new Error("net");
      return new Response(null, { status: impStatus });
    }
    return Response.json({});
  }) as unknown as typeof fetch;
  const deps = (extra: Partial<AdsDeps> = {}): AdsDeps => ({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl, isTTY: () => true, ...extra });
  const impressionBodies = () => calls.filter((c) => c.url.endsWith("/ads/impression")).map((c) => JSON.parse(c.body!));
  const impFetches = () => calls.filter((c) => c.url.startsWith("https://api.trygravity"));
  return { calls, deps, impressionBodies, impFetches };
}

describe("device headers on /ads/next", () => {
  test("sends x-client-version, x-client-os and x-client-arch on /ads/next only", async () => {
    const t = net({ banner: ad() });
    const { c, paint } = ctx();
    await createBannerRenderer().render(t.deps({ clientVersion: "0.6.18" }), c, config);
    await paint();
    const h = t.calls.find((c) => c.url.includes("/ads/next"))!.headers;
    expect(h["x-client-version"]).toBe("0.6.18");
    expect(h["x-client-os"]).toBe(process.platform);
    expect(h["x-client-arch"]).toBe(arch());
    expect(h["x-client-timezone"]).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(h["x-client-locale"]).toBeString();
    expect("x-client-os" in t.calls.find((c) => c.url.endsWith("/ads/impression"))!.headers).toBe(false);
  });
});

describe("x-gravity-context header", () => {
  test("sent on /ads/next when the getter returns a value", async () => {
    const t = net({ banner: ad() });
    await createBannerRenderer().render(t.deps({ getGravityContext: () => "abc" }), ctx().c, config);
    expect(t.calls.find((c) => c.url.includes("/ads/next"))!.headers["x-gravity-context"]).toBe("abc");
  });

  test("not sent when the getter returns undefined, throws, or is absent; never on /ads/impression", async () => {
    for (const getGravityContext of [() => undefined, () => { throw new Error("x"); }, undefined]) {
      const t = net({ banner: ad() });
      const { c, paint } = ctx();
      await createBannerRenderer().render(t.deps({ getGravityContext }), c, config);
      await paint();
      expect(t.calls.some((c) => "x-gravity-context" in c.headers)).toBe(false);
    }
    const t = net({ banner: ad() });
    const { c, paint } = ctx();
    await createBannerRenderer().render(t.deps({ getGravityContext: () => "abc" }), c, config);
    await paint();
    expect("x-gravity-context" in t.calls.find((c) => c.url.endsWith("/ads/impression"))!.headers).toBe(false);
  });
});

describe("client-fired Gravity impression", () => {
  test("gravity banner: imp_url fired once with no auth header, imp_fired true posted", async () => {
    const t = net({ banner: ad({ source: "gravity", imp_url: IMP }) });
    const { c, paint } = ctx();
    await createBannerRenderer().render(t.deps(), c, config);
    await paint();
    expect(t.impFetches().map((c) => c.url)).toEqual([IMP]);
    expect(t.impFetches()[0]!.headers.Authorization).toBeUndefined();
    expect(t.impressionBodies()[0].imp_fired).toBe(true);
  });

  test("not a TTY: imp_url is not fetched and imp_fired is not posted", async () => {
    const t = net({ banner: ad({ source: "gravity", imp_url: IMP }) });
    const { c, paint } = ctx();
    await createBannerRenderer().render(t.deps({ isTTY: () => false }), c, config);
    await paint();
    expect(t.impFetches().length).toBe(0);
    expect(t.impressionBodies()[0].imp_fired).toBeUndefined();
  });

  test("gravity inline ad fires too", async () => {
    const t = net({ inline: ad({ source: "gravity", imp_url: IMP }) });
    const { c, paint } = ctx();
    const inline = createInlineRenderer();
    for (let i = 0; i < config.adInlineTurnFrequency; i++) await inline.onTurnEnd(t.deps(), c, config);
    await paint("freepi-ad-inline");
    expect(t.impFetches().length).toBe(1);
    expect(t.impressionBodies()[0].imp_fired).toBe(true);
  });

  test("own ad, or a non-Gravity host, is never fired", async () => {
    for (const a of [ad({ source: "own", imp_url: IMP }), ad({ source: "gravity", imp_url: "https://evil.example/imp" }), ad({ source: "gravity", imp_url: "http://api.trygravity.ai/imp" }), ad({ source: "gravity", imp_url: "https://nottrygravity.ai/imp" })]) {
      const t = net({ banner: a });
      const { c, paint } = ctx();
      await createBannerRenderer().render(t.deps(), c, config);
      await paint();
      expect(t.impFetches().length).toBe(0);
      expect(t.calls.filter((c) => c.url.includes("evil") || c.url.includes("nottry")).length).toBe(0);
      expect(t.impressionBodies()[0].imp_fired).toBeUndefined();
    }
  });

  test("an attempted fire that fails still sends imp_fired true (no double count)", async () => {
    for (const status of ["throw", 500] as const) {
      const t = net({ banner: ad({ source: "gravity", imp_url: IMP }) }, status);
      const { c, paint } = ctx();
      await createBannerRenderer().render(t.deps(), c, config);
      await paint();
      expect(t.impFetches().length).toBe(1);
      expect(t.impressionBodies()[0].imp_fired).toBe(true);
    }
  });

  test("a synchronously throwing fetch is still an attempt", async () => {
    const t = net({ banner: ad({ source: "gravity", imp_url: IMP }) });
    const inner = t.deps().fetchImpl!;
    const fetchImpl = ((url: string, init?: RequestInit) => {
      if (url.startsWith("https://api.trygravity")) throw new Error("sync");
      return inner(url, init);
    }) as unknown as typeof fetch;
    const { c, paint } = ctx();
    await createBannerRenderer().render(t.deps({ fetchImpl }), c, config);
    await paint();
    expect(t.impressionBodies()[0].imp_fired).toBe(true);
  });

  test("render and /ads/impression do not wait for a pending pixel GET", async () => {
    const t = net({ banner: ad({ source: "gravity", imp_url: IMP }), inline: ad({ source: "gravity", imp_url: IMP }) });
    const inner = t.deps().fetchImpl!;
    const fetchImpl = ((url: string, init?: RequestInit) =>
      url.startsWith("https://api.trygravity") ? new Promise(() => {}) : inner(url, init)) as unknown as typeof fetch;
    const { c, paint } = ctx();
    const done = await Promise.race([
      createBannerRenderer().render(t.deps({ fetchImpl }), c, config).then(async () => {
        await paint();
        return "done";
      }),
      new Promise((r) => setTimeout(() => r("hung"), 500)),
    ]);
    expect(done).toBe("done");
    expect(t.impressionBodies()[0].imp_fired).toBe(true);
    const inl = createInlineRenderer();
    const done2 = await Promise.race([
      (async () => { for (let i = 0; i < config.adInlineTurnFrequency; i++) await inl.onTurnEnd(t.deps({ fetchImpl }), c, config); await paint("freepi-ad-inline"); return "done"; })(),
      new Promise((r) => setTimeout(() => r("hung"), 500)),
    ]);
    expect(done2).toBe("done");
  });
});

describe("no other ad beside a Gravity ad", () => {
  const freq = config.adInlineTurnFrequency;
  const turns = async (inline: ReturnType<typeof createInlineRenderer>, t: ReturnType<typeof net>, c: ExtensionContext) => {
    for (let i = 0; i < freq; i++) await inline.onTurnEnd(t.deps(), c, config);
  };

  test("own inline is skipped (no fetch) while a Gravity banner is shown", async () => {
    const screen: AdScreen = {};
    const t = net({ banner: ad({ source: "gravity", imp_url: IMP }), inline: ad({ source: "own" }) });
    const { c, widgets } = ctx();
    await createBannerRenderer({ screen }).render(t.deps(), c, config);
    await turns(createInlineRenderer(screen), t, c);
    expect(t.calls.some((x) => x.url.includes("slot=inline"))).toBe(false);
    expect([...widgets.keys()]).toEqual(["freepi-ad"]);
  });

  test("own banner is cleared when a Gravity inline ad shows, and stays hidden until inline clears", async () => {
    const screen: AdScreen = {};
    const t = net({ banner: ad({ source: "own" }), inline: ad({ source: "gravity", imp_url: IMP }) });
    const { c, widgets } = ctx();
    const clicks: Array<string | undefined> = [];
    const banner = createBannerRenderer({ screen, onBannerAd: (u) => clicks.push(u) });
    const inline = createInlineRenderer(screen);
    await banner.render(t.deps(), c, config);
    expect(widgets.has("freepi-ad")).toBe(true);
    await turns(inline, t, c);
    expect([...widgets.keys()]).toEqual(["freepi-ad-inline"]);
    expect(clicks.at(-1)).toBeUndefined();
    // A banner refresh while the Gravity inline card is visible must not bring the own banner back.
    await banner.render(t.deps(), c, config);
    expect([...widgets.keys()]).toEqual(["freepi-ad-inline"]);
    // Next turn clears the inline card; the next refresh restores the banner.
    await inline.onTurnEnd(t.deps(), c, config);
    await banner.render(t.deps(), c, config);
    expect([...widgets.keys()]).toEqual(["freepi-ad"]);
  });

  test("a Gravity banner clears a visible own inline card", async () => {
    const screen: AdScreen = {};
    const t = net({ banner: ad({ source: "gravity", imp_url: IMP }), inline: ad({ source: "own" }) });
    const { c, widgets } = ctx();
    const inline = createInlineRenderer(screen);
    await turns(inline, t, c);
    expect(widgets.has("freepi-ad-inline")).toBe(true);
    await createBannerRenderer({ screen }).render(t.deps(), c, config);
    expect([...widgets.keys()]).toEqual(["freepi-ad"]);
  });

  test("Gravity banner showing: no Gravity inline is fetched or shown", async () => {
    const screen: AdScreen = {};
    const t = net({ banner: ad({ source: "gravity", imp_url: IMP }), inline: ad({ source: "gravity", imp_url: IMP }) });
    const { c, widgets } = ctx();
    await createBannerRenderer({ screen }).render(t.deps(), c, config);
    await turns(createInlineRenderer(screen), t, c);
    expect(t.calls.some((x) => x.url.includes("slot=inline"))).toBe(false);
    expect([...widgets.keys()]).toEqual(["freepi-ad"]);
  });

  test("Gravity inline showing: a Gravity banner refresh is hidden", async () => {
    const screen: AdScreen = {};
    const t = net({ banner: ad({ source: "gravity", imp_url: IMP }), inline: ad({ source: "gravity", imp_url: IMP }) });
    const { c, widgets } = ctx();
    await turns(createInlineRenderer(screen), t, c);
    await createBannerRenderer({ screen }).render(t.deps(), c, config);
    expect([...widgets.keys()]).toEqual(["freepi-ad-inline"]);
  });

  test("in-flight Gravity inline arriving after a Gravity banner appeared is dropped", async () => {
    const screen: AdScreen = {};
    const t = net({ banner: ad({ source: "gravity", imp_url: IMP }), inline: ad({ source: "gravity", imp_url: IMP }) });
    const { c, widgets } = ctx();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inner = t.deps().fetchImpl!;
    const slowInline = ((url: string, init?: RequestInit) =>
      url.includes("slot=inline") ? gate.then(() => inner(url, init)) : inner(url, init)) as unknown as typeof fetch;
    const inline = createInlineRenderer(screen);
    const pending = (async () => { for (let i = 0; i < config.adInlineTurnFrequency; i++) await inline.onTurnEnd(t.deps({ fetchImpl: slowInline }), c, config); })();
    await new Promise((r) => setTimeout(r, 10));
    await createBannerRenderer({ screen }).render(t.deps(), c, config);
    release();
    await pending;
    expect([...widgets.keys()]).toEqual(["freepi-ad"]);
  });

  test("in-flight Gravity banner arriving after a Gravity inline appeared is hidden", async () => {
    const screen: AdScreen = {};
    const t = net({ banner: ad({ source: "gravity", imp_url: IMP }), inline: ad({ source: "gravity", imp_url: IMP }) });
    const { c, widgets } = ctx();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inner = t.deps().fetchImpl!;
    const slowBanner = ((url: string, init?: RequestInit) =>
      url.includes("slot=banner") ? gate.then(() => inner(url, init)) : inner(url, init)) as unknown as typeof fetch;
    const pending = createBannerRenderer({ screen }).render(t.deps({ fetchImpl: slowBanner }), c, config);
    await turns(createInlineRenderer(screen), t, c);
    release();
    await pending;
    expect([...widgets.keys()]).toEqual(["freepi-ad-inline"]);
  });

  test("own banner beside own inline is unchanged", async () => {
    const screen: AdScreen = {};
    const t = net({ banner: ad({ source: "own" }), inline: ad({ source: "own", ad_id: "ad-2" }) });
    const { c, widgets } = ctx();
    await createBannerRenderer({ screen }).render(t.deps(), c, config);
    await turns(createInlineRenderer(screen), t, c);
    expect([...widgets.keys()].sort()).toEqual(["freepi-ad", "freepi-ad-inline"]);
  });
});

describe("x-ad-context header", () => {
  const entry = (role: string, content: unknown) => ({ type: "message", message: { role, content } });
  const withBranch = (branch: unknown[]) => {
    const { c } = ctx();
    (c as unknown as { sessionManager: unknown }).sessionManager = { getBranch: () => branch };
    return c;
  };
  const sentPair = async (adContext: AdsDeps["adContext"], branch: unknown[]) => {
    const t = net({ banner: ad() });
    await createBannerRenderer().render(t.deps({ adContext }), withBranch(branch), config);
    const h = t.calls.find((x) => x.url.includes("/ads/next"))!.headers["x-ad-context"];
    return h === undefined ? undefined : (JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as Record<string, string>);
  };
  const redact = (s: string) => s.replace(/sk-[a-z0-9-]+/g, "[redacted]");

  test("sends latest user + assistant text only: no tool calls, tool results, thinking; redacted; capped at 1000", async () => {
    const pair = await sentPair({ redact }, [
      entry("user", "old question"),
      entry("assistant", [{ type: "text", text: "old answer" }]),
      entry("user", [{ type: "text", text: `deploy with sk-abc-123 ${"u ".repeat(1000)}` }]),
      entry("assistant", [{ type: "thinking", thinking: "SECRET THOUGHT" }, { type: "toolCall", name: "read", arguments: { path: "/etc/passwd" } }, { type: "text", text: "Running it now" }]),
      entry("toolResult", [{ type: "text", text: "FILE CONTENTS" }]),
      { type: "custom", customType: "x", data: "nope" },
    ]);
    expect(pair!.assistant).toBe("Running it now");
    expect(pair!.user!.startsWith("deploy with [redacted] u u")).toBe(true);
    expect(pair!.user!.length).toBeLessThanOrEqual(1000);
    expect(JSON.stringify(pair)).not.toMatch(/FILE CONTENTS|SECRET THOUGHT|passwd|old question/);
  });

  test("not sent without consent (no adContext dep), with an empty session, or when reading the session throws", async () => {
    expect(await sentPair({ redact }, [])).toBeUndefined();
    expect(await sentPair({ redact }, [entry("toolResult", "x")])).toBeUndefined();
    const t = net({ banner: ad() });
    const c = ctx().c; // no sessionManager: getBranch throws
    await createBannerRenderer().render(t.deps({ adContext: { redact } }), c, config);
    expect("x-ad-context" in t.calls.find((x) => x.url.includes("/ads/next"))!.headers).toBe(false);
  });

  test("without adContext (opt-out or no consent) /ads/next sends x-ad-context: none and no text", async () => {
    const t = net({ banner: ad() });
    await createBannerRenderer().render(t.deps({ adContext: undefined }), withBranch([entry("user", "secret words")]), config);
    expect(t.calls.find((x) => x.url.includes("/ads/next"))!.headers["x-ad-context"]).toBe("none");
  });

  test("astral text stays under the server's header limit", async () => {
    const t = net({ banner: ad() });
    await createBannerRenderer().render(t.deps({ adContext: { redact: (s) => s } }), withBranch([entry("user", "😀 ".repeat(700)), entry("assistant", "😀 ".repeat(700))]), config);
    expect(t.calls.find((x) => x.url.includes("/ads/next"))!.headers["x-ad-context"]!.length).toBeLessThanOrEqual(4096);
  });

  test("never sent on /ads/impression", async () => {
    const t = net({ banner: ad() });
    const { c, paint } = ctx();
    (c as unknown as { sessionManager: unknown }).sessionManager = { getBranch: () => [entry("user", "hi")] };
    await createBannerRenderer().render(t.deps({ adContext: { redact } }), c, config);
    await paint();
    expect("x-ad-context" in t.calls.find((x) => x.url.endsWith("/ads/impression"))!.headers).toBe(false);
  });
});

describe("x-ad-context: new prompt and cut secrets", () => {
  const withBranch = (branch: unknown[]) => {
    const { c } = ctx();
    (c as unknown as { sessionManager: unknown }).sessionManager = { getBranch: () => branch };
    return c;
  };
  const sent = async (prompt: string | undefined, branch: unknown[], redact = (s: string) => s) => {
    const t = net({ banner: ad() });
    await createBannerRenderer().render(t.deps({ adContext: { redact } }), withBranch(branch), config, "user_message", prompt);
    const h = t.calls.find((x) => x.url.includes("/ads/next"))!.headers["x-ad-context"]!;
    return JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as Record<string, string>;
  };

  test("the triggering prompt is the user text; the assistant text comes from the session (it is not stored yet at hook time)", async () => {
    const p = await sent("NEW PROMPT", [
      { type: "message", message: { role: "user", content: "OLD PROMPT" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "old reply" }] } },
    ]);
    expect(p).toEqual({ user: "NEW PROMPT", assistant: "old reply" });
  });

  test("a secret straddling the 1000 char cut is dropped, not sent in half", async () => {
    const text = `${"a ".repeat(490)}DATABASE_URL=postgres://alice:secretpass@db.example/app`; // the cut falls inside the URL
    const p = await sent(text, []);
    expect(p.user!.length).toBeLessThanOrEqual(1000);
    expect(p.user).not.toContain("DATABASE_URL");
    expect(p.user).not.toContain("secretpass");
  });
});

describe("worst-case request headers", () => {
  test("max x-gravity-context + non-ASCII x-ad-context + JWT-size auth is accepted by a real Bun.serve (16 KB header limit)", async () => {
    const srv = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 204 }) });
    try {
      const gravity = Buffer.from("g".repeat(8192)).toString("base64url"); // GRAVITY_CONTEXT_MAX_BYTES, the largest the pixel returns
      const seen: string[] = [];
      const deps: AdsDeps = {
        baseUrl: `http://localhost:${srv.port}`,
        getToken: () => "j".repeat(600),
        sessionId: "s".repeat(36),
        clientVersion: "0.7.0",
        getGravityContext: () => gravity,
        adContext: { redact: (s) => s },
        fetchImpl: ((u: string, init: RequestInit) => (seen.push(String((init.headers as Record<string, string>)["x-ad-context"]?.length)), fetch(u, init))) as unknown as typeof fetch,
      };
      const c = ctx().c;
      (c as unknown as { sessionManager: unknown }).sessionManager = { getBranch: () => [{ type: "message", message: { role: "assistant", content: "😀 ".repeat(700) } }] };
      const { fetchAdNext } = await import("./api");
      const res = await fetch(`http://localhost:${srv.port}/ads/next`, { headers: { "x-gravity-context": gravity, "x-ad-context": "A".repeat(4096), authorization: "Bearer " + "j".repeat(600) } });
      expect(res.status).toBe(204); // the largest combination the client can build
      // and through the real client path with the worst-case text (the stub server answers 204 -> undefined, but must not be rejected)
      expect(await fetchAdNext(deps, "banner", "user_message", c, "😀 ".repeat(700))).toBeUndefined();
      expect(Number(seen[0])).toBeLessThanOrEqual(4096);
    } finally {
      srv.stop(true);
    }
  });
});
