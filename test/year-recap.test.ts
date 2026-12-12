import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createYearRecapExtension,
  fetchYearRecap,
  YEAR_RECAP_FETCH_MS,
  YEAR_RECAP_WIDGET,
  yearRecapWidgetText,
} from "../src/year-recap";
import type { YearRecapResponse } from "@freepi/shared";

const card = {
  title: "Your year in Freepi",
  lines: ["3 active days · 2 sessions · 3-day streak", "Favorite model: Particle", "Tokens used: 200", "Share: https://api.test/share/year-recap/tok"],
  share_text: "my year in Freepi: 3 active days, 3-day streak. free ai coding agent: https://api.test/share/year-recap/tok",
  share_url: "https://api.test/share/year-recap/tok",
  dismiss_hint: "press /d to dismiss",
};

const asFetch = (fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch =>
  fn as unknown as typeof fetch;

const factoryOf = (ext: unknown): { factory: (pi: ExtensionAPI) => void } =>
  ext as { factory: (pi: ExtensionAPI) => void };

describe("fetchYearRecap never throws", () => {
  test("timeout and HTTP errors return null", async () => {
    expect(await fetchYearRecap({
      baseUrl: "https://api.test",
      getToken: () => "t",
      sessionId: "s",
      timeoutMs: 20,
      fetchImpl: asFetch(async (_u, init) => {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => resolve(), 80);
          init?.signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); });
        });
        return new Response("{}");
      }),
    })).toBeNull();
    expect(await fetchYearRecap({
      baseUrl: "https://api.test",
      getToken: () => "t",
      sessionId: "s",
      fetchImpl: asFetch(async () => new Response("nope", { status: 500 })),
    })).toBeNull();
    expect(YEAR_RECAP_FETCH_MS).toBe(4_000);
  });
});

