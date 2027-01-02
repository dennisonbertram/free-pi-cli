import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { friendlyError } from "../src/error-notice";
import { CONCURRENT_GAVE_UP, CONCURRENT_WAIT_MS, createUpgradeNoticeExtension, RECONNECTED_NOTICE, SLOW_HEADERS_MS, slowServerHint, UNREACHABLE_NOTICE, UPGRADE_NOTICE_MARKER, UPGRADE_NOTICE_TEXT, wrapFetchForUpgrade } from "../src/upgrade-notice";

// Exactly what the server writes.
const UPGRADE_NOTICE_FRAME = `${UPGRADE_NOTICE_MARKER} ${UPGRADE_NOTICE_TEXT}\n\n`;

const URL_ = "https://api.test/v1/chat/completions";
const enc = new TextEncoder();
const fx = (fn: () => Promise<Response>): typeof fetch => fn as unknown as typeof fetch;
const FRAMES = ['data: {"a":1}\n\n', 'data: {"a":2}\n\n', "data: [DONE]\n\n"];

function sse(chunks: string[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("wrapFetchForUpgrade", () => {
  test("shows the notice once and forwards every byte unchanged, even when the marker is split across chunks", async () => {
    const full = FRAMES[0]! + UPGRADE_NOTICE_FRAME + FRAMES[1]! + UPGRADE_NOTICE_FRAME + FRAMES[2]!;
    const split = [full.slice(0, 20), full.slice(20, full.indexOf("freepi_notice") + 4), full.slice(full.indexOf("freepi_notice") + 4)];
    const notices: string[] = [];
    const f = wrapFetchForUpgrade(fx(async () => sse(split)), { completionsUrl: URL_, onNotice: () => notices.push("n"), onSlow: () => {}, onUnreachable: () => {} });
    const res = await f(URL_);
    expect(await res.text()).toBe(full);
    expect(notices).toHaveLength(1);
  });
  test("a normal stream and non-completions URLs trigger nothing", async () => {
    const calls: string[] = [];
    const f = wrapFetchForUpgrade(fx(async () => sse(FRAMES)), { completionsUrl: URL_, onNotice: () => calls.push("n"), onSlow: () => calls.push("s"), onUnreachable: () => {}, slowMs: 20 });
    expect(await (await f(URL_)).text()).toBe(FRAMES.join(""));
    await Bun.sleep(40);
    expect(calls).toEqual([]);
  });
  test("slow hint fires once when headers take longer than slowMs, and not after they arrive", async () => {
    const calls: string[] = [];
    const f = wrapFetchForUpgrade(fx(async () => { await Bun.sleep(60); return sse(FRAMES); }), { completionsUrl: URL_, onNotice: () => {}, onSlow: () => calls.push("s"), onUnreachable: () => {}, slowMs: 20 });
    await (await f(URL_)).text();
    await Bun.sleep(60);
    expect(calls).toEqual(["s"]);
  });
});

describe("wrapFetchForUpgrade edge cases", () => {
  test("object inputs with toString pass straight through without throwing", async () => {
    const seen: unknown[] = [];
    const f = wrapFetchForUpgrade(fx(async () => new Response("ok")), { completionsUrl: URL_, onNotice: () => {}, onSlow: () => {}, onUnreachable: () => {} });
    const input = { toString: () => "data:text/plain,ok" } as unknown as string;
    expect(await (await f(input)).text()).toBe("ok");
    seen.push(1);
    const req = await (await wrapFetchForUpgrade(fx(async () => sse([UPGRADE_NOTICE_FRAME])), { completionsUrl: URL_, onNotice: () => seen.push("n"), onSlow: () => {}, onUnreachable: () => {} })(new Request(URL_, { method: "POST", body: "{}" }))).text();
    expect(req).toBe(UPGRADE_NOTICE_FRAME);
    expect(seen).toEqual([1, "n"]);
  });
  test("model text containing the marker mid-line is not a notice; a line start (or stream start) is", async () => {
    const calls: string[] = [];
    const mk = (chunks: string[]) => wrapFetchForUpgrade(fx(async () => sse(chunks)), { completionsUrl: URL_, onNotice: () => calls.push("n"), onSlow: () => {}, onUnreachable: () => {} });
    await (await mk([`data: {"c":"say ${UPGRADE_NOTICE_MARKER} hi"}\n\n`])(URL_)).text();
    expect(calls).toEqual([]);
    await (await mk([`${UPGRADE_NOTICE_MARKER} x\n\n`])(URL_)).text();
    expect(calls).toEqual(["n"]);
  });
  test("only the exact completions path triggers the slow hint", async () => {
    const calls: string[] = [];
    const f = wrapFetchForUpgrade(fx(async () => { await Bun.sleep(40); return new Response("{}"); }), { completionsUrl: URL_, onNotice: () => {}, onSlow: () => calls.push("s"), onUnreachable: () => {}, slowMs: 10 });
    await f("https://api.test/v1/models");
    await f("https://other.test/v1/chat/completions");
    expect(calls).toEqual([]);
  });
});

describe("free-pi-upgrade-notice extension", () => {
  test("notifies the TUI once per window for the notice and the hint, never through the model", async () => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const notes: Array<{ m: string; t?: string }> = [];
    const saved = globalThis.fetch;
    globalThis.fetch = fx(async () => { await Bun.sleep(40); return sse([UPGRADE_NOTICE_FRAME, ...FRAMES]); });
    try {
      const ext = createUpgradeNoticeExtension({ baseUrl: "https://api.test", slowMs: 10 });
      (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
      expect(Object.keys(handlers)).toEqual(["session_start"]);
      handlers["session_start"]!({}, { ui: { notify: (m: string, t?: string) => void notes.push({ m, t }) } });
      for (let i = 0; i < 2; i++) await (await globalThis.fetch(URL_)).text();
      expect(notes.map((n) => n.m)).toEqual([slowServerHint(0), UPGRADE_NOTICE_TEXT]);
    } finally {
      globalThis.fetch = saved;
    }
  });
});

describe("unreachable server", () => {
  const run = async (base: typeof fetch, init?: RequestInit) => {
    const calls: string[] = [];
    const f = wrapFetchForUpgrade(base, { completionsUrl: URL_, onNotice: () => {}, onSlow: () => calls.push("slow"), onUnreachable: () => calls.push("unreachable"), slowMs: 1000 });
    const out = await f(URL_, init).then((r) => r.status, (e) => `threw:${(e as Error).message}`);
    return { calls, out };
  };
  test("connection failure reports unreachable and rethrows the original error", async () => {
    expect(await run(fx(async () => { throw new TypeError("fetch failed"); }))).toEqual({ calls: ["unreachable"], out: "threw:fetch failed" });
  });
  test("a user abort is not an outage", async () => {
    const ac = new AbortController();
    ac.abort();
    expect((await run(fx(async () => { throw new DOMException("aborted", "AbortError"); }), { signal: ac.signal })).calls).toEqual([]);
  });
  test("502/503/504 from the proxy (no JSON body) reports unreachable; a server JSON error does not", async () => {
    for (const status of [502, 503, 504]) expect((await run(fx(async () => new Response("", { status })))).calls).toEqual(["unreachable"]);
    const json = new Response('{"error":{"code":"model_at_capacity"}}', { status: 503, headers: { "content-type": "application/json" } });
    expect((await run(fx(async () => json))).calls).toEqual([]);
  });
  test("texts say only what is known", () => {
    expect(slowServerHint(24)).toContain("24s");
    for (const t of [UNREACHABLE_NOTICE, slowServerHint(8), UPGRADE_NOTICE_TEXT]) expect(t).not.toMatch(/upgrad|openrouter|surplus/i);
  });
});

describe("body failures, recovery, threshold", () => {
  const resetStream = (): Response => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(enc.encode(FRAMES[0]!)); },
    pull() { throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }); },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
  test("slow hint threshold is 16 seconds", () => {
    expect(SLOW_HEADERS_MS).toBe(16000);
    expect(slowServerHint(16)).toContain("(16s)");
  });
  test("ECONNRESET while reading the SSE body reports unreachable and still errors the stream", async () => {
    const calls: string[] = [];
    const f = wrapFetchForUpgrade(fx(async () => resetStream()), { completionsUrl: URL_, onNotice: () => {}, onSlow: () => {}, onUnreachable: () => calls.push("unreachable") });
    const res = await f(URL_);
    await expect(res.text()).rejects.toThrow("ECONNRESET");
    expect(calls).toEqual(["unreachable"]);
  });
  test("cancelling the body (user cancel) is not an outage", async () => {
    const calls: string[] = [];
    const f = wrapFetchForUpgrade(fx(async () => sse(FRAMES)), { completionsUrl: URL_, onNotice: () => {}, onSlow: () => {}, onUnreachable: () => calls.push("unreachable") });
    const res = await f(URL_);
    await res.body!.cancel();
    expect(calls).toEqual([]);
  });
  test("a successful response after a failure says Reconnected once", async () => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const notes: string[] = [];
    const saved = globalThis.fetch;
    let fail = true;
    globalThis.fetch = fx(async () => { if (fail) throw new TypeError("fetch failed"); return sse(FRAMES); });
    try {
      const ext = createUpgradeNoticeExtension({ baseUrl: "https://api.test", slowMs: 100000 });
      (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
      handlers["session_start"]!({}, { ui: { notify: (m: string) => void notes.push(m) } });
      await globalThis.fetch(URL_).catch(() => {});
      fail = false;
      await (await globalThis.fetch(URL_)).text();
      await (await globalThis.fetch(URL_)).text();
      expect(notes).toEqual([UNREACHABLE_NOTICE, RECONNECTED_NOTICE]);
    } finally {
      globalThis.fetch = saved;
    }
  });
});