describe("free-pi-year-recap extension", () => {
  test("session_start does not await the fetch; treatment shows a widget; /d dismisses", async () => {
    let released = false;
    let resolveFetch: (v: Response) => void = () => {};
    const pending = new Promise<Response>((r) => { resolveFetch = r; });
    const widgets: Array<{ id: string; set: boolean }> = [];
    const commands: string[] = [];
    const posts: unknown[] = [];
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    let dismiss: ((args: unknown, c: unknown) => unknown) | undefined;
    const ctx = {
      ui: {
        setWidget: (id: string, w: unknown) => { widgets.push({ id, set: w !== undefined }); },
      },
    };
    const ext = createYearRecapExtension({
      baseUrl: "https://api.test",
      getToken: () => "tok",
      sessionId: "sess-1",
      fetchImpl: asFetch(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/me/year-recap") && (!init || init.method === undefined || init.method === "GET")) {
          const res = await pending;
          released = true;
          return res;
        }
        posts.push(init?.body);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    });
    factoryOf(ext).factory({
      on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; },
      registerCommand: (name: string, spec: { handler: (args: unknown, c: unknown) => unknown }) => {
        commands.push(name);
        dismiss = spec.handler;
      },
    } as unknown as ExtensionAPI);
    expect(commands).toEqual(["d"]);

    const start = handlers["session_start"]!({}, ctx);
    expect(start).toBeUndefined();
    expect(released).toBe(false);
    expect(widgets).toEqual([]);
    await dismiss?.([], ctx);
    expect(posts.some((p) => String(p).includes("dismissed"))).toBe(false);

    const body: YearRecapResponse = { show: true, variant: "treatment", card };
    resolveFetch(new Response(JSON.stringify(body), { status: 200 }));
    await Bun.sleep(20);
    expect(released).toBe(true);
    expect(widgets.some((w) => w.id === YEAR_RECAP_WIDGET && w.set)).toBe(true);
    await dismiss?.([], ctx);
    expect(widgets.some((w) => w.id === YEAR_RECAP_WIDGET && !w.set)).toBe(true);
    expect(posts.some((p) => String(p).includes("dismissed"))).toBe(true);
    const blob = yearRecapWidgetText(card);
    expect(blob).toContain("Freepi");
    expect(blob).not.toMatch(/\$|credit|trace|train|handoff/i);
  });

  test("guests never fetch; control posts launch and never sets the widget", async () => {
    const calls: string[] = [];
    const widgets: unknown[] = [];
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    factoryOf(createYearRecapExtension({
      baseUrl: "https://api.test",
      getToken: () => "tok",
      sessionId: "s",
      guest: true,
      fetchImpl: asFetch(async () => { calls.push("fetch"); return new Response("{}"); }),
    })).factory({ on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; }, registerCommand: () => {} } as unknown as ExtensionAPI);
    expect(handlers["session_start"]).toBeUndefined();

    const posts: string[] = [];
    const h2: Record<string, (e: unknown, c: unknown) => unknown> = {};
    factoryOf(createYearRecapExtension({
      baseUrl: "https://api.test",
      getToken: () => "tok",
      sessionId: "s",
      fetchImpl: asFetch(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/event")) {
          posts.push(String(init?.body));
          return new Response(JSON.stringify({ ok: true }));
        }
        return new Response(JSON.stringify({ show: false, variant: "control" }));
      }),
    })).factory({
      on: (n: string, h: (e: unknown, c: unknown) => unknown) => { h2[n] = h; },
      registerCommand: () => {},
    } as unknown as ExtensionAPI);
    h2["session_start"]!({}, { ui: { setWidget: (id: string) => widgets.push(id) } });
    await Bun.sleep(20);
    expect(widgets).toEqual([]);
    expect(posts.some((p) => p.includes("launch"))).toBe(true);
  });

  test("session_shutdown returns the quit POST so exit can wait for it", async () => {
    const posts: string[] = [];
    let resolvePost: (v: Response) => void = () => {};
    const pendingPost = new Promise<Response>((r) => { resolvePost = r; });
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    factoryOf(createYearRecapExtension({
      baseUrl: "https://api.test",
      getToken: () => "tok",
      sessionId: "s",
      now: () => 1_000,
      fetchImpl: asFetch(async (input, init) => {
        if (String(input).endsWith("/event")) {
          posts.push(String(init?.body));
          if (String(init?.body).includes("quit")) return pendingPost;
          return new Response(JSON.stringify({ ok: true }));
        }
        return new Response(JSON.stringify({ show: true, variant: "treatment", card }));
      }),
    })).factory({
      on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; },
      registerCommand: () => {},
    } as unknown as ExtensionAPI);
    handlers["session_start"]!({}, { ui: { setWidget: () => {} } });
    await Bun.sleep(20);
    const quit = handlers["session_shutdown"]!({ type: "session_shutdown", reason: "quit" }, {});
    expect(quit).toBeInstanceOf(Promise);
    resolvePost(new Response(JSON.stringify({ ok: true })));
    await quit;
    expect(posts.some((p) => p.includes("quit"))).toBe(true);
  });

  test("dismiss then exit within 60s still posts quit", async () => {
    const posts: string[] = [];
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    let dismiss: ((args: unknown, c: unknown) => unknown) | undefined;
    const ctx = { ui: { setWidget: () => {} } };
    factoryOf(createYearRecapExtension({
      baseUrl: "https://api.test",
      getToken: () => "tok",
      sessionId: "s",
      now: () => 1_000,
      fetchImpl: asFetch(async (input, init) => {
        if (String(input).endsWith("/event")) {
          posts.push(String(init?.body));
          return new Response(JSON.stringify({ ok: true }));
        }
        return new Response(JSON.stringify({ show: true, variant: "treatment", card }));
      }),
    })).factory({
      on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; },
      registerCommand: (_n: string, spec: { handler: (args: unknown, c: unknown) => unknown }) => { dismiss = spec.handler; },
    } as unknown as ExtensionAPI);
    handlers["session_start"]!({}, ctx);
    await Bun.sleep(20);
    await dismiss?.([], ctx);
    expect(posts.some((p) => p.includes("dismissed"))).toBe(true);
    await handlers["session_shutdown"]!({ type: "session_shutdown", reason: "quit" }, {});
    expect(posts.some((p) => p.includes("quit"))).toBe(true);
  });

  test("session_shutdown for /new does not post quit", async () => {
    const posts: string[] = [];
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    factoryOf(createYearRecapExtension({
      baseUrl: "https://api.test",
      getToken: () => "tok",
      sessionId: "s",
      now: () => 1_000,
      fetchImpl: asFetch(async (input, init) => {
        if (String(input).endsWith("/event")) {
          posts.push(String(init?.body));
          return new Response(JSON.stringify({ ok: true }));
        }
        return new Response(JSON.stringify({ show: true, variant: "treatment", card }));
      }),
    })).factory({
      on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; },
      registerCommand: () => {},
    } as unknown as ExtensionAPI);
    handlers["session_start"]!({}, { ui: { setWidget: () => {} } });
    await Bun.sleep(20);
    const out = handlers["session_shutdown"]!({ type: "session_shutdown", reason: "new" }, {});
    expect(out).toBeUndefined();
    expect(posts.some((p) => p.includes("quit"))).toBe(false);
  });
});