import { createNoticeState, switchNoticeText } from "../src/upgrade-notice";

describe("switch notice", () => {
  const N = (from: string, to: string) => `We're at capacity for ${from}. Switched you to ${to} for now.`;
  test("names a model with periods in full when the server omits the retry sentence", () => {
    expect(switchNoticeText(N("GLM 5.3 Flash", "Particle-1"))).toBe(`${N("GLM 5.3 Flash", "Particle-1")} Try GLM 5.3 Flash again in a little while.`);
    expect(switchNoticeText(N("DeepSeek V4.1 Flash", "Particle-1"))).toContain("Try DeepSeek V4.1 Flash again");
  });
  test("a second, different switch is shown; a repeat is not; a normal response resets", () => {
    const shown: string[] = [];
    const st = createNoticeState((m) => shown.push(m));
    const a = N("A", "B"), c = N("C", "D");
    st.switched(a); st.switched(a); st.switched(c); st.switched(c);
    expect(shown.length).toBe(2);
    st.switched(null); st.switched(c);
    expect(shown.length).toBe(3);
  });
  test("a switch right after an outage is one combined notice with the reconnect first", () => {
    const shown: string[] = [];
    const st = createNoticeState((m) => shown.push(m));
    st.unreachable();
    st.switched(N("A", "B"));
    st.recovered();
    expect(shown).toHaveLength(1);
    expect(shown[0]!.startsWith("Reconnected to Freepi.")).toBe(true);
    expect(shown[0]).toContain("Switched you to B");
  });
});

describe("a concurrent refusal waits for the other reply", () => {
  const refusal = (code: string, status = 429) => Response.json({ error: { message: "one request at a time", code, type: "free_pi_error" } }, { status });
  const init = (signal?: AbortSignal): RequestInit => ({ method: "POST", headers: { "x-session-id": "s1" }, body: '{"n":1}', signal });
  function setup(answers: Array<() => Response>, sleep?: (ms: number, signal?: AbortSignal | null) => Promise<unknown>) {
    const bodies: unknown[] = [], pauses: number[] = [], waits: string[] = [];
    const f = wrapFetchForUpgrade((async (_u: unknown, i?: RequestInit) => {
      bodies.push(i?.body);
      return (answers.length > 1 ? answers.shift()! : answers[0]!)();
    }) as unknown as typeof fetch, {
      completionsUrl: URL_, onNotice: () => {}, onSlow: () => {}, onUnreachable: () => {}, onConcurrentWait: () => waits.push("w"),
      sleep: sleep ?? (async (ms) => void pauses.push(ms)),
    });
    return { f, bodies, pauses, waits };
  }
  test("four refusals then success: the same request is sent again with growing pauses, one status line, no error", async () => {
    const no = () => refusal("concurrent");
    const h = setup([no, no, no, no, () => sse(FRAMES)]);
    expect(await (await h.f(URL_, init())).text()).toBe(FRAMES.join(""));
    expect(h.bodies).toEqual(Array(5).fill('{"n":1}'));
    expect(h.pauses).toEqual([2000, 4000, 8000, 16000]);
    expect(h.waits).toEqual(["w"]);
  });
  test("gives up after the limit with an error pi does not retry, which says how to continue", async () => {
    const h = setup([() => refusal("concurrent")]);
    const res = await h.f(URL_, init());
    expect(h.pauses.reduce((a, b) => a + b, 0)).toBe(CONCURRENT_WAIT_MS);
    expect(Math.max(...h.pauses)).toBe(30_000);
    const { error } = (await res.json()) as { error: object };
    const errorMessage = `${res.status}: ${JSON.stringify(error)}`; // how pi records it
    expect(isRetryableAssistantError({ role: "assistant", stopReason: "error", errorMessage } as never)).toBe(false);
    expect(friendlyError(errorMessage)).toBe(CONCURRENT_GAVE_UP);
    expect(CONCURRENT_GAVE_UP).toContain('send "continue"');
  });
  test("a cancel during the pause stops the wait at once and sends nothing more", async () => {
    const ac = new AbortController();
    const h = setup([() => refusal("concurrent")], undefined);
    const real = wrapFetchForUpgrade((async () => { h.bodies.push(1); return refusal("concurrent"); }) as unknown as typeof fetch, {
      completionsUrl: URL_, onNotice: () => {}, onSlow: () => {}, onUnreachable: () => {}, onConcurrentWait: () => ac.abort(),
    });
    await expect(real(URL_, init(ac.signal))).rejects.toThrow(/abort/i);
    expect(h.bodies).toHaveLength(1);
  });
  test("every other refusal is passed through untouched on the first answer", async () => {
    for (const code of ["daily_cap", "rolling_cap", "hourly_ceiling", "concurrent_session", "queue_wait", "insufficient_credits", "guest_allowance"]) {
      const original = refusal(code);
      const h = setup([() => original]);
      expect(await h.f(URL_, init())).toBe(original);
      expect(((await original.json()) as { error: { code: string } }).error.code).toBe(code);
      expect([h.bodies.length, h.pauses, h.waits]).toEqual([1, [], []]);
    }
  });
  test("a background call without a session id does not wait", async () => {
    const h = setup([() => refusal("concurrent")]);
    expect((await h.f(URL_, { method: "POST", body: "{}" })).status).toBe(429);
    expect(h.pauses).toEqual([]);
  });
});

describe("pictures left out of a long chat", () => {
  test("pi shows one status at a time: the note comes after the reconnect line, and waits while a switch is announced", async () => {
    const shown: string[] = [];
    let switched = true;
    const f = wrapFetchForUpgrade(fx(async () => { const r = sse(FRAMES); r.headers.set("x-freepi-image-note", "note"); if (switched) r.headers.set("x-freepi-notice", "switch"); return r; }), {
      completionsUrl: URL_, onNotice: () => {}, onSlow: () => {}, onUnreachable: () => {}, slowMs: 100000,
      onSwitched: (h) => { if (h) shown.push(h); }, onRecovered: () => shown.push("reconnected"), onImageNote: (t) => shown.push(t),
    });
    await (await f(URL_)).text();
    switched = false;
    await (await f(URL_)).text();
    expect(shown).toEqual(["switch", "reconnected", "reconnected", "note"]);
  });

  test("the server's note shows as sent, once per chat although every reply carries it", async () => {
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const notes: string[] = [];
    const saved = globalThis.fetch;
    const note = "This chat holds more than 64 pictures, so the oldest ones are left out.";
    globalThis.fetch = fx(async () => { const r = sse(FRAMES); r.headers.set("x-freepi-image-note", note); return r; });
    try {
      const ext = createUpgradeNoticeExtension({ baseUrl: "https://api.test", slowMs: 100000 });
      (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
      const chat = async () => {
        handlers["session_start"]!({}, { ui: { notify: (m: string) => void notes.push(m) } });
        for (let i = 0; i < 2; i++) await (await globalThis.fetch(URL_)).text();
      };
      await chat();
      expect(notes).toEqual([note]);
      await chat(); // a new chat says it again
      expect(notes).toEqual([note, note]);
    } finally {
      globalThis.fetch = saved;
    }
  });
});
